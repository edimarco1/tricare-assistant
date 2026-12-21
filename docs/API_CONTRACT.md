# API contract: what the backend would implement

The prototype runs everything in the browser extension. Search is a **mock** (`packages/core/src/mock-search-api.ts`) over a prebuilt JSON index, and the LLM is called directly through OpenRouter. Each piece sits behind an interface, so moving to production means swapping implementations, not rewriting:

| Interface (TypeScript) | Prototype implementation | Production implementation |
|---|---|---|
| `SearchApi` | `MockSearchApi`: MiniSearch BM25 + tag boost + optional vectors, with simulated 120–350 ms latency | `HttpSearchApi`, which calls the endpoints below, backed by Sitecore ContentSearch (Solr) or a vector store |
| `LlmClient` | `OpenRouterClient` (key stored in the browser) | The server-side gateway (key, rate limits and spending caps on the server) |
| `Transport` (widget ↔ pipeline) | `RuntimePortTransport` (extension background) or `InPageTransport` | `HttpTransport` → `POST /api/assistant/ask` with server-sent events |
| `KV` (answer cache) | `browser.storage.local` | Redis or another shared cache (semantic cache keyed by query embedding) |

**Recommended production shape:** run the whole pipeline on the server (Option A). The widget then only talks to `/api/assistant/ask`, which keeps the LLM key, prompts, rate limits and cache server-side. The search endpoints (Option B) are still useful for internal tooling and for testing retrieval on its own.

---

## Option A: `POST /api/assistant/ask` (the widget's only call)

Request:
```json
{ "question": "whats the prime enrollmnt fee for a retiree family in group b", "conversationId": "c_8f2…", "pageUrl": "https://www.tricare.mil/Costs/HealthPlanCosts" }
```

Response: `text/event-stream`. Each event is one `PipelineEvent` (see `packages/core/src/types.ts`), and the final event carries the `Answer`:
```
event: step         data: {"type":"step","step":"plan","detail":"Breaking the question into searches"}
event: tool_call    data: {"type":"tool_call","name":"search_site","args":{"query":"TRICARE Prime enrollment fee retiree Group B"},"endpoint":"GET /api/search?q=…"}
event: tool_result  data: {"type":"tool_result","name":"search_site","summary":"8 results …","ms":212}
…
event: answer       data: { …Answer… }
```

`Answer` (abridged):
```json
{
  "status": "answered",                      // answered | clarify | not_found | out_of_scope
  "summary": "For 2027, a Group B retiree family pays $960 a year for TRICARE Prime [1]. …",
  "quotes": [{ "sentenceId": "pdf:2027-costs-fees#s14.3", "text": "Enrollment fee (annual) | TRICARE Prime: Individual: $480 Family: $960 | …", "citation": 1, "verified": true }],
  "citations": [{ "n": 1, "chunkId": "pdf:2027-costs-fees#s14", "title": "TRICARE 2027 Costs and Fees", "url": "https://www.tricare.mil/…pdf", "headingPath": ["Costs for Retirees and Their Family Members in Group B"], "page": 5, "kind": "pdf" }],
  "followUps": ["What is the TRICARE Select deductible for Group B retirees?"],
  "clarifyingQuestion": null,
  "stats": { "llmCalls": 3, "searches": 5, "promptTokens": 6100, "completionTokens": 2900, "costUsd": 0.0019, "ms": 11800, "rounds": 1 }
}
```

The server must:
- **Rate-limit** per session, per IP and per day. Set token ceilings per request, and a **hard monthly dollar cap** that falls back to plain site search when reached (protection against "denial of wallet" abuse).
- **Repeat the guardrails** that the prototype runs only on the client: stripping personal identifiers, emergency and account redirects, and the TRICARE-only scope.
- **Cache answers** per index version. Invalidate the cache whenever the index is rebuilt.
- **Log** question, status, cited ids, latency and cost, with no personal data. Keep the thumbs-down queue for review.

---

## Option B: search endpoints (the `SearchApi` contract)

### `GET /api/assistant/search?q={query}&tags={csv}&limit={n}`
Hybrid retrieval: lexical BM25 plus vector search, combined with reciprocal rank fusion, then boosted by tag overlap.
```json
[
  {
    "score": 0.0331,
    "via": ["bm25", "vec"],
    "chunk": {
      "id": "web:costs-healthplancosts#s3",
      "docId": "web:costs-healthplancosts",
      "kind": "page",
      "title": "Health Plan Costs",
      "url": "https://www.tricare.mil/Costs/HealthPlanCosts",
      "headingPath": ["Retirees", "TRICARE Prime"],
      "page": null,
      "pubDate": null,
      "tags": ["plan:prime", "bene:retiree", "topic:costs"],
      "sentences": [{ "id": "web:costs-healthplancosts#s3.0", "text": "…", "kind": "table-row" }],
      "neighbors": ["pdf:2027-costs-fees#s14"]
    }
  }
]
```

### `GET /api/assistant/chunks?ids={id,id,…}`
Fetches chunks by id. The pipeline uses it for (a) **carry-over:** re-fetching the sources the previous answer cited, instead of keeping their raw text in the conversation context, and (b) **related sections:** following the precomputed `neighbors` links.

### `GET /api/assistant/manifest`
Returns `{ version, builtAt, docCount, chunkCount, embeddingModel, sources[] }`. The `version` value scopes the answer cache.

---

## Data contract: `NormalizedDoc`

Every ingester, whether it handles web pages, PDFs or anything else, emits the same JSON. See [`SCHEMA.md`](SCHEMA.md). **Sentence ids are the citation anchor.** The model picks ids, and the UI renders the stored text, so quotes are always verbatim. In production, keep the ids stable across re-indexing: derive them from the Sitecore item ID or the PDF hash, plus the section and sentence position.

## Where this plugs into Sitecore XP

tricare.mil runs Sitecore XP (ASP.NET; the `SC_ANALYTICS_GLOBAL_COOKIE` cookie gives it away). Integration points:
1. **Widget:** add the `<tricare-assistant>` script bundle to the main layout as a rendering or a `<script>` tag. It is a framework-free Web Component in a Shadow DOM, so it is isolated from the site's CSS.
2. **Web page content:** a `publish:end` event handler, or a custom ContentSearch computed field, writes `NormalizedDoc`-shaped documents for each published item to the assistant index. That replaces the prototype's scraper.
3. **PDFs:** the Media Library `/-/media/Files/TRICARE/Publications/**` goes through the ingestion pipeline described in [`PDF_AT_SCALE.md`](PDF_AT_SCALE.md), triggered when a media item is published.
4. **`/api/assistant/*`:** an ASP.NET Web API controller, or a separate service behind the same domain.
