import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

test("/ext-mcp/google-drive forwards JSON-RPC + Authorization to the Drive MCP target", async () => {
  // Fake Google Drive MCP upstream that records what the proxy forwarded.
  const seen = [];
  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "upstream-sess" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: [{ name: "search_files" }] } }));
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = upstream.address().port;
  process.env.DRIVE_MCP_TARGET_URL = `http://127.0.0.1:${upstreamPort}/mcp/v1self`;

  const { SiteServer } = await import("../scripts/serve_site.mjs");
  const site = new SiteServer({
    folder: fileURLToPath(new URL("..", import.meta.url)),
    host: "127.0.0.1", port: 0, openAs: null, log: null,
  });
  const port = await site.start();
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/ext-mcp/google-drive`, {
      method: "POST",
      headers: { Authorization: "Bearer abc-token", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get("mcp-session-id"), "upstream-sess");
    const json = await resp.json();
    assert.equal(json.result.tools[0].name, "search_files");

    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/mcp/v1self");
    assert.equal(seen[0].authorization, "Bearer abc-token");
    assert.match(seen[0].body, /tools\/list/);
  } finally {
    site.server.close();
    upstream.close();
    delete process.env.DRIVE_MCP_TARGET_URL;
  }
});

test("proxy blocks mutating Drive MCP tools before they reach upstream", async () => {
  let hits = 0;
  const upstream = createServer((req, res) => { hits++; res.end("{}"); });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  process.env.DRIVE_MCP_TARGET_URL = `http://127.0.0.1:${upstream.address().port}/mcp/v1self`;
  const { SiteServer } = await import("../scripts/serve_site.mjs");
  const site = new SiteServer({
    folder: fileURLToPath(new URL("..", import.meta.url)),
    host: "127.0.0.1", port: 0, openAs: null, log: null,
  });
  const port = await site.start();
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/ext-mcp/google-drive`, {
      method: "POST",
      headers: { Authorization: "Bearer abc-token", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "trash_file", arguments: { fileId: "x" } } }),
    });
    const json = await resp.json();
    assert.equal(json.error.code, -32601);
    assert.match(json.error.message, /read-only/);
    assert.equal(hits, 0, "blocked writes must never reach upstream");
  } finally {
    site.server.close();
    upstream.close();
    delete process.env.DRIVE_MCP_TARGET_URL;
  }
});
