/**
 * Offline tests for the Amazon Bedrock Converse client: request shape, auth
 * header, structured-output config, response parsing, retries. No AWS account
 * or network needed; responses mirror the examples in AWS's API reference.
 *   npx tsx eval/bedrock.test.ts
 *
 * Live check (needs a Bedrock API key with model access):
 *   AWS_BEARER_TOKEN_BEDROCK=... AWS_REGION=us-east-1 npx tsx eval/run.ts --provider bedrock --only known-prime-fee-groupB
 */
import { BedrockConverseClient, toConverseMessages, estimateCost, BEDROCK_DEFAULT_MODEL } from "../packages/core/src/llm-bedrock.js";

let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) fails++; };

type Call = { url: string; init: RequestInit };
function fakeFetch(responses: { status: number; body: unknown }[]) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const OK = {
  output: { message: { role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "hidden" } } }, { text: '{"status":"answered"}' }] } },
  stopReason: "end_turn",
  usage: { inputTokens: 1200, outputTokens: 80, totalTokens: 1280 },
  metrics: { latencyMs: 640 },
};

// ---- request shape ----
{
  const { impl, calls } = fakeFetch([{ status: 200, body: OK }]);
  const c = new BedrockConverseClient("test-key", { region: "us-gov-west-1", effort: "low", fetchImpl: impl });
  const r = await c.complete({
    model: BEDROCK_DEFAULT_MODEL,
    messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }],
    maxTokens: 500, temperature: 0.1,
    json: { name: "answer", schema: { type: "object", properties: { status: { type: "string" } } } },
  });
  const body = JSON.parse(String(calls[0].init.body));
  const h = calls[0].init.headers as Record<string, string>;
  check("POST to bedrock-runtime.{region}/model/{id}/converse", calls[0].url === "https://bedrock-runtime.us-gov-west-1.amazonaws.com/model/global.anthropic.claude-haiku-5-5/converse");
  check("Authorization: Bearer <key>", h.Authorization === "Bearer test-key");
  check("system prompt goes in system[] blocks", JSON.stringify(body.system) === '[{"text":"SYS"}]');
  check("messages use content blocks", JSON.stringify(body.messages) === '[{"role":"user","content":[{"text":"hi"}]}]');
  check("inferenceConfig.maxTokens set", body.inferenceConfig.maxTokens === 500);
  check("no temperature for Claude (current models reject sampling params)", body.inferenceConfig.temperature === undefined);
  check("outputConfig.effort sent to Claude", body.outputConfig.effort === "low");
  const js = body.outputConfig.textFormat;
  check("structured output: textFormat json_schema with schema as a JSON string",
    js.type === "json_schema" && js.structure.jsonSchema.name === "answer" && typeof js.structure.jsonSchema.schema === "string" && JSON.parse(js.structure.jsonSchema.schema).type === "object");
  // ---- response parsing ----
  check("text = text blocks only (reasoningContent skipped)", r.text === '{"status":"answered"}');
  check("usage mapped", r.usage.promptTokens === 1200 && r.usage.completionTokens === 80);
  check("cost estimated from price table", Math.abs(r.usage.costUsd - (1200 * 0.10 + 80 * 0.50) / 1e6) < 1e-12);
  check("stopReason end_turn -> finish stop", r.finishReason === "stop");
}

// ---- non-Claude model: temperature kept, no effort ----
{
  const { impl, calls } = fakeFetch([{ status: 200, body: OK }]);
  const c = new BedrockConverseClient("k", { effort: "low", fetchImpl: impl });
  await c.complete({ model: "us.amazon.nova-micro-v1:0", messages: [{ role: "user", content: "x" }], temperature: 0.2 });
  const body = JSON.parse(String(calls[0].init.body));
  check("non-Claude model: temperature passed through", body.inferenceConfig.temperature === 0.2);
  check("non-Claude model: no effort, no outputConfig", body.outputConfig === undefined);
}

// ---- retries and errors ----
{
  const { impl, calls } = fakeFetch([{ status: 429, body: { message: "Too many requests" } }, { status: 200, body: OK }]);
  const c = new BedrockConverseClient("k", { fetchImpl: impl });
  const r = await c.complete({ model: BEDROCK_DEFAULT_MODEL, messages: [{ role: "user", content: "x" }] });
  check("429 ThrottlingException is retried, then succeeds", calls.length === 2 && r.text.length > 0);
}
{
  const { impl, calls } = fakeFetch([{ status: 403, body: { message: "Authentication failed" } }]);
  const c = new BedrockConverseClient("bad", { fetchImpl: impl });
  let msg = "";
  try { await c.complete({ model: BEDROCK_DEFAULT_MODEL, messages: [{ role: "user", content: "x" }] }); } catch (e) { msg = (e as Error).message; }
  check("403 is not retried and reads as an auth error", calls.length === 1 && /auth/i.test(msg));
}
{
  const { impl } = fakeFetch([{ status: 200, body: { ...OK, stopReason: "max_tokens" } }]);
  const r = await new BedrockConverseClient("k", { fetchImpl: impl }).complete({ model: BEDROCK_DEFAULT_MODEL, messages: [{ role: "user", content: "x" }] });
  check("stopReason max_tokens -> finish length (pipeline's truncation signal)", r.finishReason === "length");
}

// ---- message conversion ----
{
  const { system, messages } = toConverseMessages([
    { role: "system", content: "a" }, { role: "user", content: "q1" }, { role: "user", content: "q2" }, { role: "assistant", content: "r" },
  ]);
  check("same-role neighbors merged (Converse requires alternation)", messages.length === 2 && messages[0].content.length === 2 && system.length === 1);
  const lead = toConverseMessages([{ role: "assistant", content: "r" }]).messages;
  check("conversation starting with assistant gets a user turn first", lead[0].role === "user");
}
check("unknown model -> cost 0 (not guessed)", estimateCost("some.unknown-model", 1000, 1000) === 0);

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
