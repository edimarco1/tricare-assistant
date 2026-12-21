// Validate data/normalized/pages.jsonl against docs/SCHEMA.md, print stats, and write data/normalized/pages.report.md.
// Usage: npx tsx tools/scrape-web/validate.ts   (exit code 1 if any check fails)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, "..", "..", "data", "normalized");
const lines = readFileSync(join(OUT_DIR, "pages.jsonl"), "utf8").split("\n").filter(Boolean);
const docs = lines.map((l) => JSON.parse(l));

const errors: string[] = [];
const err = (s: string) => { if (errors.length < 50) errors.push(s); else if (errors.length === 50) errors.push("..."); };
const ids = new Set<string>();
const uniq = (id: string) => { if (ids.has(id)) err(`duplicate id ${id}`); ids.add(id); };
const DOC_RE = /^web:[a-z0-9_-]+$/;
const KINDS = new Set(["text", "li", "table-row"]);
const DOC_KEYS = new Set(["id", "kind", "url", "title", "fetchedAt", "lastModified", "pubDate", "sections"]);

let sections = 0, sentences = 0, rows = 0, lis = 0, chars = 0;
for (const d of docs) {
  if (!DOC_RE.test(d.id)) err(`bad doc id ${d.id}`);
  uniq(d.id);
  for (const k of Object.keys(d)) if (!DOC_KEYS.has(k)) err(`${d.id}: unexpected field ${k}`);
  if (d.kind !== "page") err(`${d.id}: kind ${d.kind}`);
  if (!/^https:\/\/www\.tricare\.mil\//.test(d.url)) err(`${d.id}: url ${d.url}`);
  if (!d.title?.trim()) err(`${d.id}: empty title`);
  if (isNaN(Date.parse(d.fetchedAt))) err(`${d.id}: bad fetchedAt`);
  if (d.lastModified !== undefined && isNaN(Date.parse(d.lastModified))) err(`${d.id}: bad lastModified`);
  if (!Array.isArray(d.sections) || d.sections.length === 0) { err(`${d.id}: 0 sections`); continue; }
  d.sections.forEach((s: any, n: number) => {
    sections++;
    if (s.id !== `${d.id}#s${n}`) err(`${d.id}: section id ${s.id} != ${d.id}#s${n}`);
    uniq(s.id);
    if (!Array.isArray(s.headingPath) || !s.headingPath.length || s.headingPath.some((h: any) => typeof h !== "string" || !h.trim()))
      err(`${s.id}: bad headingPath`);
    if (!s.sentences?.length) err(`${s.id}: no sentences`);
    const total = (s.sentences ?? []).reduce((a: number, x: any) => a + (x.text?.length ?? 0), 0);
    if (total < 40) err(`${s.id}: section under 40 chars`);
    (s.sentences ?? []).forEach((x: any, m: number) => {
      sentences++;
      if (x.id !== `${s.id}.${m}`) err(`${s.id}: sentence id ${x.id} != ${s.id}.${m}`);
      uniq(x.id);
      if (typeof x.text !== "string" || !x.text.trim()) err(`${x.id}: empty text`);
      else if (x.text !== x.text.replace(/\s+/g, " ").trim()) err(`${x.id}: text not whitespace-normalized`);
      if (/<[a-z][^>]*>|&(nbsp|amp|lt|gt|rsquo|ldquo);/i.test(x.text ?? "")) err(`${x.id}: HTML residue`);
      if (x.kind !== undefined && !KINDS.has(x.kind)) err(`${x.id}: bad kind ${x.kind}`);
      if (x.kind === "table-row") rows++;
      if (x.kind === "li") lis++;
      chars += x.text?.length ?? 0;
    });
  });
}

// Verbatim check: every text/li sentence must occur in the cached page's text (compared with all whitespace
// removed, since block boundaries become spaces during extraction). Table rows are reformatted by design.
const { load } = await import("cheerio");
const { CACHE_DIR, pathSlug } = await import("./fetch.ts");
let verbatimChecked = 0, verbatimMissing = 0;
for (const d of docs) {
  const f = join(CACHE_DIR, `${pathSlug(new URL(d.url).pathname)}.html`);
  if (!existsSync(f)) continue;
  const squash = (s: string) => s.replace(/[\s ​]+/g, "");
  const page = squash(load(readFileSync(f, "utf8"))("body").text());
  for (const s of d.sections) for (const x of s.sentences) {
    if (x.kind === "table-row") continue;
    verbatimChecked++;
    if (!page.includes(squash(x.text))) { verbatimMissing++; err(`${x.id}: text not found verbatim in source page: ${x.text.slice(0, 80)}`); }
  }
}
console.log(`verbatim check: ${verbatimChecked - verbatimMissing}/${verbatimChecked} text/li sentences found in source HTML`);

const stats = { docs: docs.length, sections, sentences, tableRows: rows, listItems: lis, chars, estTokens: Math.round(chars / 4) };
console.log("stats:", stats);
if (errors.length) { console.error(`FAILED (${errors.length} problems):\n` + errors.join("\n")); }
else console.log("OK: all sentence texts non-empty, ids unique and match schema pattern, every doc has >= 1 section");

// ---------- report ----------
const notes: { id: string; url: string; sentences: number; chars: number; linkRatio: number }[] =
  existsSync(join(HERE, "scrape-notes.json")) ? JSON.parse(readFileSync(join(HERE, "scrape-notes.json"), "utf8")) : [];
const log = existsSync(join(HERE, "scrape.log")) ? readFileSync(join(HERE, "scrape.log"), "utf8").split("\n").filter(Boolean) : [];
const skipped = log.filter((l) => l.startsWith("SKIP"));
const redirects = log.filter((l) => l.startsWith("REDIRECT"));
const boiler = log.find((l) => l.startsWith("removed"));
const urlsTxt = readFileSync(join(HERE, "urls.txt"), "utf8");
const urlCount = urlsTxt.split("\n").filter((l) => l.startsWith("https://")).length;
const deadCount = +(urlsTxt.match(/Dropped (\d+) sitemap URLs/)?.[1] ?? 0);
const discoveredCount = +(urlsTxt.match(/(\d+) live URLs were discovered/)?.[1] ?? 0);
const thin = notes.filter((n) => n.chars < 600 || n.linkRatio > 0.5).sort((a, b) => a.chars - b.chars);
const noDate = docs.filter((d) => !d.lastModified).map((d) => d.id);

// Coverage per selection group ("## name (n): reason" blocks of urls.txt; docs matched by URL).
const groups: { name: string; urls: string[] }[] = [];
for (const l of urlsTxt.split("\n")) {
  const g = l.match(/^## ([\w-]+) \(/);
  if (g) groups.push({ name: g[1], urls: [] });
  else if (l.startsWith("https://") && groups.length) groups[groups.length - 1].urls.push(l.trim().toLowerCase());
}
const docChars = (d: any) => d.sections.reduce((b: number, s: any) => b + s.sentences.reduce((e: number, x: any) => e + x.text.length, 0), 0);
const groupRows = groups.filter((g) => g.name !== "dead").map((g) => {
  const ds = docs.filter((d) => g.urls.includes(d.url.toLowerCase()));
  return `| ${g.name} | ${g.urls.length} | ${ds.length} | ${ds.reduce((a, d) => a + docChars(d), 0).toLocaleString("en-US")} |`;
}).join("\n");
const noHdr = docs.flatMap((d) => d.sections.flatMap((s: any) =>
  s.sentences.filter((x: any) => x.kind === "table-row" && !/^[^|]{1,100}: /.test(x.text)).map(() => d.id as string)));

const sample = (id: string) => {
  const d = docs.find((x) => x.id === id) ?? docs[0];
  return JSON.stringify({ ...d, sections: d.sections.slice(0, 3) }, null, 2);
};
const pick1 = docs.find((d) => d.id === "web:costs-compare") ? "web:costs-compare" : docs[0]?.id;
const pick2 = docs.find((d) => d.id === "web:plans-enroll-openseason") ? "web:plans-enroll-openseason" : docs[1]?.id;

const md = `# pages.jsonl report (tricare.mil web pages)

Generated by \`tools/scrape-web/validate.ts\` on ${new Date().toISOString().slice(0, 10)}.

## Stats

| Metric | Value |
|---|---|
| URLs selected (tools/scrape-web/urls.txt) | ${urlCount} |
| Docs written | ${stats.docs} |
| Sections | ${stats.sections} |
| Sentences (all kinds) | ${stats.sentences} |
| Table rows (\`kind:"table-row"\`) | ${stats.tableRows} |
| List items (\`kind:"li"\`) | ${stats.listItems} |
| Total characters | ${stats.chars.toLocaleString("en-US")} |
| Estimated tokens (chars / 4) | ~${stats.estTokens.toLocaleString("en-US")} |
| Validation | ${errors.length ? `**FAILED** (${errors.length} problems)` : `passed (non-empty texts, unique ids matching the schema pattern, no doc with 0 sections; ${verbatimChecked} text/li sentences found verbatim in the cached source HTML)`} |

### Coverage by selection group

| Group (urls.txt) | URLs | Docs | Characters |
|---|---|---|---|
${groupRows}

**Re-run:** \`source /d/w/tricare-assistant/env.sh && cd /d/w/tricare-assistant && npx tsx tools/scrape-web/select-urls.ts && npx tsx tools/scrape-web/scrape.ts && npx tsx tools/scrape-web/validate.ts\`

Raw HTML is cached in \`$TRI_RAW/web\`, so a re-run makes no requests for pages already cached. On a cold cache, the first \`select-urls\` run cannot yet know which sitemap URLs are dead and lists them too, about 270 URLs. The scraper logs those and skips them. The next \`select-urls\` run drops them and converges on the list above.

## Main-content selector

\`div#content\` first, falling back to \`[role=main]\`.

- Most tricare.mil pages (Sitecore "T17" template) put the article in \`<div id="content" role="main" class="col col-1">\`. It holds the h1, body, accordions, tables and the "Last Updated" stamp. The page header, mega-menu, USWDS gov banner, breadcrumb, left subpage nav (\`#leftNav\`), right sidebar (\`[role=complementary]\`: quick links, "Your Contacts", "Related Topics") and footer are all siblings outside it.
- An empty skip-link anchor \`<a id="content">\` also exists on every page, so a bare \`#content\` can match the wrong element. The selector is scoped to \`div\`.
- Landing and hub pages (for example /CoveredServices and /Plans/DentalPlans) and "Is It Covered?" pages use a different layout: \`<div role="main" class="col col-content">\`. The fallback covers those.
- Inside the container we remove the following: scripts, SVG icons, images, forms, the \`.update\` stamp (parsed into \`lastModified\`), tab-strip buttons (\`[role=tablist]\`, \`.tabNav\`), \`nav\`, breadcrumb, share/print widgets, the feedback survey, \`[aria-hidden=true]\` and screen-reader-only text. Tooltip \`<button class="toolTip">\` elements are unwrapped, so their visible term stays and the hidden definition in \`title\` is dropped.
- **Accordions:** Sitecore \`.expandContentGroup\` accordions keep their body in \`.expandContent\` (hidden with \`inert\`/\`visiblyHidden\`) right after an \`<h2><button class="expandContentTrigger">\`. The trigger is unwrapped, so the accordion title becomes the section heading and the hidden body is included.
- **Tabs** (cost pages): every \`[role=tabpanel]\` is included, hidden ones too. The tab label (for example "TRICARE Prime & TRICARE Select, Retirees, their family members & all others, Group A") is added as an extra \`headingPath\` level, because the h2/h3 inside the panels are identical across tabs.
- **Notification callouts** inside the article become their own section, headed by their \`.intro\` title. A whole section (same heading and identical sentences) that appears on 5 or more pages is shared boilerplate (for example "Were You Involuntarily Disenrolled?"). It is kept only on the first page that has it. Log: ${(boiler ?? "").replace(/^removed /, "")}
- **Tables:** rowspan and colspan are expanded. The first all-\`th\` row supplies the headers. Tables made only of links (navigation grids such as "Learn more about other TRICARE Qualifying Life Events") are dropped.
- \`lastModified\`: tricare.mil sends no \`Last-Modified\` header, so the page's own "Last Updated M/D/YYYY" stamp is used, as \`YYYY-MM-DD\`.${noDate.length ? ` Missing on ${noDate.length} docs: ${noDate.slice(0, 10).join(", ")}${noDate.length > 10 ? ", ..." : ""}.` : ""}

## Known gaps

- **Stale sitemap:** ${deadCount} sitemap URLs in the selected areas return HTTP 404. They are listed as comments at the end of \`urls.txt\` and not scraped. They include most \`/CoveredServices/Pharmacy/*\` and \`/PatientResources/Claims/MedicalClaims/*\` sub-pages, whose content now lives in tabbed hub pages. ${discoveredCount} live replacement URLs were found by following links on hub pages, for example /Costs/PharmacyCosts and /CoveredServices/Pharmacy/FillPrescriptions/Retail.
- **Skipped while scraping (${skipped.length}):** duplicates, redirect duplicates, or a "page not found" template served with HTTP 200. Many /Costs/HealthPlanCosts/* URLs render the same tabbed cost page, so it is kept once as /Costs/Compare, the shortest path.
${skipped.map((s) => `  - ${s.replace(/^SKIP /, "")}`).join("\n") || "  - none"}
- **Redirects (${redirects.length}):** these are stored under the final URL.
${redirects.map((s) => `  - ${s.replace(/^REDIRECT /, "")}`).join("\n") || "  - none"}
- **Thin pages or link hubs (${thin.length}):** these have under 600 characters of kept text, or over 50% of their text is link text. They mostly point to other pages, so expect little answer content from them.
${thin.map((n) => `  - ${n.id}: ${n.chars} chars, ${n.sentences} sentences, link ratio ${n.linkRatio}`).join("\n") || "  - none"}
- Cost tables on tricare.mil are generated per plan and year. Values are 2026/2027 figures as fetched. Re-run the scraper after the yearly cost update.
- Content only reachable through interactive tools (Plan Finder, formulary search, Express Scripts) and PDFs under /~/media (disallowed by robots.txt) is out of scope here. PDFs are handled by \`tools/ingest-pdf\`.
- **Header-less tables:** ${noHdr.length} table rows come from tables with neither a header row nor a row-header column, so they are emitted as \`val | val\` instead of \`Header: val\`. They come from: ${[...new Set(noHdr)].join(", ") || "none"}. Row-header tables (\`<th scope="row">\`) are emitted as \`Label: value\`, and a bold first row counts as a header row.
- Table cells with several values separated by \`<br>\` are joined with spaces, for example "Network: $30 Non-network: 20%".

## Sample docs (first 3 sections)

### ${pick1}

\`\`\`json
${sample(pick1)}
\`\`\`

### ${pick2}

\`\`\`json
${sample(pick2)}
\`\`\`
`;
writeFileSync(join(OUT_DIR, "pages.report.md"), md);
console.log("wrote data/normalized/pages.report.md");
if (errors.length) process.exit(1);
