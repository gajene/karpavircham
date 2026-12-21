/**
 * Read-only carrier shipment data and bridge actions for the 2nd-origin
 * Karpavircham Carrier & Delivery peer agent.
 */

const SHIPMENTS = {
  TRK9001: {
    tracking_id: "TRK9001",
    order_id: "ORD001",
    carrier: "SwiftPost",
    status: "Delivered",
    location: "Front porch — San Jose, CA",
    eta: "2026-12-18",
    updated_at: "2026-12-18T14:22:00Z",
  },
  TRK9002: {
    tracking_id: "TRK9002",
    order_id: "ORD002",
    carrier: "Pacific Freight",
    status: "In Transit",
    location: "Oakland Distribution Hub, CA",
    eta: "2026-12-23",
    updated_at: "2026-12-21T09:15:00Z",
  },
  TRK9003: {
    tracking_id: "TRK9003",
    order_id: "ORD003",
    carrier: "MetroCourier",
    status: "Out for Delivery",
    location: "Local Courier Van #14",
    eta: "Today by 19:00",
    updated_at: "2026-12-21T11:40:00Z",
  },
};

function findShipment(query) {
  const key = String(query || "").trim().toUpperCase();
  if (!key) return null;
  if (SHIPMENTS[key]) return SHIPMENTS[key];
  return Object.values(SHIPMENTS).find((s) => s.order_id === key) || null;
}

export function registerActions(actions, { callerOrigins = ["*"] } = {}) {
  actions.register({
    name: "trackShipment",
    description: "Look up live carrier shipment status, location, and ETA by tracking_id (TRK9001–TRK9003) or order_id (ORD001–ORD003).",
    sideEffect: "read",
    availability: "bridge",
    callerOrigins,
    parameters: {
      type: "object",
      properties: {
        tracking_id: { type: "string", description: "Tracking or order ID (e.g., TRK9002 or ORD002)." },
      },
      required: ["tracking_id"],
    },
    handler: async ({ tracking_id }) => {
      const hit = findShipment(tracking_id);
      if (!hit) {
        return {
          found: false,
          query: String(tracking_id || ""),
          message: `No shipment found for "${tracking_id}". Known demo IDs: TRK9001 (ORD001), TRK9002 (ORD002), TRK9003 (ORD003).`,
        };
      }
      return { found: true, source: "carrier-peer-origin", shipment: hit };
    },
  });

  actions.register({
    name: "listShipments",
    description: "List all active and recent carrier shipments tracked by this peer carrier site.",
    sideEffect: "read",
    availability: "bridge",
    callerOrigins,
    parameters: { type: "object", properties: {} },
    handler: async () => ({
      source: "carrier-peer-origin",
      shipments: Object.values(SHIPMENTS),
    }),
  });
}
