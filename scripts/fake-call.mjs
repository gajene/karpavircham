#!/usr/bin/env node
/**
 * VoiceAtEase — scripts/fake-call.mjs
 *
 * A fake Twilio ConversationRelay client for local testing. It connects to
 * the proxy's /ws exactly like Twilio would, sends a `setup` frame, then
 * `prompt` frames for whatever you type; Maria's streamed `text` tokens are
 * printed as they arrive. No Twilio account, number, or tunnel needed.
 *
 * Interactive (type a line, Enter to "speak" it):
 *   npm run proxy          # terminal 1
 *   npm run fake:call      # terminal 2
 *   Commands:  /lang es-ES   set caller language for the next prompts
 *              /interrupt <partial words>   caller barges in mid-reply
 *              /dtmf 001    caller presses keypad digits (try: order lookup)
 *              /quit
 *
 * Scripted (CI / demos):
 *   npm run fake:call -- --script="What is my order ORD001?|¿Cuál es la política de reembolso?" --lang es-ES
 *   npm run fake:call -- --url ws://127.0.0.1:3001/ws --script="Tell me your hours"
 *
 * In scripted mode it waits for each reply's last:true token before sending
 * the next prompt, so transcripts stay in order.
 */

import WebSocket from "ws";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

function parseArgs(argv) {
  const opts = { url: process.env.FAKE_CALL_WS_URL || "ws://127.0.0.1:3001/ws", script: "", lang: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url") opts.url = argv[++i];
    else if (a.startsWith("--url=")) opts.url = a.slice(6);
    else if (a === "--script") opts.script = argv[++i] || "";
    else if (a.startsWith("--script=")) opts.script = a.slice(9);
    else if (a === "--lang") opts.lang = argv[++i] || "";
    else if (a.startsWith("--lang=")) opts.lang = a.slice(7);
    else if (!opts.urlExplicit) { opts.url = a; opts.urlExplicit = true; }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const httpBase = opts.url.replace(/^ws/, "http").replace(/\/ws$/, "");

// Show the greeting Twilio would speak, straight from the real /twiml.
async function showWelcomeGreeting() {
  try {
    const res = await fetch(`${httpBase}/twiml`);
    const xml = await res.text();
    const m = xml.match(/welcomeGreeting="([^"]*)"/);
    if (m) console.log(`Twilio speaks welcomeGreeting: "${m[1].replaceAll("&quot;", '"')}"`);
  } catch { /* proxy may be mid-start; greeting is cosmetic here */ }
}

const ws = new WebSocket(opts.url);
let currentLang = opts.lang || "en-US";
let replyBuffer = "";
let waiters = []; // resolve() fns waiting for the current reply's last token

function flushWaiters() { const w = waiters; waiters = []; w.forEach((r) => r()); }
function waitForReply(ms = 15000) {
  return Promise.race([
    new Promise((r) => waiters.push(r)),
    new Promise((r) => setTimeout(r, ms)),
  ]);
}

ws.on("open", async () => {
  await showWelcomeGreeting();
  ws.send(JSON.stringify({
    type: "setup",
    sessionId: `VXfake${Date.now()}`,
    accountSid: "ACfake00000000000000000000000000",
    callSid: `CAfake${Date.now()}`,
    from: "+15550000100",
    to: "+18005550199",
    callType: "PSTN",
    direction: "inbound",
    callStatus: "RINGING",
    customParameters: { source: "voiceatease-fake-call" },
  }));
  console.log("Connected (fake Twilio). " +
    (opts.script ? "Running script…" : "Type what the caller says. /help for commands."));

  if (opts.script) {
    const lines = opts.script.split("|").map((s) => s.trim()).filter(Boolean);
    for (const line of lines) {
      console.log(`\nCaller (${currentLang}): ${line}`);
      ws.send(JSON.stringify({ type: "prompt", voicePrompt: line, lang: currentLang, last: true }));
      await waitForReply();
    }
    ws.close();
    return;
  }

  const rl = createInterface({ input: stdin, output: stdout, prompt: "\nCaller: " });
  rl.prompt();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) { rl.prompt(); return; }
    if (trimmed === "/quit") { rl.close(); ws.close(); return; }
    if (trimmed === "/help") {
      console.log("Commands: /lang <tag> | /interrupt <partial words> | /dtmf <digits> | /quit");
      rl.prompt(); return;
    }
    if (trimmed.startsWith("/lang")) {
      currentLang = trimmed.split(/\s+/)[1] || currentLang;
      console.log(`Caller language for next prompts: ${currentLang}`);
      rl.prompt(); return;
    }
    if (trimmed.startsWith("/interrupt")) {
      const partial = trimmed.slice("/interrupt".length).trim();
      ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: partial, durationUntilInterruptMs: 400 }));
      console.log("(caller interrupted Maria)");
      rl.prompt(); return;
    }
    if (trimmed.startsWith("/dtmf")) {
      const digits = trimmed.slice("/dtmf".length).trim();
      for (const digit of digits) ws.send(JSON.stringify({ type: "dtmf", digit }));
      console.log(`(caller pressed: ${digits})`);
      rl.prompt(); return;
    }
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: trimmed, lang: currentLang, last: true }));
    stdout.write("Maria: ");
    rl.prompt(); // prompt goes on the next line; tokens stream above it
  });
  rl.on("close", () => ws.close());
});

ws.on("message", (raw) => {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return; }
  if (msg.type === "text") {
    stdout.write(msg.token || "");
    replyBuffer += msg.token || "";
    if (msg.last) {
      stdout.write("\n");
      replyBuffer = "";
      flushWaiters();
    }
  } else if (msg.type === "end") {
    console.log(`(Maria ended the session, handoffData=${msg.handoffData || ""})`);
    flushWaiters();
  } else if (msg.type === "hints") {
    console.log(`(hints set: ${msg.hints})`);
  } else {
    console.log(`[frame ${msg.type}]`);
  }
});

ws.on("error", (err) => {
  console.error(`\nWebSocket error: ${err.message}`);
  console.error("Is the proxy running? Start it with: npm run proxy");
  process.exit(1);
});
ws.on("close", () => flushWaiters());
