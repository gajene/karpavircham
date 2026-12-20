/**
 * Cloudflare Pages Function serving /config.js with the app-owned
 * Google OAuth Client ID from Cloudflare Pages environment variables
 * (GOOGLE_CLIENT_ID), matching scripts/serve_site.mjs.
 */
export function onRequest(context) {
  const clientId = String(context.env?.GOOGLE_CLIENT_ID || "").trim();
  const body = `window.__VOICEATEASE_CONFIG__ = ${JSON.stringify({ GOOGLE_CLIENT_ID: clientId })};\n`;
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
