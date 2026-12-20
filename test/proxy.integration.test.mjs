import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { createVoiceProxy } from "../voice-proxy.js";

let proxy;
let base;
let wsBase;

before(async () => {
  proxy = createVoiceProxy({ port: 0, silenceMs: 0, twilioAuthToken: "" });
  await new Promise((r) => proxy.server.listen(0, r));
  const port = proxy.server.address().port;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}/ws`;
});
after(() => {
  proxy.wss.close();
  proxy.server.close();
});

test("GET /twiml returns a ConversationRelay noun (not a Media Stream)", async () => {
  const res = await fetch(`${base}/twiml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  assert.match(xml, /<ConversationRelay /);
  assert.match(xml, /welcomeGreeting="Hi, I'm Maria/);
  assert.match(xml, /transcriptionLanguage="multi"/);
  assert.match(xml, /interruptible="any"/);
  assert.match(xml, /turnDetection="true"/);
  assert.doesNotMatch(xml, /<Stream/);
  assert.match(xml, /<Parameter name="source" value="voiceatease"\/>/);
});

test("GET /health reports the local demo brain", async () => {
  const res = await fetch(`${base}/health`);
  const body = await res.json();
  assert.equal(body.status, "ok");
  assert.equal(body.brain, "demo");
});

test("GET /local-call serves the browser fake-phone page", async () => {
  const res = await fetch(`${base}/local-call`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /SpeechRecognition/);
});

/** Connect a fake-Twilio client, run frames, collect replies until last:true. */
function fakeCall(frames) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase);
    const received = [];
    let buffer = "";
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "setup", sessionId: "VXtest", callSid: "CAtest", from: "+15550000100", to: "+18005550199" }));
      for (const f of frames) ws.send(JSON.stringify(f));
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      if (msg.type === "text") {
        buffer += msg.token || "";
        if (msg.last) { ws.close(); resolve({ received, spoken: buffer }); }
      }
    });
    ws.on("error", reject);
    setTimeout(() => reject(new Error("timed out waiting for last token")), 10000).unref();
  });
}

test("WebSocket: setup + prompt -> streamed text reply over /ws", async () => {
  const { received, spoken } = await fakeCall([
    { type: "prompt", voicePrompt: "What happened to order ORD001?", lang: "en-US", last: true },
  ]);
  assert.ok(received.some((m) => m.type === "hints"));
  assert.match(spoken, /shipped via FedEx/);
});

test("WebSocket: Spanish turn comes back with es-ES on the first token", async () => {
  const { received } = await fakeCall([
    { type: "prompt", voicePrompt: "Hola, buenas tardes", lang: "es-ES", last: true },
  ]);
  const first = received.find((m) => m.type === "text");
  assert.equal(first.lang, "es-ES");
});
