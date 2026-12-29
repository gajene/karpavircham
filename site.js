/**
 * VoiceAtEase — site.js
 * Chat-app shell: boots the nsDeploy runtime into #agent-app, manages
 * conversation history (sidebar), the language bar, and the mic button.
 *
 * Pipeline (2026-12-09):
 *   User speaks → Web Speech API → text into the chat input
 *   KarpaVircham detects language via website_chatterboxDetectLanguage
 *   KarpaVircham answers in the caller's language (translation via Chatterbox)
 */

import { Auth, SCOPES, DRIVE_FILE_SCOPE, DRIVE_READ_SCOPE, unionScopes } from "./auth.js?v=live-voice-v41";
import { detectLanguageText, suspiciousForeignText, tamilScriptEnglishText, translateText } from "./site-actions.js?v=live-voice-v33";
import { indexUploadedFile, indexMappedFolders, getMappedFolders, setMappedFolders, getDriveScope, setDriveScope, clearDriveSessionState, getKnownFileIds, rememberFileIds, hasGoogleConfig, vaultStatus, checkPendingDocuments, indexNewDocuments, snoozePending, unsnoozedPending } from "./drive-vault.js?v=live-voice-v42";
import { detectVisionFileKind, resolveVisionProfile } from "./receipt-vision.js?v=live-voice-v40";

/** Build stamp — proves which site.js is live (cache check). Bump on speech changes. */
const BUILD_STAMP = "live-voice-v42";
console.log("[VoiceAtEase] build:", BUILD_STAMP);

/* Google Drive MCP (official remote server, Streamable HTTP + OAuth):
 * the runtime's McpClient consults these page hooks per request.
 * - Auth: a fresh GIS bearer token carrying the Drive scopes, only for
 *   drivemcp.googleapis.com, only when Google is configured + signed in.
 *   Guests get {} and the runner skips Drive discovery entirely.
 * - Proxy: browsers can't call Google's MCP endpoint cross-origin without
 *   CORS headers, so requests are rewritten to the same-origin
 *   /ext-mcp/google-drive proxy served by scripts/serve_site.mjs. */
globalThis.__voiceateaseMcpAuthHeader = async (url) => {
  if (!String(url).includes("drivemcp.googleapis.com")) return {};
  if (!hasGoogleConfig() || !Auth.isSignedIn()) return {};
  try {
    const token = await Auth.getValidToken({ scopes: unionScopes(SCOPES, `${DRIVE_READ_SCOPE} ${DRIVE_FILE_SCOPE}`) });
    return { Authorization: `Bearer ${token}` };
  } catch { return {}; }
};
globalThis.__voiceateaseMcpProxyUrl = (url) => {
  if (!String(url).includes("drivemcp.googleapis.com")) return url;
  const origin = typeof location !== "undefined" ? location.origin : "";
  return origin ? `${origin}/ext-mcp/google-drive` : url;
};

/* Folder-scope policy for Drive MCP calls (defense in depth: the proxy in
 * serve_site.mjs also blocks writes). KarpaVircham may only access the ONE selected
 * Drive folder: search gets an ancestors constraint injected, whole-Drive
 * listing and writes are blocked, and reads are limited to file IDs already
 * known to be in scope (vault index + scoped search results). */
const DRIVE_MCP_WRITE_TOOLS = new Set(["create_file", "update_file", "copy_file", "trash_file"]);
const DRIVE_MCP_SCOPED_READ_TOOLS = new Set([
  "read_file_content", "download_file_content", "get_file_metadata", "get_file_permissions", "list_file_revisions",
]);
globalThis.__voiceateaseMcpCallArgs = async (url, name, args = {}) => {
  if (!String(url).includes("drivemcp.googleapis.com")) return args;
  if (DRIVE_MCP_WRITE_TOOLS.has(name)) {
    throw new Error(`${name} is disabled — Drive access in VoiceAtEase is read-only.`);
  }
  if (name === "list_recent_files") {
    throw new Error("list_recent_files is disabled — KarpaVircham only searches the selected Drive folder.");
  }
  if (name === "search_files") {
    const scope = getDriveScope();
    if (!scope?.id) {
      throw new Error("No Drive folder selected. Ask the user to choose one in Connections → Google Drive first.");
    }
    const clause = `'${String(scope.id).replace(/'/g, "\\'")}' in ancestors`;
    const original = String(args.query || "").trim();
    return { ...args, query: original ? `${clause} and (${original})` : clause };
  }
  if (DRIVE_MCP_SCOPED_READ_TOOLS.has(name) && args.fileId) {
    if (!getKnownFileIds().has(String(args.fileId))) {
      throw new Error("That file is outside the selected Drive folder. Search within the folder first, or ask the user to move the file into it.");
    }
  }
  return args;
};
/* Background pending-index state (see drive-vault.js checkPendingDocuments). */
let driveIndexRunning = false;
let lastPendingItems = [];

globalThis.__voiceateaseMcpObserveResult = (name, text) => {
  if (name !== "search_files") return;
  const ids = (String(text || "").match(/[A-Za-z0-9_-]{20,60}/g) || [])
    .filter((x) => /[0-9]/.test(x) && /[A-Za-z]/.test(x));
  rememberFileIds(ids);
};

const GREETING = "Good to see you. What\u2019s next?";

/* =====================================================================
 * Theme preferences (set on theme.html — the Customize start page)
 * ===================================================================== */
const ThemePrefs = {
  KEY: "ease-theme-v1",
  load() {
    try { return JSON.parse(localStorage.getItem(this.KEY) || "null"); } catch { return null; }
  },
};
if (typeof window !== "undefined") {
  const prefs = ThemePrefs.load();
  if (prefs?.theme) document.documentElement.dataset.theme = prefs.theme;
}

/** Language names for the bar pills. */
const LANG_NAMES = {
  auto: "Auto-detect", en: "English", es: "Spanish", fr: "French",
  zh: "Chinese", ja: "Japanese", de: "German", ta: "Tamil",
};

/** Speech-to-text language tags for the Web Speech API (BCP-47). */
const LANG_TAGS = {
  auto: "en-US", en: "en-US", es: "es-ES", fr: "fr-FR",
  zh: "cmn-Hans-CN", ja: "ja-JP", de: "de-DE", ta: "ta-IN",
};

/** Current selected language (auto by default). */
let currentLang = "auto";
try {
  const savedLang = localStorage.getItem("ease-speech-lang-v1");
  if (savedLang && LANG_TAGS[savedLang]) currentLang = savedLang;
} catch {}
/** Language last detected by Chatterbox in Auto mode (sticky for next taps). */
let autoDetectedLang = null;
/** Consecutive Auto detections of "en" (triggers rotating probes). */
let enStreak = 0;
/** Rotating probe queue: after repeated "en", try these in order. Tamil first (user's language). */
const PROBE_QUEUE = ["ta", "es", "fr", "de", "ja", "zh"];
let probeIdx = 0;
let probeLang = null; // language of the current one-tap probe (if any)
/** Last non-English language detected in Auto (probe fallback). */
let lastNonEnLang = null;
/** ms timestamp of last non-EN detection (sticky expires after 90s). */
let lastNonEnAt = 0;
/** Consecutive same-language detections in Auto (symmetric probing). */
let taStreak = 0;
/** Consecutive detections of the same non-EN language (escape trigger). */
let sameLangStreak = 0;
let sameLangCode = null;
/** True once the nonEN->en escape probe has been spent for this streak. */
let escapeProbeUsed = false;
/** Consecutive instant-end recognizer cycles (cap restart thrash). */
let instantEndStreak = 0;
if (typeof window !== "undefined") { window.__VAE_BUILD__ = BUILD_STAMP; window.__VAE_STATE__ = () => ({ build: BUILD_STAMP, mode: currentLang, detected: autoDetectedLang, lastNonEn: lastNonEnLang, lastNonEnAge: Date.now() - lastNonEnAt, enStreak, taStreak, sameLangStreak, sameLangCode, escapeProbeUsed, instantEndStreak, lastRecLang }); }
/** Last recognizer language actually used (for the auto-detect trace). */
let lastRecLang = "en-US";
/** Transcript text from the last Auto tap (for the trace). */
let lastAutoTranscript = "";

/* =====================================================================
 * Chat history (sidebar) — persisted in localStorage
 * ===================================================================== */
function deriveConversationTitle(messages = []) {
  const greetingRe = /^(hi|hello|hey|hola|bonjour|hallo|namaste|vanakkam|greetings|good\s+(morning|afternoon|evening)|yo|ok|thanks|thank you)[!.,?\s]*$/i;
  const userMsgs = (messages || [])
    .filter((m) => m.role === "user" && m.text)
    .map((m) => m.text.trim().replace(/\s+/g, " "));
  if (!userMsgs.length) return "New conversation";
  const substantive = userMsgs.filter((t) => !greetingRe.test(t) && t.length > 3);
  const chosen = substantive.length ? substantive[substantive.length - 1] : userMsgs[0];
  const cleaned = chosen.replace(/^(please\s+|can you\s+|could you\s+|tell me\s+)/i, "").trim();
  const base = cleaned || chosen;
  return base.length > 56 ? `${base.slice(0, 55)}…` : base;
}

// Use the runtime's real Markdown renderer (tables, lists, code) for older saved chats.
let renderSavedMarkdown = null;
import("./runtime/cruse-render.js").then((m) => { renderSavedMarkdown = m.renderMarkdown; }).catch(() => {});

function formatSavedMarkdownHtml(raw) {
  const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const lines = String(raw || "").split(/\r?\n/);
  const out = [];
  let inList = false;
  for (const line of lines) {
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    if (bullet) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }
    if (inList) { out.push("</ul>"); inList = false; }
    const trimmed = line.trim();
    if (!trimmed) { out.push("<br>"); continue; }
    out.push(`<p>${inline(trimmed)}</p>`);
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

const History = {
  KEY: "voiceatease-history-v1",
  activeId: null,
  _restoring: false,

  storageKey() {
    const email = Auth.isSignedIn() ? String(Auth.loadAccount()?.email || "").trim().toLowerCase() : "";
    return email ? `${this.KEY}:${email}` : this.KEY;
  },

  load() {
    try { return JSON.parse(localStorage.getItem(this.storageKey()) || "[]"); } catch { return []; }
  },

  save(list) {
    try { localStorage.setItem(this.storageKey(), JSON.stringify(list)); } catch {}
  },

  /** Add a new conversation entry and make it active. */
  record(title, messages = []) {
    const list = this.load();
    const now = new Date();
    const entry = {
      id: `c_${now.getTime()}`,
      title,
      time: now.toLocaleString(),
      messages,
    };
    this.activeId = entry.id;
    list.unshift(entry);
    this.save(list.slice(0, 20));
    this.render();
    return entry;
  },

  /** Snapshot current #ns-msgs bubbles into the active history entry. */
  syncFromDom() {
    if (this._restoring || !this.activeId) return;
    const msgsEl = document.getElementById("ns-msgs");
    if (!msgsEl) return;
    const messages = [];
    for (const el of msgsEl.children) {
      const isMsg = el.classList?.contains("ns-msg");
      const isRich = el.classList?.contains("ns-rich");
      if (!isMsg && !isRich) continue;
      if (el.classList.contains("ns-turn-status") || el.classList.contains("ns-consent") || el.classList.contains("ns-linker")) continue;
      if (el.style.display === "none") continue;
      const text = (el.textContent || "").trim();
      if (!text) continue;
      const role = el.classList.contains("user") ? "user" : "bot";
      const entry = { role, text };
      if (role === "bot" && el.innerHTML) {
        entry.html = el.innerHTML;
        if (isRich) entry.rich = true;
      }
      messages.push(entry);
    }
    if (!messages.length) return;
    const list = this.load();
    const idx = list.findIndex((it) => it.id === this.activeId);
    if (idx === -1) return;
    list[idx].messages = messages.slice(-60);
    const nextTitle = deriveConversationTitle(list[idx].messages);
    const titleChanged = nextTitle && list[idx].title !== nextTitle;
    if (titleChanged) list[idx].title = nextTitle;
    this.save(list);
    if (titleChanged) this.render();
  },

  /** Open a saved conversation by ID and render its messages in #ns-msgs. */
  open(id) {
    const items = this.load();
    const item = items.find((it) => it.id === id);
    if (!item) return;
    const msgsEl = document.getElementById("ns-msgs");
    if (!msgsEl) return;
    this._restoring = true;
    try {
      this.activeId = item.id;
      const runtimeNewChat = document.getElementById("ns-newchat");
      if (runtimeNewChat) runtimeNewChat.click();
      [...msgsEl.children].forEach((el, i) => { if (i > 0) el.remove(); });
      if (msgsEl.firstElementChild) {
        msgsEl.firstElementChild.textContent = "";
        msgsEl.firstElementChild.style.display = "none";
      }
      const saved = Array.isArray(item.messages) && item.messages.length
        ? item.messages
        : [
            { role: "user", text: item.title },
            { role: "bot", text: "Older conversation title only — new chats save full messages automatically." },
          ];
      for (const m of saved) {
        const div = document.createElement("div");
        const isUser = m.role === "user";
        div.className = isUser ? "ns-msg user" : (m.rich ? "ns-msg bot ns-rich" : "ns-msg bot");
        if (!isUser && m.html) {
          div.innerHTML = m.html;
        } else if (!isUser) {
          if (renderSavedMarkdown) renderSavedMarkdown(div, m.text);
          else div.innerHTML = formatSavedMarkdownHtml(m.text);
        } else {
          div.textContent = m.text;
        }
        msgsEl.appendChild(div);
      }
      if (AssistantMount._engine && Array.isArray(item.messages) && item.messages.length) {
        AssistantMount._engine.history = item.messages
          .filter((m) => m && m.text && !m.text.startsWith("⚠️") && m.text !== "Stopped.")
          .map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.text }))
          .slice(-24);
      }
      msgsEl.scrollTop = msgsEl.scrollHeight;
      document.getElementById("agent-app")?.classList.add("in-conversation");
      document.getElementById("voice-bar")?.classList.add("in-conversation");
      const hero = document.querySelector(".hero");
      if (hero) hero.hidden = true;
      const sug = document.getElementById("suggestions");
      if (sug) sug.hidden = true;
      this.render();
    } finally {
      this._restoring = false;
    }
  },

  /** Clear all history and start a fresh chat. */
  clear() {
    this.activeId = null;
    this.save([]);
    this.render();
  },

  render() {
    const ul = document.getElementById("history-list");
    if (!ul) return;
    ul.replaceChildren();
    const items = this.load();
    const empty = document.getElementById("history-empty");
    if (empty) empty.hidden = items.length > 0;
    items.forEach((item, idx) => {
      const li = document.createElement("li");
      if (this.activeId ? item.id === this.activeId : idx === 0) li.className = "active";
      li.title = item.time ? `${item.title} (${item.time})` : item.title;
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      li.addEventListener("click", () => this.open(item.id));
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this.open(item.id); }
      });
      const titleSpan = document.createElement("span");
      titleSpan.className = "h-title";
      titleSpan.textContent = item.title;
      li.appendChild(titleSpan);
      ul.appendChild(li);
    });
  },
};

