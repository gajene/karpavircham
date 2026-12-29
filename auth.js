/**
 * VoiceAtEase — auth.js
 * Shared Gmail (Google Identity Services) OAuth session handling.
 * Used by theme.html (sign-in) and site.js (Drive mapping, sidebar account).
 *
 * Typical Google sign-in integration:
 *   - theme.html renders Google's official "Sign in with Google" button
 *     via google.accounts.id.renderButton() (initialize + prompt + credential),
 *     which gives the standard One Tap / account chooser experience.
 *   - That ID-token sign-in proves who the user is; a GIS access-token
 *     request (requestToken) then grants the Drive scope for API calls.
 *
 * Session model:
 *   - The access token + its expiry are persisted in localStorage
 *     ("ease-gmail-session") so the login survives page reloads and new
 *     browser sessions on this device.
 *   - getValidToken() returns the saved token while it is still valid and
 *     silently renews it (prompt: "") once it expires — the standard GIS
 *     flow when the user has already granted consent.
 *   - signOut() revokes the token at Google and clears the local session.
 *
 * The OAuth client is app-owned, like Claude's connectors: end users never
 * supply it. The published VoiceAtEase client ID is injected by the
 * deployment operator via /config.js (window.__VOICEATEASE_CONFIG__), or
 * bundled as APP_GOOGLE_CLIENT_ID below. Users just click Connect and
 * consent in Google's popup.
 */

const THEME_KEY = "ease-theme-v1";
const ACCOUNT_KEY = "ease-gmail-account";
const CLIENT_KEY = "ease-gmail-client";
const SESSION_KEY = "ease-gmail-session";

const SCOPES = "openid email profile https://www.googleapis.com/auth/drive.metadata.readonly";
/** Incremental Drive scopes, requested only when the user uploads to Drive
 *  (drive.file: app-created/picked files) or maps existing folders to index
 *  (drive.readonly: read file contents). Sign-in itself never asks for these. */
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE_READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";

/** True when every scope in `required` (space-separated) is in `granted`. */
function tokenHasScopes(granted, required) {
  const have = new Set(String(granted || "").split(/\s+/).filter(Boolean));
  return String(required || "").split(/\s+/).filter(Boolean).every((s) => have.has(s));
}

/** Union of two space-separated scope strings, order-stable, de-duplicated. */
function unionScopes(a, b) {
  return [...new Set(`${a || ""} ${b || ""}`.split(/\s+/).filter(Boolean))].join(" ");
}
const CLIENT_ID_RE = /^[0-9a-zA-Z-]+\.apps\.googleusercontent\.com$/;
/**
 * Published VoiceAtEase OAuth Web client (public identifier — safe to ship,
 * not a secret). The product owner registers ONE Google OAuth app for the
 * hosted product and puts its client ID here and/or in the deployment's
 * /config.js; end users never see or supply it, exactly like Claude
 * Code / claude.ai connectors handle their own OAuth clients.
 */
const APP_GOOGLE_CLIENT_ID = "";
/** Renew this long before the token actually expires. */
const EXPIRY_BUFFER_MS = 60_000;

function lsGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
function lsRemove(key) {
  try { localStorage.removeItem(key); } catch {}
}
function lsJson(key) {
  try { return JSON.parse(lsGet(key) || "null"); } catch { return null; }
}

/** Load Google Identity Services once; resolves when google.accounts is ready. */
function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  const g = globalThis;
  if (!g.__voiceateaseGisLoadPromise) {
    g.__voiceateaseGisLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.onload = resolve;
      s.onerror = () => reject(new Error("Could not load Google sign-in — check your connection."));
      document.head.appendChild(s);
    });
    g.__voiceateaseGisLoadPromise.catch(() => { g.__voiceateaseGisLoadPromise = null; });
  }
  return g.__voiceateaseGisLoadPromise;
}

/**
 * One GIS token request. Resolves with the raw token response
 * ({ access_token, expires_in, scope, ... }) and persists it as the session.
 */
function requestTokenOnce({ prompt = "", scopes = SCOPES } = {}) {
  const clientId = Auth.getClientId();
  if (!CLIENT_ID_RE.test(clientId)) {
    return Promise.reject(new Error("Google sign-in is unavailable right now"));
  }
  return loadGis().then(() => new Promise((resolve, reject) => {
    const hint = Auth.loadSession()?.email || Auth.loadAccount()?.email || undefined;
    let settled = false;
    let focusTimer = null;
    const cleanup = () => {
      if (focusTimer) { clearTimeout(focusTimer); focusTimer = null; }
      try { window?.removeEventListener?.("focus", onFocus); } catch {}
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err?.message || err || "Google sign-in canceled")));
    };
    // Safety net: if the user closes/cancels the OAuth popup and GIS fails to
    // fire error_callback, returning focus to the main window unlocks the queue.
    const onFocus = () => {
      if (settled || focusTimer) return;
      focusTimer = setTimeout(() => {
        finishReject(new Error("Google sign-in canceled"));
      }, 1500);
    };
    try { window?.addEventListener?.("focus", onFocus); } catch {}

    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: scopes,
      // Keep previously granted scopes when asking for incremental ones.
      include_granted_scopes: true,
      hint,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          finishReject(new Error(resp.error_description || resp.error || "Token denied"));
          return;
        }
        const session = {
          accessToken: resp.access_token,
          expiresAt: Date.now() + (Number(resp.expires_in) || 3600) * 1000,
          scope: resp.scope || SCOPES,
          email: hint || "",
        };
        lsSet(SESSION_KEY, JSON.stringify(session));
        finishResolve({ ...resp, session });
      },
      error_callback: (err) => finishReject(new Error(err?.message || "Google sign-in canceled")),
    });
    try {
      client.requestAccessToken({ prompt });
    } catch (err) {
      finishReject(err);
    }
  }));
}

