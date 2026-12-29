/**
 * VoiceAtEase — drive-vault.js (browser)
 *
 * "Vectored inside Google Drive itself": uploaded documents are stored in a
 * "VoiceAtEase Vault" folder in the user's own Drive, chunked, and indexed
 * as TF-IDF vectors (see voice/vector.js). The index — chunk texts, term
 * counts and the document list — lives in `_voiceatease_index.json` *inside
 * that same Drive folder*. There is no external vector database and nothing
 * to sync: if the user deletes the vault folder, the index goes with it.
 *
 * Storage backends:
 *   "drive"  Google Drive (needs GOOGLE_CLIENT_ID + sign-in; drive.file for
 *            uploads, drive.readonly for files in mapped folders).
 *   "local"  Fallback in localStorage when Google is not configured or the
 *            user declines consent — same index shape, this browser only.
 *            Tool results always say which backend answered.
 *
 * The pure index operations (emptyIndex/mergeDocument) are shared with the
 * Node tests; everything touching window/Auth/fetch is browser-side.
 */

import { Auth, SCOPES, DRIVE_FILE_SCOPE, DRIVE_READ_SCOPE, unionScopes } from "./auth.js";
import { tokenize, termCounts, chunkText, searchChunks } from "./voice/vector.js";
import { detectVisionFileKind, extractReceiptWithVision, resolveVisionProfile } from "./receipt-vision.js";

export const VAULT_FOLDER_NAME = "VoiceAtEase Vault";
export const INDEX_FILENAME = "_voiceatease_index.json";
export const INDEX_VERSION = 1;
const MAPPED_FOLDERS_KEY = "ease-drive-folders";
const LOCAL_INDEX_KEY = "ease-local-vault-index-v1";
const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "csv", "json", "html", "htm", "xml", "log", "tsv"]);
const MAX_INDEX_BYTES = 8 * 1024 * 1024; // sanity cap for demo-scale vaults

function lsGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function lsSet(key, value) { try { localStorage.setItem(key, value); } catch {} }

/** True when a syntactically valid GOOGLE_CLIENT_ID is configured. */
export function hasGoogleConfig() {
  return Auth.CLIENT_ID_RE.test(Auth.getClientId());
}

/**
 * Map a Drive API error to an end-user-friendly message. Raw status and
 * Google's detail stay on the error for a console log — the UI only ever
 * shows this text plus a recovery action (retry / reconnect).
 */
export function friendlyDriveError(err) {
  const msg = String(err?.message || err || "");
  const m = msg.match(/\b(4\d\d|5\d\d)\b/);
  const status = Number(err?.status) || (m ? Number(m[1]) : 0);
  const reason = String(err?.reason || "");
  const detail = String(err?.detail || msg);
  if (status === 403 && (reason === "accessNotConfigured" || /has not been used in project|disabled/i.test(detail))) {
    return "Google Drive isn't enabled for this app yet. The deployment owner needs to enable the Google Drive API (and Drive MCP API) in Google Cloud Console — see Settings → Google Drive connection — then try again.";
  }
  if (status === 403) {
    return "Google didn't grant folder access. Reconnect Google Drive and approve the permission screen, then try again.";
  }
  if (status === 401) {
    return "Your Google session expired. Reconnect Google Drive and try again.";
  }
  if (!status || /failed to fetch|network|load failed/i.test(detail)) {
    return "Can't reach Google right now. Check your internet connection and try again.";
  }
  return "Something went wrong while talking to Google Drive.";
}