/* =====================================================================
 * Language bar — picks the speech-recognition tag + tells KarpaVircham
 * ===================================================================== */
const LangBar = {
  init() {
    // Live-voice + voice-replies toggles (above the language pills).
    const liveBtn = document.getElementById("live-toggle");
    const voiceBtn = document.getElementById("voice-toggle");
    const syncToggles = () => {
      if (liveBtn) {
        liveBtn.textContent = liveMode ? "\u{1F399} Talk mode: On" : "\u{1F399} Talk mode: Off";
        liveBtn.classList.toggle("active", liveMode);
        liveBtn.setAttribute("aria-pressed", String(liveMode));
      }
      if (voiceBtn) {
        voiceBtn.textContent = voiceRepliesOn ? "Voice replies: On" : "Voice replies: Off";
        voiceBtn.classList.toggle("active", voiceRepliesOn);
        voiceBtn.setAttribute("aria-pressed", String(voiceRepliesOn));
      }
    };
    liveBtn?.addEventListener("click", () => SpeechEngine.toggle());
    document.getElementById("ta-probe")?.addEventListener("click", () => {
      if (currentLang !== "auto") currentLang = "auto";
      // Force a ta-IN probe on the next recognizer creation.
      autoDetectedLang = "ta";
      lastNonEnLang = "ta"; lastNonEnAt = Date.now();
      enStreak = 0;
      taStreak = 0;
      sameLangStreak = 0; sameLangCode = null;
      escapeProbeUsed = false;
      instantEndStreak = 0;
      SpeechEngine.setStatus("Tamil probe armed \u2014 tap the mic and speak Tamil; Auto keeps Auto highlighted");
      console.log("[VoiceAtEase] Manual Tamil probe armed (ta-IN)");
    });
    voiceBtn?.addEventListener("click", () => {
      voiceRepliesOn = !voiceRepliesOn;
      try { localStorage.setItem("ease-voice-replies", voiceRepliesOn ? "on" : "off"); } catch {}
      if (!voiceRepliesOn) window.speechSynthesis?.cancel();
      syncToggles();
      SpeechEngine.setStatus(voiceRepliesOn ? "Voice replies on — KarpaVircham will speak answers" : "Voice replies off \u2014 text only");
    });
    // Keep the Live pill in sync with the mic button / loop state.
    LangBar.syncToggles = syncToggles;
    syncToggles();

    const langSelect = document.getElementById("lang-select");
    const pills = document.querySelectorAll(".lang-pill[data-lang]");
    const applyLanguage = (nextLang) => {
      currentLang = nextLang || "auto";
      try { localStorage.setItem("ease-speech-lang-v1", currentLang); } catch {}
      pills.forEach((p) => p.classList.toggle("active", p.dataset.lang === currentLang));
      if (langSelect && langSelect.value !== currentLang) langSelect.value = currentLang;
      enStreak = 0;
      taStreak = 0;
      sameLangStreak = 0; sameLangCode = null;
      escapeProbeUsed = false;
      instantEndStreak = 0;
      probeLang = null;
      if (currentLang === "auto") autoDetectedLang = null;
      else { autoDetectedLang = currentLang; lastNonEnLang = currentLang; lastNonEnAt = Date.now(); }
      const tag = LANG_TAGS[currentLang] || "en-US";
      if (liveMode) {
        try { SpeechEngine.recognition?.abort?.(); } catch {}
        try { SpeechEngine.recognition?.stop(); } catch {}
        SpeechEngine._starting = false;
        SpeechEngine.isListening = false;
        setTimeout(() => SpeechEngine._restart(), 120);
        SpeechEngine.setStatus(`Listening in ${LANG_NAMES[currentLang] || currentLang} (${tag}) — speak now`);
      } else if (SpeechEngine.recognition) {
        try { SpeechEngine.recognition.lang = tag; } catch {}
      }
      const status = document.getElementById("voice-status");
      if (status) {
        status.textContent = currentLang === "auto"
          ? ""
          : `Speaking in: ${LANG_NAMES[currentLang]} (${tag})`;
      }
      console.log(`[VoiceAtEase] Language: ${currentLang} (${tag})`);
    };
    if (langSelect) {
      langSelect.value = currentLang;
      langSelect.addEventListener("change", () => applyLanguage(langSelect.value));
    }
    for (const pill of pills) {
      pill.addEventListener("click", () => applyLanguage(pill.dataset.lang || "auto"));
    }
  },
};

/* =====================================================================
 * Speech engine — Web Speech API mic input
 * ===================================================================== */
/** Silence after speech before sending (ms). */
const SILENCE_MS = 3000;
/** Live conversation loop state. */
let liveMode = false;
let awaitingReply = false;
let liveTimer = null;
let silenceTimer = null;
let lastBotText = "";
let lastHeardText = "";
let botObserver = null;

/** Voice replies on/off (persisted). */
let voiceRepliesOn = (() => { try { return localStorage.getItem("ease-voice-replies") !== "off"; } catch { return true; } })();

