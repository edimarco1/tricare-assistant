import type { Answer, IndexChunk } from "./types.js";

/** ~4 chars/token heuristic; good enough for budgeting (real tokenizers vary ±20%). */
export const estTokens = (s: string) => Math.ceil(s.length / 4);

/**
 * Conversation memory with aggressive context freeing.
 *
 * What we KEEP across turns: the user's question, the model's short summary, and
 * the ids of the chunks it cited (pointers, not text).
 * What we DROP: raw search results / tool outputs. They live only for the turn
 * that produced them. If a follow-up needs them, the pipeline re-fetches the cited
 * chunks by id (cheap: GET /api/chunks?ids=...), so the context window never
 * accumulates stale tool output.
 */
export interface Turn { question: string; standalone: string; summary: string; citedChunkIds: string[] }

export class ConversationMemory {
  turns: Turn[] = [];
  constructor(private keepVerbatim = 3) {}

  add(question: string, standalone: string, ans: Answer) {
    this.turns.push({ question, standalone, summary: ans.summary, citedChunkIds: ans.citations.map((c) => c.chunkId) });
  }

  /** Compact text block for the planner prompt. Older turns collapse to their question only. */
  render(maxTokens = 400): string {
    if (!this.turns.length) return "";
    const recent = this.turns.slice(-this.keepVerbatim);
    const older = this.turns.slice(0, -this.keepVerbatim);
    const lines: string[] = [];
    if (older.length) lines.push(`Earlier topics: ${older.map((t) => t.standalone).join("; ")}`);
    for (const t of recent) lines.push(`User asked: ${t.standalone}\nAssistant answered: ${t.summary}`);
    let out = lines.join("\n");
    while (estTokens(out) > maxTokens && lines.length > 1) { lines.shift(); out = lines.join("\n"); }
    return out.length > maxTokens * 4 ? out.slice(-maxTokens * 4) : out;
  }

  lastCited(): string[] { return this.turns.at(-1)?.citedChunkIds ?? []; }
  clear() { this.turns = []; }
}

/**
 * Pack chunks into the answer prompt under a token budget. Chunks arrive in
 * relevance order; lowest-ranked are dropped first, and very long chunks are
 * trimmed to their first N sentences.
 */
export function packContext(chunks: IndexChunk[], budgetTokens: number, maxSentencesPerChunk = 30) {
  const packed: { chunk: IndexChunk; sentences: IndexChunk["sentences"] }[] = [];
  let used = 0;
  for (const c of chunks) {
    const sents = c.sentences.slice(0, maxSentencesPerChunk);
    const cost = estTokens(c.title + c.headingPath.join(" ") + sents.map((s) => s.text).join(" ")) + 20;
    if (used + cost > budgetTokens) {
      // try a trimmed version before giving up on the chunk
      const room = budgetTokens - used - 30;
      if (room < 120) continue;
      const trimmed: typeof sents = [];
      let t = 0;
      for (const s of sents) { const k = estTokens(s.text) + 4; if (t + k > room) break; trimmed.push(s); t += k; }
      if (trimmed.length) { packed.push({ chunk: c, sentences: trimmed }); used += t + 30; }
      continue;
    }
    packed.push({ chunk: c, sentences: sents });
    used += cost;
  }
  return { packed, usedTokens: used };
}