/** Folders the user mapped in the Drive picker: [{id, name}]. */
export function getMappedFolders() {
  try {
    const raw = JSON.parse(lsGet(MAPPED_FOLDERS_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((f) => f && f.id && f.name) : [];
  } catch { return []; }
}

export function setMappedFolders(folders) {
  const clean = (folders || []).filter((f) => f && f.id && f.name).map((f) => ({ id: f.id, name: f.name }));
  lsSet(MAPPED_FOLDERS_KEY, JSON.stringify(clean));
  return clean;
}

/* ---------------- single-folder scope ----------------
 * Maria's Drive access is limited to ONE selected folder (the "scope"):
 * chat uploads land in it, the vector index (_voiceatease_index.json) is
 * stored in it, mapped-folder indexing reads only it, vault search only
 * returns documents from it, and Google MCP search is constrained to it
 * by the client hook in site.js. Legacy multi-folder mappings migrate by
 * taking the first mapped folder as the scope. */

const SCOPE_KEY = "ease-drive-scope";
const KNOWN_IDS_KEY = "ease-drive-known-fileids";

/** Clear all per-account Google Drive scope & cache state (on sign-out or account switch). */
export function clearDriveSessionState() {
  try { localStorage.removeItem(SCOPE_KEY); } catch {}
  try { localStorage.removeItem(MAPPED_FOLDERS_KEY); } catch {}
  try { localStorage.removeItem(KNOWN_IDS_KEY); } catch {}
  try { localStorage.removeItem(SNOOZE_KEY); } catch {}
  try { localStorage.removeItem("ease-drive-local-mode"); } catch {}
  indexFileCache.clear();
  pendingCache = null;
  pendingAt = 0;
}

/** The one Drive folder KarpaVircham may access: {id, name} or null. */
export function getDriveScope() {
  const currentEmail = String(Auth.loadAccount()?.email || "").trim().toLowerCase();
  try {
    const s = JSON.parse(lsGet(SCOPE_KEY) || "null");
    if (s && s.id && s.name) {
      if (s.ownerEmail && currentEmail && String(s.ownerEmail).toLowerCase() !== currentEmail) {
        clearDriveSessionState();
        return null;
      }
      return { id: String(s.id), name: String(s.name) };
    }
  } catch {}
  const mapped = getMappedFolders();
  return mapped.length ? mapped[0] : null;
}

/** Select the scope folder (also mirrors it as the single mapped folder). */
export function setDriveScope(folder) {
  if (!folder?.id || !folder?.name) return null;
  const ownerEmail = String(Auth.loadAccount()?.email || "").trim();
  const clean = { id: String(folder.id), name: String(folder.name), ...(ownerEmail ? { ownerEmail } : {}) };
  lsSet(SCOPE_KEY, JSON.stringify(clean));
  setMappedFolders([{ id: clean.id, name: clean.name }]);
  return { id: clean.id, name: clean.name };
}

/** File IDs known to be inside the scope (indexed docs + MCP search hits). */
export function getKnownFileIds() {
  try {
    const arr = JSON.parse(lsGet(KNOWN_IDS_KEY) || "[]");
    return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x) : []);
  } catch { return new Set(); }
}

export function rememberFileIds(ids) {
  const set = getKnownFileIds();
  let changed = false;
  for (const id of ids || []) {
    if (typeof id === "string" && id && !set.has(id)) { set.add(id); changed = true; }
  }
  if (changed) lsSet(KNOWN_IDS_KEY, JSON.stringify([...set].slice(-500)));
  return set;
}

/* ---------------- pending detection + background indexing ----------------
 * When Drive connects (and on later page loads while signed in), we list the
 * scope folder in the background and compare it with the index. Files not
 * yet indexed (or changed since indexing) are "pending": Maria tells the
 * user, the user chooses Index now, and indexing runs in the background
 * while chat continues on the existing index. Pending content is NOT
 * searchable until the job saves the updated index (single save at the end
 * = atomic visibility). Listing reads metadata only; file contents are read
 * solely by the user-approved indexing job. */

const SNOOZE_KEY = "ease-drive-pending-snoozed";
const PENDING_TTL_MS = 60_000;
let pendingCache = null;
let pendingAt = 0;
let pendingInFlight = null;
let indexJob = null;

/**
 * Pure comparison of a folder listing vs index documents.
 * @returns {{pending: Array<{fileId,name,modifiedTime,reason}>, deleted: string[]}}
 */
export function computePending(listing, index, { visionProfile = resolveVisionProfile(), retryVisionErrors = false } = {}) {
  const visionEnabled = Boolean(visionProfile);
  const activeVisionSig = visionProfile ? `${visionProfile.router}::${visionProfile.model}` : "";
  const docs = new Map(
    (index?.documents || []).filter((d) => d.storage !== "local").map((d) => [d.fileId, d]),
  );
  const chunkTextByDoc = new Map();
  for (const c of index?.chunks || []) {
    if (!chunkTextByDoc.has(c.doc)) chunkTextByDoc.set(c.doc, []);
    chunkTextByDoc.get(c.doc).push(c.text);
  }
  const pending = [];
  const seen = new Set();
  for (const f of listing || []) {
    if (!f?.id || f.name === INDEX_FILENAME) continue;
    seen.add(f.id);
    const doc = docs.get(f.id);
    const isVisionCandidate = /\.(png|jpe?g|webp|gif|pdf)$/i.test(f.name || "") ||
      /^(image\/(?!svg\+xml)|application\/pdf)/i.test(f.mimeType || "");
    const existingChunks = chunkTextByDoc.get(f.id) || [];
    const isFilenameOnly = existingChunks.length <= 1 && (!existingChunks[0] || existingChunks[0] === doc?.name);
    const visionChanged = Boolean(activeVisionSig && doc?.visionModel && doc.visionModel !== activeVisionSig);
    if (!doc) {
      pending.push({ fileId: f.id, name: f.name, modifiedTime: f.modifiedTime || "", reason: "new" });
    } else if (!doc.sourceModified || (f.modifiedTime && f.modifiedTime > doc.sourceModified)) {
      pending.push({ fileId: f.id, name: f.name, modifiedTime: f.modifiedTime || "", reason: doc.sourceModified ? "changed" : "new" });
    } else if (visionEnabled && isVisionCandidate && !doc.extractedViaAi && isFilenameOnly && (retryVisionErrors || !doc.visionAttempted || visionChanged)) {
      pending.push({ fileId: f.id, name: f.name, modifiedTime: f.modifiedTime || "", reason: "vision" });
    }
  }
  const deleted = [...docs.keys()].filter((id) => !seen.has(id));
  return { pending, deleted };
}

