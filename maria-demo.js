/**
 * VoiceAtEase — maria-demo.js
 *
 * Pure, zero-dependency responder. This is the free, offline "brain" used
 * when no LLM is configured: order lookup, then knowledge base, then a
 * language greeting. It exists so the phone bridge (voice-proxy.js) can be
 * developed and tested end-to-end locally with no API keys and no cost, and
 * so a live call degrades gracefully if the LLM is ever unreachable.
 *
 * Order/KB data lives in ./maria-data.js (shared with the LLM tools in
 * ./voice/maria-brain.js). Kept dependency-free apart from that import and
 * importable in any environment, even offline.
 */

import {
  ORDERS,
  KNOWLEDGE_BASE,
  extractOrderId,
  lookupOrder,
  searchKnowledge,
  spokenOrderNotFound,
} from "./maria-data.js";

// Back-compat views over the shared data module: id -> spoken line, and
// { topic: keywords, answer } entries, as earlier code expected.
export const DEMO_ORDERS = Object.fromEntries(Object.entries(ORDERS).map(([id, o]) => [id, o.spoken]));
export const DEMO_KB = KNOWLEDGE_BASE.map((e) => ({ topic: e.keywords, answer: e.answer }));

/**
 * Detect a non-English greeting and answer in that language, so the
 * multilingual feature is audible in the demo.
 * @param {string} utterance
 * @returns {string|null} A reply in the detected language, or null.
 */
export function detectGreetingLanguage(utterance) {
  const lower = utterance.toLowerCase();
  if (/(hola|buenos|gracias|como estas|mi pedido|donde)/.test(lower)) return "¡Hola! Soy Maria. Puedo revisar el estado de su pedido o responder preguntas. ¿Cómo le ayudo?";
  if (/(bonjour|merci|comment allez|ma commande)/.test(lower)) return "Bonjour, je suis Maria. Je peux consulter votre commande ou répondre à vos questions.";
  if (/(ni hao|你好|谢谢|xiexie)/.test(lower)) return "你好，我是 Maria。我可以帮您查询订单或解答问题。";
  if (/(kon'nichiwa|こんにちは|ありがとう|arigatou)/.test(lower)) return "こんにちは。Maria です。お荷物の追跡やご質問にお答えできます。";
  if (/(hallo|guten tag|danke|bestellung)/.test(lower)) return "Hallo, ich bin Maria. Ich kann Ihren Bestellstatus prüfen oder Fragen beantworten.";
  return null;
}

/**
 * Built-in demo responder. Order lookup, then knowledge, then language switch.
 * @param {string} utterance Caller's transcribed speech.
 * @param {{ orderId?: string }} [opts] Explicit order ID (e.g. from keypad DTMF).
 * @returns {string} Text to speak back.
 */
export function demoReply(utterance, { orderId = "" } = {}) {
  const text = utterance || "";

  // Order status lookup: explicit ID (keypad), an ORD### token, or "order" + number.
  const id = (orderId && extractOrderId(orderId)) || extractOrderId(text);
  if (id) {
    const order = lookupOrder(id);
    return order ? order.spoken : spokenOrderNotFound(id);
  }

  // Knowledge question.
  const kb = searchKnowledge(text);
  if (kb) return kb.answer;

  // Language switch greeting.
  const greeting = detectGreetingLanguage(text);
  if (greeting) return greeting;

  return "I'm sorry, I did not catch that. I can check an order status or answer a question about our services, office hours, or refund policy. What would you like to do?";
}

/**
 * Resolve an utterance to a spoken reply. Uses the real Maria endpoint when
 * provided, otherwise the demo responder. Always returns a string.
 * @param {string} utterance Caller's transcribed speech.
 * @param {{ endpoint?: string, signal?: AbortSignal, orderId?: string }} [opts]
 * @returns {Promise<string>}
 */
export async function resolveReply(utterance, { endpoint = "", signal, orderId = "" } = {}) {
  const text = utterance.trim();
  console.log(`[Maria] Caller said: "${text}"`);

  if (endpoint) {
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: text }),
        signal,
      });
      const data = await resp.json();
      const reply = data.reply || data.response || data.text || "";
      if (reply) {
        console.log(`[Maria] (via ${endpoint})`);
        return reply;
      }
      console.warn("[Maria] Endpoint returned no text; falling back to demo.");
    } catch (err) {
      if (signal?.aborted) throw err;
      console.error(`[Maria] Endpoint failed (${err.message}); falling back to demo.`);
    }
  }

  return demoReply(text, { orderId });
}
