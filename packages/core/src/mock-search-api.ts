import MiniSearch from "minisearch";
import type { IndexChunk, IndexManifest, SearchApi, SearchHit, SearchOptions } from "./types.js";

/**
 * MOCK of the backend search service (see docs/API_CONTRACT.md).
 *
 * Production: GET /api/assistant/search?q=...  -> Sitecore ContentSearch/Solr or a
 * vector store (e.g. Bedrock Knowledge Base / OpenSearch) doing hybrid retrieval.
 * Prototype: the same contract served in-process from a prebuilt JSON index, with
 * BM25 (MiniSearch), tag boosting, optional vector similarity, and simulated latency
 * so the UI behaves like it is calling a network service.
 */
export interface QueryEmbedder { embed(text: string): Promise<Float32Array> }

export class MockSearchApi implements SearchApi {
  private mini: MiniSearch<{ id: string; title: string; heading: string; body: string; tags: string }>;
  private byId = new Map<string, IndexChunk>();
  public log: { endpoint: string; ms: number }[] = [];

  constructor(
    private chunks: IndexChunk[],
    private man: IndexManifest,
    private opts: { latencyMs?: [number, number]; vectors?: Map<string, Float32Array>; embedder?: QueryEmbedder } = {},
  ) {
    this.mini = new MiniSearch({
      fields: ["title", "heading", "body", "tags"],
      storeFields: [],
      searchOptions: { boost: { heading: 2.5, title: 1.5, tags: 1.2 }, fuzzy: 0.15, prefix: true, combineWith: "OR" },
      processTerm: (term) => {
        const t = term.toLowerCase();
        return STOP.has(t) ? null : t;
      },
    });
    for (const c of chunks) {
      this.byId.set(c.id, c);
    }
    this.mini.addAll(chunks.map((c) => ({
      id: c.id,
      title: c.title,
      heading: c.headingPath.join(" > "),
      body: c.sentences.map((s) => s.text).join(" "),
      tags: c.tags.join(" ").replace(/[:-]/g, " "),
    })));
  }

  private async delay() {
    const [a, b] = this.opts.latencyMs ?? [0, 0];
    if (b > 0) await new Promise((r) => setTimeout(r, a + Math.random() * (b - a)));
  }

  async search(query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
    const t0 = Date.now();
    await this.delay();
    const limit = opts.limit ?? 8;
    const boostTags = new Set(opts.tags ?? []);
    // --- lexical (BM25) ---
    const lex = this.mini.search(query).slice(0, 40);
    const fused = new Map<string, { score: number; via: string[] }>();
    lex.forEach((r, rank) => add(fused, r.id as string, 1 / (60 + rank), "bm25"));
    // --- semantic (optional; same embedding model as build-index) ---
    if (this.opts.vectors && this.opts.embedder) {
      const qv = await this.opts.embedder.embed(query);
      const sims: [string, number][] = [];
      for (const [id, v] of this.opts.vectors) sims.push([id, dot(qv, v)]);
      sims.sort((x, y) => y[1] - x[1]);
      sims.slice(0, 40).forEach(([id], rank) => add(fused, id, 1 / (60 + rank), "vec"));
    }
    // --- tag boost (metadata filter-lite) ---
    const hits: SearchHit[] = [];
    for (const [id, f] of fused) {
      const chunk = this.byId.get(id)!;
      const overlap = chunk.tags.filter((t) => boostTags.has(t)).length;
      hits.push({ chunk, score: f.score * (1 + 0.15 * overlap), via: f.via });
    }
    hits.sort((a, b) => b.score - a.score);
    this.log.push({ endpoint: `GET /api/search?q=${encodeURIComponent(query)}`, ms: Date.now() - t0 });
    return hits.slice(0, limit);
  }

  async getChunks(ids: string[]): Promise<IndexChunk[]> {
    await this.delay();
    return ids.map((id) => this.byId.get(id)).filter((c): c is IndexChunk => !!c);
  }

  async manifest(): Promise<IndexManifest> { return this.man; }
  chunkById(id: string) { return this.byId.get(id); }
}

function add(m: Map<string, { score: number; via: string[] }>, id: string, s: number, via: string) {
  const e = m.get(id);
  if (e) { e.score += s; if (!e.via.includes(via)) e.via.push(via); } else m.set(id, { score: s, via: [via] });
}
function dot(a: Float32Array, b: Float32Array) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }

const STOP = new Set("a an and are as at be but by can do does for from how i if in is it me my of on or so the to what when where which who why will with you your im i'm hey hi pls please much".split(" "));
