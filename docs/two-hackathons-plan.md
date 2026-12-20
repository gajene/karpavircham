# VoiceAtEase — One Project, Two Hackathons

Plan distilled from both rulebooks (read 2026-12-16) mapped against this codebase
as it actually is today. Companion to `inventory.md`.

## Verdict in one paragraph

The browser half is already a plausible **Cognizant** entry: it passes
`build_network.mjs --check` (warnings only), publishes a manifest + resolved
network JSON + browser runtime + BYOK settings, and runs Maria in the
visitor's browser. The phone half is **not yet a Twilio entry**: `voice-proxy.js`
speaks an invented protocol over a Media Streams `<Stream>`, not Twilio
ConversationRelay, so no real call will work and Twilio Stage 1 (pass/fail on
"reasonably applies the required APIs") would fail. The fix is one coherent
extension — rewrite the proxy as a real ConversationRelay bridge with streamed
tokens, interrupt handling and mid-call language switching, sharing Maria's
brain/data with the website — plus, for Cognizant, one peer agentic site and a
multi-agent split so interoperability check §6 of the MVP spec is demonstrable.
Same Maria, two submission framings, two videos.

**Decision (2026-12-16): one repo, two deployables, two submissions — not two
codebases, and not one submission carrying both.** The Cognizant submission is
scoped to the browser agent — **chat *and* browser voice** (BYOK, peer-capable,
statically hosted, frozen at `cognizant-v1`); the Twilio bridge lives in the same open-source repo
as a clearly separate server app (its own env-held key, deployed separately,
tagged `twilio-v1`) and is mentioned to Cognizant judges in at most one line as
a companion tool. Rationale: Cognizant Stage 1 is a pass/fail check on the
public website/runtime, its judging window (Jan 11–18) overlaps Twilio
hardening (Jan 12–25) so a shared live deploy could break under the Cognizant
judges, a phone caller cannot BYOK so the server-funded phone brain muddies
Cognizant's "visitor pays, host runs no inference server" story, and none of
the Twilio criteria (interruptions, latency, live call) earn points there.
Forking into two repos would duplicate Maria's brain/dataset/instructions and
every fix across both, for no judging benefit.

**Update (2026-12-16, evening): the Twilio submission is dropped.** The owner
has no Twilio credits and cannot take a paid subscription, and trial accounts
cannot use ConversationRelay (nor Media Streams — both `<ConversationRelay>`
and `<Stream>` are trial-blocked verbs). The phone bridge is nevertheless
being built to the real ConversationRelay protocol and tested locally for
$0 — fake-Twilio client, browser fake-phone page, fake/local LLM brains,
`node --test` suite — so it can go live unchanged if a funded account ever
appears. Runbook: `VOICE-BRIDGE.md`. Cognizant (Jan 11) is now the sole
submission; the bridge is a companion capability in the same repo.

---

## 1. The two rulebooks, distilled

### Cognizant — Open Agentic Web Challenge (`cognizant-agenticweb.devpost.com/rules`)

| Item | Rule |
|---|---|
| Deadline | **2027-01-11 08:00 PT** submissions; judging Jan 11–18; winners ~Jan 19 |
| Prizes | 1st $5,000 + $1,500 Otari credits · 2nd $3,000 + $750 · 3rd $2,000 + $500 · Employee $250 credits |
| Must build | A *working open agentic website* conforming to the MVP spec (`docs/worldwide_agentic_web_mvp_spec.md`): publicly accessible `.json` describing the agent network, a `runtime` that runs it in the browser, an interaction interface, optional LLM/key configuration; network interacts with the site and *optionally* other agentic sites / can be called by them |
| Submission | Public site URL · text description · **video < 2 min**, footage in a web browser, entrant explaining, public on YouTube · ≥1 screenshot |
| Machine-checkable gate | **Stage 1 pass/fail:** "conforming open agentic website" |
| Judging (Stage 2, equally weighted) | Technological Implementation (how well the spec is used) · Design (complete product, not PoC) · Potential Impact (real audience/problem; shared tools/services count) · Quality of Idea (creative, non-obvious) |
| Other | Pre-existing projects must be *significantly updated* after 2026-11-11 and say how. Free access for judges until judging ends. English materials. |

### Twilio — Voice AI Hackathon (`twilio.devpost.com/rules`)

