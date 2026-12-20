// Cloudflare Pages Function: /ext-mcp/google-drive
// Same-origin proxy for Google's remote Drive MCP server (Streamable HTTP).
// Mirrors scripts/serve_site.mjs proxyDriveMcp, enforcing read-only access.

const TARGET = "https://drivemcp.googleapis.com/mcp/v1self";
const WRITE_TOOLS = new Set(["create_file", "update_file", "copy_file", "trash_file"]);

export async function onRequest(context) {
  const { request } = context;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  const rawBody = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
  if (rawBody && rawBody.byteLength > 2_000_000) {
    return new Response("MCP request too large", { status: 413 });
  }

  if (rawBody) {
    try {
      const rpc = JSON.parse(new TextDecoder().decode(rawBody) || "{}");
      if (rpc.method === "tools/call" && WRITE_TOOLS.has(rpc.params?.name)) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id ?? null,
            error: {
              code: -32601,
              message: `${rpc.params.name} is disabled: Drive access in Karpavircham is read-only and limited to the selected folder.`,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
    } catch { /* non-JSON bodies forward as-is */ }
  }

  const headers = new Headers();
  for (const name of ["authorization", "content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) {
    const val = request.headers.get(name);
    if (val) headers.set(name, val);
  }

  let upstream;
  try {
    upstream = await fetch(TARGET, {
      method: request.method,
      headers,
      body: rawBody || undefined,
      redirect: "manual",
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: `MCP proxy upstream failed: ${err?.message || err}` },
      }),
      { status: 502, headers: { "Content-Type": "application/json" } },
    );
  }

  const outHeaders = new Headers();
  for (const name of ["content-type", "mcp-session-id", "cache-control"]) {
    const val = upstream.headers.get(name);
    if (val) outHeaders.set(name, val);
  }
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}
