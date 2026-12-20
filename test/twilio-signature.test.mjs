import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { computeTwilioSignature, isValidTwilioSignature } from "../voice/twilio-signature.js";

// Independent re-implementation of Twilio's documented algorithm, used to
// cross-check the helper (URL, then sorted key+value pairs, HMAC-SHA1, b64).
function expectedSignature(token, url, params) {
  let data = url;
  for (const k of Object.keys(params).sort()) data += k + params[k];
  return createHmac("sha1", token).update(Buffer.from(data, "utf-8")).digest("base64");
}

test("signature matches Twilio's documented algorithm (GET, no params)", () => {
  const url = "https://example.com/twiml";
  assert.equal(computeTwilioSignature("token123", url), expectedSignature("token123", url, {}));
});

test("signature includes sorted POST params", () => {
  const params = { CallSid: "CA123", From: "+15550000100" };
  const url = "https://example.com/action";
  assert.equal(
    computeTwilioSignature("token123", url, params),
    expectedSignature("token123", url, params),
  );
});

test("validation accepts good signatures and rejects tampering", () => {
  const url = "wss://example.com/ws";
  const sig = computeTwilioSignature("secret", url);
  assert.equal(isValidTwilioSignature({ authToken: "secret", url, signature: sig }), true);
  assert.equal(isValidTwilioSignature({ authToken: "secret", url: "wss://evil.com/ws", signature: sig }), false);
  assert.equal(isValidTwilioSignature({ authToken: "wrong", url, signature: sig }), false);
  assert.equal(isValidTwilioSignature({ authToken: "secret", url, signature: "AAAA" }), false);
  assert.equal(isValidTwilioSignature({ authToken: "", url, signature: sig }), false);
  assert.equal(isValidTwilioSignature({ authToken: "secret", url, signature: "" }), false);
});