export function getSnoozedPending() {
  try {
    const arr = JSON.parse(lsGet(SNOOZE_KEY) || "[]");
    return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x) : []);
  } catch { return new Set(); }
}

/** Dismiss specific pending files until their modifiedTime changes. */
export function snoozePending(items) {
  const set = getSnoozedPending();
  for (const it of items || []) if (it?.fileId) set.add(`${it.fileId}@${it.modifiedTime || ""}`);
  lsSet(SNOOZE_KEY, JSON.stringify([...set].slice(-200)));
}

export function unsnoozedPending(items) {
  const set = getSnoozedPending();
  return (items || []).filter((it) => !set.has(`${it.fileId}@${it.modifiedTime || ""}`));
}

/**
 * Background metadata-only check: which scope-folder documents are not in
 * the index yet? Throttled (60s per page session) and de-duplicated; only
 * successful checks are cached. Never throws.
 */
export async function checkPendingDocuments({ force = false } = {}) {
  if (pendingInFlight) return pendingInFlight;
  if (!force && pendingCache && Date.now() - pendingAt < PENDING_TTL_MS) return pendingCache;
  const scope = getDriveScope();
  if (!scope?.id) return { ok: false, reason: "No Drive folder selected yet.", pending: [], deleted: [] };
  if (!hasGoogleConfig()) return { ok: false, reason: "Google Drive isn't connected in this deployment yet.", pending: [], deleted: [] };
  if (!Auth.isSignedIn()) return { ok: false, reason: "Not signed in.", pending: [], deleted: [] };
  pendingInFlight = (async () => {
    try {
      const token = await driveToken(`${DRIVE_FILE_SCOPE} ${DRIVE_READ_SCOPE}`, false);
      const files = await listFolderFiles(token, scope.id, 100);
      const index = await loadDriveIndex(token, scope.id);
      const { pending, deleted } = computePending(files, index);
      const result = { ok: true, scope, pending, deleted: files.length >= 100 ? [] : deleted, checkedAt: new Date().toISOString() };
      pendingCache = result;
      pendingAt = Date.now();
      return result;
    } catch (err) {
      return { ok: false, reason: err?.message || String(err), pending: [], deleted: [] };
    } finally {
      pendingInFlight = null;
    }
  })();
  return pendingInFlight;
}

/**
 * Background indexing job for pending documents only (new/changed; deleted
 * pruned). Saves the index once at the end, so pending content becomes
 * searchable atomically on completion. Single-flight: concurrent callers
 * share the running job. Progress via onProgress({done,total,name}).
 */
export async function indexNewDocuments({ interactive = false, onProgress = null } = {}) {
  if (indexJob) return indexJob;
  indexJob = (async () => {
    const scope0 = getDriveScope();
    if (!scope0) return { ok: false, reason: "No Drive folder selected yet. Choose the folder Maria may access first." };
    if (!hasGoogleConfig()) return { ok: false, reason: "Google Drive isn't connected in this deployment yet." };
    let token;
    try {
      token = await driveToken(`${DRIVE_FILE_SCOPE} ${DRIVE_READ_SCOPE}`, interactive);
    } catch (err) {
      return { ok: false, reason: `Drive access needed: ${err?.message || err}` };
    }
    const scope = await ensureScopeFolder(token);
    indexFileCache.delete(scope.id);
    const index = await loadDriveIndex(token, scope.id);
    let files;
    try { files = await listFolderFiles(token, scope.id, 100); }
    catch (err) { return { ok: false, reason: friendlyDriveError(err) }; }
    const { pending, deleted } = computePending(files, index, { retryVisionErrors: true });
    const byId = new Map(files.map((f) => [f.id, f]));
    const queue = pending.slice(0, 20);
    const results = [];
    let chunksTotal = 0;
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      const file = byId.get(item.fileId);
      try { onProgress?.({ done: i, total: queue.length, name: item.name }); } catch {}
      try {
        const { text, extractedViaAi, visionAttempted, visionError, visionModel } = await readDriveFileContent(token, file);
        const count = mergeDocument(index, {
          fileId: file.id, name: file.name, mimeType: file.mimeType, storage: "drive", text,
          extractedViaAi, visionAttempted, visionError, visionModel,
          folderId: scope.id, folderName: scope.name,
          sourceModified: file.modifiedTime || "", sourceSize: file.size || "",
        });
        results.push({ name: file.name, ok: true, chunkCount: count, extractedViaAi, ...(visionError ? { visionError } : {}) });
        chunksTotal += count;
      } catch (err) {
        results.push({ name: item.name, ok: false, reason: err.message });
      }
    }
    try { onProgress?.({ done: queue.length, total: queue.length, name: "" }); } catch {}
    let pruned = 0;
    if (files.length < 100 && deleted.length) {
      const dead = new Set(deleted);
      const before = (index.documents || []).length;
      index.documents = index.documents.filter((d) => !(d.storage !== "local" && dead.has(d.fileId)));
      index.chunks = index.chunks.filter((c) => !dead.has(c.doc));
      pruned = before - index.documents.length;
    }
    if (results.some((r) => r.ok) || pruned) await saveDriveIndex(token, scope.id, index);
    const post = computePending(files, index);
    pendingCache = {
      ok: true,
      scope,
      pending: post.pending,
      deleted: files.length >= 100 ? [] : post.deleted,
      checkedAt: new Date().toISOString(),
    };
    pendingAt = Date.now();
    return {
      ok: true, scope, results,
      indexed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      chunks: chunksTotal, documents: index.documents.length, pruned,
      remaining: Math.max(0, pending.length - queue.length),
    };
  })();
  try { return await indexJob; } finally { indexJob = null; }
}

