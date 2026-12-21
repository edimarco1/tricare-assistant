/**
 * Eval runner: runs the real pipeline (real LLM via OpenRouter, mock search API over the
 * real index) against eval/questions.json and grades each answer.
 *
 *   npx tsx eval/run.ts --model liquid/lfm-2.5-24b-a2b --filter llm --rounds 2 [--vec] [--only id1,id2] [--tag name]
 *
 * Grading (automatic, conservative):
 *   retrieval  - did the cited sources include an expected doc (prefix match on doc id)?
 *   facts      - fraction of expected fact strings found in summary+quotes (case-insensitive)
 *   status     - matches expected status (answered / clarify / not_found / out_of_scope), when given
 *   quotesOk   - every quote verified (always true by construction unless model cited bad ids)
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  MockSearchApi, OpenRouterClient, BedrockConverseClient, BEDROCK_DEFAULT_MODEL, answerQuestion, DEFAULT_CONFIG, ConversationMemory,
  type IndexChunk, type IndexManifest, type PipelineConfig, type PipelineEvent, type Answer, type QueryEmbedder,
} from "../packages/core/src/index.js";

const ROOT = join(import.meta.dirname, "..");
const arg = (k: string, d?: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const flag = (k: string) => process.argv.includes(`--${k}`);

const envFile = (() => { try { return readFileSync(join(ROOT, ".env"), "utf8"); } catch { return ""; } })();
const envVar = (k: string) => process.env[k] ?? envFile.match(new RegExp(`^${k}=(.+)$`, "m"))?.[1].trim();
const chunks: IndexChunk[] = JSON.parse(readFileSync(join(ROOT, "data/index/chunks.json"), "utf8"));
const manifest: IndexManifest = JSON.parse(readFileSync(join(ROOT, "data/index/manifest.json"), "utf8"));

let vectors: Map<string, Float32Array> | undefined;
let embedder: QueryEmbedder | undefined;
if (flag("vec")) {
  const meta = JSON.parse(readFileSync(join(ROOT, "data/index/vectors.ids.json"), "utf8"));
  const buf = new Int8Array(readFileSync(join(ROOT, "data/index/vectors.i8.bin")).buffer.slice(0));
  vectors = new Map(meta.ids.map((id: string, i: number) => [id, Float32Array.from(buf.subarray(i * meta.dim, (i + 1) * meta.dim), (x) => x / 127)]));
  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = join(process.env.HF_HOME ?? join(ROOT, ".cache"), "transformers");
  const fe = await pipeline("feature-extraction", meta.model, { dtype: "q8" });
  // bge models recommend this instruction prefix for short queries
  embedder = { embed: async (t) => Float32Array.from((await fe("Represent this sentence for searching relevant passages: " + t, { pooling: "cls", normalize: true })).data as Float32Array) };
}

interface Q { id: string; tags: string[]; turns: { q: string; expectDocs?: string[]; expectFacts?: string[]; expectStatus?: string[] }[] }
const all: Q[] = JSON.parse(readFileSync(join(ROOT, "eval/questions.json"), "utf8"));
const only = arg("only")?.split(",");
const tag = arg("tag");
const qs = all.filter((q) => (!only || only.includes(q.id)) && (!tag || q.tags.includes(tag)));

const cfg: PipelineConfig = {
  ...DEFAULT_CONFIG,
  model: arg("model", DEFAULT_CONFIG.model)!,
  filterMode: (arg("filter", "llm") as "llm" | "score"),
  maxRounds: +arg("rounds", "2")!,
  contextBudgetTokens: +arg("budget", String(DEFAULT_CONFIG.contextBudgetTokens))!,
};
if (flag("no-escalate")) cfg.escalationModel = undefined;
// --provider bedrock: Amazon Bedrock Converse API with AWS_BEARER_TOKEN_BEDROCK (+ AWS_REGION)
const provider = arg("provider", "openrouter");
let llm: { complete: (r: any) => Promise<any> };
if (provider === "bedrock") {
  const bkey = envVar("AWS_BEARER_TOKEN_BEDROCK");
  if (!bkey) throw new Error("Set AWS_BEARER_TOKEN_BEDROCK (env or .env) for --provider bedrock");
  if (!arg("model")) cfg.model = BEDROCK_DEFAULT_MODEL;
  cfg.escalationModel = undefined;
  llm = new BedrockConverseClient(bkey, { region: envVar("AWS_REGION") ?? "us-east-1", effort: "low" });
} else {
  const key = envVar("OPENROUTER_API_KEY");
  if (!key) throw new Error("Set OPENROUTER_API_KEY (env or .env)");
  // reasoning setting is per request: "minimal" for Liquid models, provider default otherwise
  const base = new OpenRouterClient(key, { reasoning: "minimal" });
  const plain = new OpenRouterClient(key);
  llm = { complete: (r: any) => (r.model.startsWith("liquid/") ? base : plain).complete(r) };
}
const search = new MockSearchApi(chunks, manifest, { vectors, embedder });

const results: any[] = [];
let totalCost = 0;
for (const q of qs) {
  const memory = new ConversationMemory();
  for (const [ti, turn] of q.turns.entries()) {
    const events: PipelineEvent[] = [];
    let ans: Answer | null = null; let err: string | undefined;
    try {
      ans = await answerQuestion(turn.q, cfg, { llm, search, memory, onEvent: (e) => events.push(e) });
    } catch (e) { err = (e as Error).message; }
    const text = ans ? (ans.summary + " " + ans.quotes.map((x) => x.text).join(" ")).toLowerCase() : "";
    const citedDocs = ans?.citations.map((c) => chunks.find((x) => x.id === c.chunkId)?.docId ?? "") ?? [];
    const retrieval = turn.expectDocs ? turn.expectDocs.some((d) => citedDocs.some((c) => c.startsWith(d))) : null;
    // boundary-aware match: "$14" must not match "$143"; "90" must not match "900" or "9.90"
    const hasFact = (f: string) => {
      const esc = f.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(^|[^\\d.])${esc}(?![\\d]|[.,]\\d)`).test(text);
    };
    const factsHit = turn.expectFacts ? turn.expectFacts.filter(hasFact).length : null;
    const statusOk = turn.expectStatus && ans ? turn.expectStatus.includes(ans.status) : null;
    const row = {
      id: q.id, turn: ti, q: turn.q, tags: q.tags, err,
      status: ans?.status, statusOk, retrieval, facts: turn.expectFacts ? `${factsHit}/${turn.expectFacts.length}` : null,
      factsMissing: turn.expectFacts?.filter((f) => !hasFact(f)),
      quotes: ans?.quotes.length ?? 0, quotesOk: ans ? ans.quotes.every((x) => x.verified) : null,
      summary: ans?.summary, clarifying: ans?.clarifyingQuestion,
      quoteTexts: ans?.quotes.map((x) => `[${x.citation}] ${x.text}`),
      citations: ans?.citations.map((c) => `[${c.n}] ${c.title}${c.headingPath.length ? " > " + c.headingPath.join(" > ") : ""}${c.page ? " p." + c.page : ""} (${c.chunkId})`),
      queries: events.filter((e) => e.type === "tool_call" && e.name === "search_site").map((e: any) => e.args.query),
      judge: events.filter((e) => e.type === "tool_result" && e.name === "judge").map((e: any) => e.summary),
      warnings: events.filter((e) => e.type === "warning").map((e: any) => e.message),
      escalated: events.some((e) => e.type === "step" && e.step === "escalate"),
      stats: ans?.stats,
    };
    totalCost += ans?.stats.costUsd ?? 0;
    results.push(row);
    const flagStr = [row.retrieval === false ? "RETRIEVAL-MISS" : "", row.statusOk === false ? "STATUS?" : "", row.err ? "ERR" : ""].filter(Boolean).join(" ");
    console.log(`\n=== ${q.id}#${ti} [${row.status}] facts=${row.facts ?? "-"} retr=${row.retrieval ?? "-"} ${flagStr}  ${(ans?.stats.ms ?? 0) / 1000}s $${(ans?.stats.costUsd ?? 0).toFixed(5)} calls=${ans?.stats.llmCalls} searches=${ans?.stats.searches} rounds=${ans?.stats.rounds}`);
    console.log(`Q: ${turn.q}`);
    console.log(`queries: ${row.queries.join(" | ")}`);
    if (row.judge.length) console.log(`judge: ${row.judge.join(" || ")}`);
    console.log(`A: ${row.summary}`);
    if (row.clarifying) console.log(`clarify: ${row.clarifying}`);
    row.quoteTexts?.forEach((t) => console.log(`  > ${t.slice(0, 220)}`));
    row.citations?.forEach((t) => console.log(`  src ${t}`));
    if (row.warnings.length) console.log(`warnings: ${row.warnings.join("; ")}`);
    if (err) console.log(`ERROR: ${err}`);
  }
}

const scored = results.filter((r) => !r.err);
const pct = (xs: (boolean | null)[]) => { const v = xs.filter((x) => x !== null); return v.length ? Math.round((100 * v.filter(Boolean).length) / v.length) : null; };
const factFrac = scored.filter((r) => r.facts).map((r) => { const [a, b] = r.facts.split("/").map(Number); return a / b; });
const escalations = results.filter((r) => r.escalated).length;
const summary = {
  escalations,
  config: { model: cfg.model, filter: cfg.filterMode, rounds: cfg.maxRounds, vec: !!vectors, budget: cfg.contextBudgetTokens },
  n: results.length, errors: results.length - scored.length,
  retrievalPct: pct(scored.map((r) => r.retrieval)),
  statusPct: pct(scored.map((r) => r.statusOk)),
  factRecallPct: factFrac.length ? Math.round((100 * factFrac.reduce((a, b) => a + b, 0)) / factFrac.length) : null,
  avgSeconds: +(scored.reduce((a, r) => a + (r.stats?.ms ?? 0), 0) / Math.max(1, scored.length) / 1000).toFixed(1),
  avgCostUsd: +(totalCost / Math.max(1, scored.length)).toFixed(5),
  avgPromptTokens: Math.round(scored.reduce((a, r) => a + (r.stats?.promptTokens ?? 0), 0) / Math.max(1, scored.length)),
  avgLlmCalls: +(scored.reduce((a, r) => a + (r.stats?.llmCalls ?? 0), 0) / Math.max(1, scored.length)).toFixed(1),
  totalCostUsd: +totalCost.toFixed(4),
};
console.log("\nSUMMARY", JSON.stringify(summary));
mkdirSync(join(ROOT, "eval/runs"), { recursive: true });
const name = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}_${cfg.model.replace(/\//g, "_")}_${cfg.filterMode}_r${cfg.maxRounds}${vectors ? "_vec" : ""}${tag ? "_" + tag : ""}`;
writeFileSync(join(ROOT, `eval/runs/${name}.json`), JSON.stringify({ summary, results }, null, 1));
console.log(`saved eval/runs/${name}.json`);
