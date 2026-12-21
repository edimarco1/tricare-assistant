import type { ChatMessage, LlmClient, LlmRequest, LlmResponse } from "./types.js";

/**
 * Amazon Bedrock client, using the Bedrock Runtime **Converse** API
 * (model-neutral: Claude, Nova, Llama, Mistral... all take the same shape).
 *
 *   POST https://bedrock-runtime.{region}.amazonaws.com/model/{modelId}/converse
 *   Authorization: Bearer <Bedrock API key>        (AWS_BEARER_TOKEN_BEDROCK)
 *
 * Request/response shapes follow AWS's public API reference:
 *   https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html
 *   https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys-use.html
 *
 * Bedrock API keys are the simplest auth for a demo (one header, no SigV4).
 * A production server would instead use its IAM role (SigV4 via the AWS SDK),
 * so no long-lived key exists at all; the LlmClient interface stays the same.
 *
 * Converse returns token usage but not a price, so costUsd is an ESTIMATE from
 * the price table below (per million tokens). Check your Bedrock pricing page.
 */
export interface BedrockOptions {
  region?: string;                       // default "us-east-1"
  /** "low" | "medium" | "high" ... sent as outputConfig.effort to Claude models only. */
  effort?: string;
  /** $ per 1M tokens, keyed by a substring of the model id. */
  prices?: Record<string, { in: number; out: number }>;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

/** Claude Haiku 5.5: Anthropic list price; Bedrock bills via AWS Marketplace and may differ. */
export const BEDROCK_PRICES: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.10, out: 0.50 },
  "claude-sonnet-5-5": { in: 2.00, out: 10.00 },
  "nova-micro": { in: 0.035, out: 0.14 },
  "nova-lite": { in: 0.06, out: 0.24 },
};

/** Global cross-Region inference profile for Claude Haiku 5.5 (works from any commercial Region). */
export const BEDROCK_DEFAULT_MODEL = "global.anthropic.claude-haiku-5-5";

export class BedrockConverseClient implements LlmClient {
  private region: string;
  private fetchImpl: typeof fetch;

  constructor(private apiKey: string, private opts: BedrockOptions = {}) {
    this.region = opts.region ?? "us-east-1";
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
  }

  endpoint(modelId: string) {
    return `https://bedrock-runtime.${this.region}.amazonaws.com/model/${encodeURIComponent(modelId)}/converse`;
  }

  buildBody(req: LlmRequest): Record<string, unknown> {
    const { system, messages } = toConverseMessages(req.messages);
    const body: Record<string, unknown> = {
      messages,
      inferenceConfig: { maxTokens: req.maxTokens ?? 800 },
    };
    if (system.length) body.system = system;
    // Current Claude models reject non-default sampling params, so temperature is only sent to other models.
    const isClaude = /anthropic\./.test(req.model);
    if (!isClaude && req.temperature !== undefined) (body.inferenceConfig as Record<string, unknown>).temperature = req.temperature;
    const outputConfig: Record<string, unknown> = {};
    if (isClaude && this.opts.effort) outputConfig.effort = this.opts.effort;
    if (req.json) {
      outputConfig.textFormat = {
        type: "json_schema",
        structure: { jsonSchema: { name: req.json.name, schema: JSON.stringify(req.json.schema) } },
      };
    }
    if (Object.keys(outputConfig).length) body.outputConfig = outputConfig;
    return body;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const t0 = Date.now();
    const body = this.buildBody(req);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetchImpl(this.endpoint(req.model), {
          method: "POST",
          signal: req.signal,
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body),
        });
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = data?.message ?? data?.Message ?? `HTTP ${res.status}`;
          // 429 ThrottlingException / ModelNotReady, 5xx, 408 ModelTimeout: retry. 400/403/404: don't.
          if (res.status === 429 || res.status === 408 || res.status >= 500) { lastErr = new Error(`Bedrock: ${msg}`); await sleep(800 * (attempt + 1)); continue; }
          throw new BedrockError(res.status, res.status === 401 || res.status === 403 ? `Bedrock auth failed (${res.status}): ${msg}` : `Bedrock: ${msg}`);
        }
        // content may also hold reasoningContent blocks (thinking); keep only text.
        const blocks: any[] = data?.output?.message?.content ?? [];
        const text = blocks.filter((b) => typeof b?.text === "string").map((b) => b.text).join("");
        const promptTokens = data?.usage?.inputTokens ?? 0;
        const completionTokens = data?.usage?.outputTokens ?? 0;
        return {
          text,
          model: req.model,
          provider: "bedrock",
          latencyMs: Date.now() - t0,
          finishReason: mapStop(data?.stopReason),
          usage: { promptTokens, completionTokens, costUsd: estimateCost(req.model, promptTokens, completionTokens, this.opts.prices) },
        };
      } catch (e) {
        if ((e as Error).name === "AbortError" || e instanceof BedrockError) throw e;
        lastErr = e;
        await sleep(800 * (attempt + 1));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

export class BedrockError extends Error {
  constructor(public status: number, message: string) { super(message); this.name = "BedrockError"; }
}

/**
 * Converse wants system prompts in a separate `system` array, messages as
 * content-block arrays, the first message from the user, and roles alternating.
 */
export function toConverseMessages(msgs: ChatMessage[]) {
  const system = msgs.filter((m) => m.role === "system").map((m) => ({ text: m.content }));
  const messages: { role: "user" | "assistant"; content: { text: string }[] }[] = [];
  for (const m of msgs) {
    if (m.role === "system") continue;
    const last = messages[messages.length - 1];
    if (last && last.role === m.role) last.content.push({ text: m.content }); // merge same-role neighbors
    else messages.push({ role: m.role, content: [{ text: m.content }] });
  }
  if (messages[0]?.role === "assistant") messages.unshift({ role: "user", content: [{ text: "(continue)" }] });
  return { system, messages };
}

/** Map Converse stopReason to the OpenAI-style finish reasons the pipeline already checks. */
function mapStop(r: string | undefined) {
  if (r === "max_tokens" || r === "model_context_window_exceeded") return "length";
  if (r === "end_turn" || r === "stop_sequence") return "stop";
  return r;
}

export function estimateCost(model: string, inTok: number, outTok: number, prices = BEDROCK_PRICES) {
  const key = Object.keys(prices).find((k) => model.includes(k));
  if (!key) return 0;
  return (inTok * prices[key].in + outTok * prices[key].out) / 1e6;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
