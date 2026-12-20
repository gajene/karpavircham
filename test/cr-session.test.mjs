import { test } from "node:test";
import assert from "node:assert/strict";
import { ConversationRelaySession, ttsLanguageFor } from "../voice/cr-session.js";
import { createBrain } from "../voice/maria-brain.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harness(brain, opts = {}) {
  const sent = [];
  const session = new ConversationRelaySession({
    send: (m) => sent.push(m),
    brain,
    silenceMs: opts.silenceMs ?? 0,
    log: () => {},
    ...opts,
  });
  return { session, sent };
}

const textFrames = (sent) => sent.filter((m) => m.type === "text");
const spokenText = (sent) => textFrames(sent).map((m) => m.token).join("");

test("setup sends hints and nothing spoken (greeting comes from TwiML)", async () => {
  const { session, sent } = harness(createBrain({ mode: "demo" }), { hints: "ORD001,refund" });
  await session.handle({ type: "setup", sessionId: "VX1", callSid: "CA1", from: "+1", to: "+2" });
  assert.deepEqual(sent, [{ type: "hints", hints: "ORD001,refund" }]);
  assert.equal(session.callSid, "CA1");
});

test("order prompt streams tokens, last=true only on the final chunk", async () => {
  const { session, sent } = harness(createBrain({ mode: "demo" }));
  await session.handle({ type: "setup", callSid: "CA1" });
  await session.handle({ type: "prompt", voicePrompt: "What is the status of order ORD001?", lang: "en-US", last: true });
  const frames = textFrames(sent);
  assert.ok(frames.length >= 1);
  assert.equal(spokenText(sent), "Your order ORD001 has shipped via FedEx, tracking FDX-98765, estimated delivery December 15.");
  assert.ok(frames.slice(0, -1).every((f) => f.last === false));
  assert.equal(frames.at(-1).last, true);
  assert.equal(frames[0].lang, "en-US");
  assert.equal(frames[0].interruptible, true);
  // lang belongs on the first token only (CR ignores it later in the reply)
  assert.ok(frames.slice(1).every((f) => f.lang === undefined));
  assert.equal(session.history.length, 2);
});

test("partial prompts (last=false) are not answered", async () => {
  const { session, sent } = harness(createBrain({ mode: "demo" }));
  await session.handle({ type: "setup", callSid: "CA1" });
  await session.handle({ type: "prompt", voicePrompt: "what is my or", lang: "en-US", last: false });
  assert.equal(textFrames(sent).length, 0);
});

test("turn language drives the first token's lang (mid-call switch)", async () => {
  const { session, sent } = harness(createBrain({ mode: "demo" }));
  await session.handle({ type: "setup", callSid: "CA1" });
  await session.handle({ type: "prompt", voicePrompt: "Hola, buenas tardes", lang: "es-ES", last: true });
  const frames = textFrames(sent);
  assert.equal(frames[0].lang, "es-ES");
  assert.match(spokenText(sent), /Hola/);
  assert.equal(session.lang, "es-ES");
});

test("interrupt aborts the in-flight stream and keeps the partial utterance", async () => {
  async function* slowBrain({ signal }) {
    yield "one ";
    await sleep(60);
    if (signal.aborted) return;
    yield "two ";
    await sleep(60);
    if (signal.aborted) return;
    yield "three";
  }
  const { session, sent } = harness(slowBrain);
  await session.handle({ type: "setup", callSid: "CA1" });
  const turn = session.handle({ type: "prompt", voicePrompt: "hello", lang: "en-US", last: true });
  await sleep(15); // first chunk in flight
  await session.handle({ type: "interrupt", utteranceUntilInterrupt: "wait, actually", durationUntilInterruptMs: 100 });
  await turn;
  await sleep(80);
  assert.equal(spokenText(sent), ""); // pending chunk never flushed after abort
  assert.ok(session.history.some((h) => h.text.includes("caller interrupted Maria")));
});

test("keypad DTMF entry of 3 digits looks up the order", async () => {
  const { session, sent } = harness(createBrain({ mode: "demo" }));
  await session.handle({ type: "setup", callSid: "CA1" });
  await session.handle({ type: "dtmf", digit: "0" });
  await session.handle({ type: "dtmf", digit: "0" });
  assert.equal(textFrames(sent).length, 0);
  await session.handle({ type: "dtmf", digit: "3" }); // ORD003 -> delivered
  assert.match(spokenText(sent), /ORD003 was delivered/);
});

test("silence: re-prompt once, then polite end with handoffData", async () => {
  const { session, sent } = harness(createBrain({ mode: "demo" }), {
    silenceMs: 25,
    maxSilenceReprompts: 1,
  });
  await session.handle({ type: "setup", callSid: "CA9" });
  await sleep(140);
  const frames = textFrames(sent);
  assert.ok(frames.some((f) => /still there/.test(f.token)));
  assert.ok(frames.some((f) => /goodbye/.test(f.token)));
  const end = sent.find((m) => m.type === "end");
  assert.ok(end, "expected an end frame");
  assert.match(end.handoffData, /"reason":"silence"/);
  assert.match(end.handoffData, /CA9/);
});

test("error/info/unknown frames are handled without crashing", async () => {
  const { session, sent } = harness(createBrain({ mode: "demo" }));
  await session.handle({ type: "setup", callSid: "CA1" });
  await session.handle({ type: "error", description: "code 64107 test" });
  await session.handle({ type: "info", name: "configUpdated", value: { session: {} } });
  await session.handle({ type: "somethingNew", foo: 1 });
  await session.handle(null);
  assert.equal(textFrames(sent).length, 0);
});

test("ttsLanguageFor whitelists provider-safe languages", () => {
  assert.equal(ttsLanguageFor("es-MX"), "es-ES");
  assert.equal(ttsLanguageFor("fr"), "fr-FR");
  assert.equal(ttsLanguageFor("de-DE"), "de-DE");
  assert.equal(ttsLanguageFor("en-GB"), "en-US");
  // Tamil is a browser-voice demo only; PSTN TTS falls back instead of erroring.
  assert.equal(ttsLanguageFor("ta-IN"), "en-US");
  assert.equal(ttsLanguageFor("xx-YY"), "en-US");
  assert.equal(ttsLanguageFor(""), "en-US");
});
