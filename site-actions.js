import { SHIPPING_MCP_TOOLS, executeShippingTool } from "./voice/mcp-shipping.js";
import { DRIVE_MCP_TOOLS, executeDriveTool } from "./voice/mcp-drive.js";
import { searchVault, vaultStatus, indexMappedFolders } from "./drive-vault.js";
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.

/**
 * Describes VoiceAtEase's operations as actions the agents can call.
 *
 * Each action wraps a real service endpoint: Chatterbox (HuggingFace space) for
 * language detection and translation, GraphQL for order status, and a RAG pipeline
 * for knowledge retrieval. In development, stubs return demo data so you can test
 * without running servers. The runtime validates arguments against inputSchema
 * before execute runs.
 */

/** Override the Chatterbox default configuration. Call from site.js boot. */
export function setChatterboxConfig(cfg) { _chatterboxCfg = { ..._defaultChatterbox, ...(cfg || {}) }; }

/** Read current Chatterbox config (for debug/logging). */
export function getChatterboxConfig() { return { ..._defaultChatterbox }; }

/** Direct text language detection for the speech UI (no agent round-trip). */
export async function detectLanguageText(text) {
  const r = await SiteActions.chatterboxDetectLanguage({ text });
  return r?.ok ? r.language : "en";
}

/**
 * Heuristic: does this transcript SOUND like a foreign language garbled by
 * the English recognizer, even though the detector fell back to "en"?
 * Signs: accented characters, non-Latin script, or a high share of words
 * that are not common English. Used to HOLD a likely switch-over utterance
 * instead of sending gibberish to Maria.
 */
