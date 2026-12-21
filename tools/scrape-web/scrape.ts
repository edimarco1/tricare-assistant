// Scrape the URLs in tools/scrape-web/urls.txt into data/normalized/pages.jsonl (schema: docs/SCHEMA.md).
// Usage (from repo root, after `source env.sh`): npx tsx tools/scrape-web/scrape.ts
// Pages come from the raw cache ($TRI_RAW/web) when present; otherwise they are fetched politely (see fetch.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as cheerio from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { getPage, isAllowed, pathSlug } from "./fetch.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const OUT_DIR = join(ROOT, "data", "normalized");

// ---------- schema ----------
export interface Sentence { id: string; text: string; kind?: "text" | "li" | "table-row" }
export interface Section { id: string; headingPath: string[]; page?: number; sentences: Sentence[] }
export interface NormalizedDoc {
  id: string; kind: "page" | "pdf"; url: string; title: string;
  fetchedAt: string; lastModified?: string; pubDate?: string; sections: Section[];
}

// ---------- text helpers ----------
const ws = (s: string) => s.replace(/[\s\u00a0\u200b\u2028\u2029]+/g, " ").trim();

const ABBR = new Set([
  "e.g", "i.e", "etc", "vs", "dr", "mr", "mrs", "ms", "st", "jr", "sr", "inc", "co", "corp", "ltd", "dept", "gov",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "approx", "a.m", "p.m", "ext", "u.s", "u.s.a",
]);

/** Split prose at . ! ? followed by space + capital/digit, not after abbreviations like e.g., U.S., Dr. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  const re = /([.!?])(["'\u201d\u2019)\]]*)\s+(?=["'\u201c\u2018(\[]?[A-Z0-9])/g;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[1].length + m[2].length;
    if (m[1] === ".") {
      const word = (text.slice(start, m.index).match(/(\S+)$/)?.[1] ?? "").replace(/^[("'\u201c\u2018\[]+/, "").toLowerCase();
      // single-letter initials ("J. Smith") but not "Medicare Part A." / "Group B."
      const prev = (text.slice(start, m.index).match(/(\S+)\s+\S+$/)?.[1] ?? "").toLowerCase();
      const initial = /^[a-z]$/.test(word) && !/^(part|group|plan|form|appendix|schedule|tier|type|option)$/.test(prev);
      if (ABBR.has(word) || /^([a-z]\.)+[a-z]$/.test(word) || initial) continue;
      // "No. 5" (number abbreviation) only before a digit; "No. You don't..." splits
      if (word === "no" && /^\s*\d/.test(text.slice(end))) continue;
    }
    const s = text.slice(start, end).trim();
    if (s) out.push(s);
    start = m.index + m[0].length;
  }
  const rest = text.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

// ---------- extraction ----------
type Block =
  | { t: "heading"; level: number; text: string }
  | { t: "scopeStart"; level: number; text: string } // pseudo-heading for a tab panel / callout box
  | { t: "scopeEnd" }
  | { t: "text"; text: string }
  | { t: "li"; text: string }
  | { t: "row"; text: string };

const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "aside", "blockquote", "dl", "dt", "dd", "figure", "figcaption", "details", "summary",
  "header", "footer", "address", "center", "hr", "pre", "form", "fieldset", "main", "nav", "h5", "h6", "tbody", "thead", "tfoot",
]);

/** Inline text of an element: <br> and block boundaries become spaces; nested lists/tables optionally skipped. */
function inlineText($: cheerio.CheerioAPI, el: AnyNode, skipNested = false): string {
  const parts: string[] = [];
  const rec = (n: AnyNode) => {
    if (n.type === "text") { parts.push((n as any).data); return; }
    if (n.type !== "tag" && n.type !== "script" && n.type !== "style") return;
    const e = n as Element;
    const tag = e.tagName?.toLowerCase();
    if (tag === "br") { parts.push(" "); return; }
    if (skipNested && (tag === "ul" || tag === "ol" || tag === "table")) return;
    const block = BLOCK_TAGS.has(tag) || tag === "li" || tag === "tr" || tag === "td" || tag === "th" || /^h[1-6]$/.test(tag);
    if (block) parts.push(" ");
    for (const c of e.children ?? []) rec(c);
    if (block) parts.push(" ");
  };
  for (const c of (el as Element).children ?? []) rec(c);
  return ws(parts.join("")); // cheerio already decodes entities in text nodes
}

