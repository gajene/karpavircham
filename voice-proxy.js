/**
 * VoiceAtEase — voice-proxy.js
 *
 * The phone bridge: a real Twilio ConversationRelay server. Twilio handles
 * speech-to-text (multi-language), text-to-speech, turn detection and
 * interruptions; this server receives caller speech as text frames and
 * streams Maria's replies back as text tokens for Twilio to speak.
 *
 *   Caller ──voice──▶ Twilio ConversationRelay ──{type:"prompt"}──▶ this proxy
 *   Caller ◀──voice── Twilio ConversationRelay ◀─{type:"text",token}─ Maria brain
 *
 * Endpoints
 *   GET/POST /twiml    Twilio webhook. Returns <Connect><ConversationRelay …/>
 *                      pointing Twilio at PUBLIC_WS_URL. Point your number's
 *                      voice webhook here.
 *   POST       /action Connect `action` callback (call-end / handoffData receiver).
 *   WS         /ws     ConversationRelay WebSocket (protocol: voice/cr-session.js).
 *   GET        /local-call  Browser fake-phone page (Web Speech in/out) for
 *                      testing the exact same protocol with no Twilio account.
 *   GET        /health { status, brain, ... }
 *
 * Brains (env MARIA_BRAIN): "demo" (default, offline, $0), "llm" (any
 * OpenAI-compatible API — local Ollama, local fake LLM, OpenRouter, Otari),
 * "endpoint" (legacy MARIA_ENDPOINT). See VOICE-BRIDGE.md and .env.example.
 *
 * Local run (no Twilio account needed):
 *   npm run proxy                                      # terminal 1
 *   npm run fake:call                                  # terminal 2: fake Twilio client
 *   # or open http://127.0.0.1:3001/local-call in Chrome for a voice-to-voice fake call
 *
 * Live run (when you have a Twilio account): deploy behind a public wss://
 * host, set PUBLIC_WS_URL + TWILIO_AUTH_TOKEN, accept the Generative AI
 * addendum in the Console, and point your number's voice webhook at /twiml.
 */

import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ConversationRelaySession } from "./voice/cr-session.js";
import { createBrain } from "./voice/maria-brain.js";
import { isValidTwilioSignature } from "./voice/twilio-signature.js";

const ROOT = dirname(fileURLToPath(import.meta.url));

const DEFAULT_HINTS =
  "ORD001,ORD002,ORD003,order,pedido,refund,reembolso,remboursement,hours,horario,shipping,tracking,delivery";

function xmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Build the ConversationRelay TwiML. Optional CR_* env vars pin providers /
 * voices / languages; unset ones keep Twilio's defaults (Deepgram STT,
 * ElevenLabs TTS) so nothing provider-specific is hard-coded.
 */
