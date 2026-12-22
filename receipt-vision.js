/**
 * VoiceAtEase — receipt-vision.js (browser + Node tests)
 *
 * Client-side receipt & invoice extraction using the visitor's own BYOK
 * vision profile — either **Google AI Studio (Gemini)** or a local
 * open-weight vision model via **Ollama** (e.g. `llama3.2-vision`,
 * `qwen2.5vl`, `gemma3`, `minicpm-v`, `llava`). Runs strictly in the browser
 * when `extractTextFromFile` returns empty text (uploaded invoice/receipt
 * images or scanned PDFs with no text layer). Nothing is sent to
 * VoiceAtEase servers.
 *
 * Flow:
 *   1. Resolve the active vision BYOK profile (`resolveVisionProfile`):
 *      - Explicit setting in `ease-receipt-vision-v1` ("auto" | "ollama" | "profile" | "disabled")
 *      - In "auto" mode (default), selects the active Gemini BYOK profile (or
 *        saved Google AI Studio profile), or an active/saved local Ollama
 *        open-weight vision profile — never silently billing a non-vision model.
 *      - In "ollama" mode, talks directly to the configured Ollama OpenAI
 *        endpoint (`http://localhost:11434/v1` by default) with no API key.
 *   2. Convert the file into one or more `data:image/...;base64,...` URLs:
 *      - Images (jpg/jpeg/png/webp/gif): direct base64 data URL.
 *      - Scanned PDFs: rasterize first page(s) via pdf.js -> canvas -> JPEG.
 *   3. Call `${router}/chat/completions` with an OpenAI-compatible multimodal
 *      user message (`text` + `image_url` parts) asking for strict JSON:
 *      `{store, total, date, items:[{name, price, category}]}` (plus optional
 *      invoice metadata such as `invoiceNumber` and `currency`).
 *   4. Parse & validate JSON (`parseReceiptJson`), format searchable text
 *      (`formatReceiptForIndex`), or return `{ok:false}` on any error so the
 *      caller falls back honestly to filename-only indexing.
 */

import {
  getSelectedByokProfile,
  loadByokStore,
  loadTabByokSetup,
  resolveByokRouter,
} from "./runtime/byok.js";
import { normalizeModelName } from "./runtime/model.js";

export const VISION_PREF_KEY = "ease-receipt-vision-v1";
export const GEMINI_OPENAI_ROUTER = "https://generativelanguage.googleapis.com/v1beta/openai";
export const DEFAULT_GEMINI_VISION_MODEL = "models/gemini-3.8-flash";
export const DEFAULT_OLLAMA_ROUTER = "http://localhost:11434/v1";
export const DEFAULT_OLLAMA_VISION_MODEL = "llama3.2-vision";
export const OPEN_WEIGHT_VISION_MODELS = [
  "gemma4",
  "gemma3",
  "llama3.2-vision",
  "qwen2.5vl",
  "qwen3-vl",
  "minicpm-v",
  "llava",
  "moondream",
];

const PDFJS_CDN_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.min.mjs";
const PDFJS_WORKER_CDN_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.worker.min.mjs";

const IMAGE_MIME_BY_EXT = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

export const EXTRACTION_PROMPT = [
  "You are a receipt and invoice extraction engine.",
  "Read the attached receipt, bill, or invoice image(s) and respond ONLY with a single strict JSON object (no markdown fences, no commentary) matching this exact shape:",
  '{"store":"Merchant or vendor name","total":0.00,"date":"YYYY-MM-DD","invoiceNumber":"","currency":"USD","items":[{"name":"Line item description","price":0.00,"category":"Category"}]}',
  "Rules:",
  "- `store`: required non-empty merchant, store, vendor, or issuer name.",
  "- `total`: required numeric total amount charged (number, e.g. 68.45).",
  "- `date`: purchase or invoice date in YYYY-MM-DD format if visible, otherwise \"\".",
  "- `invoiceNumber`: invoice, order, or receipt number if visible, otherwise \"\".",
  "- `currency`: 3-letter currency code if visible (default \"USD\").",
  "- `items`: array of line items visible on the receipt/invoice; each item has `name` (string), `price` (number), and `category` (short label like Dairy, Produce, Hosting, Hardware, Tax, Service, General). Use [] if line items are not itemized.",
  "- If the image is not a receipt/bill/invoice or no merchant and amounts are readable, return {\"error\":\"unreadable\"}.",
].join("\n");

