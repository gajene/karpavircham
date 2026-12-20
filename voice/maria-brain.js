/**
 * VoiceAtEase — voice/maria-brain.js
 *
 * Maria's server-side phone brain, behind one streaming interface:
 *
 *   const brain = createBrain(config);
 *   for await (const chunk of brain({ utterance, history, lang, signal })) { ... }
 *
 * Providers (config.mode):
 *   "demo"     Zero-cost offline responder (../maria-demo.js). Default.
 *              No keys, no network — the local-development and fallback brain.
 *   "llm"      Any OpenAI-compatible chat API with streaming + tool calling:
 *              a local Ollama (free), the local fake LLM (scripts/fake-llm.mjs),
 *              OpenRouter free models, Otari, OpenAI, ... Base URL, model and
 *              key come from env. Orders/KB are served by real server-side
 *              tools over the shared data module — the model never invents them.
 *   "endpoint" Legacy MARIA_ENDPOINT: POST { request } -> { reply }.
 *
 * Every provider yields text chunks as they become available so the
 * ConversationRelay handler can stream first audio quickly, and every
 * provider honours the AbortSignal so a caller interrupt stops generation.
 */

import { demoReply, resolveReply } from "../maria-demo.js";
import { lookupOrder, searchKnowledge, spokenOrderNotFound } from "../maria-data.js";
import { ALL_MCP_TOOLS, executeMcpTool } from "./mcp-hub.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Split a complete reply into speakable sentence chunks. Joining the chunks
 * reproduces the input (modulo surrounding whitespace), trailing spaces kept.
 * @param {string} text
 * @returns {string[]}
 */
export function chunkSpokenText(text) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  const parts = clean.match(/[^.!?]+[.!?]+["')\]]*\s*|\S+\s*$/g) || [clean];
  return parts.filter((p) => p.trim());
}

/** Tool definitions offered to LLM providers (same names as the web actions). */
export const MARIA_TOOLS = [
  {
    type: "function",
    function: {
      name: "orderStatusQuery",
      description:
        "Look up the status of a VoiceAtEase order by its order ID (for example ORD001). Call this whenever the caller asks about an order, a delivery, shipping, or tracking.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["orderId"],
        properties: {
          orderId: { type: "string", description: "The order ID to look up, for example ORD001." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "knowledgeRetriever",
      description:
        "Retrieve a VoiceAtEase knowledge-base answer (office hours, refund policy, services, languages, contact, shipping). Call this before answering any general factual question.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: { type: "string", description: "The caller's question, in their words." },
        },
      },
    },
  },
  ...ALL_MCP_TOOLS.map(t => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema
    }
  }))
];

/**
 * Execute one Maria tool call. Exported for tests and the fake LLM server.
 * @param {string} name tool name (orderStatusQuery | knowledgeRetriever)
 * @param {object} args parsed arguments
 * @returns {object} JSON-serializable tool result
 */
export function executeTool(name, args = {}) {
  if (name === "orderStatusQuery") {
    const order = lookupOrder(args.orderId || "");
    if (!order) return { ok: false, reason: spokenOrderNotFound(String(args.orderId || "unknown order")) };
    return { ok: true, order };
  }
  if (name === "knowledgeRetriever") {
    const entry = searchKnowledge(args.query || "");
    if (!entry) return { ok: false, reason: "No relevant knowledge found." };
    return { ok: true, knowledge: entry.answer };
  }
  if (name.startsWith("shipping_") || name.startsWith("drive_")) {
    // Synchronous wrapper or executeMcpTool call
    // Since executeTool can be async or handle promises:
    return executeMcpTool(name, args);
  }
  return { ok: false, reason: `Unknown tool ${name}` };
}

const SYSTEM_PROMPT = [
  "You are Maria, a multilingual voice concierge for VoiceAtEase, speaking on a phone call.",
  "Answer in the caller's language (given in the context) in 2-3 short spoken sentences: plain text only, no markdown, lists, or URLs.",
  "Facts about orders, shipping tracking, grocery bills, and company policy must come only from tool results. Never invent an order status, tracking number, date, spending total, or policy.",
  "If the caller asks about an order, delivery, shipping or tracking, call orderStatusQuery or shipping_track_shipment. For office hours, refunds, services, languages or contact, call knowledgeRetriever. For grocery bills, receipts, uploaded documents, or spending analysis, call drive_list_grocery_bills, drive_upload_grocery_bill, or drive_spending_summary.",
  "If a tool result does not answer the question, say so honestly and offer the phone number 1-800-555-0199.",
  "Keep replies brief and warm, suitable for text-to-speech. End with a short offer to help further only when natural.",
].join(" ");

/** Rough "this will need a tool lookup" check, used for the optional filler. */
function looksLikeLookup(text) {
  return /\border|pedido|commande|bestellung|ord[-\s]?\d|refund|reembolso|rembours|hours|horario|horaire|track|ship|delivery|env[ií]o|livraison/i.test(text || "");
}

