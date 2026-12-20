import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createBrain, chunkSpokenText, executeTool } from "../voice/maria-brain.js";
import { createFakeLlmServer } from "../scripts/fake-llm.mjs";

async function collect(gen) {
  let out = "";
  for await (const chunk of gen) out += chunk;
  return out;
}

test("chunkSpokenText splits sentences and preserves the full text", () => {
  const text = "Your order ORD002 is being processed. It is awaiting warehouse confirmation, with delivery around December 20.";
  const chunks = chunkSpokenText(text);
  assert.deepEqual(chunks.map((c) => c.trim()), [
    "Your order ORD002 is being processed.",
    "It is awaiting warehouse confirmation, with delivery around December 20.",
  ]);
  assert.equal(chunks.join("").trim(), text);
  assert.deepEqual(chunkSpokenText("one"), ["one"]);
  assert.deepEqual(chunkSpokenText(""), []);
});

test("tools execute over the shared data module", () => {
  const order = executeTool("orderStatusQuery", { orderId: "ORD001" });
  assert.equal(order.ok, true);
  assert.equal(order.order.trackingNumber, "FDX-98765");
  assert.equal(executeTool("orderStatusQuery", { orderId: "ORD999" }).ok, false);
  assert.match(executeTool("knowledgeRetriever", { query: "refund policy?" }).knowledge, /14 days/);
  assert.equal(executeTool("noSuchTool", {}).ok, false);
});

test("demo brain answers orders and KB fully offline", async () => {
  const brain = createBrain({ mode: "demo" });
  assert.match(await collect(brain({ utterance: "status of ORD002 please" })), /being processed/);
  assert.match(await collect(brain({ utterance: "what are your hours" })), /Monday to Friday/);
  assert.match(await collect(brain({ utterance: "order 003" })), /delivered on December 5/);
});

let fakeLlm;
let fakeLlmBase;
before(async () => {
  fakeLlm = createFakeLlmServer();
  await new Promise((r) => fakeLlm.listen(0, r));
  fakeLlmBase = `http://127.0.0.1:${fakeLlm.address().port}/v1`;
});
after(() => fakeLlm.close());

test("llm brain streams a grounded tool answer via the local fake LLM", async () => {
  const brain = createBrain({ mode: "llm", llmBaseUrl: fakeLlmBase, llmModel: "fake-maria" });
  const chunks = [];
  for await (const c of brain({ utterance: "Can you track my order?", history: [], lang: "en-US" })) chunks.push(c);
  assert.ok(chunks.length > 2, "expected streamed tokens, not one blob");
  assert.match(chunks.join(""), /ORD001/);
  assert.match(chunks.join(""), /FDX-98765/);
});

test("llm brain handles KB and Spanish tool turns", async () => {
  const brain = createBrain({ mode: "llm", llmBaseUrl: fakeLlmBase, llmModel: "fake-maria" });
  assert.match(
    await collect(brain({ utterance: "What is your refund policy?", lang: "en-US" })),
    /14 days of delivery/,
  );
  const es = await collect(brain({ utterance: "¿Cuál es el estado de mi pedido ORD002?", lang: "es-ES" }));
  assert.match(es, /ORD002/);
  assert.match(es, /proceso/);
});

test("llm brain falls back to the demo responder when the LLM is unreachable", async () => {
  const brain = createBrain({ mode: "llm", llmBaseUrl: "http://127.0.0.1:9/v1", llmModel: "fake-maria" });
  assert.match(await collect(brain({ utterance: "order ORD003 status" })), /delivered/);
});

test("abort signal stops a delayed demo stream", async () => {
  const brain = createBrain({ mode: "demo", chunkDelayMs: 100 });
  const controller = new AbortController();
  const gen = brain({ utterance: "Tell me about refunds and office hours", signal: controller.signal });
  const first = await gen.next();
  assert.equal(first.done, false);
  controller.abort();
  const rest = await collect(gen);
  assert.equal(rest, "");
  await gen.return();
});