export const LENIENT_EXTRACTION_PROMPT = [
  "The attached image is a photo or scan of a receipt, bill, or invoice. It may be slightly blurry, rotated, or cropped; do your best to read it.",
  "Respond ONLY with one strict JSON object, no markdown or commentary:",
  '{"store":"","total":0.00,"date":"YYYY-MM-DD or empty","invoiceNumber":"","currency":"USD","items":[{"name":"","price":0.00,"category":"General"}]}',
  "Use your best reading of the merchant name (the logo or header text is fine) and the final amount paid. Never answer with an error; if something is unclear, leave it empty or use [] for items.",
].join("\n");

function lsGet(key) {
  try { return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null; } catch { return null; }
}

function lsSet(key, value) {
  try { if (typeof localStorage !== "undefined") localStorage.setItem(key, value); } catch {}
}

/** True when an API key matches Google AI Studio prefixes. */
export function isGeminiApiKey(key) {
  const k = String(key || "").trim();
  return k.startsWith("AIza") || k.startsWith("AQ.");
}

/**
 * True when a BYOK profile points at Google AI Studio or a Gemini model
 * with a usable API key.
 */
export function isGeminiLikeProfile(profile) {
  if (!profile || typeof profile !== "object") return false;
  const key = String(profile.key || "").trim();
  if (!key || key === "demo") return false;
  const router = String(profile.router || "").toLowerCase();
  const model = String(profile.model || "").toLowerCase();
  return (
    router.includes("generativelanguage.googleapis.com") ||
    isGeminiApiKey(key) ||
    model.includes("gemini")
  );
}

/** True when a router URL points to a local or tunneled Ollama OpenAI-compatible server. */
export function isLocalOrOllamaRouter(router) {
  const hay = String(router || "").toLowerCase().trim();
  if (!hay || hay === "browser://mock") return false;
  return /localhost|127\.0\.0\.1|\[::1\]|:11434|:12434|ollama|trycloudflare\.com|ngrok-free\.app|ngrok\.io|loca\.lt|serveo\.net/.test(hay);
}

/** True when a model name looks like an open-weight vision-language model. */
export function isOpenWeightVisionModel(model) {
  const m = String(model || "").toLowerCase().trim();
  if (!m) return false;
  return (
    /(?:^|[/:_-])(vision|llava|bakllava|minicpm-v|moondream|pixtral|internvl|cogvlm|gemma-?3|gemma-?4|llama-?4|omni)(?:$|[/:_-])/.test(m) ||
    /(?:^|[0-9./:_-])vl(?:$|[/:_-])/.test(m)
  );
}

/** True when a cloud model name supports image/multimodal inputs. */
export function isMultimodalVisionModel(model) {
  const m = String(model || "").toLowerCase().trim();
  if (!m) return false;
  return (
    isOpenWeightVisionModel(m) ||
    /(?:^|[/:_-])(gemini|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o1|o3|o4|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|grok-2-vision|grok-vision|nova-pro|nova-lite)(?:$|[/:_-])/.test(m)
  );
}

/**
 * True when a BYOK profile (Gemini, Ollama, OpenRouter, OpenAI, Anthropic,
 * or custom OpenAI-compatible router) is configured and supports vision.
 */
export function isVisionCapableProfile(profile) {
  if (!profile || typeof profile !== "object") return false;
  if (isGeminiLikeProfile(profile) || isOllamaVisionProfile(profile)) return true;
  const key = String(profile.key || "").trim();
  const router = resolveByokRouter(profile.router || "");
  if (!router || router === "browser://mock") return false;
  if (!isLocalOrOllamaRouter(router) && (!key || key === "demo")) return false;
  return isMultimodalVisionModel(profile.model || "");
}

/**
 * True when a BYOK profile points at a local/Ollama router running an
 * open-weight vision model (API key optional).
 */
export function isOllamaVisionProfile(profile) {
  if (!profile || typeof profile !== "object") return false;
  return isLocalOrOllamaRouter(profile.router) && isOpenWeightVisionModel(profile.model);
}

