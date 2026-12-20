/**
 * VoiceAtEase — maria-data.js
 *
 * Single server-side source of truth for Maria's demo business data: orders
 * and knowledge-base answers. Used by the phone brain (voice/maria-brain.js)
 * and the zero-cost demo responder (maria-demo.js), so the phone channel can
 * never disagree with itself.
 *
 * Note: site-actions.js (browser) still carries its own copy of this demo
 * data for the Cognizant runtime. The values are identical on purpose; unify
 * them before the Cognizant freeze if that copy is ever refactored.
 */

/** Demo orders, keyed by normalized order ID. `spoken` is what Maria says. */
export const ORDERS = {
  ORD001: {
    orderId: "ORD001",
    status: "shipped",
    carrier: "FedEx",
    trackingNumber: "FDX-98765",
    estimatedDelivery: "December 15",
    spoken:
      "Your order ORD001 has shipped via FedEx, tracking FDX-98765, estimated delivery December 15.",
  },
  ORD002: {
    orderId: "ORD002",
    status: "processing",
    estimatedDelivery: "December 20",
    notes: "Awaiting warehouse confirmation",
    spoken:
      "Your order ORD002 is being processed. It is awaiting warehouse confirmation, with delivery around December 20.",
  },
  ORD003: {
    orderId: "ORD003",
    status: "delivered",
    deliveredDate: "December 5",
    spoken: "Your order ORD003 was delivered on December 5. Thank you for your business.",
  },
};

/** Knowledge base: keyword topics mapped to a short spoken answer. */
export const KNOWLEDGE_BASE = [
  {
    keywords: ["office", "hours", "open", "closed"],
    answer:
      "We are open Monday to Friday, 9am to 6pm EST. Closed on weekends and major holidays.",
  },
  {
    keywords: ["refund", "return", "money", "back"],
    answer:
      "We refund within 14 days of delivery. Call 1-800-555-0199 to start. Refunds take 5 to 7 business days.",
  },
  {
    keywords: ["service", "services", "offer", "provide", "do you"],
    answer:
      "VoiceAtEase offers multilingual voice support, order status lookups, and general business information.",
  },
  {
    keywords: ["language", "speak", "translate", "spanish", "french", "chinese", "japanese", "german"],
    answer:
      "I speak English, Spanish, French, Chinese, Japanese, and German. Tell me your language and I'll switch.",
  },
  {
    keywords: ["contact", "phone", "reach", "call", "help"],
    answer: "You can reach us at 1-800-555-0199, Monday to Friday, 9am to 6pm EST.",
  },
  {
    keywords: ["ship", "delivery", "track", "arrive", "shipping"],
    answer:
      "Most orders ship within two business days by FedEx. If you give me your order number, kind of like ORD001, I can check its tracking and estimated delivery for you.",
  },
];

/**
 * Normalize anything order-like ("ord-001", "ORD 001", "order 1") to an
 * order ID. Returns null when no order ID can be found in the text.
 * @param {string} text
 * @returns {string|null} e.g. "ORD001"
 */
export function extractOrderId(text) {
  if (!text) return null;
  const direct = text.match(/ord[-\s]?(\d{1,3})/i);
  if (direct) return `ORD${direct[1].padStart(3, "0")}`;
  if (/\border\b/i.test(text)) {
    const bare = text.match(/\b(\d{1,3})\b/);
    if (bare) return `ORD${bare[1].padStart(3, "0")}`;
  }
  return null;
}

/**
 * Look up an order by ID (loose input is normalized first).
 * @param {string} orderId
 * @returns {object|null} the ORDERS entry, or null when unknown
 */
export function lookupOrder(orderId) {
  const id = extractOrderId(String(orderId || ""));
  return id ? ORDERS[id] || null : null;
}

/** Spoken line for an unknown order ID. */
export function spokenOrderNotFound(orderId) {
  return `I could not find order ${orderId}. Could you say the order number again, or contact us at 1-800-555-0199?`;
}

/**
 * Find the first knowledge-base entry whose keywords match the text.
 * @param {string} text
 * @returns {{keywords: string[], answer: string}|null}
 */
export function searchKnowledge(text) {
  const lower = String(text || "").toLowerCase();
  return KNOWLEDGE_BASE.find((entry) => entry.keywords.some((w) => lower.includes(w))) || null;
}