/** True while a background indexing job is running. */
export function isIndexing() {
  return Boolean(indexJob);
}

/** Is this index document inside the current scope? Local uploads always. */
export function inScopeDoc(doc, scope) {
  if (!doc) return false;
  if (doc.storage === "local") return true;
  if (!scope?.id) return true;
  if (!doc.folderId) return true; // legacy entry inside the scope folder's own index file
  return doc.folderId === scope.id;
}

/* ---------------- pure index operations (shared with tests) ---------------- */

export function emptyIndex() {
  return { version: INDEX_VERSION, updatedAt: null, documents: [], chunks: [] };
}

/**
 * Add (or replace) one document in an index, in place. `doc.text` empty (or
 * unextractable binary) still registers the document with a filename chunk
 * so status/search can report it honestly.
 * @returns {number} chunk count for the document
 */
export function mergeDocument(index, doc) {
  const now = new Date().toISOString();
  index.chunks = (index.chunks || []).filter((c) => c.doc !== doc.fileId);
  index.documents = (index.documents || []).filter((d) => d.fileId !== doc.fileId);
  const pieces = chunkText(doc.text || "");
  if (!pieces.length && doc.name) pieces.push(doc.name);
  pieces.forEach((text, i) => {
    index.chunks.push({ doc: doc.fileId, i, text, terms: termCounts(tokenize(text)) });
  });
  index.documents.push({
    fileId: doc.fileId,
    name: doc.name || doc.fileId,
    mimeType: doc.mimeType || "",
    storage: doc.storage || "drive",
    folderId: doc.folderId || "",
    folderName: doc.folderName || "",
    sourceModified: doc.sourceModified || "",
    sourceSize: doc.sourceSize || "",
    extractedViaAi: Boolean(doc.extractedViaAi),
    visionAttempted: Boolean(doc.visionAttempted),
    ...(doc.visionModel ? { visionModel: String(doc.visionModel).slice(0, 200) } : {}),
    ...(doc.visionError ? { visionError: String(doc.visionError).slice(0, 200) } : {}),
    chunks: pieces.length,
    indexedAt: now,
  });
  rememberFileIds([doc.fileId]);
  index.updatedAt = now;
  return pieces.length;
}

/**
 * Best-effort PDF text: inflate FlateDecode streams and pull the literal
 * strings from Tj/TJ operators. Handles typical generated PDFs (not scans —
 * those need OCR; Drive-side conversion is a future upgrade).
 * @param {ArrayBuffer} buffer
 * @returns {Promise<string>}
 */
export async function extractPdfText(buffer) {
  const latin = new TextDecoder("latin1").decode(new Uint8Array(buffer));
  const streamTexts = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = streamRe.exec(latin)) !== null) {
    const raw = match[1];
    let decoded = raw;
    try {
      const bytes = new Uint8Array([...raw].map((ch) => ch.charCodeAt(0) & 0xff));
      const ds = new DecompressionStream("deflate");
      const inflated = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
      decoded = new TextDecoder("latin1").decode(new Uint8Array(inflated));
    } catch { /* uncompressed or unsupported filter — use raw */ }
    streamTexts.push(decoded);
  }
  const unescape = (s) => s
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
    .replace(/\\n/g, " ").replace(/\\r/g, " ").replace(/\\t/g, " ")
    .replace(/\\(|\\)|\\\\/g, (m) => m.slice(1));
  const parts = [];
  for (const content of streamTexts.length ? streamTexts : [latin]) {
    const litRe = /\(((?:\\.|[^()\\])*)\)/g;
    let lit;
    const literals = [];
    while ((lit = litRe.exec(content)) !== null) literals.push(unescape(lit[1]));
    if (literals.length) parts.push(literals.join(" "));
  }
  return parts.join("\n").replace(/[ ]{2,}/g, " ").trim();
}