interface GridRow { cells: string[]; isHeader: boolean; linkOnly: boolean; firstTh: boolean; allBold: boolean }

/** Expand a table into rows of cell texts, honoring rowspan/colspan. */
function tableGrid($: cheerio.CheerioAPI, table: Element): GridRow[] {
  const rows: GridRow[] = [];
  const pending: Map<number, { text: string; left: number }> = new Map();
  // only rows belonging to this table (not nested tables)
  const trs = $(table).find("tr").filter((_, tr) => $(tr).closest("table")[0] === table);
  trs.each((_, tr) => {
    const cells: string[] = [];
    let col = 0;
    let allTh = true, any = false, linkOnly = true, firstTh = false, allBold = true;
    const take = () => {
      while (pending.has(col)) {
        const p = pending.get(col)!;
        cells[col] = p.text;
        if (--p.left <= 0) pending.delete(col);
        col++;
      }
    };
    $(tr).children("td,th").each((_, cell) => {
      take();
      const text = inlineText($, cell);
      const linkText = ws($(cell).find("a").text());
      if (text && ws(text) !== linkText) linkOnly = false;
      if (cell.tagName.toLowerCase() !== "th") allTh = false;
      else if (!any) firstTh = true;
      if (text && ws($(cell).find("strong,b").text()) !== text) allBold = false;
      any = true;
      const cs = Math.max(1, parseInt($(cell).attr("colspan") ?? "1", 10) || 1);
      const rs = Math.max(1, parseInt($(cell).attr("rowspan") ?? "1", 10) || 1);
      for (let k = 0; k < cs; k++) {
        cells[col] = k === 0 ? text : "";
        if (rs > 1) pending.set(col, { text: k === 0 ? text : "", left: rs - 1 });
        col++;
      }
    });
    take();
    if (any) rows.push({ cells: cells.map((c) => c ?? ""), isHeader: allTh || $(tr).parent().is("thead"), linkOnly, firstTh, allBold });
  });
  return rows;
}

interface ExtractResult { blocks: Block[]; linkChars: number; textChars: number }