/**
 * Serialize every GIS token request page-wide. Concurrent callers (MCP auth
 * hook, background Drive checks, 401 retries, the Connect click) must never
 * open rival popups — that is what kills GIS's transform page ("This page
 * stopped working"). The queue lives on globalThis because cache-bust query
 * variants load several copies of this module in one page.
 */
function enqueueTokenTask(task) {
  const g = globalThis;
  if (!g.__voiceateaseTokenChain) g.__voiceateaseTokenChain = Promise.resolve();
  const result = g.__voiceateaseTokenChain.then(task, task);
  g.__voiceateaseTokenChain = result.then(() => {}, () => {});
  return result;
}

function requestToken(opts = {}) {
  return enqueueTokenTask(() => requestTokenOnce(opts));
}

/** Decode a GIS ID-token JWT payload (profile claims only — not verified here). */
function decodeJwtPayload(jwt) {
  try {
    const b64 = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, "=");
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

/** Fetch the Google profile for an access token. */
async function fetchProfile(accessToken) {
  const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) throw new Error(`userinfo ${r.status}`);
  const u = await r.json();
  if (!u.email) throw new Error("no email");
  return {
    email: u.email,
    name: u.given_name || u.name || u.email.split("@")[0],
    picture: u.picture || "",
  };
}

