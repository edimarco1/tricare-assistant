# TRICARE Assistant: prototype

A working prototype of a **grounded Q&A chatbot for tricare.mil**. It runs on the live site as a Firefox extension, so you can demo it in place, but it's built the way a production feature would be: a framework-free Web Component, a retrieval pipeline behind clean interfaces, and a documented API contract.

> **Prototype — not affiliated with TRICARE or DHA.** Answers come only from public tricare.mil pages and TRICARE publications, and every claim links to its source.

![architecture](docs/architecture.svg)

## What it does

- Opens as an **"Ask TRICARE" button in the bottom-right corner** of any tricare.mil page, styled from the site's own computed styles (navy `#14377d`, `archivo_narrow`, 5px corners).
- Turns a question ("hey whats the prime enrollmnt fee for a retiree family in group b for 2027?") into **3–4 differently worded searches**, checks the results for relevance and gaps, **searches again** if something is missing, then answers with:
  - a **plain-language summary** with `[n]` source markers;
  - **verbatim quotes** under "What the source says", ✓-verified: the model picks sentence ids and the code inserts the stored text, so quotes can't be paraphrased or invented;
  - **source chips** linking to the exact tricare.mil page or PDF (with page number);
  - a **clarifying question** when the answer depends on who you are (Group A/B, active duty/retiree, plan).