| Item | Rule |
|---|---|
| Deadline | **2027-01-25 17:00 PT** submissions; judging Feb 4–16; winners Feb 19 |
| Tracks | **Track 1: The Voice AI Agent** (interactive voice-first agent / hotline) · Track 2: Voice-First NPC (persona/character). *This project is Track 1.* |
| Must build | Real-time interactive voice AI using **ConversationRelay or Agent Connect (recommended), or Media Streams / Elastic SIP Trunking**. Must provide **a phone number for judges to dial, or an outbound-call trigger** to a judge's number |
| Submission | **Public GitHub/GitLab/Bitbucket repo with an open-source LICENSE file** detectable in the About section · text description · **video < 3 min** showing it functioning on device, public on YouTube · **the phone number used** · architecture diagram optional (recommended) |
| Machine-checkable gate | **Stage 1 pass/fail:** fits theme + reasonably applies required APIs/SDKs |
| Judging (equally weighted) | Technological Implementation (CR/Agent Connect/Media Streams used well; real-time speech, **interruptions, latency**; working non-trivial code; AI model integrated) · Design (natural call: turn-taking, fitting voice, graceful errors) · Potential Impact (real problem/specific audience, or an experience people call back) · Innovation/Idea (beyond a standard support bot) · Presentation (video shows **live end-to-end call**, explains agent/audience/Twilio's role) |
| Money/credits | Trial accounts (75 voice min) **cannot use ConversationRelay**. Request the **$25 promo code by Jan 22 12:00 PT** (form linked in rules; *no fulfilment Dec 23–Jan 4 — request before Dec 23*); promo **expires Jan 25 17:00 PT**. LLM/speech-provider costs are *not* covered by Twilio credit — set provider spend limits. Office-hours email tip: develop locally behind a tunnel, test in browser with the Voice JS SDK (cheaper than PSTN minutes), test prompts in text first, use a smaller model while iterating. |
| Other | Significantly-modified if pre-existing (hackathon started Dec 1). Keep project + number live & free for judges through Feb 16. |

**Entering both:** neither rulebook prohibits entering the same underlying
project in another sponsor's hackathon; each only requires *multiple
submissions within itself* to be unique. Keep the two Devpost submissions
framed differently (below) and tag releases (`cognizant-v1`, `twilio-v1`).

**Sequencing gift:** Cognizant closes Jan 11, Twilio Jan 25 — so freeze the
browser-agentic submission first, then spend Jan 12–25 hardening the phone
call. Twilio judging runs to Feb 16, so the number/server must stay up ~3
weeks after submission.

---

## 2. What this project actually is today (verified in-repo)

- **Maria**, a multilingual voice concierge: order status (`ORD001…003`), a
  small knowledge base (hours/refund/contact/languages), language
  detection/translation. Persona is charming and demo-friendly.
- **Browser path (works):** `index.html` + nsDeploy `runtime/` runs
  `voiceatease_agent.network.json` (source `voiceatease_agent.hocon`, built &
  checked in sync) in the visitor's browser; `settings.html`/runtime settings
  panel = BYOK (OpenRouter default in `agent-manifest.json`; Otari/OpenRouter
  connect modules present). Site actions in `site-actions.js`:
  `knowledgeRetriever`, `orderStatusQuery`, `chatterboxDetectLanguage`,
  `chatterboxTranslate` — all `read`, all **stubs**: demo data, a phrase-dict
  translator that falls back to literal `[Spanish]: …` placeholders, and a
  heuristic language detector (plus genuinely clever wrong-language-recognizer
  detection in `site.js`/`suspiciousForeignText`). Voice in browser = Web
  Speech API `SpeechRecognition` + `speechSynthesis`. **Zero Twilio in
  `site.js`.**
- **`node scripts/build_network.mjs … --check` → OK**, with warnings worth
  fixing: 1 agent only (`maria`, `tools: []`), no `cruse` block, `partner_rules`
  differs from template, **bridge shares no actions** (another site calling
  Maria gets no `website_*` tools), `allowed_peers: []`, `peer_policy: closed`.
- **Phone path (does not work against real Twilio):** `voice-proxy.js` returns
  `<Connect><Stream>` (Media Streams, raw audio) and expects invented frames
  (`transcription {message:{text}}`, replies `{event:"synthesis",…}`), falling
  back to keyword regex in `maria-demo.js` when no `MARIA_ENDPOINT`. No
  streaming, no interrupt handling, no per-call session state, no Twilio
  signature validation, no `twilio` dependency.
- **Not submission-ready for either:** not a git repository, **no LICENSE**,
  README is still the upstream Cognizant template (pizza example etc.), no
  public deployment yet (`scripts/serve_site.mjs` locally sends the right CORS
  headers — production hosting must replicate them).

### The one concept, pitched two ways

> **Maria is the same open agent on every channel.** In a browser she is a
> portable Neuro SAN network any visitor can run with their own model/key —
> **talking as well as typing** (Web Speech recognise-and-speak in the page,
> no server, no key) — and any other agentic website can call her. On a phone
> number she is a ConversationRelay agent who hears you in your language,
> switches language mid-call without hanging up, can be interrupted, and
> answers only from grounded tools (order status, knowledge, a partner carrier).

| Surface | Used by | Speech in | Speech out | Who pays for LLM |
|---|---|---|---|---|
| Chat (typed) | Both demos' fallback | — | — | Browser: visitor BYOK · Phone: n/a |
| **Browser voice** (mic button) | **Cognizant** submission demo | Web Speech API `SpeechRecognition` (page JS) | `speechSynthesis` | Visitor BYOK, key never leaves browser |
| Phone voice (PSTN) | **Twilio** submission demo | Twilio ConversationRelay STT (multi-lang) | ConversationRelay TTS | Server env key (publisher-funded) |

Browser voice is a modality layer *on top of* the unchanged runtime — the
transcript is typed into the same chat, the reply is spoken — so MVP-spec
conformance (browser execution, BYOK) is unaffected. Its rough edges are the
Cognizant *Design/Quality-of-Idea* story, not a liability: auto language
detection for the recogniser, probing/sticky-language logic and wrong-language
garble detection already in `site.js` ("the English recogniser heard Tamil").
Caveats to state honestly in the submission: browser voice needs Chrome +
mic permission (Safari/Firefox fall back to typing, which must always work),
and judges should test it on desktop Chrome.

- *Cognizant angle:* portability, BYOK tenet, consent-gated cross-site agent
  calls, data-only JSON network.
- *Twilio angle:* "a multilingual support line a small business can actually
  answer" — audience: non-English-first / non-typing callers (e.g.
  Tamil- and Spanish-speaking customers) served today by English-only IVRs.
  The mid-call language switch + interruptibility is the demo moment that
  separates it from a standard support bot (Twilio *Innovation* criterion).

