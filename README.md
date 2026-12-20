# Karpavircham

**Karpavircham** is an Open Agentic Web application featuring **Maria**, a multilingual personal finance and invoice concierge that runs entirely in the visitor's browser on their own model key (Google AI Studio / Gemini, OpenRouter, Otari, Groq, OpenAI, Anthropic) or keyless open-weight models via **Ollama** (local or Colab/Kaggle HTTPS tunnel). Visitors upload receipt/invoice images or scanned PDFs—or connect a single scoped Google Drive folder—extract structured totals and line items client-side with vision models, index them into a TF-IDF vector file stored inside their own Drive (`_voiceatease_index.json`), and query their spending by text or voice across **English, Spanish, French, German, Japanese, Chinese, and Tamil**.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Browser (index.html + site.js + runtime/)                               │
│                                                                         │
│  Web Speech STT/TTS ──▶ Maria (front_man, voiceatease_agent.network.json)│
│                             ├──▶ invoice_vault_agent                    │
│                             │      ├── website_driveSearchDocuments     │
│                             │      ├── receipt-vision.js (Gemini /      │
│                             │      │     Ollama gemma4/gemma3/qwen2.5vl)│
│                             │      └── Google Drive MCP (/ext-mcp/...)  │
│                             └──▶ knowledge_agent                        │
│                                    ├── website_knowledgeRetriever       │
│                                    ├── website_orderStatusQuery         │
│                                    └── website_chatterboxDetectLanguage │
│                                                                         │
│  Cross-site Bridge: bridge/action-bridge.html + bridge/bridge-actions.js│
└─────────────────────────────────────────────────────────────────────────┘
         │                                               │
         ▼                                               ▼
Visitor's LLM / Vision Provider                 Visitor's Google Drive
(Gemini BYOK / OpenRouter / Ollama)             (1 scoped folder + _voiceatease_index.json)
```

---

## Quickstart (Local)

Requires **Node.js >= 22**.

```sh
npm install
npm run start:agent
```

Open **http://localhost:8084/**, click your profile in the bottom-left → **Settings (`⌘,`)**, and configure:
- **Gemini BYOK (free tier):** Choose **Google AI Studio**, paste your `AIza…` / `AQ.…` key, and click **Save and start**.
- **Ollama (keyless open-weight, local or Colab/Kaggle tunnel):** Choose **Ollama (local / tunnel)**, set the base URL (`http://localhost:11434/v1` or `https://<tunnel>.trycloudflare.com/v1`), pick a model (e.g. `gemma4`, `gemma3`, `qwen2.5vl`, `llama3.2-vision`), and click **Save and start**.

### Constraints & Privacy
- **Browser-only BYOK & Vision:** Extraction and chat calls go directly from the visitor's browser to their chosen provider; nothing is sent to Karpavircham servers.
- **Vision only when needed:** Plain text files and digital PDFs with an embedded text layer index locally at zero AI cost. Vision extraction (`receipt-vision.js`) only runs on images and scanned PDFs (rasterized client-side via `pdf.js`), falling back cleanly to filename-only indexing if no vision model is configured.
- **Gemini free tier / Ollama CORS:** Gemini's free tier has rate limits suited for interactive demos. For Ollama in the browser, set `OLLAMA_ORIGINS` to your site's origin (or `*` for local demos).

### Useful Commands

| Command | Purpose |
|---|---|
| `npm run start:agent` | Serve the static agentic website on `http://localhost:8084` with required CORS headers and `/ext-mcp/google-drive` proxy |
| `node scripts/build_network.mjs voiceatease_agent.hocon --manifest agent-manifest.json --check` | Validate HOCON, manifest, CRUSE config, and bridge files |
| `node --test test/receipt-vision.test.mjs test/drive-vault.test.mjs test/mcp-client.test.mjs test/cr-session.test.mjs test/twilio-signature.test.mjs` | Run unit tests (vision extraction, TF-IDF vault, MCP scoping, session, signatures) |
| `npm run proxy` | Optional Twilio ConversationRelay phone bridge on `:3001` (see [VOICE-BRIDGE.md](VOICE-BRIDGE.md)) |

---

## Configuration Reference

| Variable / Setting | Where | Purpose |
|---|---|---|
| `nsweb-byok-profiles-v1` | Browser `localStorage` | Visitor BYOK provider, router URL, model, and API key (optional for Ollama) |
| `ease-receipt-vision-v1` | Browser `localStorage` | Vision extraction mode (`auto` / `ollama` / `profile` / `disabled`) and model override |
| `GOOGLE_CLIENT_ID` | `config.js` / Settings | Optional OAuth Web client ID for Google Drive folder scoping & MCP |
| `PORT` / `MARIA_BRAIN` | `.env` (optional proxy) | Phone bridge port (`3001`) and brain (`demo` / `llm`) for `voice-proxy.js` |

---

## What Changed Since Nov 11, 2026

- **Multilingual Finance & Invoice Vision Indexing ([receipt-vision.js](receipt-vision.js)):** Added client-side multimodal extraction for uploaded receipt/invoice images (`.jpg`, `.png`, `.webp`, `.gif`) and scanned PDFs (client-side `pdf.js` rasterization) supporting both **Gemini BYOK** and **keyless Ollama** (`gemma4`, `gemma3`, `llama3.2-vision`, `qwen2.5vl`, `llava`, including Colab/Kaggle HTTPS tunnels).
- **Drive-Scoped TF-IDF Vector Vault ([drive-vault.js](drive-vault.js), [voice/vector.js](voice/vector.js)):** Stores chunks and sparse TF-IDF vectors directly inside `_voiceatease_index.json` in the single Google Drive folder the user selects (with browser `localStorage` fallback), plus automatic re-indexing for filename-only files when vision becomes available.
- **Multi-Agent Split & Callable Bridge ([voiceatease_agent.hocon](voiceatease_agent.hocon), [bridge/bridge-actions.js](bridge/bridge-actions.js)):** Split Maria (`front_man`) into `invoice_vault_agent` + `knowledge_agent`, enabled `cruse` v1, and exposed read-only cross-site actions via `bridge/action-bridge.html`.
- **Dark-Mode UI & Two-Pane Settings Modal ([index.html](index.html), [settings.html](settings.html), [knowledge.html](knowledge.html), [styles.css](styles.css)):** Built a streamlined dark-mode chat interface with a single Settings popup (`⌘,`) uniting AI model, vision/indexing, language, voice, appearance, and Knowledge & Tools.
- **ConversationRelay Phone Bridge ([voice-proxy.js](voice-proxy.js), [VOICE-BRIDGE.md](VOICE-BRIDGE.md)):** Companion local-testable Twilio ConversationRelay server with streaming, barge-in interrupts, DTMF keypad lookup, and signature validation.

---

## Shared Community Tools

- **`receipt-vision.js`:** Zero-backend browser module for strict-JSON receipt/invoice extraction (`{store, total, date, invoiceNumber, currency, items}`) over any OpenAI-compatible multimodal endpoint (Gemini or Ollama) with `pdf.js` scanned-PDF rasterization.
- **`drive-vault.js` + `voice/vector.js`:** Serverless, Unicode-aware TF-IDF vector store persisted inside the user's own Google Drive folder—no external vector database required.
- **`bridge/bridge-actions.js`:** Read-only `nsdeploy-link/v1` action bridge so other Open Agentic Web sites can query Karpavircham's public capabilities and demo tracking safely without touching private Drive files or BYOK keys.
- **`voice-proxy.js` + `voice/cr-session.js`:** Standalone Twilio ConversationRelay WebSocket bridge and session state machine.

---

## License

[MIT](LICENSE)
