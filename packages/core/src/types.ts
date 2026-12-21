// Shared types. NormalizedDoc/Section/Sentence mirror docs/SCHEMA.md (ingester output);
// IndexChunk is what build-index produces and the search API serves.

export interface Sentence { id: string; text: string; kind?: "text" | "li" | "table-row" }
export interface Section { id: string; headingPath: string[]; page?: number; sentences: Sentence[] }
export interface NormalizedDoc {
  id: string; kind: "page" | "pdf"; url: string; title: string;
  fetchedAt: string; lastModified?: string; pubDate?: string; sourceFile?: string;
  sections: Section[];
}

/** A retrievable unit: one section (or a slice of a long section). */
export interface IndexChunk {
  id: string;                 // section id, or `${sectionId}~${n}` for slices
  docId: string;
  kind: "page" | "pdf";
  title: string;              // doc title
  url: string;
  headingPath: string[];
  page?: number;
  pubDate?: string;
  tags: string[];             // taxonomy tags (plan:prime, bene:retiree, topic:pharmacy ...)
  sentences: Sentence[];
  neighbors?: string[];       // semantically related chunk ids in OTHER docs (precomputed offline)
}

export interface IndexManifest {
  version: string;
  builtAt: string;
  docCount: number;
  chunkCount: number;
  embeddingModel?: string;
  sources: { id: string; title: string; url: string; kind: string; pubDate?: string; fetchedAt: string }[];
}

export interface SearchHit {
  chunk: IndexChunk;
  score: number;
  via: string[];              // which retrievers / queries found it ("bm25:q1", "vec:q2", "neighbor")
}

export interface SearchOptions { limit?: number; tags?: string[] }

/** The contract the production backend would implement (see docs/API_CONTRACT.md). */
export interface SearchApi {
  search(query: string, opts?: SearchOptions): Promise<SearchHit[]>;
  getChunks(ids: string[]): Promise<IndexChunk[]>;
  manifest(): Promise<IndexManifest>;
}

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }

export interface LlmUsage { promptTokens: number; completionTokens: number; costUsd: number }

export interface LlmRequest {
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  json?: { name: string; schema: Record<string, unknown> }; // structured output
  signal?: AbortSignal;
}

export interface LlmResponse { text: string; usage: LlmUsage; model: string; provider?: string; latencyMs: number; finishReason?: string; reasoningTokens?: number }

export interface LlmClient { complete(req: LlmRequest): Promise<LlmResponse> }

/** Events streamed to the UI so the "tool trace" is visible. */
export type PipelineEvent =
  | { type: "step"; step: string; detail?: string }
  | { type: "tool_call"; name: string; args: Record<string, unknown>; endpoint: string }
  | { type: "tool_result"; name: string; summary: string; ms: number }
  | { type: "llm"; purpose: string; model: string; usage: LlmUsage; ms: number }
  | { type: "cache_hit"; key: string }
  | { type: "warning"; message: string };

export interface Citation {
  n: number;                  // [1], [2] numbering shown in UI
  chunkId: string;
  title: string;
  url: string;
  headingPath: string[];
  page?: number;
  kind: "page" | "pdf";
  pubDate?: string;
}

export interface Quote {
  sentenceId: string;
  text: string;               // verbatim from index (never model-written)
  citation: number;           // Citation.n
  verified: boolean;          // id existed in retrieved context
}

export interface Answer {
  status: "answered" | "not_found" | "clarify" | "out_of_scope";
  summary: string;            // plain-language, model-written
  quotes: Quote[];
  citations: Citation[];
  followUps: string[];
  clarifyingQuestion?: string;
  fromCache?: boolean;
  stats: { llmCalls: number; searches: number; promptTokens: number; completionTokens: number; costUsd: number; ms: number; rounds: number };
}
