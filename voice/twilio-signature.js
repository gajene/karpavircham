/**
 * VoiceAtEase — voice/twilio-signature.js
 *
 * Minimal X-Twilio-Signature validation (HMAC-SHA1) with no SDK dependency.
 * Twilio signs every webhook and the ConversationRelay WebSocket handshake;
 * validating it proves the request really came from Twilio. The proxy only
 * enforces it when TWILIO_AUTH_TOKEN is set, so local fake testing needs no
 * credentials at all.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Compute the expected signature for a request.
 * Algorithm (Twilio docs): take the full URL, append each POST parameter's
 * key then value in sorted key order, HMAC-SHA1 with the auth token, base64.
 * @param {string} authToken
 * @param {string} url full request URL, including any query string
 * @param {Record<string,string>} [params] POST body params ({} for GET/WS)
 * @returns {string} base64 signature
 */
export function computeTwilioSignature(authToken, url, params = {}) {
  let data = String(url);
  for (const key of Object.keys(params).sort()) {
    data += key + String(params[key] ?? "");
  }
  return createHmac("sha1", authToken).update(Buffer.from(data, "utf-8")).digest("base64");
}

/**
 * Constant-time check of a presented signature.
 * @returns {boolean}
 */
export function isValidTwilioSignature({ authToken, url, params = {}, signature }) {
  if (!authToken || !signature) return false;
  const expected = computeTwilioSignature(authToken, url, params);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);
}