/** Read the saved Receipt & vision model preference from localStorage. */
export function getVisionPreference() {
  try {
    const raw = JSON.parse(lsGet(VISION_PREF_KEY) || "null");
    if (raw && typeof raw === "object") {
      const mode = ["auto", "ollama", "profile", "disabled"].includes(raw.mode) ? raw.mode : "auto";
      return {
        mode,
        profileId: typeof raw.profileId === "string" ? raw.profileId.trim() : "",
        model: normalizeModelName(raw.model || ""),
        ollamaUrl: typeof raw.ollamaUrl === "string" && raw.ollamaUrl.trim()
          ? raw.ollamaUrl.trim().replace(/\/$/, "")
          : DEFAULT_OLLAMA_ROUTER,
      };
    }
  } catch {}
  return { mode: "auto", profileId: "", model: "", ollamaUrl: DEFAULT_OLLAMA_ROUTER };
}

/** Persist the Receipt & vision model preference to localStorage. */
export function setVisionPreference(pref = {}) {
  const mode = ["auto", "ollama", "profile", "disabled"].includes(pref?.mode) ? pref.mode : "auto";
  const ollamaUrl = typeof pref?.ollamaUrl === "string" && pref.ollamaUrl.trim()
    ? pref.ollamaUrl.trim().replace(/\/$/, "")
    : DEFAULT_OLLAMA_ROUTER;
  const clean = {
    mode,
    profileId: mode === "profile" ? String(pref?.profileId || "").trim() : "",
    model: normalizeModelName(pref?.model || ""),
    ollamaUrl,
  };
  lsSet(VISION_PREF_KEY, JSON.stringify(clean));
  return clean;
}

function buildResolvedConfig(source, modelOverride = "") {
  if (!source) return null;
  const apiKey = String(source.key || "").trim();
  const router = resolveByokRouter(source.router || "") || (isGeminiApiKey(apiKey) ? GEMINI_OPENAI_ROUTER : "");
  if (!router || router === "browser://mock") return null;
  const isLocal = isLocalOrOllamaRouter(router);
  if (!isLocal && (!apiKey || apiKey === "demo")) return null;
  const defaultModel = router.includes("generativelanguage.googleapis.com")
    ? DEFAULT_GEMINI_VISION_MODEL
    : (isLocal ? DEFAULT_OLLAMA_VISION_MODEL : "");
  const model = normalizeModelName(modelOverride || source.model || defaultModel);
  if (!model || model === "mock-1") return null;
  const cleanRouter = router.replace(/\/(?:chat\/completions|embeddings)\/?$/i, "").replace(/\/$/, "");
  return {
    router: cleanRouter,
    model,
    apiKey: apiKey === "demo" ? "" : apiKey,
    requiresApiKey: !isLocal,
    providerKind: isLocal ? "ollama" : "cloud",
    profileId: String(source.id || ""),
    profileName: String(source.name || (isLocal ? "Ollama (local)" : router.includes("generativelanguage.googleapis.com") ? "Google AI Studio" : model)),
  };
}

/**
 * Resolve which BYOK router/model/key should run receipt vision extraction.
 * Returns `null` when disabled or when no eligible vision profile/key exists.
 *
 * @param {{store?: object, tabSetup?: object, preference?: object, router?: string, model?: string, apiKey?: string}} [overrides]
 */
