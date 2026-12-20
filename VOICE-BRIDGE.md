# VoiceAtEase phone bridge — ConversationRelay, tested locally for $0

Maria on a phone number, built to Twilio's **ConversationRelay** protocol and
developed entirely with local fakes — no Twilio account, number, credits, or
tunnel required. When a real Twilio account is available, the same code goes
live by changing environment variables and console settings only (checklist at
the bottom); nothing in the bridge changes.

> Decision (2026-12-16): not entering the Twilio hackathon (ConversationRelay
> needs a paid account; no credits available), but building and locally
> testing the full functionality anyway, leveraging free/local options.
> See `docs/two-hackathons-plan.md`.

## How it works

```
Caller ──voice──▶ Twilio ConversationRelay ──{type:"prompt", voicePrompt, lang}──▶ voice-proxy.js
Caller ◀──voice── Twilio ConversationRelay ◀─{type:"text", token, last, lang}─── Maria brain
```

Twilio owns speech-to-text (multi-language), text-to-speech, turn detection,
and interruption signalling. This server owns the conversation:

| File | Role |
|---|---|
| `voice-proxy.js` | HTTP + WebSocket server. `GET/POST /twiml` returns `<Connect><ConversationRelay …/>`; `/ws` accepts the CR connection; `/action` receives call-end `handoffData`. X-Twilio-Signature validation when `TWILIO_AUTH_TOKEN` is set. |
| `voice/cr-session.js` | Transport-separate CR session handler (setup → hints, prompt → streamed tokens, interrupt → abort + keep partial utterance, DTMF keypad order entry, silence re-prompt → polite end). Unit-testable with a fake `send`. |
| `voice/maria-brain.js` | Streaming brain behind one interface: `demo` (offline), `llm` (OpenAI-compatible + server-side tools), `endpoint` (legacy). |
| `voice/twilio-signature.js` | Dependency-free signature validation. |
| `maria-data.js` | Single source for demo orders + KB, shared by the demo brain and the LLM tools. |
| `maria-demo.js` | Zero-cost offline responder (also the LLM-failure fallback). |
| `scripts/fake-call.mjs` | Fake Twilio client: talks to `/ws` exactly like ConversationRelay. |
| `scripts/fake-llm.mjs` | Local OpenAI-compatible LLM stub with streaming + tool calling. |
| `voice-local.html` | Browser fake phone at `/local-call`: mic STT + TTS via Web Speech, same CR protocol. Talk over Maria to interrupt her. |
| `test/` | `node --test test/` — session, brain, signature, and full WebSocket integration tests. |

Call behaviour implemented: streamed replies (first token fast, `last:true`
only on the final chunk), barge-in interrupts (generation aborted, partial
utterance kept as context), mid-call language switching (`prompt.lang` →
first-token `lang`; hints primed with order/policy vocabulary), keypad order
entry (press `001` → ORD001 status), silence re-prompts then a polite goodbye
with `{type:"end", handoffData}`, and graceful fallbacks (LLM down → demo
responder; unknown order → ask to repeat / phone number).

## Run it locally (pick a brain)

Requires Node ≥ 22. No `.env` needed for the default mode.

### 1. Offline demo brain — $0, no keys, no network *(default)*

```sh
npm run proxy                       # terminal 1
node scripts/fake-call.mjs          # terminal 2 — type caller lines, Enter to speak
```

Commands in the fake client: `/lang es-ES`, `/interrupt <words you got out>`,
`/dtmf 001`, `/quit`. One-shot scripted version:

```sh
node scripts/fake-call.mjs --script="What is my order ORD001?|¿Cuál es la política de reembolso?" --lang es-ES
```

Or skip the terminal: open **http://127.0.0.1:3001/local-call** in Chrome,
click *Connect fake call*, then *🎤 Talk* — a voice-to-voice call in the
browser. Talking while Maria speaks interrupts her, exactly like a real call.

### 2. Local fake LLM — exercises the real LLM path, still $0

