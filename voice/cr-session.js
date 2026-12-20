/**
 * VoiceAtEase — voice/cr-session.js
 *
 * Transport-separate ConversationRelay session handler. It knows the Twilio
 * ConversationRelay wire protocol (setup / prompt / interrupt / dtmf in;
 * streamed text tokens, hints, language hints and end out) and nothing about
 * sockets: the caller supplies a `send(obj)` callback, so the same handler
 * is driven by the real WebSocket in voice-proxy.js, by the fake-Twilio test
 * client locally, and by unit tests with a capturing fake send.
 *
 * Protocol reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 */

/** Languages Maria may ask Twilio TTS to speak, keyed by base language. */
const TTS_LANGUAGES = {
  en: "en-US",
  es: "es-ES",
  fr: "fr-FR",
  de: "de-DE",
  ja: "ja-JP",
  zh: "zh-CN",
};

/**
 * Pick the TTS language tag for a caller language. ConversationRelay errors
 * (64106, tokens not spoken) on unsupported language/voice pairs, so anything
 * outside the whitelist — notably Tamil, a browser-voice-only demonstration —
 * falls back to en-US for speech while the session keeps the caller's language.
 * @param {string} lang BCP-47 tag from a prompt frame ("es-ES", "en", ...)
 * @returns {string} a whitelisted TTS language tag
 */
export function ttsLanguageFor(lang) {
  const base = String(lang || "en").toLowerCase().split(/[-_]/)[0];
  return TTS_LANGUAGES[base] || "en-US";
}

/** Short localized "still there?" lines for the silence re-prompt. */
const SILENCE_LINES = {
  en: "Are you still there? I can check an order status or answer a question about refunds or our hours.",
  es: "¿Sigue ahí? Puedo revisar el estado de su pedido o responder preguntas sobre reembolsos y horarios.",
  fr: "Vous êtes toujours là ? Je peux vérifier une commande ou répondre à vos questions sur les délais et les remboursements.",
  de: "Sind Sie noch da? Ich kann eine Bestellung prüfen oder Fragen zu Rückerstattungen und Öffnungszeiten beantworten.",
  ja: "まだいらっしゃいますか？注文の追跡や返金・営業時間についてのご質問にお答えできます。",
  zh: "您还在吗？我可以帮您查询订单状态，或者解答退款和营业时间的问题。",
};

const GOODBYE_LINES = {
  en: "I'll let you go for now. Thank you for calling VoiceAtEase — goodbye!",
  es: "Le dejo descansar por ahora. Gracias por llamar a VoiceAtEase. ¡Hasta luego!",
  fr: "Merci d'avoir appelé VoiceAtEase. Au revoir !",
  de: "Vielen Dank für Ihren Anruf bei VoiceAtEase. Auf Wiederhören!",
  ja: "VoiceAtEase にお電話いただきありがとうございました。またどうぞ。",
  zh: "感谢您致电 VoiceAtEase，再见！",
};

function baseLang(lang) {
  return String(lang || "en").toLowerCase().split(/[-_]/)[0];
}

/**
 * One ConversationRelay call session.
 */
export class ConversationRelaySession {
  /**
   * @param {object} opts
   * @param {(msg: object) => void} opts.send transport send callback
   * @param {(ctx: object) => AsyncGenerator<string>} opts.brain streaming brain (voice/maria-brain.js)
   * @param {string} [opts.hints] speech-recognition hints, sent once on setup
   * @param {number} [opts.silenceMs=25000] silence before a re-prompt; 0 disables
   * @param {number} [opts.maxSilenceReprompts=2] re-prompts before a polite end
   * @param {(line: string) => void} [opts.log] logger (defaults to console)
   */
  constructor({ send, brain, hints = "", silenceMs = 25000, maxSilenceReprompts = 2, log = console.log }) {
    this.send = send;
    this.brain = brain;
    this.hints = hints;
    this.silenceMs = silenceMs;
    this.maxSilenceReprompts = maxSilenceReprompts;
    this.log = log;

    this.callSid = "";
    this.sessionId = "";
    this.lang = "en-US";
    this.history = []; // [{ role: "user"|"assistant", text }]
    this.generation = 0; // bumped on interrupt/new turn; stale streams stop
    this.abort = null; // AbortController for the in-flight brain stream
    this.pendingDigits = ""; // keypad entry buffer (DTMF)
    this.silenceTimer = null;
    this.silenceCount = 0;
    this.closed = false;
  }

  async handle(message) {
    if (!message || this.closed) return;
    switch (message.type) {
      case "setup": return this.onSetup(message);
      case "prompt": return this.onPrompt(message);
      case "interrupt": return this.onInterrupt(message);
      case "dtmf": return this.onDtmf(message);
      case "error": this.log(`[CR ${this.callSid}] Twilio error: ${message.description || ""}`); return;
      case "info": this.log(`[CR ${this.callSid}] info ${message.name}: ${JSON.stringify(message.value || {})}`); return;
      default: this.log(`[CR ${this.callSid}] unhandled frame type="${message.type}" (ignored)`); return;
    }
  }