/** Clean a bot bubble's text for natural, concise speech (skip tables, code, URLs, and long walls of text). */
function cleanForSpeech(text) {
  const withoutBlocks = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\(source:\s*[^)]+\)/gi, " ")
    .replace(/[*_`#>|\[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!withoutBlocks) return "";
  // Speak the first 1-2 natural sentences (~240 chars) like a voice assistant,
  // rather than reading every bullet/row verbatim.
  const sentences = withoutBlocks.match(/[^.!?]+[.!?]+/g) || [withoutBlocks];
  let spoken = "";
  for (const s of sentences) {
    if (spoken && (spoken.length + s.length) > 240) break;
    spoken += (spoken ? " " : "") + s.trim();
    if (spoken.length >= 140) break;
  }
  return (spoken || withoutBlocks).slice(0, 260).trim();
}

/** Exact-voice cache (Chrome populates getVoices() async after load). */
let _voiceCache = [];
function refreshVoices() {
  try { _voiceCache = window.speechSynthesis?.getVoices?.() || []; } catch { _voiceCache = []; }
  return _voiceCache;
}
refreshVoices();
try { window.speechSynthesis?.addEventListener?.("voiceschanged", refreshVoices); } catch {}

/** Pick the most natural-sounding TTS voice for the detected/selected language tag. */
function pickVoice(langTag) {
  const voices = refreshVoices();
  if (!voices.length) return null;
  const want = (langTag || "en-US").toLowerCase();
  const primary = want.split("-")[0];
  const noveltyRe = /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|fred|good news|hysterical|jester|organ|superstar|trinoids|whisper|wobble|zarvox|ralph|kathy|junior)\b/i;
  const scoreVoice = (v) => {
    const vLang = (v.lang || "").toLowerCase().replace("_", "-");
    const name = v.name || "";
    if (!vLang.startsWith(primary) && !name.toLowerCase().includes(primary)) return -1;
    let score = vLang === want ? 100 : vLang.startsWith(primary) ? 60 : 20;
    if (/natural|neural|online|enhanced|premium/i.test(name)) score += 50;
    if (/google/i.test(name)) score += 40;
    if (/samantha|ava|allison|daniel|serena|moira|karen|rishi|monica|paulina|amelie|thomas/i.test(name)) score += 25;
    if (noveltyRe.test(name)) score -= 80;
    if (v.localService === false) score += 10;
    return score;
  };
  let best = null;
  let bestScore = -1;
  for (const v of voices) {
    const s = scoreVoice(v);
    if (s > bestScore) { bestScore = s; best = v; }
  }
  return best;
}

/** Human-readable installed-voice summary for the requested tag. */
function voiceDiag(langTag) {
  const voices = refreshVoices();
  const want = (langTag || "en-US").toLowerCase();
  const primary = want.split("-")[0];
  const matches = voices.filter((v) => (v.lang || "").toLowerCase().startsWith(primary));
  const all = voices.map((v) => `${v.name} [${v.lang}]`).join("; ");
  console.log(`[VoiceAtEase] Voices total=${voices.length} for ${want}: ${matches.length ? matches.map((v) => v.name + " [" + v.lang + "]").join(", ") : "NONE"} || all: ${all.slice(0, 400)}`);
  return { total: voices.length, matches, all };
}

/** Speak text aloud; onEnd fires when done (or on error/cancel settle). */
function speakText(text, langTag, onEnd) {
  const clean = cleanForSpeech(text);
  if (!clean || !window.speechSynthesis) { onEnd?.(); return; }
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(clean);
  u.lang = langTag || "en-US";
  const voice = pickVoice(u.lang);
  if (voice) u.voice = voice;
  console.log(`[VoiceAtEase] TTS lang=${u.lang} voice=${voice ? voice.name + " (" + voice.lang + ")" : "default"} text="${clean.slice(0, 60)}..."`);
  if (!voice && !u.lang.toLowerCase().startsWith("en")) {
    voiceDiag(u.lang);
    SpeechEngine.setStatus(`No ${u.lang} voice installed — speaking with the default voice. Install one: macOS Settings \u2192 Accessibility \u2192 Spoken Content \u2192 System voice \u2192 Tamil (or your language), then reload.`);
  }
  u.rate = 1.04;
  u.pitch = 1;
  let done = false;
  const finish = (why) => {
    if (done) return;
    done = true;
    console.log("[VoiceAtEase] TTS finished:", why);
    onEnd?.();
  };
  u.onend = () => finish("onend");
  u.onerror = (e) => finish("onerror:" + (e?.error || "unknown"));
  window.speechSynthesis.speak(u);
  // Chrome pauses long queues; nudge resume repeatedly until it speaks/ends.
  let nudges = 0;
  const nudge = setInterval(() => {
    if (done || ++nudges > 20) { clearInterval(nudge); return; }
    try { window.speechSynthesis.resume(); } catch {}
  }, 300);
  // Poll speaking state as a fallback end signal.
  const poll = setInterval(() => {
    if (done) { clearInterval(poll); return; }
    if (!window.speechSynthesis.speaking && !window.speechSynthesis.pending) {
      clearInterval(poll);
      setTimeout(() => finish("poll-idle"), 400);
    }
  }, 500);
  // Hard safety timeout: never hang the loop.
  setTimeout(() => { clearInterval(nudge); clearInterval(poll); finish("timeout"); }, Math.max(6000, clean.length * 110));
}

/** Unlock speech synthesis from a user gesture (autoplay policy). */
function unlockSpeech() {
  try {
    if (!window.speechSynthesis) return;
    const u = new SpeechSynthesisUtterance("");
    u.volume = 0;
    window.speechSynthesis.speak(u);
    window.speechSynthesis.resume();
  } catch {}
}

/** Watch #ns-msgs for the next bot reply after a live send, then speak it. */
function watchForReply() {
  const msgs = document.getElementById("ns-msgs");
  if (!msgs) return;
  botObserver?.disconnect();
  clearTimeout(watchForReply._t);
  clearTimeout(watchForReply._idle);
  let lastSeen = "";
  let baseline = "";
  const finalBotEls = () => [...msgs.querySelectorAll(".ns-msg.bot")].filter((el) =>
    el !== msgs.firstElementChild &&
    el.dataset.welcome !== "true" &&
    el.style.display !== "none" &&
    !el.classList.contains("ns-turn-status") &&
    !el.classList.contains("ns-consent") &&
    !el.classList.contains("ns-linker"),
  );
  const bots0 = finalBotEls();
  if (bots0.length) baseline = bots0[bots0.length - 1]?.textContent?.trim() || "";
  console.log("[VoiceAtEase] Watching for reply (baseline skipped)");
  const fire = (text, why) => {
    clearTimeout(watchForReply._t);
    clearTimeout(watchForReply._idle);
    botObserver?.disconnect();
    console.log("[VoiceAtEase] Reply ready (" + why + "):", text.slice(0, 80));
    if (text) onReplyReady(text);
    else resumeListening("no reply text");
  };
  const check = () => {
    const bots = finalBotEls();
    const last = bots[bots.length - 1];
    const text = last?.textContent?.trim() || "";
    if (text && text !== baseline && text !== lastHeardText) lastSeen = text;
    const turnActive = document.querySelector('.ns-inputbar[data-turn-active="true"]');
    if (!turnActive && lastSeen && lastSeen !== lastBotText) {
      lastBotText = lastSeen;
      fire(lastSeen, "turn idle");
    }
  };
  botObserver = new MutationObserver(check);
  botObserver.observe(msgs, { childList: true, subtree: true, characterData: true });
  // Safety nets: speak whatever streamed after idle; resume if nothing came.
  watchForReply._idle = setTimeout(() => { if (lastSeen) { lastBotText = lastSeen; fire(lastSeen, "idle timeout"); } }, 6000);
  watchForReply._t = setTimeout(() => fire(lastSeen, "hard timeout"), 30000);
}

/** Speak "switched to <lang>, please repeat" aloud, then resume listening. */
function speakSwitchedPrompt(langCode) {
  const name = LANG_NAMES[langCode] || langCode;
  const prompt = `Language change detected: ${name}. Please repeat what you said.`;
  SpeechEngine.setStatus(`Language change detected: ${name} — switching, working on it… please repeat`);
  if (voiceRepliesOn) {
    // Keep awaitingReply=true so onend's barge-in restart can't reopen the
    // mic, and mute results: otherwise KarpaVircham hears her own prompt, the
    // recognizer transcribes it, and flush loops on echo text.
    awaitingReply = Boolean(liveMode);
    SpeechEngine._mutedForPrompt = true;
    let resumed = false;
    const finishPrompt = () => {
      if (resumed) return;
      resumed = true;
      SpeechEngine._mutedForPrompt = false;
      awaitingReply = false;
      resumeListening("switched prompt done");
    };
    speakText(prompt, LANG_TAGS[langCode] || "en-US", finishPrompt);
    // Safety: never strand the loop waiting on TTS completion.
    setTimeout(finishPrompt, Math.max(6000, prompt.length * 120));
  } else {
    awaitingReply = false;
    resumeListening("switched prompt (voice off)");
  }
}

/** Resume listening (shared by reply/no-reply paths). */
function resumeListening(why) {
  awaitingReply = false;
  if (!liveMode) return;
  console.log("[VoiceAtEase] Resuming listening:", why);
  SpeechEngine.setStatus("Listening... speak now");
  SpeechEngine._restart();
}

/** Reply arrived: translate (if needed), speak it, then resume listening. */
async function onReplyReady(text) {
  const langCode = currentLang === "auto" ? (autoDetectedLang || "en") : currentLang;
  const tag = LANG_TAGS[langCode] || "en-US";
  let spoken = text;
  if (voiceRepliesOn && langCode !== "en") {
    // Detect the reply's actual language so we translate en->target only
    // when KarpaVircham answered in English; never double-translate.
    const replyLang = await detectLanguageText(text).catch(() => "en");
    // Only translate an English reply. If KarpaVircham already answered in the
    // target language (detected === target, or the text contains target
    // script), speak as-is — stub-translating it again would corrupt it.
    if (replyLang === langCode) {
      console.log(`[VoiceAtEase] Reply already in ${langCode}; speaking as-is`);
    } else if (replyLang === "en" && langCode !== "en") {
      spoken = await translateText(text, "en", langCode).catch(() => text);
      console.log(`[VoiceAtEase] Translated reply en->${langCode}: "${spoken.slice(0, 80)}"`);
    }
  }
  if (voiceRepliesOn) {
    const translatedNote = spoken !== text ? " (translated)" : "";
    SpeechEngine.setStatus(`KarpaVircham is speaking (${LANG_NAMES[langCode] || langCode})${translatedNote}...`);
    speakText(spoken, tag, () => resumeListening("tts done"));
  } else {
    resumeListening("voice off");
  }
}

const SpeechEngine = {
  recognition: null,
  isListening: false,
  /** True between start() and onend — guards against double-start errors. */
  _starting: false,
  /** True when a final transcript was already sent for this session. */
  _sent: false,
  /** True once this session got onstart/onresult — distinguishes instant-end. */
  /** Next rotation-probe language after `excludeCode`, advancing probeIdx. */
nextProbeAfter(excludeCode) {
  for (let tries = 0; tries < PROBE_QUEUE.length; tries++) {
    const cand = PROBE_QUEUE[probeIdx % PROBE_QUEUE.length];
    probeIdx += 1;
    if (cand !== excludeCode) return cand;
  }
  return "en";
},
  _gotSignal: false,
  /** Last recognizer error code (shown in the status line for diagnosis). */
  _lastError: "",
  /** Seconds timestamp of last tap — shorter than this + instant end = service rejection. */
  _startedAt: 0,
  /** Accumulated final segments for the current utterance. */
  _buffer: "",
  /** Interim text of the current utterance (shown live, not yet final). */
  _interim: "",
  /** Timestamp of last speech activity (interim/final/sound). */
  _lastActivityAt: 0,
  /** True while KarpaVircham speaks a switch prompt: mic results are ignored. */
  _mutedForPrompt: false,
  /** Confidence of the last final result (logged; low = likely garbled). */
  _lastConfidence: -1,

  get supported() {
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  },

  setStatus(text) {
    const status = document.getElementById("voice-status");
    if (status) status.textContent = text;
  },

  /** Visible Auto-state readout (mode/detected/streak/next probe) under status. */
  renderAutoState() {
    const host = document.getElementById("voice-status")?.parentElement;
    if (!host) return;
    let el = host.querySelector(".auto-state");
    if (!el) {
      el = document.createElement("div");
      el.className = "auto-state";
      el.setAttribute("aria-live", "polite");
      host.appendChild(el);
    }
    const stickyNonEn = lastNonEnLang && lastNonEnLang !== "en" ? lastNonEnLang : null;
    const nextProbe = currentLang === "auto" && enStreak >= 2
      ? (probeLang !== "en" ? (probeLang || stickyNonEn || PROBE_QUEUE[probeIdx % PROBE_QUEUE.length]) : (stickyNonEn || PROBE_QUEUE[probeIdx % PROBE_QUEUE.length]))
      : "-";
    el.textContent = `Auto state · mode=${currentLang} detected=${autoDetectedLang || "-"} streak(en)=${enStreak} streak(ta)=${taStreak} lastNonEn=${lastNonEnLang || "-"}(${lastNonEnAt ? Math.round((Date.now() - lastNonEnAt) / 1000) + "s" : "-"}) probeArmed=${probeLang || "-"} nextProbe=${nextProbe} rec=${lastRecLang}`;
  },

  /** Build a fresh recognizer. Chrome kills a used instance after start/stop. */
  _create() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return null;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    // Auto probe: sticky non-EN detection wins. Otherwise en-US, except
    // after 2+ English detections we rotate a one-tap probe (ta first):
    // Tamil heard by en-US garbles to English-looking text and would
    // otherwise re-detect as "en" forever. The probe is consumed on use.
    let effectiveLang = currentLang;
    let branch = "manual";
    if (currentLang === "auto") {
      // Symmetric escape FIRST: stuck hearing only Tamil (taStreak>=2)
      // probes English once — this must win over the sticky Tamil below,
      // otherwise every restart re-picks ta-IN and thrashes.
      const stuckNonEn = taStreak >= 2 || (autoDetectedLang && autoDetectedLang !== "en" && sameLangStreak >= 2 && sameLangCode === autoDetectedLang);
      // An explicitly armed probe (escape, rotation after a garbled hold,
      // manual Tamil check) must beat the sticky detected language:
      // otherwise e.g. a Spanish probe armed after Tamil is silently
      // overridden by sticky ta-IN and Spanish is never listened for.
      if (probeLang && probeLang !== autoDetectedLang && enStreak >= 2) {
        effectiveLang = probeLang;
        branch = "probe:" + probeLang;
      } else if (stuckNonEn && enStreak < 2 && !escapeProbeUsed) {
        // One escape probe per stuck streak: subsequent restarts stick to
        // the detected language until a real detection changes streaks.
        escapeProbeUsed = true;
        probeLang = "en";
        effectiveLang = "en";
        branch = "escape:en";
      } else if (autoDetectedLang && autoDetectedLang !== "en" && Date.now() - lastNonEnAt < 90000) {
        probeLang = null;
        effectiveLang = autoDetectedLang;
        branch = "sticky:" + autoDetectedLang;
      } else if (enStreak >= 2) {
        const sticky = lastNonEnLang && lastNonEnLang !== "en" ? lastNonEnLang : null;
        probeLang = sticky || PROBE_QUEUE[probeIdx % PROBE_QUEUE.length];
        probeIdx += 1;
        effectiveLang = probeLang;
        branch = "probe:" + probeLang;
      } else {
        effectiveLang = "en";
        branch = "en-probe";
      }
    }
    rec.lang = LANG_TAGS[effectiveLang] || LANG_TAGS[currentLang] || "en-US";
    lastRecLang = rec.lang;
    // branch computed above during probe selection
    console.log(`[VoiceAtEase] Recognizer lang: ${rec.lang} (mode ${currentLang}, branch=${branch}, detected=${autoDetectedLang || "none"}, enStreak=${enStreak}, taStreak=${taStreak}, lastNonEn=${lastNonEnLang || "-"}, probeIdx=${probeIdx})`);
    this.renderAutoState();

    rec.onaudiostart = () => {
      this._gotSignal = true;
      this._pauseStreak = 0;
      this._lastActivityAt = Date.now();
      console.log("[VoiceAtEase] Speech audio started");
    };
    rec.onsoundstart = () => {
      this._gotSignal = true;
      this._lastActivityAt = Date.now();
      this._armSilenceTimer();
    };

    rec.onresult = (event) => {
      this._gotSignal = true;
      instantEndStreak = 0;
      this._lastActivityAt = Date.now();
      this._armSilenceTimer();
      // Barge-in: handled in flush path below once words are recognised,
      // so speaker echo of KarpaVircham's own voice doesn't cancel her instantly.

      if (this._mutedForPrompt) return; // KarpaVircham's own prompt echo: ignore
      let interim = "";
      let final = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const conf = typeof result[0]?.confidence === "number" ? result[0].confidence : -1;
        if (result.isFinal) { final += result[0].transcript; this._lastConfidence = conf; }
        else interim += result[0].transcript;
      }
      if (final.trim()) {
        this._buffer = `${this._buffer} ${final.trim()}`.trim();
        this._interim = "";
      } else {
        this._interim = interim.trim();
      }
      // Flush trace: see exactly what recognizer produced each cycle.
      if (final.trim() || interim.trim())
        console.log(`[VoiceAtEase] Heared final="${final.trim().slice(0, 50)}" interim="${interim.trim().slice(0, 50)}" buffer="${this._buffer.slice(0, 60)}"`);
      const liveText = `${this._buffer} ${this._interim}`.trim();
      const input = document.querySelector("#ns-input");
      if (input && liveText) input.value = liveText;
      if (liveText) this.setStatus(`Listening... "${liveText}"`);
    };

    const ERROR_MESSAGES = {
      "not-allowed": "Microphone is blocked for this site — click the mic icon in the address bar → Site settings → Microphone → Allow, then tap the mic again",
      "service-not-allowed": "Speech service is blocked for this site — allow microphone access for this origin in Site settings, or type instead",
      network: "Speech needs an internet connection — check your network, or type instead",
      "no-speech": "Didn't hear anything — tap the mic and speak",
      "audio-capture": "No microphone found — connect one or type instead",
      aborted: "",
    };
    rec.onerror = (event) => {
      if (event.error === "aborted") console.debug("[VoiceAtEase] Speech aborted (expected on restart/stop)");
      else console.error("[VoiceAtEase] Speech error:", event.error);
      this._lastError = event.error || "unknown";
      this._starting = false;
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        liveMode = false;
        this.setListening(false);
        this._showBlockedHelp();
        return;
      }
      if (event.error === "aborted") return; // onend follows; loop logic decides
      // Transient (no-speech/network/audio-capture): onend restarts the loop
      // in live mode; in one-shot mode surface the message.
      if (!liveMode) {
        this.setListening(false);
        if (event.error in ERROR_MESSAGES) {
          this.setStatus(ERROR_MESSAGES[event.error] || "Tap the mic to talk — KarpaVircham answers in your language");
        }
      }
    };

    rec.onstart = () => {
      this._starting = false;
      this.setListening(true);
      // NOTE: onstart alone is not audio signal — onaudiostart/onresult set _gotSignal.
    };
    rec.onend = () => {
      this._starting = false;
      const wasListening = this.isListening;
      this.isListening = false;
      document.querySelector(".ns-mic")?.classList.remove("listening");

      // Live loop: restart after Chrome's natural pauses, unless awaiting
      // a reply. While TTS speaks we also restart (mic muted by awaitingReply
      // guard in _restart flush path) so barge-in can interrupt.
      // Backoff: an end with no audio signal in <1s counts as instant.
      // Repeated instants (tight abort/restart loops) back off
      // exponentially and pause after 6, instead of flooding the console.
      const lifetime = Date.now() - (this._startedAt || Date.now());
      const instant = !this._gotSignal && lifetime < 1000;
      // End-reason trace: distinguishes service refusal (error set, tiny
      // lifetime) from natural pause ends (long lifetime, has signal).
      console.log(`[VoiceAtEase] Recognizer end: lifetime=${lifetime}ms signal=${this._gotSignal} err=${this._lastError || "none"} instantStreak=${instantEndStreak + (instant ? 1 : 0)}`);
      if (instant) instantEndStreak += 1; else instantEndStreak = 0;
      // Chrome ends continuous recognizers at natural pauses, often AFTER
      // the last final result but WITHOUT another onresult. If we hold
      // buffered text, the silence timer alone never fires (new instance
      // re-arms on soundstart), so the utterance would sit unsent forever
      // across restarts. Flush pending text now.
      if (liveMode && !awaitingReply && (this._buffer.trim() || this._interim.trim())) {
        clearTimeout(silenceTimer);
        // Small grace so a trailing final arriving just before onend lands.
        setTimeout(() => this._flushUtterance(), 150);
        return;
      }
      if (liveMode && !awaitingReply) {
        clearTimeout(liveTimer);
        if (instantEndStreak >= 6) {
          // Transient service refusals (common right after a language
          // switch or while KarpaVircham speaks) usually clear within seconds.
          // Pause, then auto-resume ONCE after 5s instead of forcing a
          // manual tap; only if it immediately pauses again do we stop
          // live mode and ask for a tap.
          this._pauseStreak = (this._pauseStreak || 0) + 1;
          instantEndStreak = 0;
          if (this._pauseStreak >= 2) {
            console.warn("[VoiceAtEase] Pausing live restart after repeated instant ends — tap the mic to retry");
            liveMode = false;
            LangBar.syncToggles?.();
            this.setStatus("Talk mode paused — recognizer kept stopping instantly (tap the mic to retry, or type instead)");
            this._pauseStreak = 0;
            return;
          }
          console.warn("[VoiceAtEase] Pausing live restart briefly (6 instant ends) — auto-resuming in 5s");
          this.setStatus("Talk mode pausing briefly — resuming in a moment…");
          clearTimeout(liveTimer);
          liveTimer = setTimeout(() => { if (liveMode) this._restart(); }, 5000);
          return;
        }
        const delay = instant ? Math.min(4000, 250 * 2 ** instantEndStreak) : 250;
        liveTimer = setTimeout(() => this._restart(), delay);
        return;
      }
      if (liveMode && awaitingReply && window.speechSynthesis?.speaking) {
        // Keep the recognizer alive during TTS for barge-in.
        clearTimeout(liveTimer);
        liveTimer = setTimeout(() => {
          // force past awaitingReply: barge-in listening only
          const keep = awaitingReply;
          awaitingReply = false;
          SpeechEngine._restart();
          awaitingReply = keep;
        }, 250);
        return;
      }
      if (liveMode && awaitingReply) {
        return; // reply handler resumes listening after TTS
      }
      if (!liveMode && wasListening && !this._gotSignal && Date.now() - (this._startedAt || 0) < 1500) {
        // One-shot instant-stop diagnostics (kept from earlier debugging).
        console.warn("[VoiceAtEase] Recognizer ended instantly with no audio — likely service rejection");
        this.setStatus("Mic started then stopped instantly (speech service refused — last error: " + (this._lastError || "none reported") + "). Testing whether raw mic capture works...");
        this._testMicCapture().then(({ level, errorName, message }) => {
          if (level === null) {
            const hint = errorName === "NotAllowedError"
              ? "Chrome is allowed but macOS still blocks the device: System Settings \u2192 Privacy & Security \u2192 Microphone \u2192 Google Chrome ON (also enable Speech Recognition \u2192 Chrome ON), then fully quit/reopen Chrome."
              : errorName === "NotFoundError" || errorName === "OverconstrainedError"
                ? "No usable microphone found \u2014 check the input device in System Settings \u2192 Sound \u2192 Input and chrome://settings/content/microphone."
                : errorName === "NotReadableError"
                  ? "Microphone is busy/unavailable (another app may be using it) \u2014 close other voice apps, wait a moment, retry."
                  : "Check the console for the exact error, then retry on https://localhost (HTTP origins often get service-not-allowed).";
            this.setStatus(`Speech service refused and mic capture failed (${errorName}${message ? ": " + message : ""}). ${hint}`);
          } else if (level > 0.02) {
            this.setStatus(`Mic capture works (level ${level.toFixed(2)}) but Chrome's speech service refused. On macOS enable System Settings \u2192 Privacy & Security \u2192 Speech Recognition \u2192 Chrome ON, and prefer an https:// origin. Last error: ${this._lastError || "none reported"}.`);
          } else {
            this.setStatus(`Mic capture is silent (level ${level.toFixed(2)}) \u2014 no audio reaching the page. Check the selected input device / macOS Privacy \u2192 Microphone \u2192 Chrome ON. Last error: ${this._lastError || "none reported"}.`);
          }
        });
        return;
      }
      if (!liveMode) {
        this.setStatus("Tap the mic to talk \u2014 KarpaVircham answers in your language");
      }
    };
    return rec;
  },

  /**
   * Raw mic capture test (~0.7s, one retry after a short pause — the mic
   * can be briefly busy right after a recognizer session ends).
   * Returns { level, errorName, message }.
   */
  async _testMicCapture() {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
      return { level: null, errorName: "Unsupported", message: "getUserMedia/AudioContext unavailable" };
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let stream = null;
      let ctx = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        let peak = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < 700) {
          analyser.getByteTimeDomainData(data);
          for (let i = 0; i < data.length; i++) {
            const v = Math.abs(data[i] - 128) / 128;
            if (v > peak) peak = v;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        console.log(`[VoiceAtEase] Mic capture test peak level: ${peak.toFixed(3)}`);
        return { level: peak, errorName: "", message: "" };
      } catch (err) {
        lastErr = err;
        console.error(`[VoiceAtEase] Mic capture test attempt ${attempt + 1} failed:`, err);
      } finally {
        stream?.getTracks().forEach((t) => t.stop());
        ctx?.close().catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return {
      level: null,
      errorName: lastErr?.name || "UnknownError",
      message: lastErr?.message || "",
    };
  },

  /** Explain how to unblock the mic (Chrome shows a crossed-out mic icon). */
  _showBlockedHelp() {
    const origin = window.location.origin;
    this.setStatus(
      `Microphone is blocked for this site — allow it via the mic icon in the address bar, reload, then tap the mic again. Typing works meanwhile.`
    );
    const btn = document.querySelector(".ns-mic");
    if (btn) {
      btn.title = `Microphone blocked for ${origin} — allow it via the mic icon in the address bar, then reload and tap again`;
      btn.classList.add("blocked");
    }
  },

  /** Reset the blocked styling + status line (permission granted). */
  _hideBlockedHelp() {
    document.querySelector(".ns-mic")?.classList.remove("blocked");
    this.setStatus("Tap the mic to talk — KarpaVircham answers in your language");
  },

  /** Current mic permission state without prompting ("granted"|"prompt"|"denied"|"unknown"). */
  async _permissionState() {
    try {
      const status = await navigator.permissions?.query({ name: "microphone" });
      return status?.state || "unknown";
    } catch {
      return "unknown";
    }
  },

  /** On load: flag a blocked mic immediately so it doesn't fail silently on tap. */
  async checkOnLoad() {
    if (!this.supported) return;
    const state = await this._permissionState();
    console.log(`[VoiceAtEase] Mic permission: ${state} (origin ${window.location.origin})`);
    if (state === "denied") this._showBlockedHelp();
    else this._hideBlockedHelp();
    // Live-update if the user allows/denies via the address-bar icon.
    try {
      const status = await navigator.permissions?.query({ name: "microphone" });
      status?.addEventListener?.("change", async () => {
        const next = await this._permissionState();
        if (next === "denied") this._showBlockedHelp();
        else this._hideBlockedHelp();
      });
    } catch {}
  },

  /** Ask for mic permission explicitly; returns "granted" | "denied" | "prompt" | "unknown". */
  async _ensureMicPermission() {
    if (!navigator.mediaDevices?.getUserMedia) return "unknown";
    try {
      const status = await navigator.permissions?.query({ name: "microphone" }).catch(() => null);
      if (status?.state === "granted") return "granted";
      if (status?.state === "denied") return "denied";
      // "prompt" or unknown: show Chrome's permission prompt from this click.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      return "granted";
    } catch (err) {
      console.error("[VoiceAtEase] Mic permission error:", err);
      return err?.name === "NotAllowedError" ? "denied" : "unknown";
    }
  },

  /** Reflect support in the mic button (called after the button is injected). */
  refreshButton() {
    const btn = document.querySelector(".ns-mic");
    if (!btn) return;
    if (!this.supported) {
      btn.disabled = true;
      btn.title = window.isSecureContext === false
        ? "Voice needs a secure page (https:// or localhost)"
        : "Speech recognition is not available in this browser — use Chrome or Edge";
    }
  },

  init() {
    if (!this.supported) {
      this.setStatus(window.isSecureContext === false
        ? "Voice needs a secure page (https:// or localhost) — type instead"
        : "This browser has no speech recognition — use Chrome or Edge, or type instead");
      this.refreshButton();
      return;
    }
    this.recognition = this._create();
    console.log("[VoiceAtEase] Speech engine ready");
  },

  setListening(on) {
    this.isListening = on;
    LangBar.syncToggles?.();
    const btn = document.querySelector(".ns-mic");
    if (btn) {
      btn.classList.toggle("listening", on);
      btn.setAttribute("aria-pressed", String(on));
      btn.title = on ? "Talk mode on — tap to stop" : "Talk mode — tap to talk hands-free";
    }
    if (on) this.setStatus("Listening… speak now");
    else if (!this._starting) this.setStatus("Tap the mic to talk — KarpaVircham answers in your language · build " + BUILD_STAMP);
  },

  /** Arm the 3s-silence countdown (reset on every speech activity). */
  _armSilenceTimer() {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => this._flushUtterance(), SILENCE_MS + 300);
  },

  /** Silence reached: send the buffered utterance, classify language, await reply. */
  _flushUtterance() {
    const text = `${this._buffer} ${this._interim}`.trim();
    console.log(`[VoiceAtEase] Flush called: "${text.slice(0, 60)}" conf=${this._lastConfidence}`);
    if (!text) return;
    // Barge-in: user finished speaking over KarpaVircham -> stop her audio now.
    if (window.speechSynthesis?.speaking) window.speechSynthesis.cancel();
    if (document.querySelector('.ns-inputbar[data-turn-active="true"]')) {
      // A turn is already running: keep buffering briefly, but cap the
      // deferral — a stuck turn-active flag must never swallow speech.
      this._turnDeferrals = (this._turnDeferrals || 0) + 1;
      console.log(`[VoiceAtEase] Flush deferred (turn active) #${this._turnDeferrals}`);
      if (this._turnDeferrals >= 5) {
        this._turnDeferrals = 0;
        console.warn("[VoiceAtEase] Turn still active after 5 deferrals — sending anyway (steering)");
      } else {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => this._flushUtterance(), 1200);
        this.setStatus("KarpaVircham is answering... keep speaking, I'll send when it's done");
        return;
      }
    } else {
      this._turnDeferrals = 0;
    }
    this._buffer = "";
    this._interim = "";
    lastHeardText = text;
    const heardProbe = probeLang; // non-null when this tap was a probe
    // Language the recognizer was actually listening in for this utterance
    // (code form, e.g. "en" / "ta"), for switch-over mismatch detection.
    const heardCode = lastRecLang ? Object.keys(LANG_TAGS).find((k) => LANG_TAGS[k] === lastRecLang && k !== "auto") || "en" : "en";
    awaitingReply = Boolean(liveMode);
    try { this.recognition?.stop(); } catch {}
    this.setStatus("Sending...");

    // Await detection BEFORE sending so reply routing + next recognizer
    // already use the detected language (probe consumed here).
    (async () => {
      if (currentLang === "auto") {
        lastAutoTranscript = text;
        const heardLang = lastRecLang;
        const code = await detectLanguageText(text).catch(() => "en");
        // Garbled-probe hold: a probe tap heard in the WRONG language (e.g.
        // Tamil garbled by en-US during a ta probe) usually detects as the
        // hearing language, not the probed one. Don't send gibberish to
        // KarpaVircham — keep listening in the probed language and ask to repeat.
        // A probe that detects a THIRD language confidently (neither the
        // hearing language nor the probed one — e.g. Spanish garbled by an
        // en-US Tamil-probe tap detecting "es") must be trusted: hold this
        // utterance, adopt the DETECTED language, announce + prompt in it.
        // Previously probeMiss re-armed the probe language (Tamil) and
        // discarded a correct Spanish detection, then sticky ta-IN churned.
        const heardTrustedSwitch = heardProbe && code !== heardProbe && code !== heardCode && code !== "en";
        const probeMiss = heardProbe && code !== heardProbe && !heardTrustedSwitch;
        // Switch-over hold: user changed language mid-conversation. The
        // recognizer was still in the OLD language, so this utterance was
        // garbled ("Tell me what I'd put them on the morning" for Tamil).
        // Don't send gibberish: switching is handled by the streak/probe
        // state below in _create; hold this utterance and have KarpaVircham ask
        // for a repeat in the NEW language. Two cases:
        //  (a) detector identified a different language than heard;
        //  (b) detector said "en" but the text sounds like garbled foreign
        //      speech heard by en-US (suspiciousForeignText) — then rotate
        //      to the next probe language without sending.
        // Only hold on mismatch when the transcript is actually garbled/low-confidence;
        // if Chatterbox cleanly recognized the new language, send it right away and switch for the next turn.
        const heardMismatch = !heardProbe && code !== heardCode && (lowConfSuspicious || suspiciousForeignText(text));
        // A known-bad recognizer confidence (<0.55) plus >=4 words means
        // the transcript itself is unreliable: hold and re-ask in the
        // rotated probe language instead of sending probable gibberish.
        // Clean English speech scores well above this in Chrome.
        const lowConfSuspicious = this._lastConfidence >= 0 && this._lastConfidence < 0.55;
        // Tamil script in an en-US transcript is decisive evidence of a
        // Tamil switch even if the detector fell back to "en".
        const tamilScriptInEn = heardCode === "en" && /[\u0B80-\u0BFF]/.test(text);
        const garbledEnHold = !heardProbe && heardCode === "en" && code === "en"
          && (tamilScriptInEn || suspiciousForeignText(text) || (lowConfSuspicious && text.trim().split(/\s+/).length >= 4));
        // English words in Tamil script, heard by ta-IN: user switched back
        // to English but recognizer is still Tamil. Detector says "ta"
        // (script), which would normally SEND it and KarpaVircham answers the
        // transliteration. Hold it, probe English, ask to repeat in English.
        const tamilScriptEnHold = !heardProbe && heardCode === "ta" && code === "ta" && tamilScriptEnglishText(text);
        if (probeMiss || heardMismatch || garbledEnHold || tamilScriptEnHold) {
          const target = tamilScriptEnHold ? "en" : heardTrustedSwitch ? code : probeMiss ? heardProbe : heardMismatch ? code : null;
          // Adopt detected language so next recognizer + prompt use it.
          if (target && target !== "en") {
            autoDetectedLang = target;
            if (target === "ta") { taStreak += 1; enStreak = 0; }
            else { enStreak = 0; if (target !== "ta") taStreak = 0; }
            sameLangStreak = 1; sameLangCode = target;
            lastNonEnLang = target; lastNonEnAt = Date.now();
          }
          if (tamilScriptEnHold) {
            probeLang = "en";
            enStreak = Math.max(enStreak, 2); // ensures en probe fires in _create
            sameLangStreak = 0; sameLangCode = null;
          }
          if (garbledEnHold) {
            // Unknown foreign switch: arm next rotation probe (ta first,
            // then es, fr, de, ja, zh) so the repeat is heard correctly.
            // Tamil script overrides rotation: probe Tamil directly.
            probeLang = tamilScriptInEn ? "ta" : this.nextProbeAfter(heardCode);
            if (tamilScriptInEn) { autoDetectedLang = "ta"; lastNonEnLang = "ta"; lastNonEnAt = Date.now(); }
            enStreak = Math.max(enStreak, 2); // ensures probe fires in _create
          }
          const holdTarget = target || probeLang;
          this._heldText = text;
          this._heldAt = Date.now();
          console.log(`[VoiceAtEase] ${probeMiss ? "Probe hold" : heardTrustedSwitch ? "Trusted-switch hold" : tamilScriptEnHold ? "Tamil-script-English hold" : garbledEnHold ? "Garbled-English hold" : "Switch-over hold"}: heard=${heardLang} detected=${code} target=${holdTarget || "-"} (not sending) "${text.slice(0, 60)}"`);
          const label = holdTarget ? (LANG_NAMES[holdTarget] || holdTarget) : "another language";
          this.setStatus(`Switched to ${label} — please repeat`);
          toast(`Switched to ${label} — please repeat`);
          this.renderAutoState();
          const inp = document.querySelector("#ns-input");
          if (inp) inp.value = "";
          // Instant non-latent switch: re-open the mic immediately in the detected language
          // without waiting several seconds for a spoken TTS prompt.
          setTimeout(() => {
            awaitingReply = false;
            if (!this._active) this._restart();
          }, 80);
          return;
        }
        if (liveMode) watchForReply();
        if (code && code !== "auto") {
          if (code === "en") { sameLangStreak = 0; sameLangCode = null; }
          else { sameLangStreak = (sameLangCode === code) ? sameLangStreak + 1 : 1; sameLangCode = code; }
          autoDetectedLang = code;
          if (code === "en") {
            enStreak += 1;
            const beforeTa = taStreak;
            taStreak = Math.max(0, taStreak - 1);
            // Any English detection breaks the non-EN streak: re-arm the
            // escape probe for the next stuck run (any language).
            if (beforeTa > 0 || sameLangCode) escapeProbeUsed = false;
            escapeProbeUsed = false;
            // NOTE: never store "en" in lastNonEnLang (probe target).
          } else if (code === "ta") {
            taStreak += 1;
            enStreak = 0;
            lastNonEnLang = code; lastNonEnAt = Date.now();
          } else {
            enStreak = 0;
            taStreak = 0;
            escapeProbeUsed = false;
            lastNonEnLang = code; lastNonEnAt = Date.now();
          }
          // Probe consumed either way; rotation/streaks decide the next one.
          probeLang = null;
          // A real detected utterance resets instant-end backoff.
          instantEndStreak = 0;
          // Fresh streak counters below decide next probe; escape is armed
          // again only after a new run of >=2 Tamil detections. A detected
          // "en" (incl. from an escape probe) clears taStreak, which is
          // itself the reset; any other code resets taStreak to 0 too.
          // Single active pill: Auto stays lit in Auto mode (detected lang
          // shown only via the Auto-state readout), never two pills at once.
          document.querySelectorAll(".lang-pill[data-lang]").forEach((p) => {
            p.classList.toggle("active", p.dataset.lang === "auto");
          });
          this.setStatus(`Heard ( ${heardLang} ): "${text}" -> Detected: ${LANG_NAMES[code] || code} \u2014 sending`);
          const armedNext = enStreak >= 2 ? (lastNonEnLang && lastNonEnLang !== "en" ? lastNonEnLang : PROBE_QUEUE[probeIdx % PROBE_QUEUE.length]) : "-";
          console.log(`[VoiceAtEase] Auto-switch -> ${code} (${LANG_TAGS[code] || code}) conf=${this._lastConfidence} enStreak=${enStreak} taStreak=${taStreak} probeArmedNext=${armedNext} (consumed on next _create)`);
          this.renderAutoState();
        }
      }
      if (liveMode && currentLang !== "auto") watchForReply();
      // Duplicate-repeat guard: the user's clean repeat after a hold is
      // often flushed again right after a fresh restart (echo/double
      // final). If we JUST sent an utterance <3s ago with the same
      // normalized Latin text, skip the duplicate send.
      const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
      const now = Date.now();
      if (this._lastSentText && norm(this._lastSentText) === norm(text) && now - (this._lastSentAt || 0) < 4000) {
        console.log("[VoiceAtEase] Duplicate repeat skipped:", text.slice(0, 50));
        awaitingReply = false;
        if (liveMode) this._restart();
        return;
      }
      this._lastSentText = text;
      this._lastSentAt = now;
      this.handleTranscript(text);
    })();
  },

  /** (Re)start the recognizer inside the live loop, with retry backoff. */
  _restart(attempt = 0) {
    if (!liveMode || awaitingReply || this._starting) return;
    try {
      this.recognition = this._create();
      this._starting = true;
      this._gotSignal = false;
      this._startedAt = Date.now();
      this.recognition.start();
      this.setListening(true);
    } catch (err) {
      this._starting = false;
      console.warn("[VoiceAtEase] Restart failed, retrying:", err);
      clearTimeout(liveTimer);
      if (liveMode) liveTimer = setTimeout(() => this._restart(attempt + 1), Math.min(2500, 300 * (attempt + 1)));
    }
  },

  /** Stop everything: live loop off, timers cleared, TTS silenced. */
  _stopLive() {
    liveMode = false;
    awaitingReply = false;
    clearTimeout(liveTimer);
    clearTimeout(silenceTimer);
    try { this.recognition?.abort?.(); } catch {}
    try { this.recognition?.stop(); } catch {}
    if (window.speechSynthesis?.speaking) window.speechSynthesis.cancel();
    this.setListening(false);
  },

  async toggle() {
    if (!this.supported) { this.init(); return; }
    // Tap while live (listening or speaking) stops the conversation.
    if (liveMode || this.isListening || this._starting) {
      this._stopLive();
      this.setStatus("Talk mode off \u2014 tap the mic to talk again, or type");
      return;
    }
    const perm = await this._ensureMicPermission();
    if (perm === "denied") {
      this._showBlockedHelp();
      return;
    }
    document.querySelector(".ns-mic")?.classList.remove("blocked");
    unlockSpeech();
    liveMode = true;
    awaitingReply = false;
    this._buffer = "";
    this._interim = "";
    this._lastError = "";
    this.setStatus("Talk mode on \u2014 speak naturally, pause 3s to send. Tap mic to stop.");
    try {
      this.recognition = this._create();
      this._starting = true;
      this._gotSignal = false;
      this._startedAt = Date.now();
      this.recognition.start();
      this.setListening(true);
    } catch (err) {
      this._starting = false;
      liveMode = false;
      console.error("[VoiceAtEase] start failed:", err);
      this.setStatus("Couldn't start the mic \u2014 tap again, or type instead");
      this.setListening(false);
    }
  },

  /** Put the transcript into the runtime's chat input and send it. */
  handleTranscript(text) {
    const input = document.querySelector("#ns-input");
    if (!input) return;
    input.value = text;
    const sendBtn = document.querySelector("#ns-send");
    if (sendBtn) sendBtn.click();
  },
};

