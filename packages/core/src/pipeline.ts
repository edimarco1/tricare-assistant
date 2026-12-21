import type { Answer, Citation, IndexChunk, LlmClient, LlmUsage, PipelineEvent, Quote, SearchApi, SearchHit } from "./types.js";
import { parseJsonLoose } from "./llm-openrouter.js";
import { ConversationMemory, estTokens, packContext } from "./context.js";
import { ACCOUNT_REDIRECT, AnswerCache, EMERGENCY_MENTION_RE, EMERGENCY_MSG, EMERGENCY_NOTE, EMERGENCY_RE, accountSpecific, redactPII } from "./cache-guard.js";
import { tagsForQuery } from "./taxonomy.js";

/**
 * Code-orchestrated retrieval pipeline ("workflow, not agent").
 *
 *   plan ──► search ×N (parallel) ──► judge (relevance + gaps) ──┐
 *     ▲                                                          │ gaps & rounds left?
 *     └──────────────── follow-up queries ◄──────────────────────┘
 *                                    │ enough
 *                                    ▼
 *                     answer (summary + quote IDs) ──► render verbatim quotes
 *
 * Small models are unreliable at open-ended tool loops, so the CODE guarantees
 * multiple searches and bounded rounds; each LLM call is one narrow JSON task.
 */
export interface PipelineConfig {
  model: string;               // answer model
  plannerModel?: string;       // defaults to model
  judgeModel?: string;         // defaults to model
  filterMode: "llm" | "score"; // llm = model judges relevance; score = trust retrieval rank
  maxRounds: number;           // search rounds (1 = no follow-up)
  contextBudgetTokens: number; // max retrieved text packed into the answer prompt
  candidatesPerRound: number;  // how many fused hits the judge sees
  maxTokensPerCall: number;    // includes hidden reasoning tokens for reasoning models
  escalationModel?: string;    // tiered routing: retry a failed step on a stronger model
}

// Defaults chosen from eval/RESULTS.md: Claude Haiku 5.5 was cheapest PER QUESTION *and* most
// accurate, because the Liquid models' mandatory hidden reasoning (2-7k billed tokens/call)
// outweighs their lower per-token price. Liquid models remain selectable; when used, failed
// steps escalate to escalationModel (tiered routing).
export const DEFAULT_CONFIG: PipelineConfig = {
  model: "anthropic/claude-haiku-5.5",
  filterMode: "llm",
  maxRounds: 2,
  contextBudgetTokens: 3500,
  candidatesPerRound: 12,
  maxTokensPerCall: 7000,
  escalationModel: "anthropic/claude-haiku-5.5",
};

export interface PipelineDeps {
  llm: LlmClient;
  search: SearchApi;
  memory?: ConversationMemory;
  cache?: AnswerCache;
  onEvent?: (e: PipelineEvent) => void;
  signal?: AbortSignal;
}

// ------------------------------- prompts ----------------------------------

const PLAN_SYS = `You help search the official TRICARE website (tricare.mil) and TRICARE publications.
Rewrite the user's message as a clear standalone question (use the conversation so far to resolve words like "it" or "that plan"), then write 3 or 4 short keyword search queries (each 3-8 words) that together cover EVERY part of the question.
Use official TRICARE terms where they fit: "enrollment fee", "deductible", "copayment", "cost-share", "catastrophic cap", "TRICARE Prime", "TRICARE Select", "TRICARE For Life", "Group A", "Group B", "retail network pharmacy", "home delivery", "qualifying life event", "referral", "prior authorization", "active duty family member".
Make each query different (different angle or wording). Do not answer the question.
Set is_tricare to false only if the message has nothing to do with military health care, TRICARE, or benefits.`;

const PLAN_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["standalone_question", "queries", "is_tricare"],
  properties: {
    standalone_question: { type: "string" },
    queries: { type: "array", items: { type: "string" } },
    is_tricare: { type: "boolean" },
  },
};

