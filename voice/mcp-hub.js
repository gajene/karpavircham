/**
 * VoiceAtEase — mcp-hub.js
 *
 * Hub that aggregates Shipping status MCP and Google Drive grocery bill MCP tools
 * so they are seamlessly available both to Maria's server-side phone brain (Voice/CR)
 * and the client-side Agent runtime (site-actions.js / voiceatease_agent).
 */

import { SHIPPING_MCP_TOOLS, executeShippingTool } from "./mcp-shipping.js";
import { DRIVE_MCP_TOOLS, executeDriveTool } from "./mcp-drive.js";

export const ALL_MCP_TOOLS = [
  ...SHIPPING_MCP_TOOLS,
  ...DRIVE_MCP_TOOLS
];

/**
 * Execute any MCP tool by name.
 * @param {string} name 
 * @param {object} args 
 * @returns {object}
 */
export async function executeMcpTool(name, args) {
  if (name.startsWith("shipping_")) {
    return executeShippingTool(name, args);
  }
  if (name.startsWith("drive_")) {
    return executeDriveTool(name, args);
  }
  return { ok: false, reason: `Unknown MCP tool: ${name}` };
}