export function buildConversationRelayTwiml(cfg) {
  const attrs = [
    `url="${xmlEscape(cfg.wsUrl)}"`,
    `welcomeGreeting="${xmlEscape(cfg.welcomeGreeting)}"`,
    `welcomeGreetingInterruptible="any"`,
    `transcriptionLanguage="${xmlEscape(cfg.transcriptionLanguage || "multi")}"`,
    `interruptible="any"`,
    `turnDetection="true"`,
    `dtmfDetection="true"`,
    `applicationReconnect="true"`,
    `speechTimeout="auto"`,
  ];
  if (cfg.language) attrs.push(`language="${xmlEscape(cfg.language)}"`);
  if (cfg.ttsProvider) attrs.push(`ttsProvider="${xmlEscape(cfg.ttsProvider)}"`);
  if (cfg.voice) attrs.push(`voice="${xmlEscape(cfg.voice)}"`);
  if (cfg.transcriptionProvider) attrs.push(`transcriptionProvider="${xmlEscape(cfg.transcriptionProvider)}"`);
  if (cfg.speechModel) attrs.push(`speechModel="${xmlEscape(cfg.speechModel)}"`);

  const action = cfg.actionUrl ? ` action="${xmlEscape(cfg.actionUrl)}"` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect${action}>
    <ConversationRelay ${attrs.join(" ")}>
      <Parameter name="source" value="voiceatease"/>
    </ConversationRelay>
  </Connect>
</Response>`;
}

/**
 * Read proxy config from env, with per-key overrides for tests.
 * @param {object} [overrides]
 */
export function configFromEnv(overrides = {}) {
  const env = process.env;
  const brainMode =
    overrides.brainMode ||
    env.MARIA_BRAIN ||
    (env.MARIA_ENDPOINT ? "endpoint" : "demo");
  return {
    port: overrides.port ?? Number(env.VOICE_PROXY_PORT || 3001),
    wsUrl: overrides.wsUrl || env.PUBLIC_WS_URL || "wss://your-host.example.com/ws",
    welcomeGreeting:
      overrides.welcomeGreeting ||
      env.WELCOME_MESSAGE ||
      "Hi, I'm Maria, your VoiceAtEase concierge. How can I help you today?",
    language: overrides.language || env.CR_LANGUAGE || "",
    transcriptionLanguage: overrides.transcriptionLanguage || env.CR_TRANSCRIPTION_LANGUAGE || "multi",
    ttsProvider: overrides.ttsProvider || env.CR_TTS_PROVIDER || "",
    voice: overrides.voice || env.CR_VOICE || "",
    transcriptionProvider: overrides.transcriptionProvider || env.CR_TRANSCRIPTION_PROVIDER || "",
    speechModel: overrides.speechModel || env.CR_SPEECH_MODEL || "",
    twilioAuthToken: overrides.twilioAuthToken ?? env.TWILIO_AUTH_TOKEN ?? "",
    hints: overrides.hints ?? env.CR_HINTS ?? DEFAULT_HINTS,
    silenceMs: overrides.silenceMs ?? Number(env.SILENCE_MS || 25000),
    maxSilenceReprompts:
      overrides.maxSilenceReprompts ?? Number(env.SILENCE_MAX_REPROMPTS || 2),
    brain: createBrain({
      mode: brainMode,
      llmBaseUrl: overrides.llmBaseUrl || env.LLM_BASE_URL || "http://127.0.0.1:11435/v1",
      llmApiKey: overrides.llmApiKey || env.LLM_API_KEY || "",
      llmModel: overrides.llmModel || env.LLM_MODEL || "fake-maria",
      mariaEndpoint: overrides.mariaEndpoint || env.MARIA_ENDPOINT || "",
      chunkDelayMs: overrides.chunkDelayMs ?? Number(env.DEMO_CHUNK_DELAY_MS || 0),
      filler: overrides.filler ?? env.BRAIN_FILLER ?? "",
    }),
    brainMode,
    llmModel: overrides.llmModel || env.LLM_MODEL || "fake-maria",
  };
}

/**
 * Create the proxy (app + HTTP server + WebSocket server) without listening,
 * so tests can bind an ephemeral port.
 * @param {object} [overrides] see configFromEnv
 */
export function createVoiceProxy(overrides = {}) {
  const cfg = configFromEnv(overrides);
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  const requestUrl = (req) => `${req.protocol}://${req.get("host")}${req.originalUrl}`;

  app.all("/twiml", (req, res) => {
    if (cfg.twilioAuthToken) {
      const params = { ...(req.body || {}), ...(req.query || {}) };
      if (!isValidTwilioSignature({
        authToken: cfg.twilioAuthToken,
        url: requestUrl(req),
        params,
        signature: req.get("x-twilio-signature"),
      })) {
        return res.status(403).send("Invalid Twilio signature");
      }
    }
    const actionUrl = `${req.protocol}://${req.get("host")}/action`;
    res.set("Content-Type", "application/xml").send(
      buildConversationRelayTwiml({ ...cfg, actionUrl }),
    );
  });

  // ConversationRelay <Connect> action callback: receives handoffData when we
  // send {type:"end"}, plus normal call-end parameters. Say goodbye and hang up.
  app.all("/action", (req, res) => {
    const params = { ...(req.query || {}), ...(req.body || {}) };
    if (params.handoffData) console.log(`[VoiceProxy] handoffData: ${params.handoffData}`);
    console.log(`[VoiceProxy] call ended: CallSid=${params.CallSid || "?"} status=${params.CallStatus || "?"}`);
    res.set("Content-Type", "application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Thank you for calling VoiceAtEase. Goodbye!</Say>
  <Hangup/>
</Response>`);
  });

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      brain: cfg.brainMode,
      ...(cfg.brainMode === "llm" ? { model: cfg.llmModel } : {}),
      twilioSignatureValidation: cfg.twilioAuthToken ? "on" : "off (local mode)",
    });
  });

  // Fake-phone page: browser speech in/out, real CR protocol over /ws.
  app.get("/local-call", (_req, res) => res.sendFile(join(ROOT, "voice-local.html")));

  const server = createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/ws") { socket.destroy(); return; }
    if (cfg.twilioAuthToken) {
      const wsUrl = `wss://${request.headers.host}${request.url}`;
      const params = Object.fromEntries(url.searchParams);
      if (!isValidTwilioSignature({
        authToken: cfg.twilioAuthToken,
        url: wsUrl,
        params,
        signature: request.headers["x-twilio-signature"],
      })) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });

  wss.on("connection", (ws) => {
    const session = new ConversationRelaySession({
      send: (msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); },
      brain: cfg.brain,
      hints: cfg.hints,
      silenceMs: cfg.silenceMs,
      maxSilenceReprompts: cfg.maxSilenceReprompts,
    });
    ws.on("message", (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); }
      catch { console.warn("[VoiceProxy] Ignored a non-JSON frame."); return; }
      session.handle(message).catch((err) => console.error("[VoiceProxy] Handler error:", err));
    });
    ws.on("close", () => session.close());
    ws.on("error", (err) => console.error("[VoiceProxy] WebSocket error:", err.message));
  });

  return { app, server, wss, config: cfg };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server, config } = createVoiceProxy();
  server.listen(config.port, () => {
    console.log(`[VoiceProxy] Listening on http://127.0.0.1:${config.port}`);
    console.log(`[VoiceProxy] Twilio webhook:  http://127.0.0.1:${config.port}/twiml (prod: ${config.wsUrl})`);
    console.log(`[VoiceProxy] Brain: ${config.brainMode}${config.brainMode === "llm" ? ` (${config.llmModel})` : ""}`);
    console.log(`[VoiceProxy] Fake-phone test page: http://127.0.0.1:${config.port}/local-call`);
    if (!config.twilioAuthToken) {
      console.log("[VoiceProxy] TWILIO_AUTH_TOKEN not set: signature validation off (local mode).");
    }
  });
}
