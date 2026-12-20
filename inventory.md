# VoiceAtEase — Capability Inventory

Built following the [Worldwide Agentic Web MVP Spec](https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md).

## Data Available

| Source | What it holds | Where defined |
|--------|--------------|---------------|
| LLM responses (Otari / OpenAI) | Natural-language answers, reasoning, language detection | Runtime `llm.js`, provider-connect modules |
| Chatterbox model outputs | Text translations and language detection results | External Chatterbox endpoint |
| GraphQL knowledge base results | FAQ entries, policy docs, service descriptions, order info | KB via GraphQL API (`orderStatusQuery`) |

## State Maintained

| State | Scope | How it's kept |
|-------|-------|---------------|
| Conversation history | Per session (browser tab) | Runtime in-memory (`runner.js` / `engine.js`) |
| Detected language per caller | Per session | Stored in private context / conversation state |
| Page version counter | Per page lifecycle | Stub in `site-actions.js` (`State.version`) |

## Operations — User Can Undo

| Operation | Effect | Reversibility |
|-----------|--------|---------------|
| Sending messages to Maria (the voice concierge) | Deliver a text prompt for her to process and respond | User can simply send a follow-up message |
| Switching language mid-call | Change the active conversation language for Maria | User sends a new message in the desired language |

## Operations — Irreversible

| Operation | Effect | Why irreversible |
|-----------|--------|-------------------|
| Translating text via Chatterbox (`chatterboxTranslate`) | Sends text to Chatterbox model for conversion to another language | Translation is a stateless API call; cannot "un-translate" |
| Detecting language code | Returns detected language — no side effects but irreversible in context | Language detection is one-way; result stands |

## What the System CANNOT Do

| Limitation | Reason |
|-----------|--------|
| Process payments | No payment gateway integration; outside scope of this hackathon |
| Book appointments | No scheduling system or calendar integration available |
| Handle audio directly (STT/TTS) | Twilio handles all speech-to-text and text-to-speech relay |
| Access user personal data beyond the conversation session | No authentication or identity layer wired in yet |
| Send emails or SMS independently | Communications flow through Twilio channels |

## External Services

| Service | Role | Access pattern |
|---------|------|----------------|
| Twilio ConversationRelay | STT/TTS bridge — carries caller audio to/from the agent system | Real-time bidirectional relay; this site never touches raw audio |
| Chatterbox model | Text translation + language detection (multilingual support) | Request/Response API call (`chatterboxTranslate` tool) |
| LLM provider (Otari or OpenAI) | Inference for Maria's reasoning and natural language generation | REST API, BYOK or publisher-funded |