export function resolveVisionProfile(overrides = {}) {
  if (overrides && overrides.router && (overrides.apiKey || isLocalOrOllamaRouter(overrides.router))) {
    const router = String(overrides.router).replace(/\/$/, "");
    const isLocal = isLocalOrOllamaRouter(router);
    return {
      router,
      model: normalizeModelName(overrides.model || (isLocal ? DEFAULT_OLLAMA_VISION_MODEL : DEFAULT_GEMINI_VISION_MODEL)),
      apiKey: String(overrides.apiKey || "").trim(),
      requiresApiKey: !isLocal,
      providerKind: isLocal ? "ollama" : "cloud",
      profileId: "override",
      profileName: isLocal ? "Ollama (custom override)" : "Custom vision override",
    };
  }

  const pref = overrides?.preference || getVisionPreference();
  if (pref.mode === "disabled") return null;

  if (pref.mode === "ollama") {
    const router = resolveByokRouter(pref.ollamaUrl || DEFAULT_OLLAMA_ROUTER) || DEFAULT_OLLAMA_ROUTER;
    if (isLocalOrOllamaRouter(router)) {
      return {
        router: router.replace(/\/$/, ""),
        model: normalizeModelName(pref.model || DEFAULT_OLLAMA_VISION_MODEL),
        apiKey: "",
        requiresApiKey: false,
        providerKind: "ollama",
        profileId: "ollama-local",
        profileName: "Ollama (local open-weight)",
      };
    }
  }

  const store = overrides?.store || loadByokStore();
  const profiles = Array.isArray(store?.profiles) ? store.profiles : [];

  if (pref.mode === "profile" && pref.profileId) {
    const chosen = profiles.find((p) => p.id === pref.profileId);
    const resolved = buildResolvedConfig(chosen, pref.model);
    if (resolved) return resolved;
    // Explicit profile missing or key cleared — do not silently switch to a random non-vision model.
    return null;
  }

  // Default "auto" mode: if this tab has an explicit session override that differs
  // from the saved selected profile, prefer it; otherwise use the selected profile
  // (preserving its profileId/name), then fall back to any saved vision profile.
  const selected = getSelectedByokProfile(store);
  const tab = overrides?.tabSetup ?? loadTabByokSetup(selected);
  const tabDiffersFromSelected = Boolean(
    tab && selected &&
    (tab.key !== selected.key ||
      resolveByokRouter(tab.router) !== resolveByokRouter(selected.router) ||
      normalizeModelName(tab.model) !== normalizeModelName(selected.model)),
  );
  if (tabDiffersFromSelected && isVisionCapableProfile(tab)) {
    const resolved = buildResolvedConfig({ ...tab, name: tab?.name || "Active vision key" }, pref.model);
    if (resolved) return resolved;
  }

  if (isVisionCapableProfile(selected)) {
    const resolved = buildResolvedConfig(selected, pref.model);
    if (resolved) return resolved;
  }

  if (isVisionCapableProfile(tab)) {
    const resolved = buildResolvedConfig({ ...tab, name: tab?.name || "Active vision key" }, pref.model);
    if (resolved) return resolved;
  }

  const anyGemini = profiles.find((p) => isGeminiLikeProfile(p));
  if (anyGemini) {
    return buildResolvedConfig(anyGemini, pref.model);
  }

  const anyOllama = profiles.find((p) => isOllamaVisionProfile(p));
  if (anyOllama) {
    return buildResolvedConfig(anyOllama, pref.model);
  }

  const anyVision = profiles.find((p) => isVisionCapableProfile(p));
  if (anyVision) {
    return buildResolvedConfig(anyVision, pref.model);
  }

  return null;
}

/** Classify whether a File/Blob is an image or PDF eligible for vision extraction. */
export function detectVisionFileKind(file) {
  if (!file) return null;
  const mime = String(file.type || "").toLowerCase().trim();
  const name = String(file.name || "").toLowerCase().trim();
  const ext = name.includes(".") ? name.split(".").pop() : "";

  if (mime === "application/pdf" || ext === "pdf") {
    return { kind: "pdf", mimeType: "application/pdf" };
  }
  if (mime.startsWith("image/") && mime !== "image/svg+xml") {
    return { kind: "image", mimeType: mime };
  }
  if (ext in IMAGE_MIME_BY_EXT) {
    return { kind: "image", mimeType: IMAGE_MIME_BY_EXT[ext] };
  }
  return null;
}

/** Encode a Uint8Array / ArrayBuffer to base64 without call-stack overflow. */
export function bytesToBase64(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const CHUNK = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(""));
}

/** Convert an image File/Blob to a `data:image/...;base64,...` URL. */
export async function imageFileToDataUrl(file, mimeHint = "") {
  const info = detectVisionFileKind(file);
  const mime = mimeHint || (info?.kind === "image" ? info.mimeType : "") || "image/jpeg";
  const buffer = await file.arrayBuffer();
  if (!buffer || !buffer.byteLength) throw new Error("Image file is empty.");
  // Phone photos are often 4000px / 5+ MB. Many vision models (especially free tiers)
  // fail or return "unreadable" on them, so shrink in the browser to a sharp 2000px JPEG.
  const small = await downscaleImageToDataUrl(file, buffer.byteLength);
  if (small) return small;
  return `data:${mime};base64,${bytesToBase64(new Uint8Array(buffer))}`;
}

async function downscaleImageToDataUrl(file, byteLength, maxSide = 2000) {
  try {
    if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
    if (/gif/i.test(file.type || "")) return null;
    const bmp = await createImageBitmap(file);
    const longSide = Math.max(bmp.width, bmp.height);
    if (longSide <= maxSide && byteLength < 1_500_000) { bmp.close?.(); return null; }
    const scale = Math.min(1, maxSide / longSide);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    return canvas.toDataURL("image/jpeg", 0.9);
  } catch {
    return null;
  }
}