/** Extract readable text from a browser File ("" when binary/unextractable). */
export async function extractTextFromFile(file) {
  const name = (file.name || "").toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop() : "";
  if (file.type === "application/pdf" || ext === "pdf") {
    try { return await extractPdfText(await file.arrayBuffer()); } catch { return ""; }
  }
  if ((file.type || "").startsWith("text/") || TEXT_EXTENSIONS.has(ext)) {
    try { return await file.text(); } catch { return ""; }
  }
  return "";
}

/* ---------------- local fallback backend ---------------- */

function localVaultKey() {
  const email = Auth.isSignedIn() ? String(Auth.loadAccount()?.email || "").trim().toLowerCase() : "";
  return email ? `${LOCAL_INDEX_KEY}:${email}` : LOCAL_INDEX_KEY;
}

function loadLocalIndex() {
  try {
    const parsed = JSON.parse(lsGet(localVaultKey()) || "null");
    if (parsed && Array.isArray(parsed.chunks)) return parsed;
  } catch {}
  return emptyIndex();
}

function saveLocalIndex(index) {
  lsSet(localVaultKey(), JSON.stringify(index));
}

/* ---------------- Drive REST helpers ---------------- */

async function driveFetch(token, url, opts = {}) {
  let resp = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  if (resp.status === 401) {
    const fresh = await Auth.getValidToken({ forceRefresh: true });
    resp = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${fresh}`, ...(opts.headers || {}) } });
  }
  return resp;
}

async function driveJson(token, url, opts = {}) {
  const resp = await driveFetch(token, url, opts);
  if (!resp.ok) throw new Error(`Drive API ${resp.status}: ${(await resp.text().catch(() => "")).slice(0, 200)}`);
  return resp.json();
}

const esc = (s) => String(s).replace(/'/g, "\\'");

async function findVaultFolderId(token) {
  const q = `mimeType = 'application/vnd.google-apps.folder' and name = '${esc(VAULT_FOLDER_NAME)}' and trashed = false`;
  const body = await driveJson(token,
    `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({ q, pageSize: "1", fields: "files(id,name)" })}`);
  return body.files?.[0]?.id || null;
}

async function ensureVaultFolder(token) {
  const existing = await findVaultFolderId(token);
  if (existing) return existing;
  const created = await driveJson(token, "https://www.googleapis.com/drive/v3/files?fields=id,name", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: VAULT_FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
  });
  return created.id;
}

/**
 * The scope folder to read/write: the user-selected folder if set (persisted
 * on first use, incl. legacy mapped-folder migration), otherwise the default
 * "VoiceAtEase Vault" folder, created and selected as the scope.
 */
async function ensureScopeFolder(token) {
  const scope = getDriveScope();
  if (scope?.id) {
    if (!lsGet(SCOPE_KEY)) setDriveScope(scope);
    return scope;
  }
  const id = await ensureVaultFolder(token);
  return setDriveScope({ id, name: VAULT_FOLDER_NAME });
}

async function listFolderFiles(token, folderId, pageSize = 50) {
  const q = `'${folderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`;
  const body = await driveJson(token,
    `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({ q, pageSize: String(pageSize), fields: "files(id,name,mimeType,modifiedTime,size)", orderBy: "modifiedTime desc" })}`);
  return body.files || [];
}

const indexFileCache = new Map();
async function findIndexFileId(token, folderId) {
  if (indexFileCache.has(folderId)) return indexFileCache.get(folderId);
  const q = `'${folderId}' in parents and name = '${esc(INDEX_FILENAME)}' and trashed = false`;
  const body = await driveJson(token,
    `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({ q, pageSize: "1", fields: "files(id)" })}`);
  const id = body.files?.[0]?.id || null;
  if (id) indexFileCache.set(folderId, id);
  return id;
}

async function loadDriveIndex(token, folderId) {
  const id = await findIndexFileId(token, folderId);
  if (!id) return emptyIndex();
  const resp = await driveFetch(token, `https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { cache: "no-store" });
  if (resp.status === 404) {
    indexFileCache.delete(folderId);
    return emptyIndex();
  }
  if (!resp.ok) return emptyIndex();
  try {
    const parsed = JSON.parse(await resp.text());
    if (parsed && Array.isArray(parsed.chunks) && Array.isArray(parsed.documents)) return parsed;
  } catch {}
  return emptyIndex();
}

async function saveDriveIndex(token, folderId, index) {
  const text = JSON.stringify(index);
  if (text.length > MAX_INDEX_BYTES) throw new Error("Drive index would exceed the demo size cap (8 MB).");
  const existing = await findIndexFileId(token, folderId);
  if (existing) {
    const resp = await driveFetch(token, `https://www.googleapis.com/upload/drive/v3/files/${existing}?uploadType=media`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: text,
    });
    if (resp.ok) return;
    if (resp.status !== 404) throw new Error(`Drive index update failed (${resp.status})`);
    indexFileCache.delete(folderId);
  }
  const created = await uploadBlobToFolder(token, folderId, {
    name: INDEX_FILENAME,
    mimeType: "application/json",
    body: new Blob([text], { type: "application/json" }),
  });
  indexFileCache.set(folderId, created.id);
}