function extract($: cheerio.CheerioAPI, root: Element): ExtractResult {
  const blocks: Block[] = [];
  let buf = "";
  const flush = () => {
    const t = ws(buf);
    buf = "";
    if (t) blocks.push({ t: "text", text: t });
  };
  let depthLevel = 1; // level of the most recent heading (for scoped pseudo-headings)

  // Scoped pseudo-heading: nested under the current heading (tabs) or directly under the title (callouts);
  // when the element ends, the heading context from before it is restored.
  const scoped = (label: string, el: Element, topLevel = false) => {
    flush();
    const level = topLevel ? 1.5 : depthLevel + 0.5;
    blocks.push({ t: "scopeStart", level, text: label });
    const saved = depthLevel;
    depthLevel = level;
    for (const c of el.children ?? []) walk(c);
    flush();
    blocks.push({ t: "scopeEnd" });
    depthLevel = saved;
  };

  const walk = (n: AnyNode): void => {
    if (n.type === "text") { buf += (n as any).data; return; }
    if (n.type !== "tag") return;
    const e = n as Element;
    const tag = e.tagName.toLowerCase();
    const $e = $(e);
    if (tag === "br") { buf += " "; return; }
    const hm = tag.match(/^h([1-4])$/);
    if (hm) {
      flush();
      const text = ws($e.text());
      if (text) { blocks.push({ t: "heading", level: +hm[1], text }); depthLevel = +hm[1]; }
      return;
    }
    if (tag === "ul" || tag === "ol") {
      flush();
      $e.children("li").each((_, li) => {
        // Malformed markup (e.g. an unclosed <li> swallowing an <h2> and paragraphs): treat as normal flow.
        if ($(li).find("h1,h2,h3,h4").length) { for (const c of li.children ?? []) walk(c); flush(); return; }
        const t = inlineText($, li, true);
        if (t) blocks.push({ t: "li", text: t });
        // nested lists / tables inside the item
        $(li).find("ul,ol,table").filter((_, x) => $(x).parentsUntil(li).filter("ul,ol,table").length === 0)
          .each((_, x) => walk(x));
      });
      return;
    }
    if (tag === "table") {
      flush();
      const grid = tableGrid($, e);
      if (!grid.length || grid.every((r) => r.linkOnly)) return; // link-grid navigation tables
      let headers: string[] | null = null;
      // Header row: first all-<th>/<thead> row, or a first row whose every cell is bold (<td><strong>..)
      // when the table has more rows and no row-header column.
      if (grid.length > 1 && !grid[0].isHeader && grid[0].allBold && grid[0].cells.length > 1 && !grid[1].firstTh) grid[0].isHeader = true;
      for (const r of grid) {
        if (r.isHeader && !headers) { headers = r.cells; continue; }
        if (r.cells.every((c) => !c)) continue;
        let text: string;
        if (!headers && r.firstTh && r.cells.length > 1 && r.cells[0]) {
          // Row-header table (<th scope="row">label</th><td>value</td>): "Label: value | value"
          text = `${r.cells[0]}: ${r.cells.slice(1).filter(Boolean).join(" | ")}`;
        } else if (r.isHeader || !headers) {
          text = r.cells.filter(Boolean).join(" | ");
        } else {
          text = r.cells
            .map((c, i) => (c ? (headers![i] ? `${headers![i]}: ${c}` : c) : ""))
            .filter(Boolean).join(" | ");
        }
        if (text) blocks.push({ t: "row", text });
      }
      return;
    }
    // Tabbed content: each panel (hidden ones too) becomes a scoped heading named after its tab.
    if ($e.attr("role") === "tabpanel") {
      const label = $e.attr("data-tab-label"); // set in pageToDoc before the tab strip is removed
      if (label) return scoped(label, e);
    }
    // Notification callouts: the .intro line is the callout's title.
    if ($e.hasClass("notificationPanel")) {
      const intro = ws($e.find(".intro").first().text());
      $e.find(".intro").first().remove();
      if (intro) return scoped(intro, e, true);
    }
    const block = BLOCK_TAGS.has(tag) || tag === "li";
    if (block) flush();
    for (const c of e.children ?? []) walk(c);
    if (block) flush();
  };

  const linkChars = ws($(root).find("a").text()).length;
  for (const c of root.children ?? []) walk(c);
  flush();
  return { blocks, linkChars, textChars: ws($(root).text()).length };
}

function toSections(docId: string, title: string, blocks: Block[]): Section[] {
  const stack: { level: number; text: string }[] = [];
  const snapshots: { level: number; text: string }[][] = [];
  const raw: { headingPath: string[]; sentences: Omit<Sentence, "id">[] }[] = [];
  let cur: (typeof raw)[number] | null = null;
  const open = () => {
    const path = stack.map((s) => s.text);
    if (!path.length || path[0] !== title) path.unshift(title);
    // collapse consecutive duplicates (e.g. h1 == title)
    const hp = path.filter((p, i) => i === 0 || !path[i - 1].startsWith(p)); // drop dup / prefix-of-parent headings
    cur = { headingPath: hp, sentences: [] };
    raw.push(cur);
  };
  for (const b of blocks) {
    if (b.t === "heading") {
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
      stack.push({ level: b.level, text: b.text });
      open();
    } else if (b.t === "scopeStart") {
      snapshots.push(stack.map((x) => ({ ...x })));
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
      stack.push({ level: b.level, text: b.text });
      open();
    } else if (b.t === "scopeEnd") {
      stack.splice(0, stack.length, ...(snapshots.pop() ?? []));
      open();
    } else {
      if (!cur) open();
      if (b.t === "text") for (const s of splitSentences(b.text)) cur!.sentences.push({ text: s, kind: "text" });
      else if (b.t === "li") cur!.sentences.push({ text: b.text, kind: "li" });
      else cur!.sentences.push({ text: b.text, kind: "table-row" });
    }
  }
  return raw
    .filter((s) => s.sentences.reduce((n, x) => n + x.text.length, 0) >= 40)
    .map((s, n) => {
      const id = `${docId}#s${n}`;
      return { id, headingPath: s.headingPath, sentences: s.sentences.map((x, m) => ({ id: `${id}.${m}`, text: x.text, kind: x.kind })) };
    });
}