let _pdfJsPromise = null;

/** Lazy-load pdf.js in the browser (cached across uploads). */
async function defaultLoadPdfJs() {
  if (globalThis.pdfjsLib?.getDocument) return globalThis.pdfjsLib;
  if (!_pdfJsPromise) {
    const url = globalThis.__VOICEATEASE_PDFJS_URL__ || PDFJS_CDN_URL;
    const workerUrl = globalThis.__VOICEATEASE_PDFJS_WORKER_URL__ || PDFJS_WORKER_CDN_URL;
    _pdfJsPromise = import(/* @vite-ignore */ url).then((mod) => {
      const lib = mod?.default?.getDocument ? mod.default : mod;
      if (lib?.GlobalWorkerOptions && !lib.GlobalWorkerOptions.workerSrc) {
        lib.GlobalWorkerOptions.workerSrc = workerUrl;
      }
      return lib;
    });
    _pdfJsPromise.catch(() => { _pdfJsPromise = null; });
  }
  return _pdfJsPromise;
}

function defaultCreateCanvas(width, height) {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    throw new Error("Canvas is not available in this environment to rasterize PDF pages.");
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(width));
  canvas.height = Math.max(1, Math.ceil(height));
  return canvas;
}

/**
 * Rasterize the first page(s) of a scanned PDF via pdf.js -> canvas -> JPEG data URLs.
 *
 * @param {File|Blob|{arrayBuffer: () => Promise<ArrayBuffer>}} file
 * @param {{maxPages?: number, scale?: number, quality?: number, loadPdfJs?: Function, createCanvas?: Function}} [opts]
 * @returns {Promise<string[]>}
 */
export async function rasterizePdfToDataUrls(file, opts = {}) {
  const maxPages = Math.max(1, Math.min(5, Number(opts.maxPages) || 2));
  const scale = Number(opts.scale) > 0 ? Number(opts.scale) : 1.8;
  const quality = Number(opts.quality) > 0 && Number(opts.quality) <= 1 ? Number(opts.quality) : 0.85;
  const buffer = await file.arrayBuffer();
  if (!buffer || !buffer.byteLength) throw new Error("PDF file is empty.");

  const pdfjs = await (opts.loadPdfJs || defaultLoadPdfJs)();
  if (!pdfjs?.getDocument) throw new Error("pdf.js could not be loaded.");

  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const pdf = await loadingTask.promise;
  const count = Math.min(Number(pdf.numPages) || 0, maxPages);
  if (count < 1) throw new Error("PDF has no pages.");

  const makeCanvas = opts.createCanvas || defaultCreateCanvas;
  const urls = [];
  try {
    for (let pageNum = 1; pageNum <= count; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const viewport = page.getViewport({ scale });
      const canvas = makeCanvas(viewport.width, viewport.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not acquire 2D canvas context for PDF rasterization.");
      await page.render({ canvasContext: ctx, viewport }).promise;
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (!String(dataUrl || "").startsWith("data:image/")) {
        throw new Error("Canvas did not produce an image data URL.");
      }
      urls.push(dataUrl);
    }
  } finally {
    try { await pdf.destroy?.(); } catch {}
  }
  return urls;
}

function parseMoneyNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value === "string") {
    const cleaned = value.replace(/[^0-9.-]+/g, "");
    if (!cleaned) return NaN;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : NaN;
  }
  return NaN;
}

function extractJsonSubstring(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) return candidate.slice(start, end + 1);
  return candidate;
}

/**
 * Parse and validate the strict receipt/invoice JSON returned by the vision model.
 *
 * @param {string} rawText
 * @returns {{ok: true, data: {store: string, total: number, date: string, invoiceNumber: string, currency: string, items: Array<{name: string, price: number, category: string}>}} | {ok: false, reason: string}}
 */
