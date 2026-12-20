#!/usr/bin/env node
/**
 * VoiceAtEase — scripts/fake-llm.mjs
 *
 * A local, zero-cost stand-in for an OpenAI-compatible LLM API. It speaks
 * just enough of POST /v1/chat/completions (streaming SSE + tool calling)
 * for voice/maria-brain.js to exercise its real "llm" path end-to-end with
 * no API key, no account, and no spend:
 *
 *   npm run fake:llm                                            # terminal 1
 *   MARIA_BRAIN=llm LLM_BASE_URL=http://127.0.0.1:11435/v1 \
 *   LLM_MODEL=fake-maria npm run proxy                          # terminal 2
 *   npm run fake:call                                           # terminal 3
 *
 * Behaviour: order/KB questions first produce a tool call (answered from the
 * same shared data as production tools); a following tool result is then
 * spoken as the final answer. Everything else gets a deterministic reply.
 * This is a test double, not Maria — swap in Ollama or any hosted
 * OpenAI-compatible model (see VOICE-BRIDGE.md) for real generation.
 */

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { lookupOrder, searchKnowledge, extractOrderId, spokenOrderNotFound } from "../maria-data.js";

const ORDER_INTENT = /\border|pedido|commande|bestellung|ord[-\s]?\d|track|ship|delivery|env[ií]o|livraison|liefer/i;
const KB_INTENT = /refund|reembolso|rembours|return|hours|horario|horaire|open|closed|contact|phone|language|idioma|langue|sprache|service|offer/i;

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return String(messages[i].content || "");
  }
  return "";
}

function toolResultFor(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "tool") {
      try { return JSON.parse(messages[i].content); } catch { return null; }
    }
  }
  return null;
}

/** Decide the fake tool call for a user turn, or null for a direct reply. */
function fakeToolCall(text) {
  const orderId = extractOrderId(text) || (ORDER_INTENT.test(text) ? "ORD001" : null);
  if (orderId && ORDER_INTENT.test(text)) {
    return { name: "orderStatusQuery", args: { orderId } };
  }
  if (KB_INTENT.test(text)) {
    return { name: "knowledgeRetriever", args: { query: text } };
  }
  return null;
}

/** Compose the final spoken answer from a tool result (or a direct reply). */
function finalAnswer(messages) {
  const result = toolResultFor(messages);
  const userText = lastUserText(messages);
  const spanish = /pedido|reembolso|horario|hola|gracias/i.test(userText);

  if (result?.order) {
    const o = result.order;
    if (spanish) {
      const statusEs = { shipped: "ha sido enviado", processing: "está en proceso", delivered: "fue entregado" }[o.status] || o.status;
      const extras = [
        o.trackingNumber ? `seguimiento ${o.trackingNumber}` : "",
        o.estimatedDelivery ? `entrega estimada el ${o.estimatedDelivery}` : "",
        o.deliveredDate ? `entregado el ${o.deliveredDate}` : "",
      ].filter(Boolean).join(", ");
      return `Su pedido ${o.orderId} ${statusEs}${extras ? `, ${extras}` : ""}.`;
    }
    return o.spoken;
  }
  if (result && result.ok === false) return result.reason || "Lo siento, no encontré esa información.";
  if (result?.knowledge) return result.knowledge;

  if (/hola|buenas/i.test(userText)) return "¡Hola! Soy Maria, su asistente de VoiceAtEase. Puedo revisar su pedido o responder preguntas sobre reembolsos y horarios.";
  if (/bonjour/i.test(userText)) return "Bonjour, je suis Maria, l'assistante VoiceAtEase. Je peux vérifier votre commande ou répondre à vos questions.";
  return "With the fake LLM I can demo order lookups and knowledge answers. Try asking about order ORD001, or our refund policy.";
}

function tokenize(text) {
  // Word-ish tokens with trailing spaces preserved, like a real LLM stream.
  return text.match(/\S+\s*/g) || [text];
}

export function createFakeLlmServer() {
  return createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "ok", fake: "llm" }));
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: "fake-maria", object: "model" }] }));
    }
    if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "not found" }));
    }

    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body;
    try { body = JSON.parse(raw || "{}"); }
    catch { res.writeHead(400, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "bad json" })); }

    const messages = body.messages || [];
    const model = body.model || "fake-maria";
    const userText = lastUserText(messages);
    const hasToolResult = messages.some((m) => m.role === "tool");
    const wantsStream = body.stream === true;

    // Tool-call round: only when tools were offered and no result yet.
    const toolCall = !hasToolResult && Array.isArray(body.tools) ? fakeToolCall(userText) : null;
    if (toolCall) {
      const id = `call_fake_${Date.now()}`;
      const payload = {
        id, object: "chat.completion", model,
        choices: [{
          index: 0,
          message: {
            role: "assistant", content: null,
            tool_calls: [{
              id, type: "function",
              function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
            }],
          },
          finish_reason: "tool_calls",
        }],
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(payload));
    }

    const answer = finalAnswer(messages);

    if (wantsStream) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      for (const token of tokenize(answer)) {
        const payload = { id: "chatcmpl-fake", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: token } }] };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      return res.end();
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      id: "chatcmpl-fake", object: "chat.completion", model,
      choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
    }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.FAKE_LLM_PORT || 11435);
  createFakeLlmServer().listen(port, () => {
    console.log(`[FakeLLM] OpenAI-compatible stub on http://127.0.0.1:${port}/v1 (model: fake-maria)`);
    console.log("[FakeLLM] Use with: MARIA_BRAIN=llm LLM_BASE_URL=http://127.0.0.1:11435/v1 LLM_MODEL=fake-maria npm run proxy");
  });
}
