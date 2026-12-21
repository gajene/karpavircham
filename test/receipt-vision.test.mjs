import { test } from "node:test";
import assert from "node:assert/strict";

// Minimal browser storage shims for BYOK + local vault tests.
const localMap = new Map();
const sessionMap = new Map();
globalThis.localStorage = {
  getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
  setItem: (k, v) => localMap.set(k, String(v)),
  removeItem: (k) => localMap.delete(k),
};
globalThis.sessionStorage = {
  getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
  setItem: (k, v) => sessionMap.set(k, String(v)),
  removeItem: (k) => sessionMap.delete(k),
};

import { upsertByokProfile, selectByokProfile } from "../runtime/byok.js";
import {
  DEFAULT_GEMINI_VISION_MODEL,
  DEFAULT_OLLAMA_ROUTER,
  DEFAULT_OLLAMA_VISION_MODEL,
  EXTRACTION_PROMPT,
  GEMINI_OPENAI_ROUTER,
  extractReceiptWithVision,
  formatReceiptForIndex,
  imageFileToDataUrl,
  parseReceiptJson,
  rasterizePdfToDataUrls,
  resolveVisionProfile,
  setVisionPreference,
} from "../receipt-vision.js";
import { indexUploadedFile, searchVault, vaultStatus } from "../drive-vault.js";

function resetStorage() {
  localMap.clear();
  sessionMap.clear();
}

function fakeFile(name, type, bytesOrString) {
  const bytes = typeof bytesOrString === "string"
    ? new TextEncoder().encode(bytesOrString)
    : new Uint8Array(bytesOrString);
  return {
    name,
    type,
    size: bytes.byteLength,
    lastModified: 1700000000000,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => new TextDecoder().decode(bytes),
  };
}

test("parseReceiptJson validates strict JSON, fenced invoice JSON, and rejects bad payloads", () => {
  const strict = parseReceiptJson(JSON.stringify({
    store: "Whole Foods Market",
    total: 68.45,
    date: "2026-12-10",
    items: [
      { name: "Organic Milk", price: 5.99, category: "Dairy" },
      { name: "Sourdough Bread", price: 4.5, category: "Bakery" },
    ],
  }));
  assert.equal(strict.ok, true);
  assert.equal(strict.data.store, "Whole Foods Market");
  assert.equal(strict.data.total, 68.45);
  assert.equal(strict.data.items.length, 2);

  const fencedInvoice = parseReceiptJson([
    "```json",
    JSON.stringify({
      vendor: "Acme Cloud Hosting",
      total: "$1,249.50",
      date: "2026-12-18",
      invoiceNumber: "INV-2026-99",
      currency: "usd",
      items: [{ name: "Dedicated Server Plan", price: "$1,199.50", category: "Hosting" }],
    }),
    "```",
  ].join("\n"));
  assert.equal(fencedInvoice.ok, true);
  assert.equal(fencedInvoice.data.store, "Acme Cloud Hosting");
  assert.equal(fencedInvoice.data.total, 1249.5);
  assert.equal(fencedInvoice.data.invoiceNumber, "INV-2026-99");
  assert.equal(fencedInvoice.data.currency, "USD");

  assert.equal(parseReceiptJson("not json at all").ok, false);
  assert.equal(parseReceiptJson('{"error":"unreadable"}').ok, false);
  assert.equal(parseReceiptJson('{"store":"","total":10,"items":[]}').ok, false);
  assert.equal(parseReceiptJson('{"store":"Shop","total":"free","items":[]}').ok, false);
});