export function suspiciousForeignText(text) {
  if (!text || text.length < 8) return false;
  if (/[\u0B80-\u0BFF\u3040-\u30FF\u4E00-\u9FFF\u0400-\u04FF\u0600-\u06FF\u0900-\u097F]/.test(text)) return true;
  const lower = text.toLowerCase();
  // Accent evidence: ¿ ¡ ñ á é í ó ú ä ö ü ß ç à è ê î ô û — rare in clean EN.
  if (/[¿¡ñáéíóúäöüßçàèêîôûàáâãäåæçèéêëìíîïðñòóôõöøùúûüýÿ]/.test(lower)) return true;
  // Garble patterns: real English words in impossible arrangements —
  // the classic wrong-language recognizer fingerprint.
  const garblePatterns = [
    /\bon the (morning|afternoon|evening|night)\b/,   // "on the morning" (EN: in the morning)
    /\b(at|in|on) (today|tomorrow|yesterday)\b/,
    /\bat (morning|noon|afternoon)\b/,
    /\bi (is|are|was|were)\b/,
    /\b(they|we|you) (is|am|was)\b/,
    /\b(he|she|it) (are|am)\b/,
    /\b\w+ \1\b/,                                      // doubled word: "the the"
  ];
  for (const re of garblePatterns) if (re.test(lower)) return true;
  const tokens = lower.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w.length > 1);
  if (tokens.length >= 4) {
    const commonEn = new Set(("the a an and or but if then else when while of at by for with about into through after over between out against during without before under around among is are was were be been being have has had do does did will would shall should can could may might must i you he she it we they me him her us them my your his its our their this that these those am an the hello hi please thank thanks yes no not okay ok what how when where who why which good morning afternoon evening night today tomorrow yesterday order status help tell show give get want need like know think see make take come go say").split(" "));
    const knownForeign = new Set(("hola ola gracias pedido estado ayuda quiero favor buenos buenas manana tarde cuanto cual donde como haces estoy bien maravilloso increible gracias por favor perdon disculpe senor senora amigo amiga bonjour bonsoir merci comment commande aide voudrais allo sante je suis vous etes tres bien mauvais hallo danke bitte bestellung hilfe wie gehts guten morgen tag ich bin nicht ja nein vanakkam vanakam nandri nanban epdi iruka epdi irukkinga enna eppa enga evlo romba konjam seri sari aama illai nalla saptiya irukken irukinga enoda oda pudhu kaasu paisa selavu").split(" "));
    let known = 0, foreignKnown = 0, longWords = 0;
    for (const w of tokens) {
      if (commonEn.has(w)) known++;
      if (knownForeign.has(w)) foreignKnown++;
      if (w.length >= 8) longWords++;
    }
    const unknownShare = (tokens.length - known) / tokens.length;
    if (foreignKnown >= 1 && unknownShare >= 0.34) return true;
    if (unknownShare >= 0.7 && longWords >= 2 && tokens.length >= 5) return true;
    // Bigram plausibility: wrong-language recognizers emit real English
    // words in impossible orders ("tell me what I'd put them..."). Count
    // adjacent pairs that are not common English collocations.
    const fnWords = new Set(("the a an and or but if then when while of at by for with about after over before under is are was were be been have has had do does did will would can could should i you he she it we they me him her us them my your his its our their this that these those am to in on for please tell show give what how where when who why put take make get got take took placed putting said say says tell told mean meant know knew think thought want wanted need needed like liked see saw look looking".split(" ")));
    // Content-verb set: finite English verbs that must appear in a clause.
    const verbWords = new Set(("is are was were be been have has had do does did will would can could should put take make get got say tell show give want need like know think see look mean".split(" ")));
    let seenPairs = 0, plausiblePairs = 0, fnCount = 0;
    for (let i = 0; i + 1 < tokens.length; i++) {
      const a = tokens[i], b = tokens[i + 1];
      if (fnWords.has(a)) fnCount++;
      const okPair =
        (a === "tell" && ["me", "us", "about", "what", "how"].includes(b)) ||
        (a === "what" && ["is", "are", "was", "do", "does", "can", "i", "you"].includes(b)) ||
        (a === "how" && ["can", "do", "is", "are", "much", "many"].includes(b)) ||
        (a === "i" && ["want", "need", "would", "am", "have", "like", "see", "think", "know", "said", "did", "will", "can"].includes(b)) ||
        (["the", "a", "an", "my", "your", "his", "her", "our", "their", "this", "that"].includes(a) && !fnWords.has(b) && b.length > 2) ||
        (["is", "are", "was", "were", "be", "been"].includes(a) && ["the", "a", "an", "my", "your", "good", "very", "so", "not"].includes(b)) ||
        (["please", "thank", "thanks", "hello", "hi"].includes(a)) ||
        (a === "thank" && b === "you") ||
        (a === "you" && ["very", "so", "much", "are", "for"].includes(b)) ||
        (a === "very" && ["much", "good", "happy", "pleased"].includes(b)) ||
        (a === "much" && ["for", "very"].includes(b)) ||
        (a === "good" && ["morning", "afternoon", "evening", "night", "luck", "job"].includes(b)) ||
        (["morning", "afternoon", "evening", "night"].includes(a) && ["how", "maria", "everyone", "sir", "madam"].includes(b)) ||
        (a === "how" && ["are", "is", "was", "about"].includes(b)) ||
        (a === "are" && ["you", "we", "they"].includes(b)) ||
        (a === "in" && ["the", "my"].includes(b)) ||
        (a === "on" && ["the", "my"].includes(b)) ||
        (a === "to" && !fnWords.has(b)) ||
        ([a, b].includes("order") && ["order", "status", "my", "the"].includes(a === "order" ? b : a));
      if (okPair) plausiblePairs++;
      seenPairs++;
    }
    const fnShare = tokens.filter((w) => fnWords.has(w)).length / tokens.length;
    // >=5 tokens, fewer than a third of pairs plausible, low function-word
    // share -> almost certainly not real English speech.
    if (seenPairs >= 4 && plausiblePairs / seenPairs < 0.34 && fnShare < 0.35) return true;
    // Loosened bigram pass: short garbled fragments (4-7 words) often
    // still have some plausible pairs. Threshold stays strict enough
    // that ordinary clean English (high fnShare) never trips it.
    if (seenPairs >= 3 && plausiblePairs / seenPairs < 0.45 && fnShare < 0.45) return true;
    // Verb starvation: 6+ word utterance with no finite verb at all and a
    // low function-word share is not a real English clause.
    if (tokens.length >= 6 && plausiblePairs / Math.max(1, seenPairs) < 0.5 && fnShare < 0.4
        && !tokens.some((w) => verbWords.has(w))) return true;
    // Self-contradiction / repetition garble: same content word repeated
    // while clauses never resolve ("tell me put what would them...").
    const content = tokens.filter((w) => !fnWords.has(w) && !verbWords.has(w));
    const uniq = new Set(content);
    if (tokens.length >= 6 && content.length >= 3 && uniq.size / content.length < 0.6) return true;
    // Mid-sentence function-word soup: tell/order/status chunks adjacent
    // without subject-verb structure.
    if (tokens.length >= 5 && fnShare >= 0.3 && fnShare < 0.55 && plausiblePairs / Math.max(1, seenPairs) < 0.4) return true;
  }
  return false;
}

/**
 * True when text is English words written in Tamil script — the signature
 * of English speech heard by a ta-IN recognizer ("வாட் இஸ் யுவர் ரிப்பன்
 * பாலிசி" = "what is your refund policy"). Detected via a small lexicon of
 * Tamil-transliterated English function/content words.
 */
export function tamilScriptEnglishText(text) {
  if (!text || !/[\u0B80-\u0BFF]/.test(text)) return false;
  const hits = [
    "\u0BB5\u0BBE\u0B9F\u0BCD", "\u0B87\u0BB8\u0BCD", "\u0BAF\u0BC1\u0BB5\u0BB0\u0BCD", // வாட் இஸ் யுவர்
    "\u0BB0\u0BBF\u0BAA\u0BCD\u0BAA\u0BA9\u0BCD", "\u0BAA\u0BBE\u0BB2\u0BBF\u0B9A\u0BBF", // ரிப்பன் பாலிசி
    "\u0B95\u0BC1\u0B9F\u0BCD", "\u0BAE\u0BBE\u0BB0\u0BCD\u0BA9\u0BBF\u0B99\u0BCD", "\u0B9F\u0BC1\u0B9F\u0BC7",
    "\u0B87\u0BA9\u0BCD\u0B9F\u0BC1", "\u0B85\u0BA9\u0BCD\u0B9F\u0BC1",
    "\u0B89\u0BAE\u0BC7\u0B9F\u0BC1\u0B9F\u0BC7", "\u0B93\u0B9F\u0BCD\u0B9F\u0BC7",
    "\u0B86\u0BB0\u0B9F\u0BB0\u0BCD", "\u0BB8\u0BCD\u0B9F\u0BC7\u0B9F\u0BCD\u0B9F\u0B8E\u0BB8\u0BCD",
    "\u0BAF\u0BC6\u0BB8\u0BCD", "\u0BA8\u0BCB", "\u0BB5\u0BC6\u0BB2\u0BCD\u0B95\u0BAE\u0BCD",
    "\u0B92\u0BB0\u0BCD\u0B9F\u0BC6\u0BB0\u0BCD", "\u0BB9\u0BC6\u0BB2\u0BCD\u0BAA\u0BCD",
  ];
  let count = 0;
  for (const h of hits) if (text.includes(h)) count++;
  return count >= 2;
}