function parseLastUpdated(s: string): string | undefined {
  const m = s.match(/Last\s+Updated:?\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i);
  if (!m) return undefined;
  return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

export interface PageNote { id: string; url: string; sentences: number; chars: number; linkRatio: number; note?: string }

export function pageToDoc(html: string, url: string, fetchedAt: string, httpLastModified?: string):
  { doc?: NormalizedDoc; skip?: string; linkRatio?: number } {
  const $ = cheerio.load(html);
  if ($(".page404, .NotFound-404").length) return { skip: "soft 404 page" };

  // Main content: Sitecore T17 template uses <div id="content" role="main" class="col col-1">; landing/hub
  // pages use <div role="main" class="col col-content">. Note an empty <a id="content"> skip-link anchor also exists.
  let root = $("div#content").first();
  if (!root.length) root = $("[role=main]").first();
  if (!root.length) return { skip: "no main-content container" };

  // lastModified: HTTP header if present, else the "Last Updated M/D/YYYY" stamp in the content footer.
  const stamp = parseLastUpdated(ws(root.find(".update").text()));
  const lastModified = httpLastModified ? new Date(httpLastModified).toISOString().slice(0, 10) : stamp;

  // Tab panels: remember each panel's tab label (button spans, e.g. plan + "Group A") before the tab strip goes.
  root.find("[role=tabpanel]").each((_, p) => {
    const tabId = $(p).attr("aria-labelledby");
    const btn = tabId ? root.find(`[id="${tabId}"]`) : $();
    const label = btn.find("span").map((_, x) => ws($(x).text())).get().filter(Boolean).join(", ") || ws(btn.text());
    if (label) $(p).attr("data-tab-label", label);
  });

  // Strip chrome / widgets inside the container.
  root.find([
    "script", "style", "noscript", "template", "svg", "img", "iframe", "object", "video", "audio", "form", "input", "select",
    ".update", "[role=tablist]", ".tabNav", ".breadcrumb", "nav", ".usa-banner", ".pageUtilities", ".share", ".print",
    ".socialmedia", "#FeedbackSurveyWrapper", "[role=complementary]", ".recommendedFeed", ".exitModal",
    ".visiblyHidden:not(.expandContent)", "[aria-hidden=true]",
  ].join(",")).remove();
  root.find("button").each((_, b) => {
    const $b = $(b);
    // tooltip terms and accordion triggers carry visible words: keep their text, drop the button wrapper
    $b.replaceWith($b.contents().filter((_, c) => c.type === "text" || (c as Element).tagName !== "span" || !!ws($(c).text())));
  });

  const titleTag = ws($("title").first().text()).replace(/\s*\|\s*TRICARE\s*$/i, "");
  const h1 = ws(root.find("h1").first().text());
  const title = h1 || titleTag || url;

  const id = `web:${pathSlug(new URL(url).pathname)}`;
  const { blocks, linkChars, textChars } = extract($, root[0] as Element);
  const sections = toSections(id, title, blocks);
  const linkRatio = textChars ? linkChars / textChars : 0;
  const doc: NormalizedDoc = { id, kind: "page", url, title, fetchedAt, ...(lastModified ? { lastModified } : {}), sections };
  return { doc, linkRatio };
}

// ---------- main ----------
{
  mkdirSync(OUT_DIR, { recursive: true });
  const urls = readFileSync(join(HERE, "urls.txt"), "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l));
  const log: string[] = [];
  const say = (s: string) => { log.push(s); console.log(s); };
  const docs: NormalizedDoc[] = [];
  const notes: PageNote[] = [];
  const seenIds = new Set<string>();
  const seenHash = new Map<string, string>();
  let fetched = 0, cached = 0;

  for (const url of urls) {
    let page;
    try { page = await getPage(url); } catch (e: any) { say(`SKIP ${url}: ${e.message ?? e}`); continue; }
    page.fromCache ? cached++ : fetched++;
    // Redirects: use the final URL (normalized to www) as canonical; skip if it leaves the site, is disallowed or is a dup.
    const fu = new URL(page.finalUrl || url);
    if (!/^(www\.)?tricare\.mil$/i.test(fu.hostname)) { say(`SKIP ${url}: redirected off-site to ${fu.href}`); continue; }
    const canonical = `https://www.tricare.mil${fu.pathname.replace(/\/+$/, "") || "/"}`;
    if (canonical.toLowerCase() !== url.toLowerCase()) {
      if (!(await isAllowed(canonical))) { say(`SKIP ${url}: redirect target disallowed`); continue; }
      say(`REDIRECT ${url} -> ${canonical}`);
    }
    const { doc, skip, linkRatio } = pageToDoc(page.html, canonical, page.fetchedAt, page.lastModified);
    if (!doc) { say(`SKIP ${url}: ${skip}`); continue; }
    if (seenIds.has(doc.id)) { say(`SKIP ${url}: duplicate id ${doc.id} (redirect target already scraped)`); continue; }
    if (!doc.sections.length) { say(`SKIP ${url}: no sections with >= 40 chars of text`); continue; }
    // Several URLs serve identical content (e.g. every /Costs/HealthPlanCosts/* child renders the same tabbed
    // cost page). Keep the one with the shortest path as canonical.
    const hash = doc.sections.flatMap((s) => s.sentences.map((x) => x.text)).join("\n");
    const prev = seenHash.get(hash);
    if (prev) {
      const i = docs.findIndex((d) => d.id === prev);
      if (new URL(doc.url).pathname.length < new URL(docs[i].url).pathname.length) {
        say(`SKIP ${docs[i].url}: identical content to ${doc.id}`);
        notes.splice(notes.findIndex((n) => n.id === prev), 1);
        seenIds.delete(prev);
        docs.splice(i, 1);
      } else { say(`SKIP ${url}: identical content to ${prev}`); continue; }
    }
    seenIds.add(doc.id); seenHash.set(hash, doc.id);
    docs.push(doc);
    notes.push({ id: doc.id, url: doc.url, sentences: 0, chars: 0, linkRatio: +(linkRatio ?? 0).toFixed(2) });
  }

  // Cross-page boilerplate: a whole section (heading leaf + identical sentences) repeated on >= 5 pages is a
  // shared callout (e.g. "Were You Involuntarily Disenrolled?"). Keep it only on the first page that has it.
  // Matching whole sections (not single sentences) avoids fragmenting legitimately similar plan pages.
  const df = new Map<string, number>();
  const key = (s: Section) => s.headingPath[s.headingPath.length - 1] + "\u0000" + s.sentences.map((x) => x.text).join("\u0000");
  for (const d of docs) for (const k of new Set(d.sections.map(key))) df.set(k, (df.get(k) ?? 0) + 1);
  const kept = new Map<string, string>(); // section key -> doc id that keeps it
  const removedHeads = new Map<string, number>();
  for (const d of docs) {
    const raw = d.sections.filter((s) => {
      const k = key(s);
      if ((df.get(k) ?? 0) < 5) return true;
      if (!kept.has(k)) kept.set(k, d.id);
      if (kept.get(k) === d.id) return true;
      const h = s.headingPath[s.headingPath.length - 1];
      removedHeads.set(h, (removedHeads.get(h) ?? 0) + 1);
      return false;
    });
    d.sections = raw.map((s, n) => {
      const sid = `${d.id}#s${n}`;
      return { id: sid, headingPath: s.headingPath, sentences: s.sentences.map((x, m) => ({ id: `${sid}.${m}`, text: x.text, kind: x.kind })) };
    });
  }
  say(`removed repeated boilerplate sections (identical on >= 5 pages, kept on first): ${[...removedHeads].map(([h, n]) => `"${h}" x${n}`).join(", ") || "none"}`);

  const final = docs.filter((d) => {
    if (d.sections.length) return true;
    say(`SKIP ${d.url}: empty after boilerplate removal`); return false;
  });
  for (const n of notes) {
    const d = final.find((x) => x.id === n.id);
    if (!d) continue;
    n.sentences = d.sections.reduce((a, s) => a + s.sentences.length, 0);
    n.chars = d.sections.reduce((a, s) => a + s.sentences.reduce((b, x) => b + x.text.length, 0), 0);
  }
  writeFileSync(join(OUT_DIR, "pages.jsonl"), final.map((d) => JSON.stringify(d)).join("\n") + "\n");
  writeFileSync(join(HERE, "scrape-notes.json"), JSON.stringify(notes.filter((n) => final.some((d) => d.id === n.id)), null, 1));
  say(`urls ${urls.length}, fetched ${fetched}, from cache ${cached}, docs written ${final.length} -> data/normalized/pages.jsonl`);
  writeFileSync(join(HERE, "scrape.log"), log.join("\n") + "\n");
}