export function parseReceiptJson(rawText) {
  const jsonText = extractJsonSubstring(rawText);
  if (!jsonText) return { ok: false, reason: "Empty model response." };

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, reason: "Vision response was not valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Vision response was not a JSON object." };
  }
  if (parsed.error) {
    return { ok: false, reason: String(parsed.error) };
  }

  const store = String(
    parsed.store ?? parsed.vendor ?? parsed.merchant ?? parsed.seller ?? parsed.company ?? "",
  ).trim();
  if (!store) {
    return { ok: false, reason: "Missing store or vendor name in extracted receipt." };
  }

  const total = parseMoneyNumber(
    parsed.total ?? parsed.total_amount ?? parsed.grand_total ?? parsed.amount,
  );
  if (!Number.isFinite(total) || total < 0) {
    return { ok: false, reason: "Missing or invalid numeric total in extracted receipt." };
  }

  const date = typeof parsed.date === "string" ? parsed.date.trim().slice(0, 40) : "";
  const invoiceNumber = typeof parsed.invoiceNumber === "string"
    ? parsed.invoiceNumber.trim().slice(0, 80)
    : (typeof parsed.invoice_number === "string" ? parsed.invoice_number.trim().slice(0, 80) : "");
  const currency = typeof parsed.currency === "string" && parsed.currency.trim()
    ? parsed.currency.trim().toUpperCase().slice(0, 8)
    : "USD";

  if (parsed.items !== undefined && !Array.isArray(parsed.items)) {
    return { ok: false, reason: "`items` field must be an array." };
  }

  const items = [];
  for (const rawItem of parsed.items || []) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const name = String(rawItem.name ?? rawItem.description ?? "").trim();
    if (!name) continue;
    const priceNum = rawItem.price === undefined || rawItem.price === null || rawItem.price === ""
      ? 0
      : parseMoneyNumber(rawItem.price);
    if (!Number.isFinite(priceNum) || priceNum < 0) {
      return { ok: false, reason: `Invalid item price for "${name}".` };
    }
    const category = String(rawItem.category || "General").trim() || "General";
    items.push({
      name,
      price: Math.round(priceNum * 100) / 100,
      category,
    });
  }

  return {
    ok: true,
    data: {
      store,
      total: Math.round(total * 100) / 100,
      date,
      invoiceNumber,
      currency,
      items,
    },
  };
}

/**
 * Format validated receipt/invoice JSON into natural searchable text for the
 * TF-IDF vault index so queries about store, vendor, invoice, receipt, bill,
 * date, line items, categories, or total rank accurately.
 */
export function formatReceiptForIndex(data, fileName = "") {
  const sym = data.currency === "USD" ? "$" : `${data.currency} `;
  const fmtPrice = (n) => `${sym}${Number(n || 0).toFixed(2)}`;
  const headerParts = [
    `Purchase receipt / invoice bill from ${data.store}${fileName ? ` (document ${fileName})` : ""}.`,
  ];
  if (data.invoiceNumber) headerParts.push(`Invoice number: ${data.invoiceNumber}.`);
  if (data.date) headerParts.push(`Date: ${data.date}.`);
  headerParts.push(`Total amount: ${fmtPrice(data.total)} ${data.currency}.`);

  if (data.items?.length) {
    const itemLines = data.items.map(
      (it) => `${it.name} ${fmtPrice(it.price)} (${it.category})`,
    );
    headerParts.push(`Items: ${itemLines.join("; ")}.`);
  }
  return headerParts.join(" ");
}

/** Read assistant text from either a standard JSON completion or an SSE body. */
function readCompletionContent(rawBody) {
  const text = String(rawBody || "").trim();
  if (!text) return "";
  if (text.startsWith("{")) {
    const json = JSON.parse(text);
    const msg = json?.choices?.[0]?.message;
    const content = msg?.content;
    if (typeof content === "string" && content.trim()) return content;
    if (Array.isArray(content)) {
      const joined = content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
      if (joined.trim()) return joined;
    }
    if (typeof msg?.reasoning === "string" && msg.reasoning.trim()) return msg.reasoning;
    return "";
  }
  // Fallback if a proxy forces SSE despite stream:false
  let acc = "";
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload);
      const delta = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.message?.content ?? "";
      if (typeof delta === "string") acc += delta;
    } catch {}
  }
  return acc;
}

/**
 * Build the OpenAI-compatible multimodal message content array for vision extraction.
 * @param {string[]} dataUrls
 */
export function buildVisionMessageContent(dataUrls, prompt = EXTRACTION_PROMPT) {
  return [
    { type: "text", text: prompt },
    ...dataUrls.map((url) => ({ type: "image_url", image_url: { url } })),
  ];
}