/**
 * Create a streaming brain function.
 * @param {object} [config]
 * @param {"demo"|"llm"|"endpoint"} [config.mode="demo"]
 * @param {string} [config.llmBaseUrl="http://127.0.0.1:11435/v1"] OpenAI-compatible base URL.
 * @param {string} [config.llmApiKey=""] Bearer key (ignored by local servers).
 * @param {string} [config.llmModel="fake-maria"]
 * @param {string} [config.mariaEndpoint=""] for mode "endpoint"
 * @param {number} [config.chunkDelayMs=0] pause between demo/endpoint sentence
 *   chunks; >0 makes interrupts observable in local tests. Production: 0.
 * @param {string} [config.filler=""] optional first chunk in llm mode for
 *   lookup-like questions, spoken while tools run (e.g. "Let me check that for you. ").
 * @returns {(ctx: {utterance: string, history?: Array<{role:string,text:string}>, lang?: string, orderId?: string, signal?: AbortSignal}) => AsyncGenerator<string>}
 */
export function createBrain(config = {}) {
  const mode = config.mode || "demo";
  const llmBaseUrl = (config.llmBaseUrl || "http://127.0.0.1:11435/v1").replace(/\/$/, "");
  const llmApiKey = config.llmApiKey || "";
  const llmModel = config.llmModel || "fake-maria";
  const mariaEndpoint = config.mariaEndpoint || "";
  const chunkDelayMs = config.chunkDelayMs || 0;
  const filler = config.filler || "";

  async function* yieldChunks(text, signal) {
    const chunks = chunkSpokenText(text);
    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) return;
      yield chunks[i];
      if (chunkDelayMs > 0 && i < chunks.length - 1) {
        await sleep(chunkDelayMs);
        if (signal?.aborted) return;
      }
    }
  }

  async function postChat(body, signal) {
    const resp = await fetch(`${llmBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(llmApiKey ? { Authorization: `Bearer ${llmApiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!resp.ok) throw new Error(`LLM ${resp.status} ${await resp.text().catch(() => "")}`.trim());
    return resp;
  }

  async function* streamLlm({ utterance, history, lang, orderId, signal }) {
    const messages = [
      { role: "system", content: `${SYSTEM_PROMPT} Caller language: ${lang || "en-US"}.` },
      ...(history || []).slice(-10).map((h) => ({ role: h.role, content: h.text })),
      {
        role: "user",
        content: orderId
          ? `${utterance} (The caller entered order ${orderId} on the keypad.)`
          : utterance,
      },
    ];

    if (filler && looksLikeLookup(utterance)) yield filler;

    // Round 1 (non-streaming): let the model call tools so facts stay grounded.
    const first = await (await postChat({ model: llmModel, messages, tools: MARIA_TOOLS, tool_choice: "auto", stream: false }, signal)).json();
    const replyMessage = first?.choices?.[0]?.message;
    const toolCalls = replyMessage?.tool_calls || [];
    if (toolCalls.length) {
      messages.push(replyMessage);
      for (const call of toolCalls) {
        let args = {};
        try { args = JSON.parse(call.function?.arguments || "{}"); } catch { args = {}; }
        let result = executeTool(call.function?.name, args);
        if (result && typeof result.then === "function") result = await result;
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    } else if (typeof replyMessage?.content === "string" && replyMessage.content.trim()) {
      // Model answered directly without tools — speak it in chunks.
      yield* yieldChunks(replyMessage.content, signal);
      return;
    }

    // Round 2 (streaming): speak the composed answer token by token.
    const resp = await postChat({ model: llmModel, messages, stream: true }, signal);
    yield* streamSseContent(resp, signal);
  }

  async function* streamReply({ utterance, history = [], lang = "en-US", orderId = "", signal }) {
    try {
      if (mode === "llm") {
        yield* streamLlm({ utterance, history, lang, orderId, signal });
        return;
      }
      if (mode === "endpoint") {
        const text = await resolveReply(utterance, { endpoint: mariaEndpoint, signal, orderId });
        yield* yieldChunks(text, signal);
        return;
      }
      // demo (default): fully offline, zero cost, always available.
      yield* yieldChunks(demoReply(utterance, { orderId }), signal);
    } catch (err) {
      if (signal?.aborted) return; // caller interrupted — stop silently.
      console.error(`[MariaBrain] ${mode} brain failed (${err.message}); falling back to demo.`);
      yield* yieldChunks(demoReply(utterance, { orderId }), signal);
    }
  }

  return streamReply;
}

/** Parse an OpenAI-style SSE stream, yielding delta.content tokens as they arrive. */
export async function* streamSseContent(response, signal) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const parsed = JSON.parse(data);
          const token = parsed?.choices?.[0]?.delta?.content;
          if (token) yield token;
        } catch { /* keep-alive / partial JSON lines are ignored */ }
      }
    }
  } finally {
    if (signal?.aborted) await reader.cancel().catch(() => {});
  }
}
