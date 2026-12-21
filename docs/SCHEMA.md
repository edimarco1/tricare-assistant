# Knowledge schema (shared by every ingester)

Every source, whether a web page or a PDF, is normalized to **one JSON object per document**, one document per line, in a `.jsonl` file under `data/normalized/`:

- `data/normalized/pages.jsonl`: tricare.mil HTML pages (written by `tools/scrape-web`)
- `data/normalized/pdfs.jsonl`: TRICARE publications (written by `tools/ingest-pdf`)

`tools/build-index` merges these files, adds tags, embeddings and related-chunk links, and writes `data/index/*` for the mock API to load.

```ts
interface NormalizedDoc {
  id: string;            // stable slug: "web:plans-prime", "pdf:2027-costs-fees"
  kind: "page" | "pdf";
  url: string;           // canonical public URL (for PDFs, the public tricare.mil URL if known, else "file:<name>")
  title: string;
  fetchedAt: string;     // ISO date
  lastModified?: string; // from HTTP header / PDF metadata if available
  pubDate?: string;      // the publication's own date, if stated (e.g. "Jan 2027")
  sections: Section[];
}

interface Section {
  id: string;            // `${docId}#s${n}` (n = 0-based order in doc)
  headingPath: string[]; // ["TRICARE Prime", "Enrollment Fees"]
  page?: number;         // PDF page number (1-based) where the section starts
  sentences: Sentence[]; // body text split into sentences (and table rows, see below)
}

interface Sentence {
  id: string;            // `${sectionId}.${m}` (m = 0-based). STABLE: the model cites these ids
  text: string;          // verbatim text, whitespace-normalized, no HTML
  kind?: "text" | "li" | "table-row";
}
```

Rules:
- Strip navigation, header, footer, breadcrumbs, "share" widgets, the USWDS gov banner and repeated boilerplate.
- Keep headings as `headingPath`. Start a new Section at each h1–h4 (HTML) or detected heading (PDF).
- **Tables:** emit each row as one sentence with `kind: "table-row"`, formatted as `Header1: val1 | Header2: val2 | ...`, so every row stands on its own (costs live in tables).
- List items: one sentence each, with `kind: "li"`.
- Sentence-split prose at `. ! ?` followed by a space and a capital letter or digit. Don't split on "e.g.", "U.S.", "Dr." and so on.
- Drop sections whose sentences total fewer than 40 characters.
- Never invent text. `text` must be a verbatim substring of the source after whitespace normalization.
