import { answerQuestion, DEFAULT_CONFIG, type PipelineConfig } from "../../../core/src/pipeline.js";
import { ConversationMemory } from "../../../core/src/context.js";
import type { AnswerCache } from "../../../core/src/cache-guard.js";
import type { Answer, LlmClient, PipelineEvent, SearchApi } from "../../../core/src/types.js";
import { OpenRouterClient } from "../../../core/src/llm-openrouter.js";
import { BedrockConverseClient } from "../../../core/src/llm-bedrock.js";

/**
 * Amazon Bedrock (Converse API) client. Claude models get effort "low": the
 * pipeline's steps are short and structured, and low effort keeps hidden
 * thinking (billed as output) small.
 */
export function bedrockFor(apiKey: string, region: string): LlmClient {
  return new BedrockConverseClient(apiKey, { region, effort: "low" });
}

/**
 * OpenRouter client that picks the reasoning setting per request (core's
 * recommendation): Liquid models do mandatory hidden reasoning and "minimal" is
 * the cheapest effort that works; other models (e.g. the escalation model,
 * Claude Haiku) get no reasoning override. Shared by the dev harness and the
 * extension background.
 */
export function openRouterFor(apiKey: string, title = "TRICARE assistant prototype"): LlmClient {
  const liquid = new OpenRouterClient(apiKey, { reasoning: "minimal", title });
  const plain = new OpenRouterClient(apiKey, { title });
  return { complete: (r) => (r.model.startsWith("liquid/") ? liquid : plain).complete(r) };
}
import { TransportError, type AskOptions, type Transport } from "../transport.js";

/**
 * Runs the core pipeline directly in the page. For the dev harness and
 * Playwright tests only: in production the API key must never reach the page.
 */
export class InPageTransport implements Transport {
  private memory = new ConversationMemory();
  private ctrl: AbortController | null = null;
  private rejectCurrent: ((e: unknown) => void) | null = null;

  /** Pass `llm`, or `apiKey` to build an OpenRouter client via openRouterFor(). */
  constructor(private deps: { llm?: LlmClient | null; apiKey?: string; search: SearchApi; cache?: AnswerCache; config?: Partial<PipelineConfig> }) {}

  ask(question: string, _opts: AskOptions, onEvent: (e: PipelineEvent) => void): Promise<Answer> {
    // config only overrides what it names; maxTokensPerCall etc. stay at DEFAULT_CONFIG
    if (!this.deps.llm && this.deps.apiKey) this.deps.llm = openRouterFor(this.deps.apiKey, "TRICARE assistant prototype (dev)");
    if (!this.deps.llm) return Promise.reject(new TransportError("no_key", "No OpenRouter API key configured."));
    this.ctrl?.abort();
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    const cfg: PipelineConfig = { ...DEFAULT_CONFIG, ...this.deps.config };
    return new Promise<Answer>((resolve, reject) => {
      this.rejectCurrent = reject;
      answerQuestion(question, cfg, {
        llm: this.deps.llm!, search: this.deps.search, memory: this.memory, cache: this.deps.cache,
        signal: ctrl.signal,
        onEvent: (e) => { if (!ctrl.signal.aborted) onEvent(e); },
      }).then(
        (a) => { if (!ctrl.signal.aborted) resolve(a); },
        (e) => reject(ctrl.signal.aborted || (e as Error)?.name === "AbortError"
          ? new TransportError("aborted", "Stopped")
          : new TransportError("server", (e as Error)?.message ?? String(e))),
      ).finally(() => { if (this.ctrl === ctrl) { this.ctrl = null; this.rejectCurrent = null; } });
    });
  }

  abort() {
    if (!this.ctrl) return;
    this.ctrl.abort();
    this.rejectCurrent?.(new TransportError("aborted", "Stopped"));
    this.ctrl = null; this.rejectCurrent = null;
  }

  reset() { this.abort(); this.memory.clear(); }
}
