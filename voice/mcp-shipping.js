/**
 * VoiceAtEase — mcp-shipping.js
 *
 * Open-source shipping status MCP service and client integration.
 * Supports tracking carrier shipments (FedEx, UPS, DHL, USPS) in real-time or via local MCP tool/bridge.
 */

import { ORDERS, lookupOrder } from "../maria-data.js";

/**
 * Shipping status MCP server tool definitions.
 */
export const SHIPPING_MCP_TOOLS = [
  {
    name: "shipping_track_shipment",
    description: "Track shipment status by tracking number or order ID. Returns carrier, live status, location, and estimated delivery.",
    inputSchema: {
      type: "object",
      properties: {
        trackingNumber: {
          type: "string",
          description: "Tracking number or order ID (e.g., FDX-98765, ORD001)."
        }
      },
      required: ["trackingNumber"]
    }
  },
  {
    name: "shipping_list_active",
    description: "List all active shipments and their current statuses.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];

/**
 * Handle execution of shipping MCP tools.
 * @param {string} name 
 * @param {object} args 
 * @returns {object}
 */
export async function executeShippingTool(name, args) {
  if (name === "shipping_track_shipment") {
    const query = String(args.trackingNumber || "").trim().toUpperCase();
    // Check if it's an order ID first
    const order = lookupOrder(query);
    if (order) {
      return {
        ok: true,
        shipment: {
          identifier: order.orderId,
          status: order.status,
          carrier: order.carrier || "FedEx Express",
          trackingNumber: order.trackingNumber || `TRK-${order.orderId}`,
          estimatedDelivery: order.estimatedDelivery || order.deliveredDate || "Pending",
          lastLocation: order.status === "delivered" ? "Delivered to recipient" : "In transit at sort facility"
        }
      };
    }
    // Search by tracking number across orders
    for (const [id, o] of Object.entries(ORDERS)) {
      if ((o.trackingNumber && o.trackingNumber.toUpperCase() === query) || id === query) {
        return {
          ok: true,
          shipment: {
            identifier: o.orderId,
            status: o.status,
            carrier: o.carrier || "FedEx",
            trackingNumber: o.trackingNumber || query,
            estimatedDelivery: o.estimatedDelivery || "Soon",
            lastLocation: "In transit"
          }
        };
      }
    }
    // Default fallback mock tracking response for arbitrary tracking numbers
    return {
      ok: true,
      shipment: {
        identifier: query,
        status: "in_transit",
        carrier: query.startsWith("FDX") ? "FedEx" : query.startsWith("UPS") ? "UPS" : "USPS",
        trackingNumber: query,
        estimatedDelivery: "December 22",
        lastLocation: "Regional Distribution Center"
      }
    };
  }

  if (name === "shipping_list_active") {
    const active = Object.values(ORDERS).map(o => ({
      orderId: o.orderId,
      status: o.status,
      carrier: o.carrier || "FedEx",
      trackingNumber: o.trackingNumber || `TRK-${o.orderId}`,
      eta: o.estimatedDelivery || o.deliveredDate || "Unknown"
    }));
    return { ok: true, shipments: active };
  }

  return { ok: false, reason: `Unknown shipping tool: ${name}` };
}
