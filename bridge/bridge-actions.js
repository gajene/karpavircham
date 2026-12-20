/**
 * VoiceAtEase — bridge/bridge-actions.js
 *
 * Read-only actions shared with partner agentic websites via bridge/action-bridge.html.
 * Runs in a hidden frame on VoiceAtEase's origin — never exposes private Google Drive
 * files, local vault indexes, or visitor BYOK keys.
 */

import { executeShippingTool } from "../voice/mcp-shipping.js";

const BRIDGE_KB = [
  {
    topic: "invoice extraction receipts",
    answer:
      "Karpavircham extracts vendor, date, invoice number, total, and line items from uploaded receipt/invoice images and scanned PDFs in the visitor's browser using their configured Gemini BYOK or Ollama open-weight vision model.",
  },
  {
    topic: "google drive vault folder",
    answer:
      "The TF-IDF vector index (_voiceatease_index.json) is stored inside the single Google Drive folder selected by the visitor, or locally in the browser when Drive is not connected.",
  },
  {
    topic: "services finance management",
    answer:
      "Karpavircham is a multilingual personal finance and invoice management assistant supporting voice and text queries.",
  },
  {
    topic: "languages supported multilingual",
    answer:
      "Karpavircham supports English, Spanish, French, German, Japanese, Chinese (Mandarin), and Tamil.",
  },
  {
    topic: "privacy keys local",
    answer:
      "API keys and model calls stay in the visitor's browser; nothing is sent to Karpavircham servers.",
  },
];

const BRIDGE_DEMO_ORDERS = {
  ORD001: { orderId: "ORD001", status: "shipped", estimatedDelivery: "2026-12-15", carrier: "FedEx", trackingNumber: "FDX-98765" },
  ORD002: { orderId: "ORD002", status: "processing", estimatedDelivery: "2026-12-20", notes: "Awaiting warehouse confirmation" },
  ORD003: { orderId: "ORD003", status: "delivered", deliveredDate: "2026-12-05" },
};

class BridgeActions {
  static EVERY_SITE = ["*"];

  static registerActions(actions) {
    actions.register(BridgeActions.knowledgeRetrieverAction());
    actions.register(BridgeActions.orderStatusQueryAction());
    actions.register(BridgeActions.shippingTrackShipmentAction());
  }

  static knowledgeRetrieverAction() {
    return {
      name: "knowledgeRetriever",
      description:
        "Retrieve VoiceAtEase product capabilities, supported languages, invoice extraction details, and privacy guarantees.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 500, description: "Question about VoiceAtEase capabilities or languages." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async ({ query }) => {
        const q = String(query || "").toLowerCase();
        const matches = BRIDGE_KB.filter(
          (entry) =>
            entry.topic.split(" ").some((w) => q.includes(w)) ||
            entry.answer.toLowerCase().includes(q.split(" ")[0] || ""),
        );
        if (!matches.length) {
          return { ok: true, knowledge: BRIDGE_KB.map((e) => e.answer).join(" ") };
        }
        return { ok: true, knowledge: matches.map((m) => m.answer).join("\n\n") };
      },
    };
  }

  static orderStatusQueryAction() {
    return {
      name: "orderStatusQuery",
      description: "Look up demo order status by order ID (e.g. ORD001, ORD002, ORD003).",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          orderId: { type: "string", minLength: 1, maxLength: 50, description: "Order ID to look up." },
        },
        required: ["orderId"],
        additionalProperties: false,
      },
      execute: async ({ orderId }) => {
        const order = BRIDGE_DEMO_ORDERS[String(orderId || "").trim()];
        if (!order) return { ok: false, reason: `Order "${orderId}" not found.` };
        return { ok: true, orderStatus: order };
      },
    };
  }

  static shippingTrackShipmentAction() {
    return {
      name: "shippingTrackShipment",
      description: "Track demo shipment status by tracking number or order ID.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          trackingNumber: { type: "string", minLength: 1, maxLength: 80, description: "Tracking number or order ID." },
        },
        required: ["trackingNumber"],
        additionalProperties: false,
      },
      execute: async (args) => executeShippingTool("shipping_track_shipment", args),
    };
  }
}

export const registerActions = BridgeActions.registerActions;