---

## 3. Cognizant fit — gaps to close before Jan 11

Stage 1 (public site + manifest + network JSON + runtime + interface) is
essentially met *once deployed publicly with CORS*. Stage 2 and the spec's
own §6 interoperability checks are where it loses today:

1. **No peer, single agent.** §6 expects: internal agent call ✔ (site actions),
   then *load an exact named network from a second origin after approval* ✘,
   private-context absence at peer ✘ (untestable — no peer). Fix with the
   cheapest credible version:
   - Split `maria` (front_man) → internal `order_agent` + `knowledge_agent`
     (+ language handling), so the graph is genuinely multi-agent; **and**
   - Add **one live peer**: a tiny second agentic site, e.g. a delivery/carrier
     agent (`delivery_agent` on its own origin) that Maria delegates live
     tracking to — this also removes today's dead end "cannot book/track
     beyond our stub". List its network URL in Maria's `tools` + its origin in
     `allowed_peers`; visitor consent card appears; demo it on video.
   - Share at least one `read` action via `bridge/` (e.g. `knowledgeRetriever`
     or `orderStatusQuery`) so *other* sites calling Maria get a tool.
   - Adopt template `partner_rules` verbatim shape; add a `cruse` block if
     cheap (silences the checker's warnings).
2. **Fake translation.** The `[Spanish]: …` fallback will be seen by judges.
   Simplest honest fix: the LLM already answers in the caller's language —
   make Maria respond directly in detected language and demote
   Chatterbox-translate out of the reply path (keep detection only to choose
   recognizer/TTS language). Stop claiming a real Chatterbox/HF call in
   `inventory.md` unless wired.
3. **Stub data is OK if framed as demo business data** (the upstream pizza
   example does exactly this), but web + phone must share *one* dataset so
   answers never contradict. Extract `DEMO_ORDERS`/`DEMO_KB` (currently
   duplicated in `site-actions.js` + `maria-demo.js`) into a single shared
   source, and broaden KB slightly (shipping, returns) with graceful
   "I don't know — call 1-800-555-0199" fallbacks.
4. **Deploy publicly (HTTPS)** static host with
   `Access-Control-Allow-Origin: *` on `agent-manifest.json`,
   `*.network.json`, `.well-known/*` (mirror `serve_site.mjs`); verify live
   with `node scripts/check_partner.mjs <live-url>`. Judges must reach it free
   until Jan 18 with no login wall; BYOK via the runtime's
   Connect-with-Otari/OpenRouter buttons is acceptable friction — a
   publisher-funded default router is optional polish, never a committed key.
5. **Assets:** screenshots; <2 min browser video scripted as: BYOK settings →
   ask order status (tool call visible) → Spanish switch → peer consent card +
   partner tracking answer. Text must state what was built *since Nov 11*
   (phone bridge does **not** count here — frame the website/agent changes).

## 4. Twilio fit — the real work (mainly Jan 12–25, start earlier)

### 4.1 Rewrite `voice-proxy.js` to actual ConversationRelay

Verified protocol (`twilio.com/docs/voice/conversationrelay/websocket-messages`,
TwiML noun `/docs/voice/twiml/connect/conversationrelay`):

- TwiML: `<Connect><ConversationRelay url="wss://…" welcomeGreeting="…"
  language=… transcriptionLanguage="multi" interruptible="any"
  turnDetection="true" …/></Connect>` — **not** `<Stream>`.
- Inbound (Twilio → you): `{type:"setup", sessionId, callSid, from, to, …}`,
  `{type:"prompt", voicePrompt, lang, last}`, `{type:"interrupt",
  utteranceUntilInterrupt}`, `{type:"dtmf"}`, `{type:"error"}`, `{type:"info"}`.
- Outbound (you → Twilio): `{type:"text", token:"…", last:false,
  interruptible:true, lang:"es-ES"}` streamed per token/chunk, final token
  `last:true`; plus `{type:"language"|"config"|"hints"|"play"|"sendDigits"|
  "end"}`. Current `{event:"synthesis"}` frames are malformed → error 64107,
  session closed after 10.
- Also: validate `X-Twilio-Signature` on the webhook/WebSocket upgrade;
  onboarding + Generative-AI addendum must be completed on the (paid) account
  before CR works.

### 4.2 Give the phone its own brain (server-side, publisher-funded)

A phone caller has no browser and no key, so BYOK cannot apply on PSTN — the
MVP spec explicitly allows a publisher-funded default router (§4). Design:

- Server holds an OpenAI-compatible LLM key via env (Otari/OpenRouter, small
  fast tool-calling model; spend limit set). Same system constraints as the
  HOCON Maria: grounded-only answers, 2–3 short spoken sentences, plain text,
  never invent order data.
- Implement the same tools server-side (`orderStatusQuery`,
  `knowledgeRetriever` — shared dataset, §3.3) as LLM function calls; keep
  `maria-demo.js` only as an offline fallback, clearly labelled.
- **Session state per `callSid`:** history, current language, pending order id.
- **Streaming + latency:** send the first text token as soon as the model
  emits it (sentence-chunk the demo fallback); optionally a fast filler
  ("Let me check that for you…") while a tool runs. This is scored directly
  under Twilio *Technological Implementation*.
- **Interruptions:** `interruptible` on TwiML/tokens; on `{type:"interrupt"}`
  abort the in-flight stream (`AbortController`), discard queued tokens,
  keep the partial utterance as context. Demo this on camera.
- **Language switching:** use `transcriptionLanguage="multi"` → trust
  `prompt.lang` per utterance; answer in that language and set the text
  token's `lang` (or a `language`/`config` message with per-language voice +
  `hints` like `ORD001, refund, pedido, reembolso…`). ⚠️ Verify the chosen
  STT/TTS provider actually offers your promised languages/voices on CR
  (Spanish/French/German are safe; Tamil-on-PSTN is **not** guaranteed —
  keep Tamil as the browser-voice party trick unless verified).