  onSetup(message) {
    this.sessionId = message.sessionId || "";
    this.callSid = message.callSid || "";
    if (message.from || message.to) {
      this.log(`[CR ${this.callSid}] setup from=${message.from || "?"} to=${message.to || "?"}`);
    }
    // The welcome greeting itself is spoken from TwiML welcomeGreeting; here we
    // only prime speech recognition with order/policy vocabulary.
    if (this.hints) this.send({ type: "hints", hints: this.hints });
    this.armSilenceTimer();
  }

  async onPrompt(message) {
    const text = String(message.voicePrompt || "").trim();
    if (message.lang) this.lang = message.lang;
    if (!message.last) {
      // Partial prompt (caller still speaking): buffered by Twilio, nothing to
      // answer yet. A final prompt for the turn will follow.
      this.log(`[CR ${this.callSid}] partial prompt ignored: "${text}"`);
      return;
    }
    if (!text) return;
    this.silenceCount = 0;
    this.clearSilenceTimer();
    await this.speakTurn(text, {});
  }

  onInterrupt(message) {
    // Caller barged in: stop generating at once, drop queued tokens, and keep
    // what they managed to say as context for the next turn.
    this.generation += 1;
    this.abort?.abort();
    const partial = String(message.utteranceUntilInterrupt || "").trim();
    if (partial) this.history.push({ role: "user", text: `${partial} — (caller interrupted Maria here)` });
    this.log(`[CR ${this.callSid}] interrupt after ${message.durationUntilInterruptMs ?? "?"}ms: "${partial}"`);
    this.armSilenceTimer();
  }

  async onDtmf(message) {
    const digit = String(message.digit || "");
    if (digit === "*") { this.pendingDigits = ""; return; }
    if (!/^\d$/.test(digit)) return;
    this.pendingDigits += digit;
    this.log(`[CR ${this.callSid}] dtmf ${digit} (buffer="${this.pendingDigits}")`);
    if (this.pendingDigits.length >= 3) {
      const orderId = `ORD${this.pendingDigits.slice(-3)}`;
      this.pendingDigits = "";
      this.silenceCount = 0;
      this.clearSilenceTimer();
      await this.speakTurn("The caller entered their order number on the keypad.", { orderId });
    }
  }

  /** Run one brain turn and stream its chunks to Twilio as text tokens. */
  async speakTurn(utterance, { orderId = "" } = {}) {
    const generation = ++this.generation;
    const controller = new AbortController();
    this.abort = controller;
    const lang = this.lang;
    let spoken = "";
    let pending = null; // previous chunk, held so the final one carries last:true
    let sentAny = false;

    const sendToken = (token, last) => {
      const frame = { type: "text", token, last, interruptible: true };
      if (!sentAny) frame.lang = ttsLanguageFor(lang); // first token sets the reply language
      this.send(frame);
      sentAny = true;
    };

    try {
      for await (const chunk of this.brain({
        utterance,
        history: this.history.slice(-10),
        lang,
        orderId,
        signal: controller.signal,
      })) {
        if (this.closed || controller.signal.aborted || generation !== this.generation) return;
        if (!chunk) continue;
        spoken += chunk;
        if (pending !== null) sendToken(pending, false);
        pending = chunk;
      }
    } catch (err) {
      if (!controller.signal.aborted) this.log(`[CR ${this.callSid}] brain error: ${err.message}`);
    }

    if (this.closed || controller.signal.aborted || generation !== this.generation) return;
    if (!sentAny && pending === null) {
      // Brain produced nothing (e.g. immediate error): one graceful line.
      pending = "I'm sorry, something went wrong on my end. Please call us at 1-800-555-0199 and we'll help you right away.";
      spoken = pending;
    }
    sendToken(pending ?? "", true);
    if (spoken.trim()) {
      this.history.push({ role: "user", text: utterance }, { role: "assistant", text: spoken.trim() });
    }
    this.armSilenceTimer();
  }

  /** Send a fixed line as a single non-streamed text token (silence handling). */
  speakLine(text) {
    this.send({ type: "text", token: text, last: true, interruptible: true, lang: ttsLanguageFor(this.lang) });
  }

  armSilenceTimer() {
    this.clearSilenceTimer();
    if (!this.silenceMs || this.closed) return;
    this.silenceTimer = setTimeout(() => this.onSilenceTimeout(), this.silenceMs);
    this.silenceTimer.unref?.();
  }

  clearSilenceTimer() {
    if (this.silenceTimer) { clearTimeout(this.silenceTimer); this.silenceTimer = null; }
  }

  onSilenceTimeout() {
    this.silenceTimer = null;
    if (this.closed) return;
    const base = baseLang(this.lang);
    if (this.silenceCount < this.maxSilenceReprompts) {
      this.silenceCount += 1;
      this.log(`[CR ${this.callSid}] silence ${this.silenceCount}/${this.maxSilenceReprompts}: re-prompting`);
      this.speakLine(SILENCE_LINES[base] || SILENCE_LINES.en);
      this.armSilenceTimer();
    } else {
      this.log(`[CR ${this.callSid}] silence ${this.silenceCount}/${this.maxSilenceReprompts}: ending politely`);
      this.speakLine(GOODBYE_LINES[base] || GOODBYE_LINES.en);
      this.send({
        type: "end",
        handoffData: JSON.stringify({ reason: "silence", callSid: this.callSid }),
      });
      this.closed = true;
    }
  }

  close() {
    this.closed = true;
    this.generation += 1;
    this.abort?.abort();
    this.clearSilenceTimer();
  }
}