/** Multipart upload of raw bytes (File or Blob parts) into a Drive folder. */
async function uploadBlobToFolder(token, folderId, { name, mimeType, body, bytes }) {
  const boundary = `voiceatease-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const metadata = JSON.stringify({ name, parents: [folderId] });
  const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType || "application/octet-stream"}\r\n\r\n`;
  const tail = `\r\n--${boundary}--`;
  const payload = new Blob([head, bytes ? new Blob([bytes]) : body, tail]);
  const resp = await driveFetch(token,
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,webViewLink,modifiedTime,size",
    { method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body: payload });
  if (!resp.ok) throw new Error(`Drive upload failed (${resp.status}): ${(await resp.text().catch(() => "")).slice(0, 200)}`);
  return resp.json();
}

/** Read a Drive file's text (Docs/Sheets export, PDF/text media, or AI vision on images/scanned PDFs). */
async function readDriveFileContent(token, file) {
  const { id, name = "", mimeType = "" } = file;
  if (mimeType === "application/vnd.google-apps.document") {
    const r = await driveFetch(token, `https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent("text/plain")}`);
    return { text: r.ok ? await r.text() : "", extractedViaAi: false, visionAttempted: false };
  }
  if (mimeType === "application/vnd.google-apps.spreadsheet") {
    const r = await driveFetch(token, `https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent("text/csv")}`);
    return { text: r.ok ? await r.text() : "", extractedViaAi: false, visionAttempted: false };
  }
  const visionKind = detectVisionFileKind({ name, type: mimeType });
  if (visionKind?.kind === "pdf" || mimeType.startsWith("text/")) {
    const r = await driveFetch(token, `https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
    if (!r.ok) return { text: "", extractedViaAi: false, visionAttempted: false };
    if (visionKind?.kind === "pdf") {
      const buf = await r.arrayBuffer();
      const pdfText = await extractPdfText(buf);
      if (pdfText) return { text: pdfText, extractedViaAi: false, visionAttempted: false };
      const vp = resolveVisionProfile();
      if (vp) {
        const visionModel = `${vp.router}::${vp.model}`;
        const vr = await extractReceiptWithVision({ name, type: visionKind.mimeType, arrayBuffer: async () => buf });
        if (vr.ok && vr.text) return { text: vr.text, extractedViaAi: true, visionAttempted: true, visionModel };
        return { text: "", extractedViaAi: false, visionAttempted: true, visionModel, visionError: vr.reason || "Vision extraction failed" };
      }
      return { text: "", extractedViaAi: false, visionAttempted: false };
    }
    return { text: await r.text(), extractedViaAi: false, visionAttempted: false };
  }
  const vp = resolveVisionProfile();
  if (visionKind?.kind === "image" && vp) {
    const visionModel = `${vp.router}::${vp.model}`;
    const r = await driveFetch(token, `https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
    if (!r.ok) return { text: "", extractedViaAi: false, visionAttempted: false };
    const buf = await r.arrayBuffer();
    const vr = await extractReceiptWithVision({ name, type: visionKind.mimeType, arrayBuffer: async () => buf });
    if (vr.ok && vr.text) return { text: vr.text, extractedViaAi: true, visionAttempted: true, visionModel };
    return { text: "", extractedViaAi: false, visionAttempted: true, visionModel, visionError: vr.reason || "Vision extraction failed" };
  }
  return { text: "", extractedViaAi: false, visionAttempted: false };
}

/* ---------------- public vault operations ---------------- */

/**
 * Token carrying the requested Drive scopes. Silent first; on failure (and
 * when interactive) one explicit consent sign-in — the click-driven flow
 * the upload button needs. Throws when Google can't be used at all.
 */
async function driveToken(scopes, interactive) {
  const wanted = unionScopes(SCOPES, scopes);
  try {
    return await Auth.getValidToken({ scopes: wanted });
  } catch (err) {
    if (!interactive) throw err;
    await Auth.signIn({ prompt: "consent", scopes: wanted });
    return Auth.getValidToken({ scopes: wanted });
  }
}

/**
 * Upload a chat file to the Drive vault and index it there, so it can be
 * questioned immediately. Falls back to the local browser index when Drive
 * is unavailable (not configured / consent declined) — result.storage says
 * which backend was used.
 */
export async function indexUploadedFile(file, { interactive = true, saveToDrive = false, preExtracted = null, vision = undefined } = {}) {
  let text = typeof preExtracted?.text === "string" ? preExtracted.text : await extractTextFromFile(file).catch(() => "");
  let extractedViaAi = Boolean(preExtracted?.extractedViaAi);
  let receipt = preExtracted?.receipt || null;
  if (!text && resolveVisionProfile(vision)) {
    const vr = await extractReceiptWithVision(file, vision);
    if (vr.ok && vr.text) {
      text = vr.text;
      extractedViaAi = true;
      receipt = vr.data;
    }
  }
  const localId = `local-${(file.name || "file").replace(/[^\w.-]+/g, "_")}-${file.size}-${file.lastModified || 0}`;
  if (saveToDrive && hasGoogleConfig()) {
    const token = await driveToken(DRIVE_FILE_SCOPE, interactive);
    const scope = await ensureScopeFolder(token);
    const folderId = scope.id;
    const uploaded = await uploadBlobToFolder(token, folderId, {
      name: file.name,
      mimeType: file.type || "application/octet-stream",
      bytes: await file.arrayBuffer(),
    });
    indexFileCache.delete(folderId);
    const index = await loadDriveIndex(token, folderId);
    const chunkCount = mergeDocument(index, {
      fileId: uploaded.id, name: uploaded.name || file.name,
      mimeType: uploaded.mimeType || file.type, storage: "drive", text,
      extractedViaAi,
      folderId: scope.id, folderName: scope.name,
      sourceModified: uploaded.modifiedTime || "", sourceSize: uploaded.size || String(file.size || ""),
    });
    await saveDriveIndex(token, folderId, index);
    // Prune the temporary local entry now that it lives in Drive.
    const local = loadLocalIndex();
    if (local.documents.some((d) => d.fileId === localId)) {
      local.documents = local.documents.filter((d) => d.fileId !== localId);
      local.chunks = local.chunks.filter((c) => c.doc !== localId);
      saveLocalIndex(local);
    }
    return {
      ok: true, storage: "drive", fileId: uploaded.id, name: file.name, chunkCount,
      text, extractedViaAi, ...(receipt ? { receipt } : {}),
      webViewLink: uploaded.webViewLink || "",
    };
  }
  const index = loadLocalIndex();
  const chunkCount = mergeDocument(index, {
    fileId: localId, name: file.name, mimeType: file.type, storage: "local", text, extractedViaAi,
  });
  saveLocalIndex(index);
  return {
    ok: true, storage: "local", fileId: localId, name: file.name, chunkCount,
    text, extractedViaAi, ...(receipt ? { receipt } : {}),
    note: hasGoogleConfig()
      ? "Indexed locally — click Save to Drive to sync it to Google Drive."
      : "Indexed in this browser only — in the hosted app, Connect links your Google Drive.",
  };
}

/**
 * Index every readable file in THE scope folder (direct children only) into
 * the vector index stored in that same folder. Documents stay where they
 * are; only chunks/vectors move. Other folders are never listed or read.
 */
export async function indexScopeFolder({ interactive = true } = {}) {
  const scope0 = getDriveScope();
  if (!scope0) return { ok: false, reason: "No Drive folder selected yet. In Connections, choose the folder Maria may access first." };
  if (!hasGoogleConfig()) return { ok: false, reason: "Google Drive isn't connected in this deployment yet." };
  let token;
  try {
    token = await driveToken(`${DRIVE_FILE_SCOPE} ${DRIVE_READ_SCOPE}`, interactive);
  } catch (err) {
    return { ok: false, reason: `Drive access needed: ${err?.message || err}` };
  }
  const scope = await ensureScopeFolder(token);
  indexFileCache.delete(scope.id);
  const index = await loadDriveIndex(token, scope.id);
  const results = [];
  let files = [];
  try { files = await listFolderFiles(token, scope.id); }
  catch (err) { return { ok: false, reason: friendlyDriveError(err) }; }
  for (const file of files.slice(0, 20)) {
    if (file.name === INDEX_FILENAME) continue;
    try {
      const { text, extractedViaAi, visionAttempted, visionError } = await readDriveFileContent(token, file);
      const chunkCount = mergeDocument(index, {
        fileId: file.id, name: file.name, mimeType: file.mimeType, storage: "drive", text,
        extractedViaAi, visionAttempted, visionError,
        folderId: scope.id, folderName: scope.name,
        sourceModified: file.modifiedTime || "", sourceSize: file.size || "",
      });
      results.push({ name: file.name, folder: scope.name, ok: true, chunkCount, extractedViaAi, ...(visionError ? { visionError } : {}) });
    } catch (err) {
      results.push({ name: file.name, folder: scope.name, ok: false, reason: err.message });
    }
  }
  await saveDriveIndex(token, scope.id, index);
  pendingCache = null;
  pendingAt = 0;
  return { ok: true, storage: "drive", scope, results, documents: index.documents.length, chunks: index.chunks.length };
}

/** Back-compat alias: the legacy multi-folder mapping now means the scope. */
export async function indexMappedFolders(opts = {}) {
  return indexScopeFolder(opts);
}

/** Load whichever index is authoritative: the scope folder's index in Drive when reachable, else local. */
async function loadBestIndex() {
  const local = loadLocalIndex();
  if (hasGoogleConfig() && Auth.isSignedIn()) {
    try {
      const token = await driveToken(`${DRIVE_FILE_SCOPE} ${DRIVE_READ_SCOPE}`, false);
      const scope = getDriveScope();
      const folderId = scope?.id || await findVaultFolderId(token);
      if (folderId) {
        const index = await loadDriveIndex(token, folderId);
        if (index.chunks.length && local.chunks.length) {
          const seenDocs = new Set(index.documents.map((d) => d.fileId));
          const extraDocs = local.documents.filter((d) => !seenDocs.has(d.fileId));
          const extraIds = new Set(extraDocs.map((d) => d.fileId));
          const extraChunks = local.chunks.filter((c) => extraIds.has(c.doc));
          return {
            index: {
              ...index,
              documents: [...index.documents, ...extraDocs],
              chunks: [...index.chunks, ...extraChunks],
            },
            storage: "drive+local",
          };
        }
        if (index.chunks.length) return { index, storage: "drive" };
      }
    } catch { /* fall through to local */ }
  }
  return local.chunks.length ? { index: local, storage: "local" } : { index: null, storage: null };
}

/**
 * Search ONLY the scope folder's vector index (stored in Drive itself).
 * Chunks from documents outside the selected folder are filtered out in
 * code, even if an older index file contains them. Hits carry excerpts
 * only — never vectors/tokens.
 */
export async function searchVault(query, { topK = 5 } = {}) {
  const { index, storage } = await loadBestIndex();
  const scope = getDriveScope();
  const driveSignedIn = Boolean(hasGoogleConfig() && Auth.isSignedIn());
  if (!index) {
    return {
      ok: false, storage: null, driveSignedIn, hits: [], scope,
      reason: driveSignedIn
        ? "No documents are indexed in your uploaded files yet. Ask if you'd like me to search your connected Google Drive folder instead."
        : "No documents are indexed yet. Upload a file with the + button in chat, or connect Google Drive in Connections.",
    };
  }
  const docs = index.documents.filter((d) => inScopeDoc(d, scope));
  const allowed = new Set(docs.map((d) => d.fileId));
  const scopedChunks = index.chunks.filter((c) => allowed.has(c.doc));
  const byId = new Map(docs.map((d) => [d.fileId, d]));
  let hits = searchChunks(scopedChunks, query, topK).map((hit) => ({
    document: byId.get(hit.doc)?.name || hit.doc,
    fileId: hit.doc,
    excerpt: String(hit.text || "").slice(0, 900),
    score: Math.round(hit.score * 1000) / 1000,
    chunk: hit.i,
  }));
  // Broad/recency queries ("recent purchase total", "latest invoice") may not
  // share exact TF-IDF tokens with the stored chunk. When in-scope chunks exist
  // but keyword overlap is 0, return the most recently indexed in-scope chunks
  // so Maria can still inspect them instead of claiming nothing is indexed.
  if (!hits.length && scopedChunks.length) {
    const recency = new Map(
      [...docs]
        .sort((a, b) => String(b.sourceModified || b.indexedAt || "").localeCompare(String(a.sourceModified || a.indexedAt || "")))
        .map((d, idx) => [d.fileId, idx]),
    );
    hits = [...scopedChunks]
      .sort((a, b) => (recency.get(a.doc) ?? 9999) - (recency.get(b.doc) ?? 9999) || (a.i || 0) - (b.i || 0))
      .slice(0, Math.max(1, topK))
      .map((chunk) => ({
        document: byId.get(chunk.doc)?.name || chunk.doc,
        fileId: chunk.doc,
        excerpt: String(chunk.text || "").slice(0, 900),
        score: 0,
        chunk: chunk.i,
        fallback: "recent_in_scope",
      }));
  }
  return {
    ok: hits.length > 0,
    storage,
    scope,
    hits,
    indexedDocuments: docs.length,
    chunkCount: scopedChunks.length,
    pendingDocuments: pendingCache ? pendingCache.pending.length : null,
    indexing: Boolean(indexJob),
    ...(hits.length ? {} : { reason: "No passages in the selected Drive folder match that question. The file may not be indexed yet — index the folder from Connections, or try different words." }),
  };
}

/** Index status for the Drive menu item / agent status tool. */
export async function vaultStatus() {
  const { index, storage } = await loadBestIndex();
  const scope = getDriveScope();
  const docs = index ? index.documents.filter((d) => inScopeDoc(d, scope)) : [];
  return {
    ok: Boolean(index),
    storage,
    scope,
    documents: docs,
    chunkCount: index ? index.chunks.filter((c) => docs.some((d) => d.fileId === c.doc)).length : 0,
    pending: pendingCache ? pendingCache.pending : null,
    pendingDeleted: pendingCache ? pendingCache.deleted : null,
    indexing: Boolean(indexJob),
    mappedFolders: getMappedFolders(),
    googleConfigured: hasGoogleConfig(),
    signedIn: Auth.isSignedIn(),
  };
}