- **Graceful edges (Design criterion):** silence timer → gentle re-prompt;
  unknown order → ask to repeat / spell digits (DTMF fallback is a bonus);
  LLM down → demo responder + honest "let me connect you" close via
  `{type:"end", handoffData}`.
- **Judge access:** inbound PSTN number in the Devpost form + README;
  deploy the proxy on a real host (Render/Fly/Railway/Cloudflare — not a
  laptop behind ngrok, which dies/sleeps and changes URL) so the number works
  unattended through Feb 16. An outbound-trigger endpoint is optional; an
  unauthenticated one is a cost/security hole — prefer inbound only.

### 4.3 Cheap-testing loop (per Twilio's own office-hours guidance)

1. Text-only: drive the WS handler with a fake client sending `prompt`
   frames (unit-testable — keep the handler transport-separate).
2. Browser: Voice JavaScript SDK + TwiML App calling the same `/twiml`
   (cheaper minutes, no PSTN) — nice-to-have *after* PSTN works, and the
   PSTN number is still mandatory evidence for submission.
3. PSTN: short scripted calls only; watch the $25 promo balance.

### 4.4 Repo/presentation (Stage 1 hygiene)

- `git init`, public GitHub repo, **MIT or Apache-2.0 `LICENSE` at root**,
  `.gitignore` for `.env`/`node_modules`, rewrite README as *the VoiceAtEase
  submission README* (keep the Cognizant template elsewhere): one-paragraph
  pitch, architecture diagram (the optional Twilio asset — just draw it),
  local run (`npm run proxy` + tunnel), env table, phone number, what was
  built since Dec 1, demo script.