/**
 * Extract structured receipt/invoice fields + indexable text from an image or
 * scanned PDF using the configured Gemini / vision BYOK profile.
 *
 * Never throws: returns `{ ok: false, reason }` on any failure so callers can
 * fall back cleanly to filename-only indexing.
 *
 * @param {File|Blob} file
 * @param {{
 *   fetch?: typeof globalThis.fetch,
 *   visionProfile?: {router: string, model: string, apiKey: string, profileId?: string, profileName?: string},
 *   store?: object,
 *   preference?: object,
 *   loadPdfJs?: Function,
 *   createCanvas?: Function,
 *   maxPages?: number,
 *   signal?: AbortSignal,
 * }} [opts]
 */
export async function extractReceiptWithVision(file, opts = {}) {
  try {
    const kindInfo = detectVisionFileKind(file);
    if (!kindInfo) {
      return { ok: false, reason: "Unsupported file type for vision extraction." };
    }

    const vision = opts.visionProfile || resolveVisionProfile(opts);
    const needsKey = vision?.requiresApiKey !== false;
    if (!vision || !vision.router || !vision.model || (needsKey && !vision.apiKey)) {
      return { ok: false, reason: "No Gemini or Ollama vision profile is configured." };
    }

    const fetchImpl = opts.fetch || globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      return { ok: false, reason: "fetch is unavailable." };
    }

    let dataUrls = [];
    if (kindInfo.kind === "image") {
      dataUrls = [await imageFileToDataUrl(file, kindInfo.mimeType)];
    } else if (kindInfo.kind === "pdf") {
      dataUrls = await rasterizePdfToDataUrls(file, opts);
    }
    if (!dataUrls.length) {
      return { ok: false, reason: "No image pages produced from file." };
    }

    const headers = {
      "Content-Type": "application/json",
      ...(vision.apiKey ? { Authorization: `Bearer ${vision.apiKey}` } : {}),
    };
    if (/api\.anthropic\.com/i.test(vision.router)) {
      headers["anthropic-dangerous-direct-browser-access"] = "true";
    }

    const callModel = async (prompt) => {
      let resp;
      try {
        resp = await fetchImpl(`${vision.router.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: vision.model,
            messages: [{ role: "user", content: buildVisionMessageContent(dataUrls, prompt) }],
            stream: false,
          }),
          signal: opts.signal,
        });
      } catch (netErr) {
        if (isLocalOrOllamaRouter(vision.router)) {
          const origin = typeof location !== "undefined" ? location.origin : "this site";
          return { fail: {
            ok: false,
            reason: `Could not reach Ollama at ${vision.router}. Confirm Ollama is running and allow ${origin} in OLLAMA_ORIGINS.`,
          } };
        }
        throw netErr;
      }
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        const keyHint = (resp.status === 401 || resp.status === 403)
          ? ` (${vision.model}, key ${vision.apiKey ? `...${vision.apiKey.slice(-4)}` : "missing"})`
          : "";
        return { fail: { ok: false, reason: `Vision HTTP ${resp.status}${keyHint}: ${errBody.slice(0, 200)}`.trim() } };
      }
      const content = readCompletionContent(await resp.text());
      return { content, parsed: parseReceiptJson(content) };
    };

    let attempt = await callModel(EXTRACTION_PROMPT);
    if (attempt.fail) return attempt.fail;
    // A weak model may answer "unreadable" or prose on a perfectly legible receipt. Retry
    // once with a lenient prompt before giving up.
    if (!attempt.parsed.ok) {
      console.warn("[ReceiptVision] first pass failed:", attempt.parsed.reason, String(attempt.content).slice(0, 200));
      const retry = await callModel(LENIENT_EXTRACTION_PROMPT);
      if (retry.fail) return retry.fail;
      if (retry.parsed.ok) attempt = retry;
    }
    const parsed = attempt.parsed;
    if (!parsed.ok) {
      console.warn("[ReceiptVision] parse failed:", parsed.reason, String(attempt.content).slice(0, 200));
      return /^unreadable$/i.test(parsed.reason)
        ? { ok: false, reason: `The model (${vision.model}) could not read this image. Try a sharper, well-lit, full-page photo, or a stronger vision model.` }
        : parsed;
    }

    const text = formatReceiptForIndex(parsed.data, file.name || "");
    return {
      ok: true,
      data: parsed.data,
      text,
      model: vision.model,
      profileName: vision.profileName || "",
      pagesProcessed: dataUrls.length,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || String(err),
    };
  }
}