const JUDGE_SYS = `You check search results for a question about TRICARE.
Given the question and numbered excerpts, return:
- relevant: AT MOST 6 excerpt ids (like "R3") that contain facts needed to answer, most useful first. Be strict: leave out excerpts that are only loosely related or about a different plan/beneficiary group than the question asks about.
- missing: what part of the question is NOT covered by the relevant excerpts ("" if everything is covered).
- followup_queries: 0-2 new short search queries to find the missing part (empty if nothing is missing).`;

const JUDGE_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["relevant", "missing", "followup_queries"],
  properties: {
    relevant: { type: "array", items: { type: "string" } },
    missing: { type: "string" },
    followup_queries: { type: "array", items: { type: "string" } },
  },
};

const ANSWER_SYS = `You answer questions about TRICARE using ONLY the numbered sources provided. Never use outside knowledge, never guess numbers.
Write for a regular beneficiary: plain language, short sentences, no jargon without explaining it.
Be careful with conditions: many rules apply only to a specific plan, beneficiary group (Group A/B, active duty, retiree), program (e.g. "TRICARE Prime Demo"), or year. Only state a rule as applying to the user if the source says it applies to their situation; otherwise say who it applies to.

Return JSON:
- status: "answered" if the sources answer the question (fully or mostly); "clarify" if the right answer depends on facts about the person that they did not give (for example which plan, active duty vs retired, Group A vs Group B) AND the sources show different answers for each case; "not_found" if the sources do not answer it.
- summary: 2-5 sentences answering in plain language. Put the SOURCE number (not the sentence id) in brackets after each fact, like [1] or [2]. Include the exact dollar amounts / rules from the sources. If status is "clarify", still give the general answer and the main cases briefly.
- quote_ids: 1-4 sentence ids (like "2.5") whose exact wording best supports the summary. Only use ids shown in the sources.
- clarifying_question: if status is "clarify", one short question to ask the user; else "".
- follow_ups: 0-2 short related questions the user might ask next, written in the USER's voice exactly as they would type them to you (e.g. "How do network vs non-network providers affect these fees?"). Never address the user ("Are you interested in...", "Would you like...").`;

const ANSWER_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["status", "summary", "quote_ids", "clarifying_question", "follow_ups"],
  properties: {
    status: { type: "string", enum: ["answered", "clarify", "not_found"] },
    summary: { type: "string" },
    quote_ids: { type: "array", items: { type: "string" } },
    clarifying_question: { type: "string" },
    follow_ups: { type: "array", items: { type: "string" } },
  },
};

/**
 * Follow-up chips are sent as the user's next message, so they must read as the
 * user speaking. Small models often phrase them as offers to the user
 * ("Are you interested in how X?"); rewrite those deterministically.
 */