const Auth = {
  SCOPES,
  CLIENT_ID_RE,

  /**
   * App-owned OAuth client ID: deployment config (/config.js, set by the
   * operator) wins over the bundled APP_GOOGLE_CLIENT_ID; a legacy
   * locally-saved value is the last resort. Never prompted from end users.
   */
  getClientId() {
    const deployed = (typeof window !== "undefined" && window.__VOICEATEASE_CONFIG__?.GOOGLE_CLIENT_ID || "").trim();
    if (CLIENT_ID_RE.test(deployed)) return deployed;
    if (CLIENT_ID_RE.test(APP_GOOGLE_CLIENT_ID)) return APP_GOOGLE_CLIENT_ID;
    return (lsGet(CLIENT_KEY) || "").trim();
  },
  setClientId(id) {
    lsSet(CLIENT_KEY, id.trim());
  },

  /** Saved Google account ({ email, name, picture }) or null. */
  loadAccount() {
    return lsJson(ACCOUNT_KEY);
  },

  /** Saved OAuth session ({ accessToken, expiresAt, scope, email }) or null. */
  loadSession() {
    return lsJson(SESSION_KEY);
  },

  /** True when a Gmail sign-in is saved (account + theme flag), token or not. */
  isSignedIn() {
    return Boolean(this.loadAccount()?.email && lsJson(THEME_KEY)?.auth === "gmail");
  },

  /**
   * Render Google's official "Sign in with Google" button into `el`.
   * Standard GIS flow: initialize() with the credential callback, then
   * renderButton(), then prompt() for One Tap / the account chooser.
   * On credential, also requests the Drive access token so the saved
   * session can call the Drive API. Resolves with the account profile.
   */
  async renderSignInButton(el, { onSuccess, onError, theme = "outline", size = "large", width = 320, promptOneTap = true } = {}) {
    const clientId = this.getClientId();
    if (!CLIENT_ID_RE.test(clientId)) {
      throw new Error("Google sign-in is unavailable right now");
    }
    await loadGis();
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      onError?.(err instanceof Error ? err : new Error(String(err?.message || err || "Google sign-in failed")));
    };
    const succeed = async (account) => {
      if (settled) return;
      settled = true;
      try {
        onSuccess?.(account);
      } catch (e) {
        onError?.(e);
      }
    };
    const handleCredential = async (response) => {
      try {
        const claims = decodeJwtPayload(response.credential || "");
        if (!claims?.email) throw new Error("Google sign-in returned no profile");
        const account = {
          email: claims.email,
          name: claims.given_name || claims.name || claims.email.split("@")[0],
          picture: claims.picture || "",
        };
        lsSet(ACCOUNT_KEY, JSON.stringify(account));
        // Save the sign-in session now — do NOT open the GIS token popup
        // here: this callback runs outside a user click, so Chrome blocks
        // it ("Failed to open popup window"). The Drive access token is
        // requested lazily by getValidToken() when actually needed.
        this._saveSessionAccount(account);
        await succeed(account);
      } catch (e) {
        fail(e);
      }
    };
    // GIS expects initialize() once per page; repeat calls break its popup
    // flow. Initialize a single time and delegate credentials to the latest
    // render's handlers (stored page-wide: several module copies can load).
    const g = globalThis;
    g.__voiceateaseGisHandlers = { credential: handleCredential, fail };
    if (!g.__voiceateaseGisIdInitialized) {
      g.__voiceateaseGisIdInitialized = true;
      google.accounts.id.initialize({
        client_id: clientId,
        callback: (response) => {
          const h = g.__voiceateaseGisHandlers;
          if (h) h.credential(response);
        },
        auto_select: Boolean(this.loadAccount()?.email),
        cancel_on_tap_outside: true,
      });
    }
    el.replaceChildren();
    google.accounts.id.renderButton(el, {
      type: "standard",
      theme,
      size,
      text: "signin_with",
      shape: "rectangular",
      width,
    });
    if (promptOneTap) {
      google.accounts.id.prompt((notification) => {
        if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
          // One Tap unavailable/skipped — the rendered button is the fallback.
          console.debug("[VoiceAtEase] One Tap not shown:", notification.getNotDisplayedReason(), notification.getSkippedReason());
        }
      });
    }
  },

  /** Persist the account into the saved session + theme prefs (internal). */
  _saveSessionAccount(account) {
    lsSet(ACCOUNT_KEY, JSON.stringify(account));
    const session = this.loadSession();
    if (session) lsSet(SESSION_KEY, JSON.stringify({ ...session, email: account.email }));
    const prefs = lsJson(THEME_KEY) || {};
    lsSet(THEME_KEY, JSON.stringify({
      ...prefs,
      auth: "gmail",
      name: account.name,
      email: account.email,
    }));
  },

  /**
   * Interactive sign-in ("Login with Gmail"). Opens Google's account /
   * consent popup, stores the session + account, and marks the theme
   * prefs as gmail-authenticated. Returns the account profile.
   */
  async signIn({ prompt = "", scopes = SCOPES } = {}) {
    const { access_token } = await requestToken({ prompt, scopes });
    const account = await fetchProfile(access_token);
    this._saveSessionAccount(account);
    return account;
  },

  /**
   * A usable access token: the saved one while valid *and* carrying every
   * requested scope, otherwise a silent renewal for the union of granted +
   * requested scopes. Rejects when there is no saved session/client or
   * Google needs a fresh interactive sign-in (call signIn({prompt:"consent"})).
   *
   * @param {object} [opts]
   * @param {string} [opts.scopes] space-separated scopes the caller needs
   * @param {boolean} [opts.forceRefresh]
   */
  async getValidToken({ forceRefresh = false, scopes = SCOPES } = {}) {
    const usable = (sess) => Boolean(!forceRefresh && sess?.accessToken
      && sess.expiresAt - Date.now() > EXPIRY_BUFFER_MS && tokenHasScopes(sess.scope, scopes));
    if (usable(this.loadSession())) return this.loadSession().accessToken;
    return enqueueTokenTask(async () => {
      // Re-read inside the queue: a caller ahead of us may have just renewed.
      const session = this.loadSession();
      if (usable(session)) return session.accessToken;
      if (!session?.accessToken) {
        // No token flow ever completed: a silent GIS request would open a
        // popup with no gesture/consent behind it. Fail fast — interactive
        // signIn() from a click is the only path that may open a popup.
        throw new Error("Interactive Google sign-in required");
      }
      const resp = await requestTokenOnce({ prompt: "", scopes: unionScopes(session?.scope, scopes) });
      return resp.access_token;
    });
  },

  /**
   * Sign out: revoke the token at Google (best effort), then clear the
   * local session/account and fall back to guest (theme is kept).
   */
  async signOut() {
    const session = this.loadSession();
    if (session?.accessToken) {
      try {
        await fetch("https://oauth2.googleapis.com/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: session.accessToken }),
        });
      } catch {}
    }
    lsRemove(SESSION_KEY);
    lsRemove(ACCOUNT_KEY);
    lsRemove("ease-drive-scope");
    lsRemove("ease-drive-folders");
    lsRemove("ease-drive-known-fileids");
    lsRemove("ease-drive-pending-snoozed");
    lsRemove("ease-drive-local-mode");
    const prefs = lsJson(THEME_KEY) || {};
    lsSet(THEME_KEY, JSON.stringify({ ...prefs, auth: "guest", name: "", email: "" }));
    try { google.accounts.id.disableAutoSelect(); } catch {}
  },
};

export { Auth, loadGis, SCOPES, DRIVE_FILE_SCOPE, DRIVE_READ_SCOPE, tokenHasScopes, unionScopes };
