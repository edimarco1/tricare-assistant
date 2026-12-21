import type { Answer, PipelineEvent } from "../../core/src/types.js";
import { TransportError, type AskOptions, type Transport } from "../src/transport.js";

/**
 * Offline transport that replays a canned trace + answer. Used by the local
 * harness to iterate on styling without spending model calls.
 */
export class ReplayTransport implements Transport {
  private timers: ReturnType<typeof setTimeout>[] = [];
  private rej: ((e: unknown) => void) | null = null;
  constructor(private speed = 1, private scenario: "answer" | "no_key" | "clarify" | "error" | "escalate" = "answer") {}

  ask(question: string, _o: AskOptions, onEvent: (e: PipelineEvent) => void): Promise<Answer> {
    if (this.scenario === "no_key") return Promise.reject(new TransportError("no_key", "No key"));
    const evs = demoEvents(question);
    if (this.scenario === "escalate") {
      const i = evs.findIndex((e) => e.type === "llm" && e.purpose === "answer");
      evs.splice(i, 0,
        { type: "warning", message: "answer: model returned unparseable output (attempt 1)" },
        { type: "step", step: "escalate", detail: "answer: small model failed, escalating to anthropic/claude-haiku-5.5" });
    }
    return new Promise((resolve, reject) => {
      this.rej = reject;
      evs.forEach((e, i) => this.timers.push(setTimeout(() => onEvent(e), (i + 1) * 180 * this.speed)));
      this.timers.push(setTimeout(() => {
        if (this.scenario === "error") reject(new TransportError("server", "OpenRouter: HTTP 502"));
        else resolve(demoAnswer(this.scenario === "clarify"));
      }, (evs.length + 2) * 180 * this.speed));
    });
  }
  abort() { this.timers.forEach(clearTimeout); this.timers = []; this.rej?.(new TransportError("aborted", "Stopped")); this.rej = null; }
  reset() { this.abort(); }
}

const u = (p: number, c: number, cost: number) => ({ promptTokens: p, completionTokens: c, costUsd: cost });
export function demoEvents(q: string): PipelineEvent[] {
  const qs = ["TRICARE Prime enrollment fee retiree", "Group A retiree Prime annual fee", "Group B enrollment fee family", q];
  return [
    { type: "step", step: "plan", detail: "Breaking the question into searches" },
    { type: "llm", purpose: "plan", model: "liquid/lfm-2.5-24b-a2b", usage: u(412, 96, 0.00004), ms: 1430 },
    { type: "step", step: "search", detail: "Round 1: 4 searches" },
    ...qs.map((x): PipelineEvent => ({ type: "tool_call", name: "search_site", args: { query: x }, endpoint: `GET /api/search?q=${encodeURIComponent(x)}` })),
    ...qs.map((x, i): PipelineEvent => ({ type: "tool_result", name: "search_site", summary: `8 results for "${x}" - top: TRICARE Prime Costs`, ms: 140 + i * 60 })),
    { type: "tool_call", name: "get_related", args: { ids: 2 }, endpoint: "GET /api/chunks?ids=... (2 related sections)" },
    { type: "step", step: "judge", detail: "Checking 12 results for relevance" },
    { type: "llm", purpose: "judge", model: "liquid/lfm-2.5-24b-a2b", usage: u(2210, 64, 0.00011), ms: 1820 },
    { type: "tool_result", name: "judge", summary: "3 relevant; coverage looks complete", ms: 0 },
    { type: "step", step: "answer", detail: "Writing answer from 3 sources" },
    { type: "step", step: "context", detail: "Context: 3 sources, ~640 tokens (budget 3500)" },
    { type: "llm", purpose: "answer", model: "liquid/lfm-2.5-24b-a2b", usage: u(1180, 210, 0.00009), ms: 2650 },
    { type: "warning", message: 'Model cited unknown sentence id "4.9" - dropped' },
  ];
}

export function demoAnswer(clarify = false): Answer {
  return {
    status: clarify ? "clarify" : "answered",
    summary: "For retirees, the TRICARE Prime enrollment fee depends on your group [1]. Group A retirees pay $100.00 per year for an individual or $200.00 per year for a family [1]. Group B retirees pay $200.00 (individual) or $400.00 (family) per year [1]. Fees follow the fiscal year and can be paid annually, quarterly or monthly [2].",
    quotes: [
      { sentenceId: "web:costs-prime#s2.1", text: "Group A retiree enrollment fee: Individual $100.00 per year | Family $200.00 per year", citation: 1, verified: true },
      { sentenceId: "pdf:costs-fees#s4.1", text: "You can pay enrollment fees annually, quarterly or monthly.", citation: 2, verified: true },
    ],
    citations: [
      { n: 1, chunkId: "web:costs-prime#s2", title: "TRICARE Prime Costs", url: "https://www.tricare.mil/Costs/HealthPlanCosts/PrimeOptions", headingPath: ["TRICARE Prime Options", "Enrollment Fees"], kind: "page" },
      { n: 2, chunkId: "pdf:costs-fees#s4", title: "TRICARE Costs and Fees Sheet", url: "https://www.tricare.mil/-/media/Files/TRICARE/Publications/Misc/Costs_Sheet.pdf", headingPath: ["TRICARE Prime", "Annual Enrollment Fees"], page: 3, kind: "pdf", pubDate: "Jan 2027" },
    ],
    followUps: ["What does TRICARE Select cost for retirees?", "How do I pay my enrollment fee?"],
    clarifyingQuestion: clarify ? "Did your sponsor join the military before or after January 1, 2018 (Group A or Group B)?" : undefined,
    stats: { llmCalls: 3, searches: 4, promptTokens: 3802, completionTokens: 370, costUsd: 0.00024, ms: 7200, rounds: 1 },
  };
}