export function toUserVoice(q: string): string {
  let t = q.trim().replace(/\s+/g, " ");
  const swap = (x: string) => x
    .replace(/\byou're\b/gi, "I'm").replace(/\byou are\b/gi, "I am")
    .replace(/\byourself\b/gi, "myself").replace(/\byours\b/gi, "mine").replace(/\byour\b/gi, "my");
  const rules: [RegExp, (m: RegExpMatchArray) => string][] = [
    [/^(?:are|were) you (?:interested in|curious about|wondering about) (.+?)\??$/i, (m) => `I'm interested in ${swap(m[1])}.`],
    [/^would you like (?:me )?to (?:know|learn|hear|find out|see) (?:more )?(?:about )?(.+?)\??$/i, (m) => `I'd like to know ${swap(m[1])}.`],
    [/^would you like (?:me to )?(?:explain|go over|walk you through|describe) (.+?)\??$/i, (m) => `Can you explain ${swap(m[1])}?`],
    [/^would you like (?:more )?(?:info(?:rmation)?|details|help) (?:on|about|with) (.+?)\??$/i, (m) => `Tell me more about ${swap(m[1])}.`],
    [/^do you (?:want|need) to know (.+?)\??$/i, (m) => `I want to know ${swap(m[1])}.`],
    [/^do you (?:want|need) (?:more )?(?:info(?:rmation)?|details|help) (?:on|about|with) (.+?)\??$/i, (m) => `Tell me more about ${swap(m[1])}.`],
    [/^(?:shall|should) I (?:explain|go over|describe) (.+?)\??$/i, (m) => `Can you explain ${swap(m[1])}?`],
  ];
  for (const [re, fn] of rules) {
    const m = t.match(re);
    if (m) { t = fn(m); break; }
  }
  return t;
}

// ------------------------------- pipeline ---------------------------------

export async function answerQuestion(rawQuestion: string, cfg: PipelineConfig, deps: PipelineDeps): Promise<Answer> {
  const t0 = Date.now();
  const emit = (e: PipelineEvent) => deps.onEvent?.(e);
  const stats = { llmCalls: 0, searches: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, ms: 0, rounds: 0 };
  const addUsage = (u: LlmUsage) => { stats.llmCalls++; stats.promptTokens += u.promptTokens; stats.completionTokens += u.completionTokens; stats.costUsd += u.costUsd; };
  const done = (a: Omit<Answer, "stats">): Answer => ({ ...a, stats: { ...stats, ms: Date.now() - t0 } });

  // 0. guardrails (no LLM)
  const { text: question, redacted } = redactPII(rawQuestion.trim());
  if (redacted) emit({ type: "warning", message: "Personal identifiers were removed before sending your question." });
  if (EMERGENCY_RE.test(question)) {
    return done({ status: "out_of_scope", summary: EMERGENCY_MSG, quotes: [], citations: [], followUps: [] });
  }
  const accountQ = accountSpecific(question);
  const emergencyMention = EMERGENCY_MENTION_RE.test(question);

  // 1. cache (no LLM) - only for first-turn questions, since follow-ups depend on context
  if (deps.cache && !deps.memory?.turns.length) {
    const hit = await deps.cache.lookup(question);
    if (hit) { emit({ type: "cache_hit", key: hit.key }); return { ...hit.answer, fromCache: true, stats: { ...stats, ms: Date.now() - t0 } }; }
  }

  // 2. plan
  emit({ type: "step", step: "plan", detail: "Breaking the question into searches" });
  const convo = deps.memory?.render() ?? "";
  const planRes = await callJson<{ standalone_question: string; queries: string[]; is_tricare: boolean }>(
    deps, cfg.plannerModel ?? cfg.model, "plan", PLAN_SYS,
    (convo ? `Conversation so far:\n${convo}\n\n` : "") + `User message: ${question}`, PLAN_SCHEMA, cfg, addUsage);
  const standalone = planRes?.standalone_question?.trim() || question;
  let queries = dedupeQueries([...(planRes?.queries ?? []), standalone]).slice(0, 4);
  if (!queries.length) queries = [question];
  const boostTags = tagsForQuery(standalone + " " + question);

  // 3. search rounds
  const pool = new Map<string, SearchHit & { queries: string[] }>();
  // carry over what the previous turn cited (pointers -> re-fetch), so follow-ups keep context
  const carry = deps.memory?.lastCited() ?? [];
  if (carry.length) {
    const prev = await deps.search.getChunks(carry);
    emit({ type: "tool_call", name: "get_chunks", args: { ids: carry }, endpoint: `GET /api/chunks?ids=${carry.length} ids` });
    prev.forEach((c) => pool.set(c.id, { chunk: c, score: 0.01, via: ["carry-over"], queries: ["(previous answer)"] }));
  }
  let selected: IndexChunk[] = [];
  const asked = new Set<string>();
  for (let round = 1; round <= cfg.maxRounds; round++) {
    stats.rounds = round;
    const fresh = queries.filter((q) => !asked.has(q.toLowerCase()));
    fresh.forEach((q) => asked.add(q.toLowerCase()));
    emit({ type: "step", step: "search", detail: `Round ${round}: ${fresh.length} searches` });
    const results = await Promise.all(fresh.map(async (q) => {
      const ts = Date.now();
      emit({ type: "tool_call", name: "search_site", args: { query: q, tags: boostTags }, endpoint: `GET /api/search?q=${encodeURIComponent(q)}` });
      const hits = await deps.search.search(q, { limit: 8, tags: boostTags });
      stats.searches++;
      emit({ type: "tool_result", name: "search_site", summary: `${hits.length} results for "${q}"` + (hits[0] ? ` - top: ${hits[0].chunk.title}` : ""), ms: Date.now() - ts });
      return { q, hits };
    }));
    for (const { q, hits } of results) {
      hits.forEach((h, rank) => {
        const e = pool.get(h.chunk.id);
        const s = 1 / (10 + rank);
        if (e) { e.score += s; e.queries.push(q); } else pool.set(h.chunk.id, { ...h, score: s, queries: [q] });
      });
    }
    // semantic neighbors of the strongest hits (precomputed offline): cross-links web pages <-> PDFs
    const ranked = [...pool.values()].sort((a, b) => b.score - a.score);
    const neighborIds = ranked.slice(0, 4).flatMap((h) => h.chunk.neighbors?.slice(0, 2) ?? []).filter((id) => !pool.has(id));
    if (neighborIds.length) {
      const nb = await deps.search.getChunks([...new Set(neighborIds)]);
      emit({ type: "tool_call", name: "get_related", args: { ids: neighborIds.length }, endpoint: `GET /api/chunks?ids=... (${nb.length} related sections)` });
      nb.forEach((c) => pool.set(c.id, { chunk: c, score: 0.02, via: ["neighbor"], queries: ["(related)"] }));
    }
    const candidates = [...pool.values()].sort((a, b) => b.score - a.score).slice(0, cfg.candidatesPerRound);

    if (cfg.filterMode === "score") {
      selected = candidates.slice(0, 6).map((c) => c.chunk);
      emit({ type: "step", step: "filter", detail: `Kept top ${selected.length} by retrieval score` });
      break;
    }

    // 4. judge relevance + gaps (one LLM call covers both)
    emit({ type: "step", step: "judge", detail: `Checking ${candidates.length} results for relevance` });
    const listing = candidates.map((c, i) => `[R${i + 1}] ${c.chunk.title} > ${c.chunk.headingPath.join(" > ")}\n${snippet(c.chunk, 500)}`).join("\n\n");
    const judge = await callJson<{ relevant: string[]; missing: string; followup_queries: string[] }>(
      deps, cfg.judgeModel ?? cfg.model, "judge", JUDGE_SYS,
      `Question: ${standalone}\n\nExcerpts:\n${listing}`, JUDGE_SCHEMA, cfg, addUsage);
    const idx = (judge?.relevant ?? []).map((r) => parseInt(String(r).replace(/\D/g, ""), 10) - 1).filter((i) => i >= 0 && i < candidates.length);
    const picked = [...new Set(idx)].map((i) => candidates[i].chunk);
    // safety net: if the judge returns nothing usable, fall back to top retrieval results
    selected = picked.length ? mergeUnique(selected, picked) : mergeUnique(selected, candidates.slice(0, 4).map((c) => c.chunk));
    emit({ type: "tool_result", name: "judge", summary: `${picked.length} relevant` + (judge?.missing ? `; missing: ${judge.missing}` : "; coverage looks complete"), ms: 0 });
    const follow = dedupeQueries(judge?.followup_queries ?? []).filter((q) => !asked.has(q.toLowerCase()));
    if (!judge?.missing || !follow.length || round === cfg.maxRounds) break;
    queries = follow.slice(0, 2);
    emit({ type: "step", step: "followup", detail: `Looking for: ${judge.missing}` });
  }

  // 5. answer
  emit({ type: "step", step: "answer", detail: `Writing answer from ${selected.length} sources` });
  const { packed, usedTokens } = packContext(selected, cfg.contextBudgetTokens);
  emit({ type: "step", step: "context", detail: `Context: ${packed.length} sources, ~${usedTokens} tokens (budget ${cfg.contextBudgetTokens})` });
  const shortToReal = new Map<string, { sentenceId: string; text: string; n: number }>();
  const citations: Citation[] = packed.map(({ chunk }, i) => ({
    n: i + 1, chunkId: chunk.id, title: chunk.title, url: chunk.url, headingPath: chunk.headingPath, page: chunk.page, kind: chunk.kind, pubDate: chunk.pubDate,
  }));
  const sourcesText = packed.map(({ chunk, sentences }, i) => {
    const n = i + 1;
    const head = `Source [${n}]: ${chunk.title}${chunk.headingPath.length ? " > " + chunk.headingPath.join(" > ") : ""}${chunk.kind === "pdf" ? ` (PDF${chunk.page ? ", page " + chunk.page : ""}${chunk.pubDate ? ", " + chunk.pubDate : ""})` : ""}`;
    const body = sentences.map((s, j) => {
      const sid = `${n}.${j + 1}`;
      shortToReal.set(sid, { sentenceId: s.id, text: s.text, n });
      return `  (${sid}) ${s.text}`;
    }).join("\n");
    return `${head}\n${body}`;
  }).join("\n\n");

  if (!packed.length) {
    return done({ status: "not_found", summary: "I couldn't find that on tricare.mil or in the TRICARE publications I can search. Try rephrasing, or use the site search.", quotes: [], citations: [], followUps: [] });
  }
  if (planRes && planRes.is_tricare === false && pool.size === 0) {
    return done({ status: "out_of_scope", summary: "I can only help with TRICARE benefits questions, using information from tricare.mil.", quotes: [], citations: [], followUps: [] });
  }

  const ans = await callJson<{ status: Answer["status"]; summary: string; quote_ids: string[]; clarifying_question: string; follow_ups: string[] }>(
    deps, cfg.model, "answer", ANSWER_SYS,
    `${sourcesText}\n\nQuestion: ${standalone}`, ANSWER_SCHEMA, cfg, addUsage);

  if (!ans) {
    return done({ status: "not_found", summary: "Sorry, I had trouble writing an answer. Here are the most relevant pages I found.", quotes: [], citations, followUps: [] });
  }

  // 6. render quotes VERBATIM from the index (the model only picks ids)
  const quotes: Quote[] = [];
  for (const raw of (ans.quote_ids ?? []).slice(0, 4)) {
    const sid = String(raw).replace(/[()\s]/g, "");
    const real = shortToReal.get(sid);
    if (real && !quotes.some((q) => q.sentenceId === real.sentenceId)) quotes.push({ sentenceId: real.sentenceId, text: real.text, citation: real.n, verified: true });
    else if (!real) emit({ type: "warning", message: `Model cited unknown sentence id "${raw}" - dropped` });
  }
  // Models sometimes cite sentence ids ("[1.5]") in the summary instead of source numbers.
  // Normalize "[1.5]" / "[1.5, 2.3]" -> "[1]" "[2]", and use those ids as extra quote candidates.
  let rawSummary = (ans.summary ?? "").replace(/\[([\d.,\s]+)\]/g, (_m, inner: string) => {
    const parts = inner.split(/[,\s]+/).filter(Boolean);
    const ns = [...new Set(parts.map((p) => p.split(".")[0]))];
    for (const p of parts) if (p.includes(".") && quotes.length < 4) {
      const real = shortToReal.get(p);
      if (real && !quotes.some((q) => q.sentenceId === real.sentenceId)) quotes.push({ sentenceId: real.sentenceId, text: real.text, citation: real.n, verified: true });
    }
    return ns.map((n) => `[${n}]`).join("");
  });
  rawSummary = rawSummary.replace(/(\[\d+\])(?:)+/g, "$1");
  // keep only citations actually referenced in summary or quotes, renumbered
  const used = new Set<number>([...quotes.map((q) => q.citation), ...[...rawSummary.matchAll(/\[(\d+)\]/g)].map((m) => +m[1])]);
  const usedCits = citations.filter((c) => used.has(c.n));
  const renum = new Map(usedCits.map((c, i) => [c.n, i + 1]));
  const summary = rawSummary
    .replace(/\[(\d+)\]/g, (m, d) => (renum.has(+d) ? `[${renum.get(+d)}]` : ""))
    .replace(/(\[\d+\])(\s*\1)+/g, "$1"); // small models sometimes repeat a marker: "[2][2][2]" -> "[2]"
  const finalCits = usedCits.map((c) => ({ ...c, n: renum.get(c.n)! }));
  const finalQuotes = quotes.slice(0, 4).map((q) => ({ ...q, citation: renum.get(q.citation) ?? q.citation }));

  let status = ans.status;
  if (!["answered", "clarify", "not_found"].includes(status)) status = finalCits.length ? "answered" : "not_found";
  const answer = done({
    status,
    summary: (emergencyMention ? `${EMERGENCY_NOTE} ` : "") + (accountQ ? `${summary}\n\n${ACCOUNT_REDIRECT}` : summary),
    quotes: finalQuotes,
    citations: finalCits.length ? finalCits : citations.slice(0, 3),
    followUps: (ans.follow_ups ?? []).map(toUserVoice).filter(Boolean).slice(0, 2),
    clarifyingQuestion: status === "clarify" ? ans.clarifying_question : undefined,
  });
  deps.memory?.add(question, standalone, answer);
  if (deps.cache && !accountQ) await deps.cache.store(question, answer);
  return answer;
}

// ------------------------------- helpers ----------------------------------

async function callJson<T>(deps: PipelineDeps, model: string, purpose: string, system: string, user: string,
  schema: Record<string, unknown>, cfg: PipelineConfig, addUsage: (u: LlmUsage) => void): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    // attempt 2 escalates to the stronger model (model routing) when configured
    const useModel = attempt === 1 && cfg.escalationModel && cfg.escalationModel !== model ? cfg.escalationModel : model;
    if (useModel !== model) deps.onEvent?.({ type: "step", step: "escalate", detail: `${purpose}: small model failed, escalating to ${useModel}` });
    const r = await deps.llm.complete({
      model: useModel, maxTokens: cfg.maxTokensPerCall, signal: deps.signal,
      json: { name: purpose, schema },
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    });
    addUsage(r.usage);
    deps.onEvent?.({ type: "llm", purpose, model: r.model, usage: r.usage, ms: r.latencyMs });
    const parsed = parseJsonLoose<T>(r.text);
    if (parsed) return parsed;
    deps.onEvent?.({ type: "warning", message: `${purpose}: unparseable output (attempt ${attempt + 1}, finish=${r.finishReason}, reasoning=${r.reasoningTokens ?? "?"} tok, text=${JSON.stringify(r.text.slice(0, 80))})` });
  }
  return null;
}

function snippet(c: IndexChunk, maxChars: number) {
  let s = "";
  for (const x of c.sentences) { if (s.length + x.text.length > maxChars) break; s += (s ? " " : "") + x.text; }
  return s || c.sentences[0]?.text.slice(0, maxChars) || "";
}

function dedupeQueries(qs: string[]) {
  const seen = new Set<string>(); const out: string[] = [];
  for (const q of qs) { const k = q.trim().toLowerCase(); if (k && !seen.has(k)) { seen.add(k); out.push(q.trim()); } }
  return out;
}

function mergeUnique(a: IndexChunk[], b: IndexChunk[]) {
  const ids = new Set(a.map((c) => c.id)); return [...a, ...b.filter((c) => !ids.has(c.id))];
}

export { estTokens };