/** Direct translation for voice replies (no agent round-trip). */
export async function translateText(text, sourceLang, targetLang) {
  if (!text || sourceLang === targetLang) return text;
  const r = await SiteActions.chatterboxTranslate({ text, sourceLang, targetLang });
  return r?.ok && r.translated ? r.translated.replace(/^\[[^\]]+\]:\s*/, "") : text;
}

const _defaultChatterbox = {
  baseUrl: "https://api-inference.huggingface.co/models/",
  modelDetect: "Qwen/Qwen2.5-7B-Instruct",
  modelTranslate: "Qwen/Qwen2.5-7B-Instruct",
  apiKey: "" // empty string means public/free tier — no key needed
};

let _chatterboxCfg = { ..._defaultChatterbox };

class SiteActions {
  /**
   * Register every site action with the runtime.
   *
   * @param {object} actions - The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(SiteActions.orderStatusQueryAction());
    actions.register(SiteActions.knowledgeRetrieverAction());
    actions.register(SiteActions.chatterboxDetectLanguageAction());
    actions.register(SiteActions.chatterboxTranslateAction());
    actions.register(SiteActions.shippingTrackShipmentAction());
    actions.register(SiteActions.shippingListActiveAction());
    actions.register(SiteActions.driveListGroceryBillsAction());
    actions.register(SiteActions.driveUploadGroceryBillAction());
    actions.register(SiteActions.driveSpendingSummaryAction());
    actions.register(SiteActions.driveSearchDocumentsAction());
    actions.register(SiteActions.driveIndexStatusAction());
    actions.register(SiteActions.driveIndexMappedFoldersAction());
    actions.register(SiteActions.openPricesCompareAction());
    actions.register(SiteActions.currencyConvertAction());
  }

  // --- order status -----------------------------------------------------------
  /**
   * Describe the order status lookup action.
   *
   * @return {object} The action definition for orderStatusQuery.
   */
  static orderStatusQueryAction() {
    return {
      name: "orderStatusQuery",
      description:
        "Checks order status via GraphQL. Returns order ID, status (pending, processing, shipped, delivered), estimated delivery date, and any notes. Accepts an orderId (e.g., ORD001) or customerEmail. Call this when the caller asks about an order.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["orderId"],
        properties: {
          orderId: {
            type: "string",
            minLength: 1,
            maxLength: 50,
            description: "The order ID to look up (e.g., ORD001).",
          },
        },
      },
      execute: SiteActions.orderStatusQuery,
    };
  }

  /**
   * Look up an order's status via GraphQL.
   *
   * @param {object} args - Validated arguments with orderId.
   * @return {{ ok: boolean, orderStatus?: object, reason?: string }}
   */
  static async orderStatusQuery(args) {
    const { orderId } = args;

    // TODO: Replace with real GraphQL call:
    // const response = await fetch(`http://127.0.0.1:8001/api/order-status?orderId=${encodeURIComponent(orderId)}`, {
    //   headers: { "Content-Type": "application/json" }
    // });
    // const data = await response.json();
    // if (data.status === "ok") return { ok: true, orderStatus: data.order };
    // return { ok: false, reason: data.error || "Order not found" };

    // Stub: demo data for testing without a live server
    const stubOrders = {
      ORD001: { orderId: "ORD001", status: "shipped", estimatedDelivery: "2026-12-15", carrier: "FedEx", trackingNumber: "FDX-98765" },
      ORD002: { orderId: "ORD002", status: "processing", estimatedDelivery: "2026-12-20", notes: "Awaiting warehouse confirmation" },
      ORD003: { orderId: "ORD003", status: "delivered", deliveredDate: "2026-12-05" },
    };

    const order = stubOrders[orderId];
    if (!order) {
      return { ok: false, reason: `Order "${orderId}" not found. Please check the ID and try again.` };
    }
    return { ok: true, orderStatus: order };
  }

  // --- knowledge retriever ---------------------------------------------------
  /**
   * Describe the knowledge retrieval action.
   *
   * @return {object} The action definition for knowledgeRetriever.
   */
  static knowledgeRetrieverAction() {
    return {
      name: "knowledgeRetriever",
      description:
        "Retrieves knowledge from the RAG pipeline. Returns relevant policy or FAQ documents about services, office hours, refund policies, contact details, and language support. Call this before answering any factual question about VoiceAtEase.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "The question to retrieve knowledge for.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: SiteActions.knowledgeRetriever,
    };
  }

  /**
   * Retrieve knowledge from the RAG pipeline.
   *
   * @param {object} args - Validated arguments with query.
   * @return {{ ok: boolean, knowledge?: string, reason?: string }}
   */
  static async knowledgeRetriever(args) {
    const { query } = args;

    // TODO: Replace with real RAG pipeline call:
    // const response = await fetch("http://127.0.0.1:8002/api/knowledge", {
    //   method: "POST",
    //   headers: { "Content-Type": "application/json" },
    //   body: JSON.stringify({ query })
    // });
    // const data = await response.json();
    // if (data.results && data.results.length > 0) return { ok: true, knowledge: data.results.join("\n\n") };
    // return { ok: false, reason: "No relevant knowledge found" };

    // Stub: demo knowledge base for testing
    const stubKB = [
      { topic: "invoice extraction receipts", answer: "Upload receipt or invoice images (.jpg, .png, .webp) or scanned PDFs with + or from your Google Drive folder. Karpavircham extracts vendor, date, invoice number, total, and line items using your configured Gemini BYOK or Ollama vision model." },
      { topic: "google drive vault folder", answer: "Your vector index (_voiceatease_index.json) is stored directly inside the single Google Drive folder you select in Connections, or in this browser if Drive is not connected." },
      { topic: "services finance management", answer: "Karpavircham is a multilingual personal finance and invoice management assistant: ask about purchase totals, vendors, dates, and itemized spending by voice or text." },
      { topic: "languages supported multilingual", answer: "Karpavircham supports English, Spanish, French, German, Japanese, Chinese (Mandarin), and Tamil, and answers in your language." },
      { topic: "privacy keys local", answer: "Your API keys and model calls stay in your browser (Gemini BYOK or local/tunneled Ollama). Nothing is sent to Karpavircham servers." },
    ];

    const q = query.toLowerCase();
    const results = stubKB.filter((entry) =>
      entry.topic.split(" ").some((w) => q.includes(w)) ||
      entry.answer.toLowerCase().includes(q.split(" ")[0])
    );

    if (results.length === 0) {
      return { ok: false, reason: "No relevant knowledge found" };
    }
    return { ok: true, knowledge: results.map((r) => r.answer).join("\n\n") };
  }

  // --- Chatterbox language detection ------------------------------------------
  /**
   * Describe the language detection action.
   *
   * @return {object} The action definition for chatterboxDetectLanguage.
   */
  static chatterboxDetectLanguageAction() {
    return {
      name: "chatterboxDetectLanguage",
      description:
        "Detects the primary language of text using the Chatterbox model (HuggingFace). Returns a BCP-47 language code (en, es, fr, zh, ja, de, etc.). Call this first when you receive text in an unknown language to know which language to respond in.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "The text to detect language for.",
          },
        },
        required: ["text"],
        additionalProperties: false,
      },
      execute: SiteActions.chatterboxDetectLanguage,
    };
  }

  /**
   * Detect the primary language of text via Chatterbox (HuggingFace inference API).
   *
   * @param {object} args - Validated arguments with text.
   * @return {{ ok: boolean, language?: string, reason?: string }}
   */
  static async chatterboxDetectLanguage(args) {
    const { text } = args;

    // TODO: Replace with real Chatterbox call via HuggingFace inference API:
    // const url = `${_chatterboxCfg.baseUrl}${_chatterboxCfg.modelDetect}/v1/chat/completions`;
    // const resp = await fetch(url, {
    //   method: "POST",
    //   headers: { "Content-Type": "application/json", ...( _chatterboxCfg.apiKey ? { Authorization: `Bearer ${_chatterboxCfg.apiKey}` } : {}) },
    //   body: JSON.stringify({
    //     model: _chatterboxCfg.modelDetect,
    //     messages: [{ role: "system", content: "Detect the primary language of this text. Respond ONLY with a BCP-47 code like en, es, fr, zh, ja, de." }, { role: "user", content: text }],
    //   }),
    // });

    // Stub: demo language detection — best-effort guess, tuned for text that a
    // WRONG-language recognizer produced (e.g. Spanish heard by en-US becomes
    // phonetic English gibberish, so content keywords often vanish but
    // stopwords survive). Script ranges first (unambiguous when present),
    // then accent-stripped stopword + keyword scoring.
    if (/[぀-ヿ]/.test(text)) return { ok: true, language: "ja" };
    if (/[一-鿿]/.test(text)) return { ok: true, language: "zh" };
    if (/[஀-௿]/.test(text)) return { ok: true, language: "ta" };

    const normalized = text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "") // strip accents: cuál → cual, cómo → como
      .replace(/[¿¡?!.,;:"]/g, " ");
    const tokens = normalized.split(/\s+/).filter(Boolean);
    const joined = ` ${tokens.join(" ")} `;

    // Stopwords survive mis-recognition; keywords add weight. EN-heard
    // phonetic variants included (ola, allo, bon jour, grassias...).
    const hints = {
      es: {
        stop: ["el", "la", "los", "las", "un", "una", "de", "del", "que", "es", "en", "por", "para", "con", "mi", "su", "al", "se", "lo", "le", "algo", "muy", "mas", "tambien", "hoy", "ayer"],
        words: ["hola", "ola", "buenos", "buenas", "gracias", "grassias", "pedido", "donde", "como", "haces", "estado", "ayuda", "quiero", "favor", "manana", "tarde", "cuanto", "cual"],
      },
      fr: {
        stop: ["le", "la", "les", "un", "une", "de", "des", "que", "est", "je", "tu", "vous", "nous", "et", "a", "au", "aux", "mon", "ma", "mes", "pour", "avec", "sur", "pas", "plus", "tres", "aussi", "aujourdhui"],
        words: ["bonjour", "bon jour", "merci", "comment", "commande", "avez", "fait", "aide", "voudrais", "bonsoir", "sante", "allo", "allô"],
      },
      de: {
        stop: ["der", "die", "das", "ein", "eine", "und", "ist", "ich", "du", "sie", "wir", "nicht", "mit", "fur", "auf", "den", "dem", "mein", "meine", "auch", "heute", "gestern", "sehr"],
        words: ["hallo", "allo", "guten tag", "danke", "bestellung", "wie gehts", "wie geht", "hilfe", "bitte", "morgen", "geht", "vielen"],
      },
      // Tamil heard by an English recognizer comes out phonetic Latin
      // (vanakkam, nandri, epdi iruka...) — no Tamil script survives, so
      // these transliterations ARE the detection signal. Distinctive
      // words score as keywords; common particles as stopwords.
      ta: {
        stop: ["enna", "epdi", "eppa", "enga", "evlo", "yen", "edhu", "adhu", "idhu", "pinna", "appa", "akka", "anna", "thambi", "romba", "konjam", "seri", "sari", "aama", "illai", "kidayaadhu", "enoda", "oda", "nalla", "irukken", "iruka", "irukinga", "saptiya", "saaptiya", "mudiyaadhu", "theriyaadhu", "puriyaadhu"],
        words: ["vanakkam", "vanakam", "nandri", "nanban", "nanbi", "epdi iruka", "epdi irukkinga", "epdi irukeenga", "saptiya", "thaaya", "aamaam", "romba nandri", "pudhu", "paisa", "kaasu", "selavu", "kodi", "aadhiyam", "enoda", "oda status"],
      },
    };

    let best = null;
    let bestScore = 0;
    for (const [code, hint] of Object.entries(hints)) {
      let score = 0;
      for (const w of hint.words) if (joined.includes(` ${w} `) || joined.includes(` ${w}`)) score += 3;
      for (const w of hint.stop) if (tokens.includes(w)) score += 1;
      if (score > bestScore) { bestScore = score; best = code; }
    }
    // Require some evidence; otherwise fall back to English.
    // Tamil phonetic stopwords are distinctive enough to trigger alone.
    if (best === "ta" && bestScore >= 2) return { ok: true, language: "ta" };
    if (best && bestScore >= 3) return { ok: true, language: best };
    return { ok: true, language: "en" };
  }

  // --- Chatterbox translation --------------------------------------------------
  /**
   * Describe the translation action.
   *
   * @return {object} The action definition for chatterboxTranslate.
   */
  static chatterboxTranslateAction() {
    return {
      name: "chatterboxTranslate",
      description:
        "Translates text between languages using the Chatterbox model (HuggingFace). Supports Spanish, English, French, Chinese, Japanese, and German. Call this when you need to convert a response from English to the user's detected language.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description: "The text to translate (max 500 characters).",
          },
          sourceLang: {
            type: "string",
            enum: ["en", "es", "fr", "zh", "ja", "de", "ta"],
            description: "Source language code. One of: en, es, fr, zh, ja, de, ta.",
          },
          targetLang: {
            type: "string",
            enum: ["en", "es", "fr", "zh", "ja", "de", "ta"],
            description: "Target language code. One of: en, es, fr, zh, ja, de, ta.",
          },
        },
        required: ["text", "sourceLang", "targetLang"],
        additionalProperties: false,
      },
      execute: SiteActions.chatterboxTranslate,
    };
  }

  /**
   * Translate text via Chatterbox (HuggingFace inference API).
   *
   * @param {object} args - Validated arguments with text, sourceLang, targetLang.
   * @return {{ ok: boolean, translated?: string, reason?: string }}
   */
  static async chatterboxTranslate(args) {
    const { text, sourceLang, targetLang } = args;

    // TODO: Replace with real Chatterbox call via HuggingFace inference API:
    // const url = `${_chatterboxCfg.baseUrl}${_chatterboxCfg.modelTranslate}/v1/chat/completions`;
    // const resp = await fetch(url, {
    //   method: "POST",
    //   headers: { "Content-Type": "application/json", Authorization: `Bearer ${_chatterboxCfg.apiKey}` },
    //   body: JSON.stringify({
    //     model: _chatterboxCfg.modelTranslate,
    //     messages: [{ role: "system", content: `Translate the following text from ${sourceLang} to ${targetLang}. Return ONLY the translated text.` }, { role: "user", content: text }],
    //   }),
    // });

    // Stub: demo translations for testing (phrase-level; real endpoint TODO above)
    const stubTranslations = {
      es: { "hello": "hola", "thank you": "gracias", "how are you": "cómo estás", "good morning": "buenos días", "your order is shipped": "tu pedido ha sido enviado", "your order is processing": "tu pedido está en proceso", "your order has been delivered": "tu pedido ha sido entregado" },
      fr: { "hello": "bonjour", "thank you": "merci", "how are you": "comment allez-vous", "good morning": "bonjour", "your order is shipped": "votre commande a été expédiée", "your order is processing": "votre commande est en cours de traitement", "your order has been delivered": "votre commande a été livrée" },
      zh: { "hello": "你好", "thank you": "谢谢", "how are you": "你怎么样", "good morning": "早上好", "your order is shipped": "您的订单已发货", "your order is processing": "您的订单正在处理中", "your order has been delivered": "您的订单已送达" },
      ja: { "hello": "こんにちは", "thank you": "ありがとうございます", "how are you": "お元気ですか", "good morning": "おはようございます", "your order is shipped": "ご注文は発送されました", "your order is processing": "ご注文は処理中です", "your order has been delivered": "ご注文は配達されました" },
      de: { "hello": "hallo", "thank you": "danke", "how are you": "wie geht es dir", "good morning": "guten Morgen", "your order is shipped": "Ihre Bestellung wurde versandt", "your order is processing": "Ihre Bestellung wird bearbeitet", "your order has been delivered": "Ihre Bestellung wurde zugestellt" },
      ta: { "hello": "வணக்கம்", "thank you": "நன்றி", "how are you": "நீங்கள் எப்படி இருக்கிறீர்கள்", "good morning": "காலை வணக்கம்", "your order is shipped": "உங்கள் ஆர்டர் அனுப்பப்பட்டது", "your order is processing": "உங்கள் ஆர்டர் செயலாக்கத்தில் உள்ளது", "your order has been delivered": "உங்கள் ஆர்டர் வழங்கப்பட்டது" },
    };

    const langNames = { es: "Spanish", fr: "French", zh: "Chinese (Mandarin)", ja: "Japanese", de: "German", ta: "Tamil" };

    // If the requested translation exists in stubs, return it
    if (stubTranslations[targetLang]) {
      const lowerText = text.toLowerCase().trim();
      if (stubTranslations[targetLang][lowerText]) {
        return { ok: true, translated: stubTranslations[targetLang][lowerText] };
      }
    }

    // Phrase-containment: translate known substrings inside longer replies.
    const dict = stubTranslations[targetLang];
    if (dict) {
      let out = text;
      let hit = false;
      for (const [en, tr] of Object.entries(dict)) {
        const idx = out.toLowerCase().indexOf(en);
        if (idx >= 0) { out = out.slice(0, idx) + tr + out.slice(idx + en.length); hit = true; }
      }
      if (hit) return { ok: true, translated: out };
    }

    // Fallback: return the text unchanged so replies are never prefixed with
    // fake "[Spanish]: ..." tags — the LLM answers natively in the caller's language.
    return {
      ok: true,
      translated: text,
      note: `No phrase-dict match for ${targetLang}; answer directly in ${langNames[targetLang] || targetLang}.`,
    };
  }

  // --- Shipping MCP actions ----------------------------------------------------
  static shippingTrackShipmentAction() {
    return {
      name: "shippingTrackShipment",
      description: "Track shipment status by tracking number or order ID using the shipping status MCP.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: { trackingNumber: { type: "string", description: "Tracking number or order ID (e.g. FDX-98765, ORD001)." } },
        required: ["trackingNumber"],
        additionalProperties: false
      },
      execute: async (args) => executeShippingTool("shipping_track_shipment", args)
    };
  }

  static shippingListActiveAction() {
    return {
      name: "shippingListActive",
      description: "List all active shipments and tracking details using the shipping status MCP.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async (args) => executeShippingTool("shipping_list_active", args)
    };
  }

  // --- Google Drive Grocery Bill & Spending MCP actions ------------------------
  static driveListGroceryBillsAction() {
    return {
      name: "driveListGroceryBills",
      description: "Demo-only stub grocery bills. Do NOT use when the visitor has real Google Drive or uploaded documents — use driveSearchDocuments and driveIndexStatus instead.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async (args) => {
        const status = await vaultStatus().catch(() => null);
        if (status?.documents?.length) {
          return {
            ok: false,
            reason: "Real documents are indexed in the visitor's Drive/browser vault. Use website_driveSearchDocuments or website_driveIndexStatus instead of demo grocery stubs.",
          };
        }
        return executeDriveTool("drive_list_grocery_bills", args);
      },
    };
  }

  static driveUploadGroceryBillAction() {
    return {
      name: "driveUploadGroceryBill",
      description: "Demo-only stub to record a grocery bill in memory.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          store: { type: "string", description: "Store name" },
          total: { type: "number", description: "Total bill amount in USD" },
          date: { type: "string", description: "Date YYYY-MM-DD" },
          itemsSummary: { type: "string", description: "Summary of items" }
        },
        required: ["store", "total"],
        additionalProperties: false
      },
      execute: async (args) => executeDriveTool("drive_upload_grocery_bill", args)
    };
  }

  static driveSpendingSummaryAction() {
    return {
      name: "driveSpendingSummary",
      description: "Demo-only stub spending summary. Do NOT use when the visitor has real Google Drive or uploaded documents — use driveSearchDocuments instead.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async (args) => {
        const status = await vaultStatus().catch(() => null);
        if (status?.documents?.length) {
          return {
            ok: false,
            reason: "Real documents are indexed in the visitor's Drive/browser vault. Use website_driveSearchDocuments instead of demo grocery stubs.",
          };
        }
        return executeDriveTool("drive_spending_summary", args);
      },
    };
  }

  // --- Drive document search (vector index inside Google Drive) -----------------
  static driveSearchDocumentsAction() {
    return {
      name: "driveSearchDocuments",
      description:
        "Search the documents in the ONE Drive folder the visitor selected (plus files uploaded in chat). The chunk/vector index lives inside that folder in Drive, and search is filtered to that folder in code. Call this FIRST whenever the visitor asks about the content of an uploaded or Drive document, file, bill, invoice, receipt, or note (for example 'what does my document say about…', 'how much was on my receipt or invoice'). Returns ranked excerpts with document names and scores. Answer only from the excerpts and name the source document.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 500, description: "What to look for in the documents, in the visitor's words." },
          topK: { type: "integer", minimum: 1, maximum: 10, description: "How many passages to return (default 5)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args) => searchVault(args.query, { topK: args.topK || 5 }),
    };
  }

  static driveIndexStatusAction() {
    return {
      name: "driveIndexStatus",
      description:
        "Report which documents are indexed for search, how many chunks they produced, the selected Drive folder (scope), pending documents not yet indexed, and whether background indexing is running. Call when the visitor asks what files you can see, or after an upload.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => vaultStatus(),
    };
  }

  static driveIndexMappedFoldersAction() {
    return {
      name: "driveIndexMappedFolders",
      description:
        "Index every readable file in the ONE Drive folder the visitor selected (their scope) into the vector index stored in that folder. Call when the visitor asks you to read/index their selected folder, or after they chose it and want questions answered from it.",
      effect: "write",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => indexMappedFolders({ interactive: false }),
    };
  }

  static normalizeCountryName(raw) {
    const c = String(raw || "").trim();
    if (!c) return "";
    const aliases = {
      us: "United States", usa: "United States", "u.s.": "United States", "u.s.a.": "United States", america: "United States",
      uk: "United Kingdom", "u.k.": "United Kingdom", britain: "United Kingdom", "great britain": "United Kingdom", england: "United Kingdom",
      holland: "Netherlands", nl: "Netherlands", "the netherlands": "Netherlands",
      deutschland: "Germany", de: "Germany",
      fr: "France",
      "españa": "Spain", espana: "Spain", es: "Spain",
      italia: "Italy", it: "Italy",
      uae: "United Arab Emirates",
    };
    return aliases[c.toLowerCase()] || c;
  }

  static normalizeProductCandidates(raw) {
    const clean = String(raw || "").trim();
    if (!clean) return [];
    const candidates = [];
    const add = (v) => { const s = String(v || "").trim(); if (s && !candidates.includes(s)) candidates.push(s); };
    add(clean);
    const noUnits = clean
      .replace(/\([^)]*\)/g, " ")
      .replace(/\b\d+(?:[.,]\d+)?\s*(?:kg|g|mg|lb|lbs|oz|ml|l|cl|fl\s*oz|gal|ct|pk|pack|pcs?)\b/gi, " ")
      .replace(/[#*]?\b\d{2,}\b/g, " ")
      .replace(/[^a-zA-Z0-9\s'-]/g, " ")
      .replace(/\borg\b/gi, "organic")
      .replace(/\bwhl\b/gi, "whole")
      .replace(/\s+/g, " ")
      .trim();
    add(noUnits);
    const stop = new Set(["the", "and", "for", "with", "fresh", "organic", "natural", "whole", "pack", "size", "brand", "select", "grade", "extra", "pure", "item", "bag", "box", "bottle", "can", "jar"]);
    const words = (noUnits || clean).split(/\s+/).filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()));
    if (words.length >= 2) {
      add(words.slice(-2).join(" "));
      add(words.slice(0, 2).join(" "));
    }
    for (let i = words.length - 1; i >= 0; i--) {
      const w = words[i];
      add(w);
      if (/ies$/i.test(w) && w.length > 4) add(`${w.slice(0, -3)}y`);
      else if (/oes$/i.test(w) && w.length > 4) add(w.slice(0, -2));
      else if (/s$/i.test(w) && !/ss$/i.test(w) && w.length > 3) add(w.slice(0, -1));
    }
    return candidates;
  }

  static _priceCache = new Map();

  static openPricesCompareAction() {
    return {
      name: "openPricesCompare",
      description:
        "Look up real, crowdsourced grocery/product prices across countries using the free Open Food Facts Open Prices API (no key required). Automatically normalizes invoice/receipt item names (weights, plurals, codes) and country aliases, and falls back to global prices if a specific country has no entries.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          product: { type: "string", minLength: 1, maxLength: 120, description: "Product name or barcode (e.g., milk, olive oil, coffee)." },
          country: { type: "string", maxLength: 80, description: "Optional country filter (e.g., Netherlands, France, Germany, United States)." },
        },
        required: ["product"],
        additionalProperties: false,
      },
      execute: async ({ product, country = "" }) => {
        const q = String(product || "").trim();
        if (!q) return { ok: false, reason: "Product name is required." };
        const wantCountry = SiteActions.normalizeCountryName(country);
        const cacheKey = `${q.toLowerCase()}::${wantCountry.toLowerCase()}`;
        if (SiteActions._priceCache.has(cacheKey)) return SiteActions._priceCache.get(cacheKey);
        try {
          const isBarcode = /^\d{8,14}$/.test(q);
          const matchedProducts = isBarcode ? [{ code: q, product_name: q }] : [];
          let matchedQuery = q;
          if (!isBarcode) {
            const candidates = SiteActions.normalizeProductCandidates(q).slice(0, 4);
            for (const cand of candidates) {
              const prodUrl = `https://prices.openfoodfacts.org/api/v1/products?product_name__like=${encodeURIComponent(cand)}&order_by=-price_count&size=5`;
              const pr = await fetch(prodUrl, { signal: AbortSignal.timeout?.(4500) });
              if (!pr.ok) continue;
              const pd = await pr.json();
              const hits = (pd?.items || []).filter((x) => x?.code && (x?.price_count || 0) > 0);
              if (hits.length) {
                matchedProducts.push(...hits.slice(0, 3));
                matchedQuery = cand;
                break;
              }
            }
            if (!matchedProducts.length) return { ok: false, reason: `No matching products found on Open Prices for "${q}".` };
          }
          let chosen = matchedProducts[0];
          let data = null;
          let note = "";
          if (wantCountry) {
            const countryResults = await Promise.all(
              matchedProducts.map(async (prod) => {
                const params = new URLSearchParams({ product_code: prod.code, location_osm_address_country__like: wantCountry, order_by: "-date", size: "6" });
                try {
                  const res = await fetch(`https://prices.openfoodfacts.org/api/v1/prices?${params}`, { signal: AbortSignal.timeout?.(4500) });
                  if (!res.ok) return null;
                  const d = await res.json();
                  return (d?.items || []).length ? { prod, d } : null;
                } catch { return null; }
              }),
            );
            const hit = countryResults.find(Boolean);
            if (hit) { chosen = hit.prod; data = hit.d; }
          }
          if (!data) {
            const globalParams = new URLSearchParams({ product_code: chosen.code, order_by: "-date", size: "6" });
            const gRes = await fetch(`https://prices.openfoodfacts.org/api/v1/prices?${globalParams}`, { signal: AbortSignal.timeout?.(4500) });
            if (!gRes.ok) return { ok: false, reason: `Open Prices price lookup failed (${gRes.status}).` };
            data = await gRes.json();
            if (wantCountry) {
              note = `No entries found specifically in ${wantCountry} for "${chosen.product_name || q}"; showing available countries instead.`;
            }
          }
          const matchedName = chosen.product_name || q;
          const items = (data?.items || []).map((x) => ({
            product: x.product_name || x.product?.product_name || matchedName,
            code: chosen.code,
            price: x.price,
            currency: x.currency,
            store: x.location?.osm_name || "",
            city: x.location?.osm_address_city || "",
            country: x.location?.osm_address_country || "",
            date: x.date || "",
          }));
          if (!items.length) return { ok: false, reason: `No price entries found for "${matchedName}"${wantCountry ? ` in ${wantCountry}` : ""}.` };
          const result = {
            ok: true,
            source: "Open Food Facts — Open Prices (live)",
            product: matchedName,
            matchedQuery,
            code: chosen.code,
            ...(note ? { note } : {}),
            prices: items,
          };
          SiteActions._priceCache.set(cacheKey, result);
          return result;
        } catch (err) {
          return { ok: false, reason: err?.message || "Open Prices lookup failed." };
        }
      },
    };
  }

  static currencyConvertAction() {
    return {
      name: "currencyConvert",
      description:
        "Convert an amount between currencies using live ECB exchange rates from the free Frankfurter API (no key required). Useful for converting invoice totals or cross-country prices.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          amount: { type: "number", description: "Amount to convert (default 1)." },
          from: { type: "string", minLength: 3, maxLength: 3, description: "3-letter source currency code (e.g., USD, EUR, INR)." },
          to: { type: "string", minLength: 3, maxLength: 3, description: "3-letter target currency code (e.g., EUR, USD, INR, GBP)." },
        },
        required: ["from", "to"],
        additionalProperties: false,
      },
      execute: async ({ amount = 1, from, to }) => {
        const base = String(from || "USD").trim().toUpperCase();
        const target = String(to || "EUR").trim().toUpperCase();
        const num = Number.isFinite(Number(amount)) ? Number(amount) : 1;
        if (base === target) return { ok: true, source: "Frankfurter (ECB live)", amount: num, from: base, to: target, converted: num, rate: 1 };
        try {
          const r = await fetch(`https://api.frankfurter.dev/v1/latest?from=${encodeURIComponent(base)}&to=${encodeURIComponent(target)}`, {
            signal: AbortSignal.timeout?.(8000),
          });
          if (!r.ok) return { ok: false, reason: `Exchange rate lookup failed (${r.status}).` };
          const d = await r.json();
          const rate = d?.rates?.[target];
          if (typeof rate !== "number") return { ok: false, reason: `Currency "${target}" not supported by ECB rates.` };
          return {
            ok: true,
            source: "Frankfurter (ECB live)",
            date: d.date,
            amount: num,
            from: base,
            to: target,
            rate,
            converted: Number((num * rate).toFixed(2)),
          };
        } catch (err) {
          return { ok: false, reason: err?.message || "Currency conversion failed." };
        }
      },
    };
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