/* =====================================================================
 * Runtime boot
 * ===================================================================== */
class AssistantMount {
  /** Boot the runtime and wire the chat-app shell around it. */
  static async start() {
    const statusEl = document.getElementById("assistant-status");
    if (!statusEl) {
      console.error("[VoiceAtEase] Could not find #assistant-status element");
      return;
    }

    statusEl.textContent = "Connecting KarpaVircham…";
    console.log("[VoiceAtEase] Starting runtime boot…");

    try {
      const siteBase = new URL("./", import.meta.url).href;

      // Step 1: load the built network definition
      try {
        const resp = await fetch("./voiceatease_agent.network.json");
        if (!resp.ok) throw new Error(`Network file not found (HTTP ${resp.status})`);
        const networkDef = await resp.json();
        console.log("[VoiceAtEase] Network loaded:", networkDef.metadata?.description);
      } catch (fetchErr) {
        console.error("[VoiceAtEase] Network load failed:", fetchErr.message);
        statusEl.innerHTML = `<span style="color:#dc2626;">⚠ Assistant could not load.</span> ${fetchErr.message}`;
        return;
      }

      // Step 2: import + boot the runtime
      let bootModule;
      try {
        bootModule = await import("./runtime/index.js");
      } catch (importErr) {
        console.error("[VoiceAtEase] Runtime import failed:", importErr.message);
        statusEl.innerHTML = `<span style="color:#dc2626;">⚠ Runtime not found.</span> ${importErr.message}`;
        return;
      }

      const { boot } = bootModule;
      if (!boot) {
        statusEl.innerHTML = `<span style="color:#dc2626;">⚠ Boot function missing.</span>`;
        return;
      }

      const booted = await boot("#agent-app", { originUrl: siteBase });
      this._engine = booted?.engine || null;
      console.log("[VoiceAtEase] Runtime booted!");

      // NOTE: site actions load automatically from agent-manifest.json
      // ("actions.module") during boot() — do NOT register them again.

      // Step 3: report success and hide the status line
      statusEl.textContent = "";
      statusEl.hidden = true;
      console.log("[VoiceAtEase] Assistant fully ready.");

      // Step 4: the greeting lives in the hero title; keep the runtime's
      // first bubble empty so its layout logic stays happy.
      const firstMsg = document.querySelector("#ns-msgs .ns-msg.bot");
      if (firstMsg) { firstMsg.textContent = ""; firstMsg.style.display = "none"; }
      const heroTitle = document.querySelector(".hero-title");
      if (heroTitle) {
        const acctName = Auth.isSignedIn() ? (Auth.loadAccount()?.name || "").split(/\s+/)[0] : "";
        heroTitle.textContent = acctName ? `Good to see you, ${acctName}. What\u2019s next?` : GREETING;
      }

      // Sidebar user row: guest, or the saved Gmail account (persists
      // across sessions via localStorage — see auth.js).
      this.renderAccountRow();

      // Sidebar user row: Claude-style account popover. Clicking the avatar
      // row opens the menu (Knowledge / API settings / Appearance / Sign out);
      // the GIS "Sign in with Google" button (rendered by renderAccountRow)
      // handles sign-in — see auth.js.
      const userRow = document.querySelector(".user-row");
      const userMenu = document.getElementById("user-menu");
      if (userRow && userMenu) {
        const closeUserMenu = () => {
          userMenu.hidden = true;
          userRow.setAttribute("aria-expanded", "false");
        };
        userRow.addEventListener("click", () => {
          const willOpen = userMenu.hidden;
          userMenu.hidden = !willOpen;
          userRow.setAttribute("aria-expanded", String(willOpen));
          // The GIS sign-in button lives inside this (previously hidden)
          // popover — render it now that it has a real size, not at boot.
          if (willOpen) this.renderAccountRow();
        });
        userRow.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); userRow.click(); }
        });
        document.addEventListener("click", (e) => {
          if (!userMenu.hidden && !e.target.closest(".user-wrap")) closeUserMenu();
        });
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && !userMenu.hidden) { closeUserMenu(); userRow.focus(); }
        });
        userMenu.addEventListener("click", (e) => {
          if (e.target.closest("[role='menuitem']")) closeUserMenu();
        });
      }
      const signOutBtn = document.getElementById("user-menu-signout");
      if (signOutBtn) {
        signOutBtn.addEventListener("click", async () => {
          if (confirm(`Sign out of ${Auth.loadAccount()?.email || "Gmail"}?`)) {
            await Auth.signOut();
            clearDriveSessionState();
            Attachments.pending.clear();
            if (Attachments.tray) Attachments.tray.replaceChildren();
            document.getElementById("new-chat")?.click();
            History.render();
            this.renderAccountRow();
            toast("Signed out — continuing as Guest");
          }
        });
      }

      // Step 5: wire the shell (history)
      History.render();

      // Step 6: inject Gemini-style buttons into the runtime's input bar:
      //   "+" (left, opens AI model settings) and mic (right of send, voice input).
      this.injectInputButtons();

      // Speech + language bar: pre-create the recognizer so support is
      // reflected in the mic button before the first tap, and flag a
      // blocked mic right away instead of failing silently on tap.
      LangBar.init();
      SpeechEngine.init();
      SpeechEngine.refreshButton();
      SpeechEngine.checkOnLoad();

      // Step 7: wire the suggestion cards — click fills the input and sends.
      this.wireSuggestions();

      // Step 7b: legacy deep-link — AI model settings now live on the
      // Settings page (settings.html mounts the runtime settings slot), so
      // old ?settings=1 links/bookmarks land there instead of opening a
      // drawer inside the chat.
      // Settings popup overlay (loads settings.html?embed=1 directly over chat).
      const openSettingsModal = (hash = "ai-model") => {
        let overlay = document.getElementById("settings-modal-overlay");
        if (!overlay) {
          overlay = document.createElement("div");
          overlay.id = "settings-modal-overlay";
          overlay.className = "settings-overlay";
          overlay.innerHTML = `<div class="settings-popup" role="dialog" aria-modal="true" aria-label="Settings"><button type="button" class="settings-popup-close" aria-label="Close settings">&times;</button><iframe title="Settings"></iframe></div>`;
          document.body.appendChild(overlay);
          const close = () => {
            overlay.hidden = true;
            // Sync any theme or language changes made inside the modal.
            const p = ThemePrefs.load();
            if (p?.theme) document.documentElement.dataset.theme = p.theme;
          };
          overlay.querySelector(".settings-popup-close")?.addEventListener("click", close);
          overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
          document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && !overlay.hidden) close();
          });
        }
        const iframe = overlay.querySelector("iframe");
        const targetSrc = `settings.html?embed=1#${hash}`;
        if (iframe && !iframe.src.endsWith(targetSrc)) iframe.src = targetSrc;
        overlay.hidden = false;
      };
      window.addEventListener("message", (e) => {
        if (e.origin === location.origin && e.data?.type === "ease-theme-change" && e.data.theme) {
          document.documentElement.dataset.theme = e.data.theme;
        }
      });
      document.getElementById("open-settings-btn")?.addEventListener("click", () => openSettingsModal("ai-model"));
      document.getElementById("hero-settings-link")?.addEventListener("click", (e) => {
        e.preventDefault();
        openSettingsModal("ai-model");
      });
      document.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === ",") {
          e.preventDefault();
          openSettingsModal("ai-model");
        }
      });

      const params = new URLSearchParams(location.search);
      if (params.has("settings")) {
        openSettingsModal("ai-model");
      }

      // Sidebar "New chat" — reset active chat and restore empty state without deleting saved history.
      const newChatBtn = document.getElementById("new-chat");
      if (newChatBtn) {
        newChatBtn.addEventListener("click", () => {
          History.activeId = null;
          History.render();
          const runtimeNewChat = document.getElementById("ns-newchat");
          if (runtimeNewChat) runtimeNewChat.click();
          const firstMsg = document.querySelector("#ns-msgs .ns-msg.bot");
          if (firstMsg) { firstMsg.textContent = ""; firstMsg.style.display = "none"; }
          document.getElementById("agent-app")?.classList.remove("in-conversation");
          document.getElementById("voice-bar")?.classList.remove("in-conversation");
          const hero = document.querySelector(".hero");
          if (hero) hero.hidden = false;
          const sug = document.getElementById("suggestions");
          if (sug) sug.hidden = false;
          const voiceBar = document.querySelector(".voice-bar");
          if (voiceBar) voiceBar.hidden = false;
        });
      }

      // The runtime's own ⚙ Developer toggle reveals the (hidden) agents/dev rail.
      const devToggle = document.getElementById("ns-devtoggle");
      const agentsSlot = document.querySelector('[data-ns-slot="agents"]');
      if (devToggle && agentsSlot) {
        devToggle.addEventListener("click", () => {
          agentsSlot.hidden = !agentsSlot.hidden;
        });
      }

      // Step 8: record the conversation title + toggle empty state on first message
      this.watchFirstMessage();

      // Sidebar drawer toggle (mobile)
      const sidebarToggle = document.getElementById("sidebar-toggle");
      const sidebar = document.querySelector(".sidebar");
      if (sidebarToggle && sidebar) {
        sidebarToggle.addEventListener("click", () => sidebar.classList.toggle("open"));
      }

      // Drive folder mapping — the dropdown item and the sidebar Connections
      // section drive the same MCP connection flow (connectDriveFlow).
      const driveItem = document.getElementById("drive-item");
      if (driveItem) driveItem.addEventListener("click", () => connectDriveFlow());
      const connConnect = document.getElementById("conn-drive-connect");
      if (connConnect) {
        connConnect.addEventListener("click", () => {
          // Signed in but no folder chosen yet: the button's job is picking
          // KarpaVircham's one allowed folder, not re-signing-in.
          if (Auth.isSignedIn() && hasGoogleConfig() && !getDriveScope()) Drive.open();
          else connectDriveFlow();
        });
      }
      const connManage = document.getElementById("conn-drive-manage");
      if (connManage) connManage.addEventListener("click", () => Drive.open());
      const connIndex = document.getElementById("conn-drive-index");
      if (connIndex) connIndex.addEventListener("click", () => runBackgroundIndex());
      const connPendingIndex = document.getElementById("conn-drive-pending-index");
      if (connPendingIndex) connPendingIndex.addEventListener("click", () => runBackgroundIndex());
      const connPendingLater = document.getElementById("conn-drive-pending-later");
      if (connPendingLater) {
        connPendingLater.addEventListener("click", () => {
          snoozePending(lastPendingItems);
          const box = document.getElementById("conn-drive-pending");
          if (box) box.hidden = true;
        });
      }

      return booted;
    } catch (error) {
      statusEl.innerHTML = `
        <span style="color:#dc2626;">The assistant could not load.</span><br>
        <small>Debug: ${error.message}</small>`;
      console.error("[VoiceAtEase] Startup failed", error);
    }
  }

  /**
   * Inject Gemini-style buttons into the runtime's input bar:
   *   "+" on the left (opens AI model settings), mic to the right of send.
   * The runtime owns the input bar DOM, so we add our own nodes after boot.
   */
  static injectInputButtons() {
    const inputBar = document.querySelector(".ns-inputbar");
    const input = document.getElementById("ns-input");
    const sendBtn = document.getElementById("ns-send");
    if (!inputBar || !input) return;

    // "+" button — left of the text input; opens the settings drawer.
    if (!inputBar.querySelector(".ns-plus")) {
      const plus = document.createElement("button");
      plus.className = "ns-plus";
      plus.type = "button";
      plus.title = "AI model settings";
      plus.setAttribute("aria-label", "Open AI model settings");
      plus.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`;
      plus.addEventListener("click", () => Attach.input?.click());
      inputBar.insertBefore(plus, input);
      if (!Attach.input) Attach.init(inputBar);
    }

    // Mic button — right of send; toggles speech recognition.
    if (!inputBar.querySelector(".ns-mic")) {
      const mic = document.createElement("button");
      mic.className = "ns-mic";
      mic.type = "button";
      mic.title = "Tap to speak";
      mic.setAttribute("aria-label", "Speak to KarpaVircham");
      mic.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4"/></svg>`;
      mic.addEventListener("click", () => SpeechEngine.toggle());
      if (sendBtn) inputBar.insertBefore(mic, sendBtn.nextSibling);
      else inputBar.appendChild(mic);
    }
    // Reflect browser support now that the button exists.
    SpeechEngine.refreshButton();
  }

  /** Render the sidebar user row from the saved Gmail session (auth.js). */
  static renderAccountRow() {
    const prefs = ThemePrefs.load();
    const account = Auth.loadAccount();
    const signedIn = Auth.isSignedIn();
    const userName = document.querySelector(".user-name");
    const userAvatar = document.querySelector(".user-avatar");
    const userSwap = document.querySelector(".user-swap");
    if (userName) {
      userName.textContent = signedIn
        ? (account?.name || prefs?.name || "Gmail user")
        : "Guest";
      userName.title = signedIn ? `${account?.email || ""} — open account menu` : "Open account menu";
    }
    if (userSwap) userSwap.title = "Account menu";
    const menuName = document.getElementById("user-menu-name");
    if (menuName) {
      menuName.textContent = signedIn ? (account?.name || prefs?.name || "Gmail user") : "Guest";
    }
    const menuSub = document.getElementById("user-menu-sub");
    if (menuSub) menuSub.textContent = signedIn ? (account?.email || "") : "Not signed in";
    const signInSlot = document.getElementById("sidebar-signin");
    const signOutBtn = document.getElementById("user-menu-signout");
    const userMenuEl = document.getElementById("user-menu");
    if (signInSlot) signInSlot.hidden = signedIn;
    if (signOutBtn) signOutBtn.hidden = !signedIn;
    // Drive menu item reflects connection/scope state.
    const driveLabel = document.getElementById("drive-item-label");
    if (driveLabel) {
      const scope = getDriveScope();
      driveLabel.textContent = signedIn && scope
        ? `Drive: ${scope.name}`
        : "Connect Google Drive";
    }
    // GIS renders an iframe: inside the hidden popover it would size to 0,
    // so only render once the menu is actually open (userRow click re-runs
    // this). At boot the menu is hidden and this is skipped.
    if (!signedIn && signInSlot && !userMenuEl?.hidden && !signInSlot.dataset.gisRendered) {
      if (Auth.CLIENT_ID_RE.test(Auth.getClientId())) {
        signInSlot.dataset.gisRendered = "1";
        Auth.renderSignInButton(signInSlot, {
          theme: "outline",
          size: "medium",
          width: 210,
          promptOneTap: false,
          onSuccess: () => {
            AssistantMount.renderAccountRow();
            toast("Signed in with Google");
          },
          onError: (e) => toast(e.message),
        }).catch((e) => {
          delete signInSlot.dataset.gisRendered;
          toast(e.message);
        });
      } else if (!signInSlot.querySelector(".signin-fallback")) {
        // No GOOGLE_CLIENT_ID yet: the slot must never look like sign-in is
        // missing. Show the entry anyway; clicking explains the one-time
        // setup instead of silently doing nothing.
        const fallback = document.createElement("button");
        fallback.type = "button";
        fallback.className = "user-menu-item signin-fallback";
        fallback.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></svg><span>Sign in with Google</span>`;
        fallback.addEventListener("click", () => connectDriveFlow());
        signInSlot.replaceChildren(fallback);
      }
    }
    this.updateConnectionsUI();
    if (userAvatar) {
      if (signedIn && account?.picture && /^https:\/\/(lh3\.)?googleusercontent\.com\/\S+$/.test(account.picture)) {
        const img = document.createElement("img");
        img.src = account.picture;
        img.alt = "";
        userAvatar.replaceChildren(img);
      } else {
        userAvatar.textContent = signedIn && (account?.name || prefs?.name)
          ? (account?.name || prefs?.name)[0].toUpperCase()
          : "G";
      }
    }
  }

  /**
   * Connections section (sidebar, below Chat & voice): the Google Drive MCP
   * connection has its own status, deliberately separate from the Guest
   * account menu — signing in (identity) and connecting Drive (MCP vault)
   * are two different grants. Called from renderAccountRow.
   */
  static updateConnectionsUI() {
    const statusEl = document.getElementById("conn-drive-status");
    const dotEl = document.getElementById("conn-drive-dot");
    const connectBtn = document.getElementById("conn-drive-connect");
    const manageBtn = document.getElementById("conn-drive-manage");
    const indexBtn = document.getElementById("conn-drive-index");
    const noteEl = document.getElementById("conn-drive-note");
    if (!statusEl) return;
    const seq = (this._connSeq = (this._connSeq || 0) + 1);
    const configured = hasGoogleConfig();
    const signedIn = Auth.isSignedIn();
    const scope = getDriveScope();
    manageBtn&&(manageBtn.hidden = !(signedIn && configured));
    indexBtn&&(indexBtn.hidden = !(signedIn && configured && scope));
    if (connectBtn) connectBtn.hidden = false;
    const localMode = (() => { try { return localStorage.getItem("ease-drive-local-mode") === "1"; } catch { return false; } })();
    if (!configured && localMode) {
      statusEl.textContent = "Browser vault";
      if (dotEl) dotEl.dataset.state = "warn";
      // Never hide the way out: Connect re-opens the enablement dialog so a
      // local deployment can still link the real Drive MCP connection.
      if (connectBtn) connectBtn.textContent = "Connect Google Drive";
      if (noteEl) noteEl.textContent = "Uploaded documents are indexed in this browser — connect to use your Drive";
    } else if (!configured) {
      statusEl.textContent = "Not connected";
      if (dotEl) dotEl.dataset.state = "off";
      if (connectBtn) connectBtn.textContent = "Connect Google Drive";
      if (noteEl) noteEl.textContent = "Search your Drive documents with KarpaVircham — sign-in happens in Google's secure popup";
    } else if (!signedIn) {
      statusEl.textContent = "Not connected";
      if (dotEl) dotEl.dataset.state = "off";
      if (connectBtn) connectBtn.textContent = "Sign in & connect";
      if (noteEl) noteEl.textContent = "MCP · Drive vault — Drive access is asked only when you connect";
    } else if (!scope) {
      // Signed in to Google but no folder chosen: MCP search stays blocked
      // until the user picks the one folder KarpaVircham may access.
      statusEl.textContent = "Connected · choose a folder";
      if (dotEl) dotEl.dataset.state = "warn";
      if (connectBtn) connectBtn.textContent = "Choose Drive folder";
      if (noteEl) noteEl.textContent = "KarpaVircham can only access the folder you select — its vector index lives in it";
    } else {
      statusEl.textContent = `Connected · ${scope.name}`;
      if (dotEl) dotEl.dataset.state = "on";
      if (connectBtn) connectBtn.hidden = true;
      if (noteEl) noteEl.textContent = "MCP · scoped to this folder · vector index inside it";
      // Enrich with the live indexed-document count (async; seq-guarded).
      vaultStatus().then((s) => {
        if (seq !== this._connSeq || !s.ok || !s.documents.length) return;
        statusEl.textContent = `Connected · ${s.documents.length} doc(s) indexed`;
      }).catch(() => {});
    }
    // Pending-index banner: background metadata check (throttled in
    // drive-vault.js), triggered on connect and on load while signed in.
    // Non-blocking by design — chat continues on the existing index.
    const pendingBox = document.getElementById("conn-drive-pending");
    if (pendingBox) {
      if (!(signedIn && configured && scope)) {
        pendingBox.hidden = true;
      } else if (!driveIndexRunning) {
        checkPendingDocuments().then((res) => {
          if (seq !== this._connSeq || driveIndexRunning) return;
          if (!res.ok) { pendingBox.hidden = true; return; }
          const fresh = unsnoozedPending(res.pending || []);
          lastPendingItems = fresh;
          if (fresh.length) {
            const t = document.getElementById("conn-drive-pending-text");
            if (t) t.textContent = `${fresh.length} document(s) in ${scope.name} not indexed yet`;
            pendingBox.hidden = false;
          } else {
            pendingBox.hidden = true;
          }
        }).catch(() => { if (seq === this._connSeq) pendingBox.hidden = true; });
      }
    }
  }

  /** Wire the suggestion cards: click fills the input and sends it. */
  static wireSuggestions() {
    const composerInput = document.getElementById("ns-input");
    if (composerInput) composerInput.placeholder = "Ask KarpaVircham anything… or tap \u{1F3A4} to talk";
    const cards = document.querySelectorAll(".suggestion");
    for (const card of cards) {
      card.addEventListener("click", () => {
        const msg = card.dataset.msg || card.textContent.trim();
        const input = document.getElementById("ns-input");
        if (!input) return;
        input.value = msg;
        const sendBtn = document.getElementById("ns-send");
        if (sendBtn) sendBtn.click();
      });
    }
  }

  /** Watch #ns-msgs: record/re-title conversation, keep messages synced, and speak typed replies when Voice replies is On. */
  static watchFirstMessage() {
    const msgs = document.getElementById("ns-msgs");
    if (!msgs) return;
    let syncTimer = null;
    let speakTimer = null;
    let lastUserCount = 0;
    let lastSpokenEl = null;
    const observer = new MutationObserver(() => {
      if (History._restoring) return;
      const userMsgs = msgs.querySelectorAll(".ns-msg.user");
      const botMsgs = msgs.querySelectorAll(".ns-msg.bot");
      if (userMsgs.length > lastUserCount) {
        lastUserCount = userMsgs.length;
        try { window.speechSynthesis?.cancel(); } catch {}
      }
      const visibleBotWarning = botMsgs.length > 1 || (botMsgs[0] && botMsgs[0].style.display !== "none" && botMsgs[0].textContent.trim().startsWith("⚠️"));
      if (userMsgs.length && !History.activeId) {
        History.record(deriveConversationTitle([{ role: "user", text: userMsgs[0].textContent.trim() }]));
      }
      if (userMsgs.length || visibleBotWarning) {
        document.getElementById("agent-app")?.classList.add("in-conversation");
        document.getElementById("voice-bar")?.classList.add("in-conversation");
        const hero = document.querySelector(".hero");
        if (hero) hero.hidden = true;
        const sug = document.getElementById("suggestions");
        if (sug) sug.hidden = true;
        clearTimeout(syncTimer);
        syncTimer = setTimeout(() => History.syncFromDom(), 250);
      }
      if (voiceRepliesOn && !liveMode && !awaitingReply && userMsgs.length) {
        const finalBots = [...botMsgs].filter((el) =>
          el !== msgs.firstElementChild &&
          el.dataset.welcome !== "true" &&
          el.style.display !== "none" &&
          !el.classList.contains("ns-turn-status") &&
          !el.classList.contains("ns-consent") &&
          !el.classList.contains("ns-linker"),
        );
        const latestBot = finalBots[finalBots.length - 1];
        const txt = latestBot?.textContent?.trim() || "";
        if (latestBot && latestBot !== lastSpokenEl && txt && txt !== "Stopped." && !txt.startsWith("⚠️") && !txt.startsWith("✅ Using ")) {
          clearTimeout(speakTimer);
          speakTimer = setTimeout(() => {
            if (!voiceRepliesOn || liveMode || awaitingReply || History._restoring) return;
            const settledText = latestBot.textContent?.trim() || "";
            if (!settledText || latestBot === lastSpokenEl) return;
            lastSpokenEl = latestBot;
            onReplyReady(settledText);
          }, 350);
        }
      }
    });
    observer.observe(msgs, { childList: true, subtree: true, characterData: true });
  }
}

/* =====================================================================
 * Attachments + Google Drive mapping
 * (Gmail session handling lives in auth.js — persisted across sessions)
 * ===================================================================== */
/** Saved Gmail access token if still valid, else a silent GIS renewal. */
function requestDriveToken() {
  return Auth.getValidToken();
}

/**
 * Connect the Google Drive MCP vault: sign in with Google (identity) and
 * consent to Drive scopes in one click, then open the folder mapper.
 * Drive access is only requested here — never at plain sign-in, and never
 * automatically (GIS popups require the user gesture this click provides).
 */
/**
 * Background indexing job for pending scope-folder documents. Runs without
 * blocking chat: progress lands in the Connections status line, the pending
 * banner stays visible (with progress text), and the updated index becomes
 * searchable atomically when the job saves it at the end.
 */
async function runBackgroundIndex() {
  if (driveIndexRunning) return;
  driveIndexRunning = true;
  const statusEl = document.getElementById("conn-drive-status");
  const pendingBox = document.getElementById("conn-drive-pending");
  const pendingText = document.getElementById("conn-drive-pending-text");
  const pendingIndexBtn = document.getElementById("conn-drive-pending-index");
  if (pendingIndexBtn) pendingIndexBtn.disabled = true;
  try {
    const result = await indexNewDocuments({
      interactive: true,
      onProgress: (p) => {
        if (p.total) {
          if (statusEl) statusEl.textContent = `Indexing ${p.done}/${p.total}…`;
          if (pendingText) pendingText.textContent = `Indexing ${p.done} of ${p.total} new document(s)…`;
          if (pendingBox) pendingBox.hidden = false;
        }
      },
    });
    if (pendingBox) pendingBox.hidden = true;
    if (result.ok) {
      const visionErr = (result.results || []).find((r) => r.visionError)?.visionError;
      toast(result.indexed
        ? `Indexed ${result.indexed} document(s)${visionErr ? ` · AI vision note: ${visionErr}` : " — now searchable"}${result.failed ? ` · ${result.failed} couldn't be read` : ""}${result.remaining ? ` · ${result.remaining} still pending` : ""}`
        : "Index is up to date");
    } else {
      toast(result.reason || "Indexing did not finish");
    }
  } catch (e) {
    toast(e?.message || "Indexing failed");
  } finally {
    driveIndexRunning = false;
    if (pendingIndexBtn) pendingIndexBtn.disabled = false;
    AssistantMount.renderAccountRow();
  }
}

let driveConnectRunning = false;
async function connectDriveFlow() {
  // One Connect attempt at a time: a double-click must never open rival
  // GIS popups (that crashes Google's transform page).
  if (driveConnectRunning) return;
  driveConnectRunning = true;
  try { await connectDriveFlowInner(); } finally { driveConnectRunning = false; }
}

async function connectDriveFlowInner() {
  if (!hasGoogleConfig()) {
    // Production deployments ship the app-owned OAuth client pre-configured,
    // so this branch is unreachable there. On an unconfigured local/demo
    // deployment, degrade to the browser vault — deployment setup lives in
    // Settings (admin), never in this end-user flow.
    try { localStorage.setItem("ease-drive-local-mode", "1"); } catch {}
    AssistantMount.renderAccountRow();
    toast("Continuing with the browser vault — upload documents with + and KarpaVircham indexes them here.");
    return;
  }
  try {
    if (!Auth.isSignedIn()) {
      await Auth.signIn({
        prompt: "select_account consent",
        scopes: unionScopes(SCOPES, `${DRIVE_FILE_SCOPE} ${DRIVE_READ_SCOPE}`),
      });
      Attachments.pending.clear();
      if (Attachments.tray) Attachments.tray.replaceChildren();
      History.activeId = null;
      History.render();
      AssistantMount.renderAccountRow();
      toast("Connected — KarpaVircham can now search and read your Drive through Google's MCP server");
    }
    // No folder picker needed for MCP: Google's server searches the whole
    // Drive. (Manage folders in Connections still maps folders for the
    // local vault index.)
  } catch (e) {
    toast(e?.message || "Google sign-in failed");
    AssistantMount.renderAccountRow();
  }
}

function toast(message) {
  const el = document.createElement("div");
  el.className = "ease-toast";
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

const Attach = {
  /** Files awaiting indexing, keyed by their chip element. */
  pending: new Map(),

  /** Add the tray + hidden file input; wire the composer's "+" to it. */
  init(inputBar) {
    const tray = document.createElement("div");
    tray.className = "attach-tray";
    inputBar.parentElement.insertBefore(tray, inputBar);
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    // Any document type user picks; unextractable types still upload to the
    // Drive vault and are indexed by filename (see drive-vault.js).
    input.accept = ".pdf,.txt,.md,.csv,.json,.html,.xml,.doc,.docx,.odt,.rtf,.xls,.xlsx,.ppt,.pptx,image/*";
    input.hidden = true;
    input.addEventListener("change", () => {
      for (const file of input.files) this.addChip(tray, file);
      input.value = "";
    });
    document.body.appendChild(input);
    this.input = input;
    this.tray = tray;
    // Drag-and-drop onto the composer, same flow as the "+" button.
    inputBar.addEventListener("dragover", (e) => { e.preventDefault(); });
    inputBar.addEventListener("drop", (e) => {
      e.preventDefault();
      for (const file of e.dataTransfer?.files || []) this.addChip(tray, file);
    });
  },

  addChip(tray, file) {
    const chip = document.createElement("span");
    chip.className = "attach-chip";
    const nameEl = document.createElement("span");
    nameEl.textContent = file.name;
    const status = document.createElement("span");
    status.className = "attach-status";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "attach-save";
    save.textContent = "☁ Save to Drive";
    save.title = "Upload this file to your Google Drive folder and append it to the Drive index";
    if (!hasGoogleConfig()) save.hidden = true;
    let cachedExtraction = null;
    const runLocalIndex = async () => {
      const mayExtractWithAi = Boolean(detectVisionFileKind(file) && resolveVisionProfile());
      status.textContent = mayExtractWithAi ? "Extracting via AI…" : "Indexing…";
      try {
        const result = await indexUploadedFile(file, { interactive: false, saveToDrive: false });
        cachedExtraction = { text: result.text || "", extractedViaAi: result.extractedViaAi, receipt: result.receipt || null };
        this.pending.delete(chip);
        status.className = "attach-status ok";
        const aiTag = result.extractedViaAi ? " · extracted via AI" : "";
        status.textContent = `💻 Local indexed · ${result.chunkCount} chunks${aiTag}`;
        toast(`${file.name} indexed locally${result.extractedViaAi ? " (extracted via AI)" : ""} — ask KarpaVircham about it`);
      } catch (err) {
        status.textContent = "";
        toast(err?.message || "Could not index that file");
      }
    };
    save.addEventListener("click", async () => {
      save.disabled = true;
      status.className = "attach-status";
      status.textContent = "Saving to Drive…";
      try {
        const result = await indexUploadedFile(file, { interactive: true, saveToDrive: true, preExtracted: cachedExtraction });
        this.pending.delete(chip);
        save.remove();
        status.className = "attach-status ok";
        const aiTag = result.extractedViaAi ? " · extracted via AI" : "";
        status.textContent = `☁ Drive indexed · ${result.chunkCount} chunks${aiTag}`;
        AssistantMount.renderAccountRow();
        toast(`${file.name} saved to Drive and appended to the Drive index${result.extractedViaAi ? " (extracted via AI)" : ""}`);
      } catch (err) {
        save.disabled = false;
        status.textContent = cachedExtraction ? `💻 Local indexed` : "";
        toast(err?.message || "Could not save to Google Drive");
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.addEventListener("click", () => { this.pending.delete(chip); chip.remove(); });
    chip.append(nameEl, status, save, remove);
    tray.appendChild(chip);
    // Extract & index locally immediately on attach; Save to Drive stays optional.
    runLocalIndex();
    this.pending.set(chip, file);
  },
};

const Drive = {
  FOLDERS: ["My Drive", "Voice Notes", "Order Documents", "Refund Papers"],

  /**
   * Folders directly inside `parentId` in My Drive ('root' for My Drive
   * itself). Browsing is parents-based, so this stays inside the user's
   * own My Drive tree — shared drives / elsewhere are never listed.
   */
  async fetchFolders(token, parentId = "root") {
    const parent = parentId === "root"
      ? "'root'"
      : `'${String(parentId).replace(/'/g, "\\'")}'`;
    const url = "https://www.googleapis.com/drive/v3/files?" +
      new URLSearchParams({
        q: `${parent} in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        pageSize: "50",
        fields: "files(id,name,modifiedTime)",
        orderBy: "name",
      });
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) {
      // Keep Google's reason/message: the UI maps it to a friendly,
      // actionable message instead of showing a bare status code.
      let reason = "", detail = "";
      try {
        const j = await r.json();
        reason = j?.error?.errors?.[0]?.reason || "";
        detail = j?.error?.message || "";
      } catch {}
      const err = new Error(`Drive API ${r.status}`);
      err.status = r.status;
      err.reason = reason;
      err.detail = detail;
      throw err;
    }
    const body = await r.json();
    return (body.files || []).map((f) => ({ id: f.id, name: f.name }));
  },

  async open() {
    // One picker at a time: a double-click must never stack two modals.
    document.querySelectorAll(".ease-modal").forEach((m) => m.remove());
    const modal = document.createElement("div");
    modal.className = "ease-modal";
    const card = document.createElement("div");
    card.className = "ease-modal-card";
    card.innerHTML = `<h3>Choose KarpaVircham's Drive folder</h3>
      <p>Pick one folder inside My Drive — KarpaVircham can access nothing else. Her search index is stored inside that folder.</p>`;
    const list = document.createElement("div");
    list.innerHTML = `<p style="color:var(--muted);font-size:.82rem;">Loading your folders…</p>`;
    card.appendChild(list);
    const actions = document.createElement("div");
    actions.className = "drive-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "drive-cancel";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => modal.remove());
    const map = document.createElement("button");
    map.type = "button";
    map.className = "drive-map";
    map.textContent = "Use this folder";
    map.disabled = true;
    actions.append(cancel, map);
    card.appendChild(actions);
    modal.appendChild(card);
    modal.addEventListener("click", (e) => { if (e.target === modal) modal.remove(); });
    document.body.appendChild(modal);

    const ROOT = { id: "root", name: "My Drive" };
    let stack = [ROOT];
    let lastFolders = [];
    let indexAction = null;
    const current = () => stack[stack.length - 1];

    const useFolder = (folder) => {
      if (!folder?.id || folder.id === "root") { toast("Open a folder inside My Drive first"); return; }
      const saved = setDriveScope(folder);
      AssistantMount.renderAccountRow();
      indexAction = async () => {
        modal.remove();
        toast(`Indexing "${saved.name}" into the vector index stored in that folder…`);
        try {
          const result = await indexMappedFolders({ interactive: true });
          toast(result.ok
            ? `Indexed ${result.documents} document(s) · ${result.chunks} chunks in "${saved.name}" — ask KarpaVircham about them`
            : (result.reason || "Indexing did not finish"));
          AssistantMount.renderAccountRow();
        } catch (e) {
          toast(e?.message || "Indexing failed");
        }
      };
      toast(`KarpaVircham's Drive folder: ${saved.name}`);
      renderRows(lastFolders);
    };
    map.addEventListener("click", () => { if (indexAction) indexAction(); else useFolder(current()); });

    function renderCrumbs() {
      const crumbs = document.createElement("div");
      crumbs.className = "drive-crumbs";
      stack.forEach((c, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "drive-crumb" + (i === stack.length - 1 ? " active" : "");
        b.textContent = c.name;
        b.disabled = i === stack.length - 1;
        b.addEventListener("click", () => { stack = stack.slice(0, i + 1); loadLevel(current()); });
        crumbs.appendChild(b);
        if (i < stack.length - 1) {
          const sep = document.createElement("span");
          sep.className = "drive-crumb-sep";
          sep.textContent = "›";
          crumbs.appendChild(sep);
        }
      });
      return crumbs;
    }

    function renderRows(folders, note) {
      list.replaceChildren();
      list.appendChild(renderCrumbs());
      if (note) {
        const p = document.createElement("p");
        p.style.cssText = "color:var(--muted);font-size:.78rem;margin-bottom:6px;";
        p.textContent = note;
        list.appendChild(p);
      }
      const scope = getDriveScope();
      if (!folders.length && !note) {
        const p = document.createElement("p");
        p.style.cssText = "color:var(--muted);font-size:.78rem;margin:6px 0;";
        p.textContent = current().id === "root"
          ? "No folders directly in My Drive yet — create one in Drive, or pick “VoiceAtEase Vault” if KarpaVircham created it."
          : "No subfolders here.";
        list.appendChild(p);
      }
      for (const f of folders) {
        const row = document.createElement("div");
        row.className = "drive-folder-row";
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "drive-folder-open";
        const nameSpan = document.createElement("span");
        nameSpan.textContent = f.name;
        const chev = document.createElement("span");
        chev.className = "drive-folder-chev";
        chev.textContent = "›";
        openBtn.append(nameSpan, chev);
        openBtn.title = "Open folder";
        openBtn.addEventListener("click", () => { stack.push({ id: f.id, name: f.name }); loadLevel(current()); });
        const useBtn = document.createElement("button");
        useBtn.type = "button";
        useBtn.className = "conn-btn drive-folder-use";
        const inUse = scope?.id === f.id;
        useBtn.textContent = inUse ? "In use" : "Use";
        useBtn.disabled = inUse;
        useBtn.addEventListener("click", () => useFolder(f));
        row.append(openBtn, useBtn);
        list.appendChild(row);
      }
      if (indexAction) {
        map.textContent = "Index files now";
        map.disabled = false;
      } else if (current().id === "root") {
        map.textContent = "Use this folder";
        map.disabled = true;
      } else {
        map.textContent = `Use “${current().name}”`;
        map.disabled = false;
      }
    }

    // Friendly, non-technical error text for the folder browser. The raw
    // status stays in the console; the user only sees what to do next.
    const friendlyListError = (e) => {
      console.warn("[VoiceAtEase] Drive folder listing failed:", e?.status, e?.reason, e?.detail || e?.message);
      const reason = String(e?.reason || "");
      const status = Number(e?.status) || (String(e?.message).match(/\b(4\d\d|5\d\d)\b/) ? Number(String(e.message).match(/\b(4\d\d|5\d\d)\b/)[1]) : 0);
      if (status === 403 && (reason === "accessNotConfigured" || /not been used in project|disabled/i.test(String(e?.detail || "")))) {
        return "Google Drive isn't switched on for this app yet. The app owner needs to enable the Google Drive API in Google Cloud Console (see Settings → Google Drive connection), then try again.";
      }
      if (status === 403) {
        return "Google wouldn't share your folders. Reconnect Google Drive and approve the permission screen, then try again.";
      }
      if (status === 401) {
        return "Your Google session expired. Reconnect Google Drive and try again.";
      }
      return "Couldn't load your Drive folders right now. Check your connection and try again.";
    };

    // Recovery action under an error: reconnect (for auth problems) or retry.
    const appendListErrorAction = (e) => {
      const status = Number(e?.status) || (String(e?.message).match(/\b(4\d\d|5\d\d)\b/) ? Number(String(e.message).match(/\b(4\d\d|5\d\d)\b/)[1]) : 0);
      const needsReconnect = status === 401 || status === 403;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "drive-map";
      btn.style.cssText = "margin:6px 0;";
      if (needsReconnect) {
        btn.textContent = "Reconnect Google Drive";
        btn.addEventListener("click", async () => {
          try {
            await Auth.signIn({ prompt: "consent" });
            AssistantMount.renderAccountRow();
            token = await requestDriveToken();
            await loadLevel(current());
          } catch (err) {
            toast(err?.message || "Reconnect failed — try again");
          }
        });
      } else {
        btn.textContent = "Try again";
        btn.addEventListener("click", () => loadLevel(current()));
      }
      list.appendChild(btn);
    };

    async function loadLevel(folder) {
      list.replaceChildren();
      list.appendChild(renderCrumbs());
      const loading = document.createElement("p");
      loading.style.cssText = "color:var(--muted);font-size:.82rem;";
      loading.textContent = "Loading folders…";
      list.appendChild(loading);
      try {
        const folders = await Drive.fetchFolders(token, folder.id);
        lastFolders = folders;
        renderRows(folders);
      } catch (e) {
        lastFolders = [];
        renderRows([], friendlyListError(e));
        appendListErrorAction(e);
      }
    }

    let token = null;
    const renderFallback = (note, btnLabel, onClick) => {
      list.replaceChildren();
      list.appendChild(renderCrumbs());
      const p = document.createElement("p");
      p.style.cssText = "color:var(--muted);font-size:.78rem;margin:6px 0;";
      p.textContent = note;
      list.appendChild(p);
      for (const name of this.FOLDERS.slice(1)) {
        const row = document.createElement("div");
        row.className = "drive-folder-row";
        const span = document.createElement("span");
        span.className = "drive-folder-open";
        span.textContent = name;
        row.appendChild(span);
        list.appendChild(row);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "drive-map";
      btn.textContent = btnLabel;
      btn.addEventListener("click", onClick);
      list.appendChild(btn);
      map.disabled = true;
    };

    try {
      token = await requestDriveToken();
      await loadLevel(current());
    } catch (err) {
      // No Drive token yet (sign-in is saved, or no saved session): offer a
      // click-driven Google sign-in — the popup needs a user gesture, so it
      // must never be fired automatically from here.
      if (!Auth.isSignedIn()) {
        renderFallback("Sign in with Google to browse folders inside your My Drive.", "Sign in with Google", async () => {
          try {
            await Auth.signIn();
            AssistantMount.renderAccountRow();
            modal.remove();
            Drive.open();
          } catch (e) { toast(e.message); }
        });
      } else {
        renderFallback("Connect Drive access to browse folders inside your My Drive.", "Connect Drive access", async () => {
          try {
            await Auth.signIn({ prompt: "consent" });
            AssistantMount.renderAccountRow();
            modal.remove();
            Drive.open();
          } catch (e) { toast(e.message); }
        });
      }
    }
  },
};

/* =====================================================================
 * Boot sequence
 * ===================================================================== */
if (typeof window !== "undefined") {
  const run = () => {
    // Land straight in the chat. First-time visitors get the default theme
    // (Appearance page can change it later) instead of a sign-in/theme gate —
    // judges and new users should meet KarpaVircham before any setup screen.
    if (!ThemePrefs.load()?.theme) {
      try { localStorage.setItem("ease-theme-v1", JSON.stringify({ theme: "orange", auth: "guest" })); } catch {}
      document.documentElement.dataset.theme = "orange";
    }
    AssistantMount.start();
  };

  // Clear stale non-Ollama gemma profiles from previous sessions before boot
  // (keep local/Ollama open-weight `gemma3` profiles intact).
  try {
    const raw = localStorage.getItem("nsweb-byok-profiles-v1");
    if (raw) {
      const store = JSON.parse(raw);
      if (Array.isArray(store.profiles)) {
        const before = store.profiles.length;
        store.profiles = store.profiles.filter((p) => {
          const m = String(p.model || "").toLowerCase();
          const r = String(p.router || "").toLowerCase();
          const isLocal = /localhost|127\.0\.0\.1|\[::1\]|:11434|:12434|ollama|trycloudflare\.com|ngrok-free\.app|ngrok\.io|loca\.lt|serveo\.net/.test(r);
          if (isLocal || m.startsWith("gemma3") || m.startsWith("gemma4")) return true;
          return !m.includes("gemma");
        });
        if (store.profiles.length < before) {
          localStorage.setItem("nsweb-byok-profiles-v1", JSON.stringify(store));
          console.log("[VoiceAtEase] Cleared stale profiles matching 'gemma'");
        }
      }
    }
  } catch {}

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run);
  } else {
    run();
  }
}

export { GREETING, AssistantMount, SpeechEngine, History, LangBar };