- A **debug toggle** (bug icon in the header, off by default) shows a **"How I found this" trace**: every simulated API call (`GET /api/search?q=…`), model call, token count, latency and cost. With it off, the widget shows only a one-line status while it works.
- **Related questions** are phrased in the user's voice, so clicking one sends it as the user's next message ("Are you interested in X?" from a small model is rewritten to "I'm interested in X.").
- **Two model providers:** OpenRouter (one key, many models) or **Amazon Bedrock** through the Converse API with a Bedrock API key (Claude Haiku 5.5 by default, any Converse model works). See [Model providers](#model-providers).
- Guardrails: SSN and DoD ID numbers are removed before sending; emergencies get 911 / 988 information; "check my claim" questions get a portal redirect; off-topic questions are declined.

## Measured

Details: [`eval/RESULTS.md`](eval/RESULTS.md). There are 16 test turns, typed like real people type, covering known answers, vague questions and guardrail cases. Every configuration ran on the same index. **Cost and latency are measured; accuracy is indicative** (a small question set, one run each).

| Config | Facts | Avg time | Cost / question |
|---|---|---|---|
| **Claude Haiku 5.5 + judge round** (extension default) | 100% | 7.5 s | $0.0014 |
| Claude Haiku 5.5, score only | 75% | 4.5 s | $0.00076 |
| Mistral Nemo, score only | 75% | 6.9 s | **$0.00007** |
| Qwen4 35B-A3B, score only | 88% | 6.6 s | $0.00064 |
| Liquid LFM-3 1.7B (mandatory hidden reasoning) | 75% | 15.7 s | $0.0012 |

Takeaways:
- **Small models without hidden reasoning are dramatically cheaper** (Nemo is about 20× cheaper than Haiku with the judge), but they can be confidently wrong on dollar amounts.
- **The Liquid models we could test do mandatory hidden reasoning**, which makes them slower and no cheaper.
- **The "check for gaps and search again" round is what found the right cost table** for the hardest question, which is why it's on by default.

**Real-Firefox end-to-end test: PASS.** `tools/build-ext/firefox-e2e.py` runs headless Firefox 161 and checks each step:
- the add-on installs as a temporary add-on;
- the content script injects on live tricare.mil;
- the no-key card appears and its button opens the options page;
- the question is answered with $960 and verified quotes, in 9.3 s.

Screenshots are in `docs/ui/widget-shots/firefox/`.

## Repo map

| Path | What |
|---|---|
| `packages/core` | The pipeline (`pipeline.ts`), mock search API, LLM clients (`llm-openrouter.ts`, `llm-bedrock.ts`), context manager, cache, guardrails, taxonomy |
| `packages/widget` | `<tricare-assistant>` Web Component and its transports (runtime-port / in-page / HTTP stub) |
| `apps/extension` | Firefox MV3 extension: background (runs the pipeline), content script (mounts the widget), options page |
| `tools/scrape-web` | Selects pages from the sitemap, then scrapes them politely: 1 request/second, robots.txt respected, cached |
| `tools/ingest-pdf` | PDF → normalized docs (PyMuPDF: heading detection, labeled table rows, header/footer removal) |
| `tools/build-index` | Normalize → ligature repair → chunk → tag → embed → cross-document neighbors → `data/index/` |
| `tools/ui-capture` | Captures the live site's computed styles and screenshots → `packages/widget/src/tokens.css` |
| `tools/build-ext` | esbuild bundle, live screenshot tests (`shot.ts`), extension smoke tests (`ext-smoke.ts`) |
| `eval/` | Question set, runner, results, raw runs |
| `docs/` | [`API_CONTRACT.md`](docs/API_CONTRACT.md) (handoff to the dev team), [`PDF_AT_SCALE.md`](docs/PDF_AT_SCALE.md), [`SCHEMA.md`](docs/SCHEMA.md), `architecture.svg`, UI notes and screenshots |

## Where the data lives

The knowledge base ships **inside the extension as static files**; nothing is downloaded at runtime and no browser database is used.

| Stage | Location |
|---|---|
| Source PDFs (public TRICARE publications) | `data/source-pdfs/` |
| Cleaned documents | `data/normalized/pages.jsonl`, `pdfs.jsonl` (schema: [`docs/SCHEMA.md`](docs/SCHEMA.md)) |
| Built index | `data/index/` — `chunks.json` (1,256 sections with URL, page, tags, related-section links), `manifest.json`, plus int8 embeddings (`vectors.*`, used by the eval only) |
| In the extension | `build/data/chunks.json` + `manifest.json` (1.8 MB), loaded into memory by the background script on the first question |
| `browser.storage.local` | Only settings (keys, model) and the answer cache |

At this size read-only bundled files are simpler than IndexedDB: nothing to sync or migrate, and rebuilding the extension updates the data. In production the index lives on the server behind `GET /api/search` and the browser never holds it.

## Model providers

The pipeline only sees an `LlmClient` interface, so providers are swappable. Pick one on the extension's options page.

**OpenRouter** (`packages/core/src/llm-openrouter.ts`): one key, every model in the eval table above.

**Amazon Bedrock** (`packages/core/src/llm-bedrock.ts`) uses the Bedrock Runtime [Converse API](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html), which has the same request shape for Claude, Nova, Llama, Mistral and others:

```http
POST https://bedrock-runtime.{region}.amazonaws.com/model/{modelId}/converse
Authorization: Bearer <Bedrock API key>
Content-Type: application/json

{
  "system":   [{ "text": "<step instructions>" }],
  "messages": [{ "role": "user", "content": [{ "text": "<question + sources>" }] }],
  "inferenceConfig": { "maxTokens": 7000 },
  "outputConfig": {
    "effort": "low",
    "textFormat": { "type": "json_schema", "structure": { "jsonSchema": { "name": "answer", "schema": "<JSON Schema as a string>" } } }
  }
}
```

- **Auth:** a [Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys-use.html) (created in the Bedrock console, the same value as `AWS_BEARER_TOKEN_BEDROCK`), sent as a Bearer token, so the extension needs no AWS SDK or SigV4 signing. Use a short-term key for demos.
- **Default model:** `global.anthropic.claude-haiku-5-5` (global cross-Region profile). `us.anthropic.claude-haiku-5-5` keeps traffic in US Regions. The options page lists us-east-1/2, us-west-2 and the two GovCloud Regions; the manifest grants exactly those hosts.
- **Structured output** uses `outputConfig.textFormat` (JSON Schema), the same contract as OpenRouter's `response_format`. The response text is read from `output.message.content[].text`, skipping `reasoningContent` blocks.
- **Cost:** Converse returns token counts (`usage.inputTokens`/`outputTokens`) but not a price, so the trace shows an **estimate** from a price table in `llm-bedrock.ts`. Check your account's Bedrock pricing.
- **Escalation is off** on Bedrock, because every step uses the one model you pick.
- **Not yet run against a live Bedrock account.** The request and response handling is covered by offline tests (`eval/bedrock.test.ts`) built from AWS's documented examples. A live check is one command (below).
- **For production,** the server would call Bedrock with its IAM role (SigV4 through the AWS SDK), so no long-lived key exists. Bedrock Guardrails and invocation logging attach at that layer.

## Run it

Requirements: Node 20+, Python 3.10+ (only for PDF ingestion and the Firefox e2e test), and Firefox 128+.

```bash
npm install
npx tsx tools/build-ext/build.ts  # → apps/extension/build/
```

Optional: `source env.sh` keeps the npm, Playwright and model caches on a dev drive (edit the paths first).

**Load it in Firefox:**
1. Open `about:debugging` → *This Firefox* → *Load Temporary Add-on* and choose `apps/extension/build/manifest.json`.
2. Open the extension's options page: `about:addons` → *TRICARE Assistant* → *Preferences*, or use the widget's "Open extension options" button.
3. Pick **OpenRouter** or **Amazon Bedrock**, paste the key and click **Save settings**.
4. Browse to https://www.tricare.mil and click **Ask TRICARE**.

**Rebuild the knowledge base:**
```bash
npx tsx tools/scrape-web/select-urls.ts && npx tsx tools/scrape-web/scrape.ts
python tools/ingest-pdf/ingest.py data/source-pdfs data/normalized/pdfs.jsonl
npx tsx tools/build-index/build.ts
```

**Tests:**
```bash
npx tsx eval/guards.test.ts                 # cache + guardrail + follow-up wording unit tests (no network)
npx tsx eval/bedrock.test.ts                # Bedrock Converse client: request/response shape, retries (no network)
npx tsx tools/build-ext/ext-smoke.ts        # extension scripts with a fake browser API
python tools/build-ext/firefox-e2e.py       # real headless Firefox + live tricare.mil (needs .env key)
```

**Run the eval** (keys come from the environment or a gitignored `.env`):
```bash
# OpenRouter: OPENROUTER_API_KEY
npx tsx eval/run.ts --model anthropic/claude-haiku-5.5 --filter llm --rounds 2
npx tsx eval/run.ts --model liquid/lfm-3-1.7b --filter score --only known-qle-baby,vague-cost
# Amazon Bedrock: AWS_BEARER_TOKEN_BEDROCK (+ AWS_REGION, default us-east-1)
npx tsx eval/run.ts --provider bedrock --only known-prime-fee-groupB
npx tsx eval/run.ts --provider bedrock --model us.anthropic.claude-haiku-5-5 --filter llm --rounds 2
```

## Prototype vs production

| Piece | In this prototype | In production |
|---|---|---|
| Delivery | Firefox extension that injects the widget | One `<script>` + `<tricare-assistant>` in the Sitecore XP layout |
| Pipeline location | Extension background page | Server: `POST /api/assistant/ask` (server-sent events), see [API_CONTRACT](docs/API_CONTRACT.md) |
| Search | `MockSearchApi` (MiniSearch BM25 + tags + neighbors, fake latency) | Sitecore ContentSearch/Solr or Bedrock KB / OpenSearch, same `SearchApi` contract |
| Content | One-off scrape of 213 pages + 6 PDFs | `publish:end` hook + Media Library PDF pipeline ([PDF_AT_SCALE](docs/PDF_AT_SCALE.md)) |
| LLM access | OpenRouter key or Bedrock API key in extension storage | Server-side: Bedrock with the server's IAM role (or a gateway), plus rate limits, spending caps, Guardrails and logging |
| Cache | Per-browser, near-duplicate match on the question's words | Shared semantic cache keyed by embeddings |

## Known limitations

- **Old pages in the sitemap:** 39 of its URLs return 404, and most pharmacy and claims sub-pages are now tabbed hub pages. The scraper follows hub links to make up for it.
- **PDF extraction:** cell layouts with no ruled lines (acronym lists, contact grids) can get spliced together. Ligature dropouts ("frst") are repaired at index time using the web-page vocabulary.
- **Liquid models:** answers take 15–30 s because of mandatory hidden reasoning, and `liquid/lfm-2.5-2.6b` is no longer served on OpenRouter.
- **Firefox suspends idle event pages after 30 s**, even with a port open. The widget pings the background every 10 s while a question is in flight; `FF_IDLE_MS=15000 E2E_MODEL=liquid/lfm-3-1.7b python tools/build-ext/firefox-e2e.py "…"` reproduces the old "Lost connection" failure without the ping and passes with it.
- **Firefox options page:** automation can't type into privileged extension pages, so the e2e test sets the key in a key-seeded **test copy** of the build (written to a temp folder, never committed). The options page opening was verified; typing the key into it is the one manual step.
- **Firefox permissions:** if Firefox doesn't grant tricare.mil access automatically, go to `about:addons` → TRICARE Assistant → Permissions and turn on tricare.mil and the provider host (openrouter.ai or bedrock-runtime.*.amazonaws.com).
- **Bedrock:** not yet run against a live account (see [Model providers](#model-providers)).

## Data

The scraped pages and PDFs under `data/` are public U.S. government information from tricare.mil, included so the demo runs offline; check tricare.mil for current versions. This project is not affiliated with or endorsed by TRICARE, the Defense Health Agency or the Department of Defense.

## License

The code is released under the [MIT License](LICENSE). The MIT License does not cover the tricare.mil content under `data/`; that is public government information, as described above.