```sh
npm run fake:llm                    # terminal 1 — OpenAI-compatible stub on :11435
MARIA_BRAIN=llm LLM_BASE_URL=http://127.0.0.1:11435/v1 LLM_MODEL=fake-maria npm run proxy   # terminal 2
npm run fake:call                   # terminal 3
```

The stub first emits a tool call (`orderStatusQuery` / `knowledgeRetriever`),
the bridge executes it against `maria-data.js`, then streams the composed
answer token-by-token — the same round-trips a hosted model performs.

### 3. Real local LLM — Ollama (free, offline, your machine)

```sh
ollama pull llama3.2:3b             # one-time download; any tool-calling model works
ollama serve                        # terminal 1
MARIA_BRAIN=llm LLM_BASE_URL=http://localhost:11434/v1 LLM_MODEL=llama3.2:3b npm run proxy  # terminal 2
```

### 4. Hosted free LLM — OpenRouter free tier

```sh
MARIA_BRAIN=llm LLM_BASE_URL=https://openrouter.ai/api/v1 LLM_MODEL=<a :free model id> LLM_API_KEY=<key with a spend limit> npm run proxy
```

LLM/speech-provider spend is never covered by Twilio credit — set a hard
spend limit on any hosted key. The demo brain needs no key at all.

## Tests

```sh
npm test
```

Covers: CR framing (hints on setup, streamed tokens, `last` placement,
first-token language), interrupt abort semantics, DTMF order lookup, silence
re-prompt → end, signature validation, brain providers (demo / fake-LLM tool
turns / LLM-down fallback), and a full fake-Twilio WebSocket call against the
real server.

## Against the judging criteria

| Criterion | Where it lands locally |
|---|---|
| Technological Implementation | Real ConversationRelay protocol (TwiML noun, token streaming, interrupts, DTMF, hints, end/handoffData), transport-separate handler, streaming LLM with grounded server-side tools, `<Stream>`-era fake protocol removed. |
| Design | Barge-in support, silence re-prompts, unknown-order recovery, keypad fallback, LLM-down demo fallback, 2–3 sentence spoken replies. |
| Potential Impact | Multilingual support line for non-English-first callers (order status + refund/hours answers without typing); same Maria as the website. |
| Innovation/Idea | Mid-call language switching driven by per-utterance `prompt.lang`, keypad order entry for callers who can't spell an ID aloud, one open agent across browser voice, chat, and phone. |
| Presentation | `/local-call` gives a recordable end-to-end "call" today (Chrome, mic permission); the fake-call transcript shows the exact frames Twilio sends/receives. A real PSTN number would only change where the audio comes from. |

## Going live on ConversationRelay later (the only steps that need Twilio)

1. Upgrade the account (trial accounts cannot use ConversationRelay), buy a
   number, and in **Voice → Settings → Privacy & Security** accept the
   Predictive and Generative AI/ML Features Addendum.
2. Deploy this repo anywhere that holds a public `wss://` WebSocket open
   (e.g. Render/Fly/Railway/Cloudflare Workers/Pages with a Worker — not a
   laptop behind a tunnel, which sleeps and changes URL).
3. Set `PUBLIC_WS_URL=wss://<host>/ws`, `TWILIO_AUTH_TOKEN=<token>` (turns on
   signature validation), and a brain: `MARIA_BRAIN=llm` with a spend-limited
   key, or leave `demo` for a zero-cost line.
4. Point the number's voice webhook (GET or POST) at `https://<host>/twiml`.
5. Verify each promised language's STT+TTS voice on the account before
   demoing it (Spanish/French/German are safe defaults; Tamil-on-PSTN is not
   guaranteed — it remains the browser-voice demonstration). Pin providers
   with `CR_TTS_PROVIDER` / `CR_VOICE` / `CR_TRANSCRIPTION_PROVIDER` if needed.
6. Optional browser testing: Twilio Voice JS SDK + TwiML App against the same
   `/twiml` costs less per minute than PSTN; text/fake-client tests above
   remain the cheapest loop while iterating.

Config reference: `.env.example`.
