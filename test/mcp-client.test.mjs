import { test } from "node:test";
import assert from "node:assert/strict";

// The page hooks under test live in site.js (installed at module init).
globalThis.location = { origin: "http://127.0.0.1:8084" };
await import("../site.js");
const { McpClient } = await import("../runtime/mcp.js");

test("McpClient rewrites Drive MCP calls to the same-origin proxy and sends the OAuth bearer", async () => {
  const calls = [];
  globalThis.__voiceateaseMcpAuthHeader = async (url) =>
    (String(url).includes("drivemcp.googleapis.com") ? { Authorization: "Bearer test-token-123" } : {});
  // Transport test only: bypass the folder-scope policy hook (restored after).
  const realCallArgs = globalThis.__voiceateaseMcpCallArgs;
  globalThis.__voiceateaseMcpCallArgs = async (url, name, args) => args;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const req = JSON.parse(opts.body);
    calls.push({ url: String(url), headers: opts.headers, req });
    if (req.method === "initialize") {
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: req.id,
        result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake-drive-mcp", version: "1" } },
      }), { headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" } });
    }
    if (req.method === "tools/list") {
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: req.id,
        result: { tools: [{ name: "search_files", description: "Search Drive", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] },
      }), { headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: req.id,
      result: { content: [{ type: "text", text: "found invoice.pdf" }] },
    }), { headers: { "Content-Type": "application/json" } });
  };
  try {
    const client = new McpClient({ url: "https://drivemcp.googleapis.com/mcp/v1self" });
    const tools = await client.listTools();
    assert.equal(tools[0].name, "search_files");
    assert.equal(await client.callTool("search_files", { query: "invoice" }), "found invoice.pdf");

    // Every call went to the same-origin proxy, not cross-origin to Google.
    assert.ok(calls.every((c) => c.url === "http://127.0.0.1:8084/ext-mcp/google-drive"));
    // Fresh OAuth bearer on every request (tokens expire; never cached static).
    assert.ok(calls.every((c) => c.headers.Authorization === "Bearer test-token-123"));
    // Session id from initialize is echoed afterwards.
    assert.equal(calls[1].headers["Mcp-Session-Id"], "sess-1");
  } finally {
    globalThis.fetch = realFetch;
    globalThis.__voiceateaseMcpCallArgs = realCallArgs;
  }
});

test("McpClient without an auth hook still speaks plain JSON-RPC to the given URL", async () => {
  const seen = [];
  globalThis.__voiceateaseMcpAuthHeader = async () => ({});
  globalThis.__voiceateaseMcpProxyUrl = (url) => url;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    seen.push(String(url));
    const req = JSON.parse(opts.body);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [] } }),
      { headers: { "Content-Type": "application/json" } });
  };
  try {
    const client = new McpClient({ url: "https://example.com/mcp" });
    assert.deepEqual(await client.listTools(), []);
    assert.ok(seen.every((u) => u === "https://example.com/mcp"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("site.js Drive MCP hook scopes search to the selected folder and blocks out-of-scope calls", async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const { setDriveScope } = await import("../drive-vault.js");
  const hook = globalThis.__voiceateaseMcpCallArgs;
  const url = "https://drivemcp.googleapis.com/mcp/v1self";
  assert.equal(typeof hook, "function");

  // No folder selected: search is blocked before anything is sent.
  await assert.rejects(() => hook(url, "search_files", { query: "title contains 'x'" }), /No Drive folder selected/);

  setDriveScope({ id: "folder123", name: "Receipts" });
  const scoped = await hook(url, "search_files", { query: "fullText contains 'milk'" });
  assert.equal(scoped.query, "'folder123' in ancestors and (fullText contains 'milk')");

  await assert.rejects(() => hook(url, "list_recent_files", {}), /disabled/);
  await assert.rejects(() => hook(url, "trash_file", { fileId: "abc" }), /disabled/);
  await assert.rejects(
    () => hook(url, "read_file_content", { fileId: "unknownfileid1234567890" }),
    /outside the selected Drive folder/,
  );

  // IDs harvested from scoped search results become readable.
  globalThis.__voiceateaseMcpObserveResult("search_files", '{"id":"knownfileid1234567890abc"}', url);
  const ok = await hook(url, "read_file_content", { fileId: "knownfileid1234567890abc" });
  assert.equal(ok.fileId, "knownfileid1234567890abc");
});
