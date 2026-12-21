# Turning hundreds of PDFs into searchable knowledge

**Question:** With hundreds of TRICARE handbooks, fact sheets and cost guides, do we need a custom script, or can a managed service such as AWS Bedrock Knowledge Bases do it?

**Short answer:** use a managed service for the *plumbing* (storage, embeddings, the vector index, syncing), but keep a **thin custom pre-processing step** for the things that decide answer quality on *this* content: cost tables, plan/beneficiary/year metadata, superseded editions, and stable citation anchors. This prototype is that pre-processing step, run locally and connected to a local index instead of a cloud one.

## What makes TRICARE PDFs hard (seen in the six sample files)

| Problem | Example from the sample set | Why default "chunk every N tokens" fails |
|---|---|---|
| **Costs live in tables** | `2027_Costs_Fees.pdf`: a column per plan, a row per cost type, a section per beneficiary group | Plain text extraction flattens a table into a column of loose numbers (`$480`, `$960`, `$616.92`…) with no row or column labels, so the model can't tell which number belongs to which plan. |
| **The same rule changes by who you are** | Group A vs Group B; active duty vs retiree; Prime vs Select | Chunks need **metadata** (plan, beneficiary group, year) so retrieval can filter or boost, and so the bot knows to *ask* when the user hasn't said. |
| **Editions supersede each other** | 2026 and 2027 cost guides will both exist | Without an "effective year" field and a superseded flag, old fees get retrieved next to new ones. |
| **Multi-column layouts and repeated headers/footers** | Handbooks (NGR, Pharmacy) | Text comes out in the wrong reading order, and page furniture pollutes every chunk. |
| **Citations must point somewhere** | Users need "page 5 of the 2027 Costs and Fees PDF" | You need a document URL, a page number and a heading path for every chunk, plus stable ids so quotes can be checked. |
| **Some PDFs are scans** | Older forms and letters | They need OCR (Textract or Tesseract) before anything else. |

## Three options

### 1. Fully managed: Bedrock Knowledge Bases (or Azure AI Search, or Vertex AI Search)
S3 bucket → Knowledge Base (parsing → chunking → Titan/Cohere embeddings) → vector store (OpenSearch Serverless / Aurora pgvector) → the `Retrieve` / `RetrieveAndGenerate` APIs.
- ✅ Very little code; syncs on change; scales to thousands of documents; IAM and VPC controls; uses FedRAMP-authorized regions (GovCloud).
- ✅ Options for **foundation-model parsing** (Bedrock Data Automation or a model reading the PDF), which handles tables far better than plain text extraction. Hierarchical and semantic chunking are built in.
- ⚠ Metadata (plan, group, year) has to come from **sidecar `.metadata.json` files you generate**, so some custom step exists anyway.
- ⚠ Citations come back as chunk text plus an S3 URI. You still map them to public URLs and page numbers yourself.
- ⚠ The chunks are opaque, so verifying a quote down to the sentence takes extra work.

### 2. Fully custom
Your own parser (PyMuPDF / Docling / Unstructured) → your own chunker and tagger → your own embedding job → pgvector, OpenSearch or Solr.
- ✅ Full control over tables, metadata, ids and versioning; the cheapest per document.
- ⚠ You own the scheduling, retries, monitoring and scaling. The work grows with the number of document *layouts*, not the number of documents.

### 3. ✔ Recommended: managed plumbing plus a custom pre-processing step
```
Sitecore Media Library publish (or S3 upload)
   │  event (publish:end / S3 PutObject)
   ▼
[pre-process]  ← this repo's tools/ingest-pdf + tools/build-index logic
   1. fingerprint (sha256): skip unchanged files, version changed ones
   2. parse: layout-aware text + tables (PyMuPDF; Textract for scans; FM parsing for weird layouts)
   3. normalize → NormalizedDoc (docs/SCHEMA.md): headingPath, page, sentence ids, tables as labeled rows
   4. enrich: taxonomy tags (plan/beneficiary/topic), effective year, superseded-by
   5. emit: chunk text + .metadata.json sidecars
   ▼
[managed index]  Bedrock Knowledge Base / OpenSearch, or Solr if staying inside Sitecore
   embeddings + hybrid retrieval + metadata filters
   ▼
[assistant API]  /api/assistant/search → the same SearchApi contract the prototype mocks
```
Why: the managed service does the undifferentiated work (embeddings, the ANN index, syncing). The pre-processing step is small (a few hundred lines). It runs once per *changed* file and handles the TRICARE-specific parts that actually decide quality.

## The local middle ground in this repo

| Production stage | Prototype stand-in (runs on a laptop, no cloud) | File |
|---|---|---|
| Event-driven ingest | One-off CLI run over a folder | `tools/ingest-pdf/ingest.py`, `tools/scrape-web/scrape.ts` |
| Layout-aware parsing | PyMuPDF spans: font-size statistics → headings; `find_tables()` → labeled rows; header/footer removal; column ordering | `tools/ingest-pdf/ingest.py` |
| Normalization | One schema for web pages and PDFs (`NormalizedDoc`), stable sentence ids | `docs/SCHEMA.md` |
| Metadata enrichment | Regex taxonomy tagging (plan / beneficiary / topic / group) | `packages/core/src/taxonomy.ts` |
| Chunking | Section-based chunks (~450-token maximum), sliced by sentence boundaries | `tools/build-index/build.ts` |
| Embeddings | `bge-small-en-v1.5` (384 dimensions) run locally through transformers.js, int8-quantized | `tools/build-index/build.ts` |
| "Connecting" documents | Precomputed **cross-document neighbors** (cosine > 0.78) link a web page section to the handbook paragraph that says the same thing | `chunks[].neighbors` |
| Vector store + BM25 | MiniSearch BM25 + optional in-memory vectors, fused with reciprocal rank fusion | `packages/core/src/mock-search-api.ts` |
| Retrieval API | `MockSearchApi` with simulated latency, same interface as production | `docs/API_CONTRACT.md` |

To add PDFs: drop them in `data/source-pdfs/`, then run `python tools/ingest-pdf/ingest.py data/source-pdfs data/normalized/pdfs.jsonl` and `npx tsx tools/build-index/build.ts`.

## What changes at hundreds or thousands of PDFs

1. **Incremental builds:** hash each file and re-parse only what changed. Today the prototype rebuilds everything, which is fine for dozens of files.
2. **Versioning:** add `effectiveYear` and `supersededBy`, and filter superseded editions out at query time unless the user asks about a past year.
3. **Table quality gate:** automatically check that table rows have labels on every cell, and send failures to foundation-model parsing or human review.
4. **OCR path:** detect pages with no text layer → Textract.
5. **Evaluation set:** grow `eval/questions.json` to 300–1,000 real questions (taken from site search logs and call-center FAQs) and run it in CI on every index rebuild.
6. **Embeddings model:** a larger model (Titan v2 / Cohere / bge-base) once the corpus is large enough that semantic search matters more than keywords. Measure before switching. (Results from this prototype are in the eval report.)
