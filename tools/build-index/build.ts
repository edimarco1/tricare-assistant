/**
 * build-index: normalized docs (web pages + PDFs) -> searchable index.
 *
 *   data/normalized/*.jsonl ──► chunk ──► tag ──► embed ──► link neighbors ──► data/index/
 *
 * This is the local, zero-infrastructure stand-in for a managed ingestion service
 * (e.g. Bedrock Knowledge Bases / Azure AI Search indexers). Each stage maps 1:1 to
 * what a production pipeline does; see docs/PDF_AT_SCALE.md.
 *
 * Usage: npx tsx tools/build-index/build.ts [--no-embed]
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { IndexChunk, IndexManifest, NormalizedDoc } from "../../packages/core/src/types.js";
import { tagText } from "../../packages/core/src/taxonomy.js";

const ROOT = join(import.meta.dirname, "..", "..");
const IN = join(ROOT, "data", "normalized");
const OUT = join(ROOT, "data", "index");
const EMBED = !process.argv.includes("--no-embed");
const EMBED_MODEL = "Xenova/bge-small-en-v1.5";
const MAX_CHUNK_CHARS = 1800;   // ~450 tokens; long sections are sliced
const MIN_CHUNK_CHARS = 60;

// ---------- load ----------
const docs: NormalizedDoc[] = [];
for (const f of readdirSync(IN).filter((f) => f.endsWith(".jsonl"))) {
  for (const line of readFileSync(join(IN, f), "utf8").split("\n")) if (line.trim()) docs.push(JSON.parse(line));
}
console.log(`loaded ${docs.length} docs`);

// ---------- repair PDF ligature dropout ----------
// Some PDFs' text layers drop the fi/fl/ff/ft ligature glyphs ("frst", "afer", "benefts").
// Data-driven fix: learn a vocabulary from the web pages (which have clean text), then for each
// unknown PDF word try re-inserting a ligature at every position; accept only if the result is
// a frequent known word. No hand-written word list, so it scales to new documents.
{
  const vocab = new Map<string, number>();
  for (const d of docs) if (d.kind === "page") for (const s of d.sections) for (const x of s.sentences)
    for (const w of x.text.toLowerCase().match(/[a-z]+/g) ?? []) vocab.set(w, (vocab.get(w) ?? 0) + 1);
  // observed: the ligature glyph survives as a bare "f" and its second letter is lost
  // ("first"->"frst", "after"->"afer", "benefits"->"benefts"), so re-insert after an "f".
  const LIGS = ["i", "l", "t", "f", "fi", "fl"];
  const memo = new Map<string, string | null>();
  const fix = (w: string): string | null => {
    const lw = w.toLowerCase();
    if (memo.has(lw)) return memo.get(lw)!;
    let best: string | null = null;
    if (!vocab.has(lw) && lw.length >= 3) {
      for (let i = 1; i <= lw.length && !best; i++) if (lw[i - 1] === "f") for (const L of LIGS) {
        const c = lw.slice(0, i) + L + lw.slice(i);
        if ((vocab.get(c) ?? 0) >= 2) { best = c; break; }
      }
    }
    memo.set(lw, best);
    return best;
  };
  let repaired = 0;
  for (const d of docs) if (d.kind === "pdf") for (const s of d.sections) for (const x of s.sentences) {
    x.text = x.text.replace(/[A-Za-z]+/g, (w) => {
      const f = fix(w);
      if (!f) return w;
      repaired++;
      return w[0] === w[0].toUpperCase() ? f[0].toUpperCase() + f.slice(1) : f;
    });
  }
  console.log(`ligature repair: ${repaired} words fixed; examples: ${[...memo].filter(([, v]) => v).slice(0, 12).map(([k, v]) => `${k}->${v}`).join(", ")}`);
}

// ---------- chunk ----------
const chunks: IndexChunk[] = [];
for (const d of docs) {
  for (const s of d.sections) {
    const base = { docId: d.id, kind: d.kind, title: d.title, url: d.url, headingPath: s.headingPath, page: s.page, pubDate: d.pubDate, tags: [] as string[] };
    let cur: typeof s.sentences = []; let len = 0; let n = 0;
    const flush = () => {
      if (!cur.length) return;
      const text = cur.map((x) => x.text).join(" ");
      if (text.length >= MIN_CHUNK_CHARS) chunks.push({ ...base, id: n === 0 ? s.id : `${s.id}~${n}`, sentences: cur });
      n++; cur = []; len = 0;
    };
    for (const sent of s.sentences) {
      if (len + sent.text.length > MAX_CHUNK_CHARS && cur.length) flush();
      cur.push(sent); len += sent.text.length + 1;
    }
    flush();
  }
}
console.log(`chunks: ${chunks.length}`);

// ---------- tag (doc-level + chunk-level) ----------
for (const c of chunks) {
  const text = [c.title, ...c.headingPath, ...c.sentences.map((s) => s.text)].join(" ");
  c.tags = [...new Set([...tagText(text), `src:${c.kind}`])];
}

// ---------- embed + neighbors ----------
let vectors: Float32Array[] = [];
if (EMBED) {
  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = process.env.HF_HOME ? join(process.env.HF_HOME, "transformers") : join(ROOT, ".cache");
  const fe = await pipeline("feature-extraction", EMBED_MODEL, { dtype: "q8" });
  const texts = chunks.map((c) => `${c.title} | ${c.headingPath.join(" > ")}\n${c.sentences.map((s) => s.text).join(" ")}`.slice(0, 2000));
  const B = 32;
  for (let i = 0; i < texts.length; i += B) {
    const out = await fe(texts.slice(i, i + B), { pooling: "cls", normalize: true });
    const dim = out.dims[1];
    for (let j = 0; j < out.dims[0]; j++) vectors.push(Float32Array.from((out.data as Float32Array).subarray(j * dim, (j + 1) * dim)));
    process.stdout.write(`\rembedded ${Math.min(i + B, texts.length)}/${texts.length}`);
  }
  console.log();
  // neighbors: top-3 most similar chunks from OTHER documents (cross-source links,
  // e.g. a web page section <-> the handbook paragraph covering the same rule)
  for (let i = 0; i < chunks.length; i++) {
    const sims: [number, number][] = [];
    for (let j = 0; j < chunks.length; j++) {
      if (chunks[j].docId === chunks[i].docId) continue;
      let s = 0; const a = vectors[i], b = vectors[j];
      for (let k = 0; k < a.length; k++) s += a[k] * b[k];
      sims.push([j, s]);
    }
    sims.sort((x, y) => y[1] - x[1]);
    chunks[i].neighbors = sims.filter(([, s]) => s > 0.78).slice(0, 3).map(([j]) => chunks[j].id);
  }
}

// ---------- write ----------
mkdirSync(OUT, { recursive: true });
// hash the TEXT too, so any content change (incl. text repairs) invalidates answer caches
const version = createHash("sha1").update(JSON.stringify(chunks.map((c) => [c.id, c.sentences.map((x) => x.text)]))).digest("hex").slice(0, 10);
const manifest: IndexManifest = {
  version, builtAt: new Date().toISOString(), docCount: docs.length, chunkCount: chunks.length,
  embeddingModel: EMBED ? EMBED_MODEL : undefined,
  sources: docs.map((d) => ({ id: d.id, title: d.title, url: d.url, kind: d.kind, pubDate: d.pubDate, fetchedAt: d.fetchedAt })),
};
writeFileSync(join(OUT, "chunks.json"), JSON.stringify(chunks));
writeFileSync(join(OUT, "manifest.json"), JSON.stringify(manifest, null, 1));
if (EMBED) {
  // int8 scalar quantization: 384 dims -> 384 bytes per chunk (4x smaller than float32)
  const dim = vectors[0].length;
  const buf = new Int8Array(vectors.length * dim);
  vectors.forEach((v, i) => v.forEach((x, k) => (buf[i * dim + k] = Math.max(-127, Math.min(127, Math.round(x * 127))))));
  writeFileSync(join(OUT, "vectors.i8.bin"), Buffer.from(buf.buffer));
  writeFileSync(join(OUT, "vectors.ids.json"), JSON.stringify({ dim, model: EMBED_MODEL, ids: chunks.map((c) => c.id) }));
}
const withNb = chunks.filter((c) => c.neighbors?.length).length;
const tagCounts: Record<string, number> = {};
chunks.forEach((c) => c.tags.forEach((t) => (tagCounts[t] = (tagCounts[t] ?? 0) + 1)));
console.log(JSON.stringify({ version, docs: docs.length, chunks: chunks.length, withNeighbors: withNb, bytes: existsSync(join(OUT, "chunks.json")) ? readFileSync(join(OUT, "chunks.json")).length : 0, topTags: Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).slice(0, 12) }, null, 1));