test("extractReceiptWithVision encodes image to base64 data URL and sends multimodal payload to Gemini", async () => {
  resetStorage();
  upsertByokProfile({
    id: "gem-1",
    name: "Google AI Studio",
    router: GEMINI_OPENAI_ROUTER,
    model: DEFAULT_GEMINI_VISION_MODEL,
    key: "AIzaSyTestGeminiFreeTierKey123",
  });

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const file = fakeFile("acme-invoice.png", "image/png", pngBytes);
  const dataUrl = await imageFileToDataUrl(file);
  assert.match(dataUrl, /^data:image\/png;base64,/);

  const calls = [];
  const stubFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            store: "Acme Supplies Inc.",
            total: 312.75,
            date: "2026-12-19",
            invoiceNumber: "INV-8841",
            items: [
              { name: "Ergonomic Desk Lamp", price: 112.75, category: "Hardware" },
              { name: "Standing Desk Converter", price: 200.00, category: "Furniture" },
            ],
          }),
        },
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const result = await extractReceiptWithVision(file, { fetch: stubFetch });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${GEMINI_OPENAI_ROUTER}/chat/completions`);
  assert.equal(calls[0].init.headers.Authorization, "Bearer AIzaSyTestGeminiFreeTierKey123");
  assert.equal(calls[0].body.model, DEFAULT_GEMINI_VISION_MODEL);

  const content = calls[0].body.messages[0].content;
  assert.equal(content.length, 2);
  assert.deepEqual(content[0], { type: "text", text: EXTRACTION_PROMPT });
  assert.equal(content[1].type, "image_url");
  assert.equal(content[1].image_url.url, dataUrl);

  assert.match(result.text, /Acme Supplies Inc\./);
  assert.match(result.text, /INV-8841/);
  assert.match(result.text, /\$312\.75/);
  assert.match(result.text, /Ergonomic Desk Lamp/);
});

test("rasterizePdfToDataUrls + extractReceiptWithVision rasterizes scanned PDF pages via pdf.js", async () => {
  resetStorage();
  upsertByokProfile({
    id: "gem-pdf",
    name: "Google AI Studio",
    router: GEMINI_OPENAI_ROUTER,
    model: DEFAULT_GEMINI_VISION_MODEL,
    key: "AQ.TestGeminiStudioKey456",
  });

  const renderedPages = [];
  const stubLoadPdfJs = async () => ({
    getDocument: ({ data }) => {
      assert.ok(data instanceof Uint8Array && data.byteLength > 0);
      return {
        promise: Promise.resolve({
          numPages: 3,
          getPage: async (n) => ({
            getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
            render: ({ canvasContext }) => {
              renderedPages.push(n);
              canvasContext.drawnPage = n;
              return { promise: Promise.resolve() };
            },
          }),
          destroy: async () => {},
        }),
      };
    },
  });

  const stubCreateCanvas = (w, h) => {
    const ctx = { width: w, height: h, drawnPage: 0 };
    return {
      width: w,
      height: h,
      getContext: (kind) => (kind === "2d" ? ctx : null),
      toDataURL: (mime) => `data:${mime};base64,FAKE_PAGE_${ctx.drawnPage}`,
    };
  };

  const scannedPdf = fakeFile("scanned-receipt.pdf", "application/pdf", "%PDF-1.4\n%scanned-image-only\n%%EOF");
  const urls = await rasterizePdfToDataUrls(scannedPdf, {
    maxPages: 2,
    loadPdfJs: stubLoadPdfJs,
    createCanvas: stubCreateCanvas,
  });
  assert.deepEqual(urls, [
    "data:image/jpeg;base64,FAKE_PAGE_1",
    "data:image/jpeg;base64,FAKE_PAGE_2",
  ]);
  assert.deepEqual(renderedPages, [1, 2]);

  let sentContent = null;
  const vr = await extractReceiptWithVision(scannedPdf, {
    maxPages: 2,
    loadPdfJs: stubLoadPdfJs,
    createCanvas: stubCreateCanvas,
    fetch: async (_url, init) => {
      sentContent = JSON.parse(init.body).messages[0].content;
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              store: "Trader Joe's",
              total: 42.15,
              date: "2026-12-03",
              items: [{ name: "Cold Brew Coffee", price: 5.49, category: "Beverages" }],
            }),
          },
        }],
      }), { status: 200 });
    },
  });
  assert.equal(vr.ok, true);
  assert.equal(vr.pagesProcessed, 2);
  assert.equal(sentContent.length, 3); // 1 prompt + 2 rasterized JPEG pages
  assert.equal(sentContent[1].image_url.url, "data:image/jpeg;base64,FAKE_PAGE_1");
  assert.equal(sentContent[2].image_url.url, "data:image/jpeg;base64,FAKE_PAGE_2");
});

test("resolveVisionProfile defaults to Gemini, avoids non-vision profiles in Auto, and respects explicit Settings choices", () => {
  resetStorage();

  // Only a non-vision Groq profile saved: Auto must NOT silently spend it.
  upsertByokProfile({
    id: "groq-1",
    name: "Groq",
    router: "https://api.groq.com/openai/v1",
    model: "openai/gpt-oss-120b",
    key: "gsk_test_non_vision",
  });
  assert.equal(resolveVisionProfile(), null);

  // Add a Gemini profile while keeping Groq selected for chat: Auto finds Gemini!
  upsertByokProfile(
    {
      id: "gemini-1",
      name: "Google AI Studio",
      router: GEMINI_OPENAI_ROUTER,
      model: DEFAULT_GEMINI_VISION_MODEL,
      key: "AIzaSySavedGeminiKey",
    },
    { select: false },
  );
  selectByokProfile("groq-1");
  const autoResolved = resolveVisionProfile();
  assert.equal(autoResolved?.profileId, "gemini-1");
  assert.equal(autoResolved?.model, DEFAULT_GEMINI_VISION_MODEL);

  // Explicit profile selection + model override in Settings.
  upsertByokProfile(
    {
      id: "or-vision",
      name: "OpenRouter",
      router: "https://openrouter.ai/api/v1",
      model: "meta/muse-ember-1.1:free",
      key: "sk-or-v1-testkey",
    },
    { select: false },
  );
  setVisionPreference({ mode: "profile", profileId: "or-vision", model: "google/gemini-2.5-flash" });
  const pinned = resolveVisionProfile();
  assert.equal(pinned?.profileId, "or-vision");
  assert.equal(pinned?.router, "https://openrouter.ai/api/v1");
  assert.equal(pinned?.model, "google/gemini-2.5-flash");

  // Explicit disable turns vision off even when Gemini is saved.
  setVisionPreference({ mode: "disabled" });
  assert.equal(resolveVisionProfile(), null);
});

test("resolveVisionProfile supports any selected vision-capable provider (OpenRouter, OpenAI, etc.) in Auto mode", () => {
  resetStorage();
  upsertByokProfile({
    id: "or-vl",
    name: "OpenRouter VL",
    router: "https://openrouter.ai/api/v1",
    model: "nvidia/nemotron-3.5-super-vl:free",
    key: "sk-or-v1-testkey",
  });
  const vl = resolveVisionProfile();
  assert.equal(vl?.profileId, "or-vl");
  assert.equal(vl?.model, "nvidia/nemotron-3.5-super-vl:free");

  upsertByokProfile({
    id: "or-gemma4",
    name: "OpenRouter Gemma 4",
    router: "https://openrouter.ai/api/v1",
    model: "google/gemma-4-31b-it:free",
    key: "sk-or-v1-testkey",
  });
  const g4 = resolveVisionProfile();
  assert.equal(g4?.profileId, "or-gemma4");
  assert.equal(g4?.model, "google/gemma-4-31b-it:free");

  upsertByokProfile({
    id: "openai-4o",
    name: "OpenAI",
    router: "https://api.openai.com/v1",
    model: "gpt-4o",
    key: "sk-test-openai",
  });
  const oai = resolveVisionProfile();
  assert.equal(oai?.profileId, "openai-4o");
  assert.equal(oai?.model, "gpt-4o");
});

test("indexUploadedFile indexes uploaded invoice images via Gemini vision so Maria can search them, with honest fallback", async () => {
  resetStorage();
  const invoiceImg = fakeFile("vendor-invoice-dec.jpg", "image/jpeg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));

  // 1. No vision key configured -> honest filename-only fallback.
  const fallbackRes = await indexUploadedFile(invoiceImg, { interactive: false });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.extractedViaAi, false);
  assert.equal(fallbackRes.chunkCount, 1);

  // 2. Configure Gemini BYOK -> vision extracts structured text and searchVault answers agent queries!
  resetStorage();
  upsertByokProfile({
    id: "gem-live",
    name: "Google AI Studio",
    router: GEMINI_OPENAI_ROUTER,
    model: DEFAULT_GEMINI_VISION_MODEL,
    key: "AIzaSyInvoiceTestKey",
  });

  let fetchCalls = 0;
  const stubFetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            store: "Northwind Logistics",
            total: 485.00,
            date: "2026-12-14",
            invoiceNumber: "NW-772",
            items: [
              { name: "Express Pallet Freight", price: 425.00, category: "Shipping" },
              { name: "Fuel Surcharge", price: 60.00, category: "Fees" },
            ],
          }),
        },
      }],
    }), { status: 200 });
  };

  const aiRes = await indexUploadedFile(invoiceImg, {
    interactive: false,
    vision: { fetch: stubFetch },
  });
  assert.equal(aiRes.ok, true);
  assert.equal(aiRes.extractedViaAi, true);
  assert.equal(aiRes.receipt?.store, "Northwind Logistics");
  assert.equal(fetchCalls, 1);

  const hit = await searchVault("How much was the Northwind Logistics invoice total and freight?");
  assert.equal(hit.ok, true);
  assert.equal(hit.hits[0].document, "vendor-invoice-dec.jpg");
  assert.match(hit.hits[0].excerpt, /\$485\.00/);
  assert.match(hit.hits[0].excerpt, /Express Pallet Freight/);

  const status = await vaultStatus();
  assert.equal(status.documents[0].extractedViaAi, true);

  // 3. Files that already have readable text do NOT call the vision API.
  const textReceipt = fakeFile("plain-receipt.txt", "text/plain", "Corner Bakery total $14.20 for coffee and croissant.");
  const txtRes = await indexUploadedFile(textReceipt, {
    interactive: false,
    vision: { fetch: stubFetch },
  });
  assert.equal(txtRes.ok, true);
  assert.equal(txtRes.extractedViaAi, false);
  assert.equal(fetchCalls, 1);

  // 4. Vision API error falls back cleanly to filename-only indexing without failing upload.
  const brokenImg = fakeFile("blurry-photo.png", "image/png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  const errRes = await indexUploadedFile(brokenImg, {
    interactive: false,
    vision: { fetch: async () => new Response("rate limited", { status: 429 }) },
  });
  assert.equal(errRes.ok, true);
  assert.equal(errRes.extractedViaAi, false);
  assert.equal(formatReceiptForIndex({ store: "Shop", total: 5, date: "", invoiceNumber: "", currency: "USD", items: [] }).includes("$5.00"), true);
});

test("Ollama open-weight vision profiles (with no API key) and explicit Ollama mode extract and index invoices", async () => {
  resetStorage();

  // 1. A text-only Ollama profile in BYOK does NOT trigger vision in Auto mode.
  upsertByokProfile({
    id: "ollama-text",
    name: "Local LLM",
    router: DEFAULT_OLLAMA_ROUTER,
    model: "llama3.2:3b",
    key: "",
  });
  assert.equal(resolveVisionProfile(), null);

  // 2. An Ollama open-weight vision profile (no API key!) IS auto-selected.
  upsertByokProfile({
    id: "ollama-vl",
    name: "Local LLM",
    router: DEFAULT_OLLAMA_ROUTER,
    model: "qwen2.5vl:7b",
    key: "",
  });
  const autoOllama = resolveVisionProfile();
  assert.equal(autoOllama?.providerKind, "ollama");
  assert.equal(autoOllama?.requiresApiKey, false);
  assert.equal(autoOllama?.router, DEFAULT_OLLAMA_ROUTER);
  assert.equal(autoOllama?.model, "qwen2.5vl:7b");

  // 3. Explicit "ollama" mode in Settings works with custom URL + model even without a BYOK profile.
  resetStorage();
  setVisionPreference({
    mode: "ollama",
    ollamaUrl: "http://127.0.0.1:11434/v1/",
    model: DEFAULT_OLLAMA_VISION_MODEL,
  });
  const explicitOllama = resolveVisionProfile();
  assert.equal(explicitOllama?.router, "http://127.0.0.1:11434/v1");
  assert.equal(explicitOllama?.model, DEFAULT_OLLAMA_VISION_MODEL);
  assert.equal(explicitOllama?.requiresApiKey, false);

  const calls = [];
  const stubOllamaFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            store: "Local Hardware Co.",
            total: 94.5,
            date: "2026-12-19",
            invoiceNumber: "LH-402",
            items: [{ name: "NVMe SSD 1TB", price: 94.5, category: "Hardware" }],
          }),
        },
      }],
    }), { status: 200 });
  };

  const img = fakeFile("hardware-invoice.png", "image/png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  const res = await indexUploadedFile(img, {
    interactive: false,
    vision: { fetch: stubOllamaFetch },
  });
  assert.equal(res.ok, true);
  assert.equal(res.extractedViaAi, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal("Authorization" in calls[0].init.headers, false);
  assert.equal(calls[0].body.model, DEFAULT_OLLAMA_VISION_MODEL);

  const hit = await searchVault("What did I spend at Local Hardware Co. on the NVMe SSD?");
  assert.equal(hit.ok, true);
  assert.equal(hit.hits[0].document, "hardware-invoice.png");
  assert.match(hit.hits[0].excerpt, /\$94\.50/);

  // Broad/recency query with words not in the chunk still returns the recent in-scope invoice.
  const recentHit = await searchVault("recent buying summary");
  assert.equal(recentHit.ok, true);
  assert.equal(recentHit.hits[0].document, "hardware-invoice.png");
  assert.match(recentHit.hits[0].excerpt, /\$94\.50/);
});

test("LlmClient supports keyless Ollama inference (local or tunnel) with gemma3 and tool-unsupported fallback", async () => {
  const { LlmClient, isKeylessLocalRouter } = await import("../runtime/llm.js");
  const { isPublishedModel } = await import("../runtime/model.js");
  assert.equal(isKeylessLocalRouter("http://localhost:11434/v1"), true);
  assert.equal(isKeylessLocalRouter("https://demo.trycloudflare.com/v1"), true);
  assert.equal(isKeylessLocalRouter("https://openrouter.ai/api/v1"), false);
  assert.equal(isPublishedModel("gemma3", ["gemma3:latest"]), true);
  assert.equal(isPublishedModel("gemma4", ["gemma4:latest"]), true);

  const origFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, headers: init.headers, body });
    if (body.tools) {
      return new Response(
        JSON.stringify({ error: { message: "registry.ollama.ai/library/gemma3:latest does not support tools" } }),
        { status: 400 },
      );
    }
    const sse = 'data: {"model":"gemma3","choices":[{"delta":{"content":"Hello from gemma3!"}}]}\n\ndata: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const client = new LlmClient({ baseUrl: "http://localhost:11434/v1", apiKey: "" });
    const res = await client.chat({
      model: "gemma3",
      messages: [{ role: "user", content: "Hi" }],
      tools: [{ type: "function", function: { name: "testTool", parameters: { type: "object", properties: {} } } }],
    });
    assert.equal(res.content, "Hello from gemma3!");
    assert.equal(seen.length, 1);
    assert.equal("tools" in seen[0].body, false);
    assert.equal("Authorization" in seen[0].headers, false);

    // Unknown model that rejects tools with HTTP 400 retries without tools and caches it.
    seen.length = 0;
    const res2 = await client.chat({
      model: "custom-open-model",
      messages: [{ role: "user", content: "Hi" }],
      tools: [{ type: "function", function: { name: "testTool", parameters: { type: "object", properties: {} } } }],
    });
    assert.equal(res2.content, "Hello from gemma3!");
    assert.equal(seen.length, 2);
    assert.equal(Boolean(seen[0].body.tools), true);
    assert.equal("tools" in seen[1].body, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});
