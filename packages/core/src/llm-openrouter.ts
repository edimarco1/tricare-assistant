import type { LlmClient, LlmRequest, LlmResponse } from "./types.js";

/**
 * OpenRouter (OpenAI-compatible) client. Runs in Node (eval/CLI) and in the
 * extension background script. In production this class would be replaced by
 * a client for the site's own backend gateway (which holds the key, enforces
 * rate limits and spending caps) - the pipeline only sees the LlmClient interface.
 */
export class OpenRouterClient implements LlmClient {
  constructor(private apiKey: string, private opts: { referer?: string; title?: string; reasoning?: "off" | "low" | "minimal" } = {}) {}

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const t0 = Date.now();
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      max_tokens: req.maxTokens ?? 800,
      temperature: req.temperature ?? 0.1,
      usage: { include: true },
    };
    // Small Liquid models are "reasoning" models: hidden reasoning tokens eat the
    // output budget. Keep it minimal so the JSON actually arrives.
    if (this.opts.reasoning === "off") body.reasoning = { enabled: false };
    else if (this.opts.reasoning === "low") body.reasoning = { effort: "low", exclude: true };
    // measured: Liquid models ignore reasoning.max_tokens; "minimal" cuts hidden reasoning ~40% vs "low"
    else if (this.opts.reasoning === "minimal") body.reasoning = { effort: "minimal", exclude: true };
    if (req.json) {
      body.response_format = { type: "json_schema", json_schema: { name: req.json.name, strict: true, schema: req.json.schema } };
    }
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          signal: req.signal,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            ...(this.opts.referer ? { "HTTP-Referer": this.opts.referer } : {}),
            "X-Title": this.opts.title ?? "TRICARE assistant prototype",
          },
          body: JSON.stringify(body),
        });
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok || data.error) {
          const msg = data?.error?.message ?? `HTTP ${res.status}`;
          if (res.status === 429 || res.status >= 500) { lastErr = new Error(msg); await sleep(800 * (attempt + 1)); continue; }
          throw new Error(`OpenRouter: ${msg}`);
        }
        const choice = data.choices?.[0];
        const text: string = choice?.message?.content ?? "";
        return {
          text,
          model: data.model ?? req.model,
          provider: data.provider,
          latencyMs: Date.now() - t0,
          finishReason: choice?.finish_reason,
          reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
          usage: {
            promptTokens: data.usage?.prompt_tokens ?? 0,
            completionTokens: data.usage?.completion_tokens ?? 0,
            costUsd: data.usage?.cost ?? 0,
          },
        };
      } catch (e) {
        if ((e as Error).name === "AbortError") throw e;
        lastErr = e;
        if (String((e as Error).message).startsWith("OpenRouter:")) throw e;
        await sleep(800 * (attempt + 1));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Tolerant JSON extraction: small models sometimes wrap JSON in prose or code fences. */
export function parseJsonLoose<T>(text: string): T | null {
  const t = text.trim();
  try { return JSON.parse(t) as T; } catch { /* fallthrough */ }
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]) as T; } catch { /* */ } }
  const start = t.indexOf("{"); const end = t.lastIndexOf("}");
  if (start >= 0 && end > start) { try { return JSON.parse(t.slice(start, end + 1)) as T; } catch { /* */ } }
  return null;
}

/** Per-request routing: Liquid reasoning models get effort "minimal"; others use provider defaults. */
export function createRoutedOpenRouterClient(apiKey: string, opts: { referer?: string; title?: string } = {}) {
  const liquid = new OpenRouterClient(apiKey, { ...opts, reasoning: "minimal" });
  const plain = new OpenRouterClient(apiKey, opts);
  return { complete: (r: import("./types.js").LlmRequest) => (r.model.startsWith("liquid/") ? liquid : plain).complete(r) };
}