- <3 min video: live call end-to-end — greeting → English order question →
  **interrupt Maria** → switch to Spanish mid-call → refund policy → polite
  close; voiceover names ConversationRelay's role (STT/TTS, turn-taking) and
  the audience. Cut nothing crucial: judges score Presentation on this.

---

## 5. Unified architecture

```
                 ┌──────────────────────────── BROWSER (Cognizant) ───────────────────────────┐
                 │  index.html + runtime/  runs voiceatease_agent.network.json (Maria)         │
   Visitor ─────▶│  BYOK: visitor's Otari/OpenRouter key · site-actions.js tools (shared data)  │
   (chat/voice)  │        │  delegates (consent card)                                           │
                 └────────┼───────────────────────────────────────────────────────────────────┘
                          │ https://delivery-…/delivery_agent
                          ▼
                 Partner agentic site: carrier tracking agent (2nd origin)

                 ┌──────────────────────────── PHONE (Twilio) ────────────────────────────────┐
                 │  PSTN caller ─▶ +1 number ─▶ /twiml ─▶ <ConversationRelay>                  │
                 │        Twilio: STT (multi-lang) · TTS · turn detection · interrupts        │
                 │            ▲   {type:"text", token, lang, last}  │  {type:"prompt", lang}  ▼│
                 │  voice-proxy.js (rewritten): session state · abort-on-interrupt ·         │
                 │     streaming tokens · server LLM (env key, publisher-funded) ·           │
                 │     same tools/data as browser · demo-responder fallback                    │
                 └────────────────────────────────────────────────────────────────────────────┘
        Shared truth: one orders/KB dataset · one grounding policy · Maria persona + language rules
```

## 6. Schedule (today is 2026-12-16)

| When | Do this |
|---|---|
| **This week, before Dec 23** | Request Twilio $25 promo (no fulfilment Dec 23–Jan 4!) · upgrade trial account, complete CR onboarding · Twilio office hours EMEA Dec 21 (APJ was Dec 16) · create GitHub repo + LICENSE + `.gitignore`, first push |
| Dec 16–23 | Cognizant core: shared dataset, drop fake-translate from reply path, multi-agent split, partner site + `allowed_peers`, bridge read action; deploy static site publicly, `check_partner.mjs` green. *In parallel:* CR protocol rewrite skeleton + fake-client tests (text-only, free) |
| Dec 23–Jan 4 | Holidays — servers/deployments carry the demos; light testing only, small-model prompt iteration |
| Jan 5–10 | Cognizant freeze: screenshots, <2 min browser video, Devpost text stating post-Nov-11 updates; **submit by Jan 10** (deadline Jan 11 08:00 PT) |
| Jan 11–18 | Cognizant judging (keep site live). Twilio: PSTN end-to-end, interrupt + language-switch tuning, Voice-JS-SDK browser test if time |
| Jan 19–24 | Twilio: <3 min live-call video, architecture diagram, README/repo polish, phone number in form; **submit by Jan 24** (deadline Jan 25 17:00 PT = promo expiry) |
| Jan 25–Feb 16 | Keep number + proxy + website live and funded for both judging windows; claim prizes promptly if shortlisted (10-business-day affidavit clock) |

## 7. Risk register

- **CR onboarding/paid account is the long pole** — trial accounts can't use
  CR; start the promo paperwork first, not last.
- **$25 promo ≈ limited PSTN minutes** (plus CR/TTS line items). Text tests
  and browser-SDK tests first; PSTN for milestones + final video. LLM key
  needs its own spend cap (not covered by Twilio credit).
- **Language promises vs provider reality** — verify each language's
  STT+TTS voice on CR before putting it in a video; a 64106/64107 on camera
  is the worst look.
- **Single-persona sprawl** — resist new features after Jan 10 except phone
  hardening; every Cognizant change after freeze risks breaking the live
  judging build (tag `cognizant-v1`, deploy Twilio changes separately).
- **Judge-proofing:** everything free, no login, no committed API keys in the
  repo (BYOK panel / env-only server key), `.env.example` complete.
