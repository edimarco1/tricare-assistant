#!/usr/bin/env python3
"""Generic PDF -> NormalizedDoc ingester (see docs/SCHEMA.md).

Usage:  python tools/ingest-pdf/ingest.py data/source-pdfs data/normalized/pdfs.jsonl [--no-urls] [--debug]

Pipeline per PDF (nothing is tuned to a specific file):
  1. spans via page.get_text("dict")  -> horizontal lines with size / bold / bullet info
  2. tables via page.find_tables()    -> filtered (layout boxes rejected), cell text rebuilt
                                         from the same spans, regions masked out of prose
  3. running headers/footers          -> lines repeating at the same position on >50% of
                                         pages (also per odd/even parity), page numbers, TOC leaders
  4. reading order                    -> recursive column/band cut (gutter detection)
  5. headings                         -> body size = most common size by char count;
                                         larger or fully-bold short lines; level = size rank
  6. paragraphs / list items          -> line merging, de-hyphenation, sentence split
"""
import collections
import datetime as dt
import json
import os
import re
import sys
import time
import unicodedata
import urllib.request

import fitz  # PyMuPDF

HERE = os.path.dirname(os.path.abspath(__file__))
URL_CACHE = os.path.join(HERE, "url_cache.json")
USER_AGENT = "tricare-assistant-prototype/0.1"
URL_BASE = "https://www.tricare.mil/-/media/Files/TRICARE/Publications/{cat}/{name}"
URL_CATEGORIES = ["FactSheets", "Handbooks", "Misc", "BriefingsPresentations"]
FALLBACK_URL = "https://www.tricare.mil/Publications"

BULLETS = "•●▪■–◦‣⁃·-*"
BULLET_RE = re.compile(r"^\s*([•●▪■◦‣⁃·]|\d{1,2}[.)](?=\s))\s*")
BOLD_FONT_RE = re.compile(r"(bold|black|heavy|demi|semibold|-dem\b|dem$|dmc$|mdc$|-med$|med$)", re.I)
URLISH_RE = re.compile(r"\b[\w-]+\.(mil|com|gov|org|net)\b|www\.|https?://", re.I)
TOC_RE = re.compile(r"\.{4,}\s*\d*\s*$|(\.\s){4,}")
HYPHENS = "-‐‑­"

ABBREV = {
    "e.g", "i.e", "u.s", "dr", "mr", "mrs", "ms", "jr", "sr", "st", "no", "vs", "etc", "inc",
    "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
    "a.m", "p.m", "approx", "dept", "fig", "ft", "gen", "gov", "lt", "col", "sgt", "capt",
    "u.s.c", "c.f.r", "d.c", "p.o", "ph.d", "m.d",
}
MONTHS = ("January|February|March|April|May|June|July|August|September|October|November|December|"
          "Jan\\.?|Feb\\.?|Mar\\.?|Apr\\.?|Jun\\.?|Jul\\.?|Aug\\.?|Sept?\\.?|Oct\\.?|Nov\\.?|Dec\\.?")
DATE_RE = re.compile(r"\b(" + MONTHS + r")\s+(\d{4})\b")
UPDATED_RE = re.compile(r"\b(?:Updated|Revised|Published)\s*:?\s*((?:" + MONTHS + r")\s+(?:\d{1,2},\s*)?\d{4}|\d{1,2}/\d{1,2}/\d{2,4}|\d{4})", re.I)


# ----------------------------------------------------------------------------- helpers
def ws(s):
    return re.sub(r"\s+", " ", s).strip()


def slugify(name):
    base = os.path.splitext(os.path.basename(name))[0]
    s = re.sub(r"[^a-z0-9]+", "-", base.lower()).strip("-")
    return s


def is_bold_span(span):
    return bool(span["flags"] & 16) or bool(BOLD_FONT_RE.search(span["font"]))


def center(b):
    return ((b[0] + b[2]) / 2, (b[1] + b[3]) / 2)


def inside(pt, rect, pad=1.0):
    return rect[0] - pad <= pt[0] <= rect[2] + pad and rect[1] - pad <= pt[1] <= rect[3] + pad


class Line:
    __slots__ = ("page", "bbox", "text", "size", "bold", "bullet", "spans", "font")

    def __init__(self, page, bbox, text, size, bold, bullet, spans, font):
        self.page, self.bbox, self.text, self.size = page, list(bbox), text, size
        self.bold, self.bullet, self.spans, self.font = bold, bullet, spans, font

    def __repr__(self):
        return "L(p%d %s %.1f%s %r)" % (self.page, [round(x) for x in self.bbox], self.size,
                                         "B" if self.bold else "", self.text[:50])


# ----------------------------------------------------------------------------- extraction
def page_spans(page):
    """All non-empty horizontal spans on the page (dicts with bbox/text/size/bold)."""
    out = []
    d = page.get_text("dict", flags=fitz.TEXTFLAGS_DICT & ~fitz.TEXT_PRESERVE_IMAGES)
    for bi, b in enumerate(d["blocks"]):
        if b.get("type") != 0:
            continue
        for li, l in enumerate(b["lines"]):
            dx, dy = l["dir"]
            if abs(dy) > 0.01 or dx <= 0:  # rotated / vertical text (side tabs, watermarks)
                continue
            for s in l["spans"]:
                if not s["text"].strip():
                    continue
                out.append({"bbox": list(s["bbox"]), "text": s["text"], "size": s["size"],
                            "bold": is_bold_span(s), "font": s["font"], "flags": s["flags"],
                            "key": (bi, li)})
    # hyphen glyphs drawn as separate overlays inside another word's box (InDesign hyphenation
    # of table headers) carry no position we can trust -> drop them, like get_text() does
    def overlay(h):
        if len(h["text"].strip()) != 1 or h["text"].strip() not in HYPHENS:
            return False
        hb = h["bbox"]
        return any(o is not h and o["bbox"][0] < hb[0] and o["bbox"][2] > hb[2] and
                   abs(o["bbox"][3] - hb[3]) < 2.5 for o in out)
    return [s for s in out if not overlay(s)]


def spans_to_lines(pno, spans):
    """Group spans into visual lines (same PDF line, or same baseline and touching)."""
    groups = collections.OrderedDict()
    for s in spans:
        groups.setdefault(s["key"], []).append(s)
    raw = []
    for key, ss in groups.items():
        ss.sort(key=lambda s: s["bbox"][0])
        raw.append(ss)
    # attach bullet glyphs stored as their own PDF line to the text line just right of them
    def is_bullet_group(ss):
        return len(ss) == 1 and ss[0]["text"].strip() in BULLETS and ss[0]["text"].strip()
    texts = [ss for ss in raw if not is_bullet_group(ss)]
    for ss in [g for g in raw if is_bullet_group(g)]:
        b = ss[0]["bbox"]; cy = (b[1] + b[3]) / 2
        best = None
        for t in texts:
            tb = t[0]["bbox"]
            if abs((tb[1] + tb[3]) / 2 - cy) < 4 and 0 <= tb[0] - b[2] < 30:
                if best is None or tb[0] < best[0]["bbox"][0]:
                    best = t
        if best is not None:
            best.insert(0, ss[0])
            raw = [g for g in raw if g is not ss]
    # merge separate PDF lines that sit on the same baseline and nearly touch (e.g. a bullet
    # glyph emitted as its own line)
    raw.sort(key=lambda ss: (round(ss[0]["bbox"][3]), ss[0]["bbox"][0]))
    merged = []
    for ss in raw:
        if merged:
            prev = merged[-1]
            pb = [min(s["bbox"][0] for s in prev), 0, max(s["bbox"][2] for s in prev), prev[-1]["bbox"][3]]
            pb[1] = prev[-1]["bbox"][1]
            b = [ss[0]["bbox"][0], ss[0]["bbox"][1], max(s["bbox"][2] for s in ss), ss[0]["bbox"][3]]
            same_base = abs(pb[3] - b[3]) < 2.5 or (abs(center(pb)[1] - center(b)[1]) < 3)
            gap = b[0] - pb[2]
            if same_base and b[0] >= pb[0] - 1 and b[0] < pb[2] - 0.5:
                gap = 0  # overlapping fragment (e.g. a hyphen glyph drawn separately)
            prev_is_bullet = len(prev) == 1 and prev[0]["text"].strip() and \
                prev[0]["text"].strip() in BULLETS
            if same_base and (-1 < gap < 4 or (prev_is_bullet and 0 <= gap < 30)):
                prev.extend(ss)
                continue
        merged.append(list(ss))
    lines = []
    for ss in merged:
        ss.sort(key=lambda s: s["bbox"][0])
        text = ""
        glue = False
        prev_s = None
        for s in ss:
            t = s["text"]
            if t.strip() in HYPHENS and len(t.strip()) == 1:
                text = text.rstrip() + t.strip(); glue = True; prev_s = s; continue
            if prev_s is not None and prev_s["key"] != s["key"] and not glue and text and                     not text[-1].isspace() and not t[:1].isspace() and                     s["bbox"][0] - prev_s["bbox"][2] > 0.15 * s["size"]:
                text += " "  # separate text objects on one baseline: keep the visual gap
            text = text + (t.lstrip() if glue else t); glue = False; prev_s = s
        text = text.replace("\t", " ")
        if not text.strip():
            continue
        # geometry from the text spans (an oversized bullet glyph would inflate the line box)
        geo = [s for s in ss if s["text"].strip() not in BULLETS] or ss
        x0 = min(s["bbox"][0] for s in ss); y0 = min(s["bbox"][1] for s in geo)
        x1 = max(s["bbox"][2] for s in ss); y1 = max(s["bbox"][3] for s in geo)
        # dominant size / boldness by char count, ignoring bullet glyphs and superscripts
        size_c = collections.Counter(); bold_chars = 0; total = 0; fonts = collections.Counter()
        for s in ss:
            t = s["text"].strip()
            if not t or t in BULLETS or (s["flags"] & 1):
                continue
            n = len(t)
            size_c[round(s["size"] * 2) / 2] += n
            fonts[s["font"]] += n
            total += n
            if s["bold"]:
                bold_chars += n
        size = size_c.most_common(1)[0][0] if size_c else round(ss[0]["size"] * 2) / 2
        bold = total > 0 and bold_chars >= 0.95 * total
        bullet = False
        m = BULLET_RE.match(text)
        if m and m.group(1) in "•●▪■◦‣⁃·":
            bullet = True
            text = text[m.end():]
        elif m and re.match(r"\s*\d{1,2}[.)]\s+[A-Z]", text):
            bullet = True  # numbered item: keep the number, it is part of the visible text
        text = ws(text)
        if not text:
            continue
        lines.append(Line(pno, (x0, y0, x1, y1), text, size, bold, bullet, ss,
                          fonts.most_common(1)[0][0] if fonts else ""))
    return lines


# ----------------------------------------------------------------------------- tables
def cell_text(spans, rect):
    """Text of the spans whose centre falls inside rect, in reading order, de-hyphenated."""
    inner = [s for s in spans if inside(center(s["bbox"]), rect)]
    if not inner:
        return "", 0.0
    lines = spans_to_lines(-1, inner)
    lines.sort(key=lambda l: (round(l.bbox[1] / 3), l.bbox[0]))
    parts = []
    for l in lines:
        t = ("• " if l.bullet else "") + l.text
        parts.append(t)
    text = join_lines(parts, None)
    nb = sum(len(s["text"].strip()) for s in inner if s["bold"])
    nt = sum(len(s["text"].strip()) for s in inner) or 1
    return text, nb / nt


def extract_tables(page, spans, debug=False):
    """Return list of accepted tables: {bbox, header, rows:[[cells]], spans:[...]}."""
    try:
        found = page.find_tables()
    except Exception:
        return []
    pw, ph = page.rect.width, page.rect.height
    tables = []
    for t in found.tables:
        bbox = list(t.bbox)
        area = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1])
        if area > 0.85 * pw * ph or t.col_count < 2 or t.row_count < 2:
            if debug:
                print("  reject table (layout box) p%d %s" % (page.number + 1, [round(x) for x in bbox]))
            continue
        rows = []
        for r in t.rows:
            cells = []
            for ci, c in enumerate(r.cells):
                if c is None:
                    cells.append(None)  # spanned by the cell to its left
                    continue
                # a merged cell (followed by None cells) extends to the next real cell / table edge
                x1 = c[2]
                if ci + 1 < len(r.cells) and r.cells[ci + 1] is None:
                    nxt = [cc for cc in r.cells[ci + 1:] if cc is not None]
                    x1 = max(x1, nxt[0][0] if nxt else bbox[2])
                txt, boldfrac = cell_text(spans, (c[0], c[1], x1, c[3]))
                cells.append({"text": txt, "bold": boldfrac})
            rows.append(cells)
        texts = [[(c or {}).get("text", "") for c in r] for r in rows]
        multi = sum(1 for r in texts if sum(1 for c in r if c.strip()) >= 2)
        nonempty = [c for r in texts for c in r if c.strip()]
        avg = sum(len(c) for c in nonempty) / max(1, len(nonempty))
        # fragmented words (text clipped mid-word by a bogus grid) => figure, not table
        frag = sum(1 for c in nonempty if re.match(r"^[a-z]{1,3}\b", c)) / max(1, len(nonempty))
        if multi < max(2, 0.6 * len(rows)) or avg > 450 or frag > 0.3:
            if debug:
                print("  reject table p%d %s multi=%d/%d avg=%d frag=%.2f" % (
                    page.number + 1, [round(x) for x in bbox], multi, len(rows), avg, frag))
            continue
        # header row: all non-empty, clearly bolder than the data cells of the body rows
        header = None
        r0 = rows[0]
        if all(c is not None and c["text"] for c in r0):
            body_bold = [c["bold"] for r in rows[1:] for c in r[1:] if c and c["text"]]
            b0 = min(c["bold"] for c in r0)
            # share of body data cells that are (almost) entirely bold
            bb = sum(1 for x in body_bold if x >= 0.95) / len(body_bold) if body_bold else 1.0
            if b0 >= 0.9 and bb < 0.5:
                header = [c["text"] for c in r0]
                rows = rows[1:]
        if header is None and len(rows) < 3:
            if debug:
                print("  reject table p%d %s (2 rows, no header)" % (page.number + 1, [round(x) for x in bbox]))
            continue
        if header is None and getattr(t, "header", None) is not None and t.header.external:
            names = [ws(n or "") for n in t.header.names]
            if all(names):
                header = names
        tables.append({"bbox": bbox, "header": header, "rows": rows, "page": page.number + 1})
    return tables


def table_row_sentences(tbl, context_label):
    """One 'Header: val | Header: val' sentence per row. Merged cells get all spanned headers.
    In-table group rows (only one non-empty cell) become a prefix for the following rows."""
    out = []
    header = tbl["header"]
    group = None
    for r in tbl["rows"]:
        filled = [(i, c) for i, c in enumerate(r) if c is not None and c["text"]]
        if not filled:
            continue
        if len(filled) == 1 and len(r) > 1 and (filled[0][0] == 0):
            span_all = all(c is None for c in r[1:]) or all((c is None or not c["text"]) for c in r[1:])
            if span_all:
                group = filled[0][1]["text"]
                continue
        parts = []
        if context_label:
            parts.append(context_label)
        if group:
            parts.append(group)
        for i, c in enumerate(r):
            if c is None or not c["text"]:
                continue
            j = i + 1
            while j < len(r) and r[j] is None:
                j += 1
            if header:
                hs = [h for h in header[i:j] if h]
                h = ", ".join(dict.fromkeys(hs))
                parts.append("%s: %s" % (h, c["text"]) if h else c["text"])
            else:
                parts.append(c["text"])
        if not header and len(parts) - bool(context_label) - bool(group) == 2:
            # key/value table without header: "Key: value"
            k, v = parts[-2], parts[-1]
            parts = parts[:-2] + ["%s: %s" % (k.rstrip(":"), v)]
        out.append(" | ".join(parts))
    return out


# ----------------------------------------------------------------------------- repeated furniture
def furniture_key(line):
    return re.sub(r"[\s\d]+", "", line.text).lower()


def remove_furniture(pages_lines, page_heights):
    n = len(pages_lines)
    if n < 2:
        return pages_lines, set()
    occ = collections.defaultdict(set)
    for pi, lines in enumerate(pages_lines):
        for l in lines:
            k = furniture_key(l)
            if not k:
                continue
            pos = (round(l.bbox[0] / 6), round(l.bbox[1] / 6))
            occ[(k, pos)].add(pi)
            occ[(k, "any")].add(pi)
    removed = set()
    odd = [i for i in range(n) if i % 2 == 0]; even = [i for i in range(n) if i % 2 == 1]
    bad = set()
    for key, pages in occ.items():
        k, pos = key
        if len(pages) < 2:
            continue
        if pos == "any":
            continue  # same text anywhere is not enough (could be a real repeated phrase)
        frac = len(pages) / n
        po = len([p for p in pages if p % 2 == 0]); pe = len(pages) - po
        if frac > 0.5 or (len(odd) >= 3 and po / len(odd) > 0.5 and po >= 3) or \
                (len(even) >= 3 and pe / len(even) > 0.5 and pe >= 3):
            bad.add(key)
    out = []
    for pi, lines in enumerate(pages_lines):
        h = page_heights[pi]
        keep = []
        for l in lines:
            k = furniture_key(l)
            pos = (round(l.bbox[0] / 6), round(l.bbox[1] / 6))
            in_margin = l.bbox[1] < 0.08 * h or l.bbox[3] > 0.92 * h
            if (k, pos) in bad:
                removed.add(l.text); continue
            if re.fullmatch(r"(page\s*)?\d{1,4}(\s*(of|/)?\s*\d{1,4})?", l.text, re.I) and in_margin:
                continue  # page number
            if not re.search(r"[A-Za-z0-9$%]", l.text):
                continue  # rules, stray punctuation
            if len(l.text) == 1 and not l.bullet and not re.search(r"\d|\$", l.text):
                continue  # stray single glyphs (letter-spaced decorations not caught above)
            if TOC_RE.search(l.text):
                continue  # table-of-contents leader lines
            keep.append(l)
        out.append(keep)
    return out, removed


# ----------------------------------------------------------------------------- reading order
def _xgaps(items, x0, x1, min_gap):
    """Vertical gutters (x ranges) not covered by any item between x0..x1."""
    ivs = sorted((it.bbox[0], it.bbox[2]) for it in items)
    gaps = []
    cur = x0
    first = True
    for a, b in ivs:
        if a - cur >= min_gap and not first:
            gaps.append((cur, a))
        cur = max(cur, b) if not first else b
        first = False
    return gaps


def order_items(items, depth=0):
    """Recursive band/column cut. items have .bbox. Returns reading-ordered list."""
    if len(items) <= 1 or depth > 12:
        return sorted(items, key=lambda it: (it.bbox[1], it.bbox[0]))
    x0 = min(it.bbox[0] for it in items); x1 = max(it.bbox[2] for it in items)
    width = x1 - x0
    MIN_GUTTER = 9
    gaps = _xgaps(items, x0, x1, MIN_GUTTER)
    if gaps:
        cols = []
        bounds = [x0] + [g for gap in gaps for g in gap] + [x1]
        for i in range(0, len(bounds), 2):
            lo, hi = bounds[i], bounds[i + 1]
            col = [it for it in items if lo - 0.5 <= center(it.bbox)[0] <= hi + 0.5]
            if col:
                cols.append(col)
        if len(cols) > 1:
            out = []
            for c in cols:
                out.extend(order_items(c, depth + 1))
            return out
    # no clean gutter: look for x-ranges covered by only a few items (the "spanners", e.g. a
    # full-width heading over two columns) with real content on both sides
    xs0, xs1 = int(x0), int(x1) + 1
    cover = [0] * (xs1 - xs0 + 1)
    # full-width items (headings, intro paragraphs over both columns) are spanners by definition
    body = [it for it in items if (it.bbox[2] - it.bbox[0]) < 0.62 * width] or items
    for it in body:
        for x in range(max(xs0, int(it.bbox[0])), min(xs1, int(it.bbox[2])) + 1):
            cover[x - xs0] += 1
    limit = max(1, int(0.08 * len(body)))
    good, run = [], None
    for k, c in enumerate(cover + [10 ** 9]):
        if c <= limit:
            run = k if run is None else run
        else:
            if run is not None and k - run >= MIN_GUTTER:
                a, b = xs0 + run, xs0 + k
                left = [it for it in body if it.bbox[2] <= a + 1]
                right = [it for it in body if it.bbox[0] >= b - 1]
                if len(left) >= 2 and len(right) >= 2:
                    good.append((a, b))
            run = None
    if not good:
        return sorted(items, key=lambda it: (round(it.bbox[1]), it.bbox[0]))
    def spans_gutter(it):
        return any(it.bbox[0] < a and it.bbox[2] > b for a, b in good)
    srt = sorted(items, key=lambda it: (it.bbox[1], it.bbox[0]))
    bands, cur = [], []
    for it in srt:
        if spans_gutter(it):
            if cur:
                bands.append(cur); cur = []
            bands.append([it])
        else:
            cur.append(it)
    if cur:
        bands.append(cur)
    if len(bands) == 1:
        # gutter exists but nothing crosses it completely: split into columns by centre x
        cuts = [(a + b) / 2 for a, b in good]
        cols = [[] for _ in range(len(cuts) + 1)]
        for it in srt:
            cx = center(it.bbox)[0]
            cols[sum(1 for c in cuts if cx > c)].append(it)
        cols = [c for c in cols if c]
        if len(cols) == 1:
            return srt
        out = []
        for c in cols:
            out.extend(order_items(c, depth + 1))
        return out
    out = []
    for b in bands:
        out.extend(order_items(b, depth + 1))
    return out


class TableItem:
    def __init__(self, tbl):
        self.bbox = tbl["bbox"]; self.tbl = tbl; self.page = tbl["page"]


# ----------------------------------------------------------------------------- text assembly
def join_lines(parts, vocab):
    """Join wrapped lines; de-hyphenate line-end hyphens using document vocabulary."""
    out = ""
    for p in parts:
        p = p.strip()
        if not out:
            out = p; continue
        if out[-1] in HYPHENS and len(out) > 1 and out[-2].isalpha() and p[:1].isalpha():
            left = re.findall(r"[\w'’]+$", out[:-1].replace("­", ""))
            left = left[0] if left else ""
            right = re.match(r"[\w'’]+", p)
            right = right.group(0) if right else ""
            soft = out[-1] == "­"
            joined = (left + right).lower()
            hyph = (left + "-" + right).lower()
            if soft:
                keep = False
            elif vocab is None:
                keep = True
            elif hyph in vocab:
                keep = True
            elif joined in vocab:
                keep = False
            elif left[:1].isupper() or right[:1].isupper() or left.isupper():
                keep = True
            elif left.lower() in vocab and right.lower() in vocab:
                keep = True
            else:
                keep = False
            out = out + p if keep else out[:-1] + p
        else:
            if re.search(r"(www\.|https?://|\w\.\w+/?)[\w./-]*[./]$", out) and                     re.match(r"(mil|com|gov|org|net|edu)|[\w.-]*/", p):
                out = out + p  # URL broken across lines
            else:
                out = out + " " + p
    return ws(out.replace("­", ""))


def split_sentences(text):
    text = ws(text)
    if not text:
        return []
    out = []
    start = 0
    for m in re.finditer(r"[.!?][\"”’)\]]*\s+(?=[\"“(]?[A-Z0-9$])", text):
        end = m.end()
        chunk = text[start:m.start() + 1]
        prev_tok = re.search(r"([A-Za-z][A-Za-z.]*)[.!?][\"”’)\]]*$", chunk)
        tok = prev_tok.group(1).lower() if prev_tok else ""
        if text[m.start()] == "." and (tok in ABBREV or re.fullmatch(r"[a-z]", tok) or
                                       re.fullmatch(r"(?:[a-z]\.)+[a-z]?", tok)):
            continue
        out.append(text[start:end].strip())
        start = end
    out.append(text[start:].strip())
    return [s for s in out if s]


# ----------------------------------------------------------------------------- per document
def ingest_pdf(path, debug=False):
    doc = fitz.open(path)
    n = doc.page_count
    page_spans_all, pages_lines, tables_by_page, heights, page_widths = [], [], [], [], []
    for page in doc:
        spans = page_spans(page)
        tbls = extract_tables(page, spans, debug)
        # mask table regions out of prose
        def in_tbl(s):
            c = center(s["bbox"])
            return any(inside(c, t["bbox"], 0.5) for t in tbls)
        prose = [s for s in spans if not in_tbl(s)]
        pages_lines.append(spans_to_lines(page.number + 1, prose))
        tables_by_page.append(tbls)
        page_spans_all.append(spans)
        heights.append(page.rect.height)
        page_widths.append(page.rect.width)
    pages_lines, removed = remove_furniture(pages_lines, heights)
    if debug and removed:
        print("  furniture removed:", sorted(removed)[:20])

    # --- body size & heading levels (statistical)
    size_chars = collections.Counter()
    for lines in pages_lines:
        for l in lines:
            size_chars[l.size] += len(l.text)
    body = size_chars.most_common(1)[0][0] if size_chars else 10.0

    def heading_kind(l):
        t = l.text
        if l.bullet or len(t) > 110 or len(t.split()) > 16 or not re.search(r"[A-Za-z]{2}", t):
            return None
        if URLISH_RE.search(t) or t[0].islower() or re.match(r"^[\d$%(]", t):
            return None
        if t.endswith((",", ";")) or (t.endswith(".") and not t.endswith("..")):
            return None
        if l.size >= body + 1.5:
            return "size"
        if l.bold and l.size >= body - 0.6 and not t.endswith(":") and                 not re.search(r"(the|their|a|an|to|of|and|or|in|for|with|your|by|on|at|is|are)$", t):
            return "bold"
        return None

    # heading levels = rank of the size among *recurring* heading sizes; display sizes used only
    # once (cover words) don't consume levels. Bold body-size headings sit one level below.
    size_use = collections.Counter(l.size for lines in pages_lines for l in lines
                                   if heading_kind(l) == "size")
    min_use = 3 if n >= 8 else (2 if n >= 4 else 1)
    recurring = [sz for sz, c in size_use.items() if c >= min_use]
    hsizes = sorted(recurring or size_use, reverse=True)

    def level_of(l, kind):
        if kind == "size":
            below = [i for i, sz in enumerate(hsizes) if l.size >= sz - 0.3]
            return min(below[0] if below else len(hsizes), 3)
        return min(len(hsizes), 3)

    # --- order items per page, then build a flat stream of events
    events = []  # ("h", level, text, page) | ("p", text, page, kind) | ("t", tbl)
    vocab = collections.Counter()
    for lines in pages_lines:
        for l in lines:
            for w in re.findall(r"[\w'’]+(?:-[\w'’]+)*", l.text):
                vocab[w.lower()] += 1
    for pi in range(n):
        page_w = page_widths[pi]
        items = list(pages_lines[pi]) + [TableItem(t) for t in tables_by_page[pi]]
        ordered = order_items(items)
        para, para_kind, prev = [], None, None

        def flush():
            nonlocal para, para_kind
            if para:
                events.append(("p", join_lines([x.text for x in para], vocab), para[0].page,
                               para_kind or "text"))
            para, para_kind = [], None

        i = 0
        while i < len(ordered):
            it = ordered[i]
            if isinstance(it, TableItem):
                flush(); events.append(("t", it.tbl)); prev = None; i += 1; continue
            # a line sitting to the right of the previous one on the same row continues it
            same_row = prev is not None and para and it.bbox[0] > prev.bbox[2] and                 min(it.bbox[3], prev.bbox[3]) - max(it.bbox[1], prev.bbox[1]) >                 0.5 * min(it.bbox[3] - it.bbox[1], prev.bbox[3] - prev.bbox[1])
            # (a mid-sentence line wraps down, not right: never join after a lowercase/comma end)
            if same_row and not it.bullet and abs(it.size - prev.size) < 1.6 and \
                    it.bold == prev.bold and it.bbox[0] - prev.bbox[2] < 0.25 * page_w and \
                    not (re.search(r"[a-z,]$", prev.text) and len(prev.text.split()) >= 5):
                if debug:
                    print("  same-row join p%d: %r + %r" % (it.page, prev.text[-40:], it.text[:40]))
                para.append(it); prev = it; i += 1; continue
            kind = heading_kind(it)
            if kind:
                flush()
                # gather following lines of identical style (multi-line heading or styled deck)
                htxt = [it.text]; block = [it]; j = i + 1; last = it
                while j < len(ordered) and not isinstance(ordered[j], TableItem):
                    nx = ordered[j]
                    if abs(nx.size - it.size) < 0.3 and nx.bold == it.bold and not nx.bullet and                             nx.font == it.font and                             -4 <= nx.bbox[1] - last.bbox[3] < 0.8 * it.size and                             abs(nx.bbox[0] - it.bbox[0]) < 3:
                        htxt.append(nx.text); block.append(nx); last = nx; j += 1
                    else:
                        break
                joined = join_lines(htxt, vocab)
                if len(joined.split()) > 16 or len(joined) > 120 or                         (len(block) > 1 and re.search(r"[.!]$", joined)):
                    # a styled sentence/paragraph (intro deck, pull quote), not a heading
                    flush()
                    events.append(("p", joined, it.page, "text"))
                    prev = None; i = j; continue
                events.append(("h", level_of(it, kind), joined, it.page, (it.size, kind)))
                prev = None; i = j; continue
            new_para = True
            if prev is not None and para:
                gap = it.bbox[1] - prev.bbox[3]
                lh = max(prev.bbox[3] - prev.bbox[1], 6)
                small_gap = -2 < gap < 0.45 * lh and not it.bullet and abs(it.size - prev.size) < 1.6
                if para_kind == "li":
                    # list item continues only on lines indented past the bullet
                    if small_gap and it.bbox[0] > para[0].bbox[0] + 3:
                        new_para = False
                elif small_gap and abs(it.bbox[0] - prev.bbox[0]) < 1.5 * lh:
                    new_para = False
            if new_para:
                flush()
                para_kind = "li" if it.bullet else "text"
            para.append(it); prev = it; i += 1
        flush()

    # --- paragraphs continued across a page/column break (possibly past a heading)
    merged_events, last_p = [], None
    for e in events:
        # next paragraph starts with a plain lowercase word (not a URL), has some length, and the
        # previous one is a real sentence fragment ending mid-sentence
        if e[0] == "p" and last_p is not None and re.match(r"[a-z]+[ ,;]", e[1]) and \
                len(e[1].split()) >= 3 and len(merged_events[last_p][1].split()) >= 4 and \
                re.search(r"[A-Za-z,]$", merged_events[last_p][1]) and \
                merged_events[last_p][3] == "text" and e[3] == "text":
            lp = merged_events[last_p]
            if debug:
                print("  continuation p%d->p%d: %r + %r" % (lp[2], e[2], lp[1][-40:], e[1][:40]))
            merged_events[last_p] = ("p", join_lines([lp[1], e[1]], vocab), lp[2], lp[3])
            continue
        merged_events.append(e)
        if e[0] == "p":
            last_p = len(merged_events) - 1
        elif e[0] == "t":
            last_p = None
    events = merged_events

    # --- sections
    title = (doc.metadata or {}).get("title") or ""
    if not title.strip() or re.search(r"\.(indd|pdf|docx?)$", title, re.I):
        hs = [e for e in events if e[0] == "h"]
        title = hs[0][2] if hs else os.path.basename(path)
    title = ws(title)
    sections = []
    stack = []  # list of (level, text)
    style_count = collections.Counter(e[4] for e in events if e[0] == "h")
    cur = {"headingPath": [title], "page": 1, "items": []}

    def close():
        if cur["items"]:
            sections.append(cur)

    for e in events:
        if e[0] == "h":
            close()
            lvl, text, page, style = e[1], e[2], e[3], e[4]
            while stack and stack[-1][0] >= lvl:
                stack.pop()
            if style_count[style] == 1 and n >= 4:
                # one-off display type (cover / splash words): titles its own section but
                # does not become the parent of everything that follows
                cur = {"headingPath": [t for _, t in stack] + [text], "page": page, "items": []}
                continue
            stack.append((lvl, text))
            cur = {"headingPath": [t for _, t in stack], "page": page, "items": []}
        elif e[0] == "p":
            _, text, page, kind = e
            if kind == "li":
                cur["items"].append(("li", text))
            else:
                for s in split_sentences(text):
                    cur["items"].append(("text", s))
        else:
            tbl = e[1]
            label = cur["headingPath"][-1] if len(cur["headingPath"]) else None
            if label == title or cur["page"] != tbl["page"]:
                label = None  # only a heading on the table's own page describes it
            for row in table_row_sentences(tbl, label):
                cur["items"].append(("table-row", row))
    close()
    doc.close()
    return {"title": title, "sections": sections, "events": events}


def find_pub_date(path, title):
    m = DATE_RE.search(title or "")
    if m:
        return ws(m.group(0))
    doc = fitz.open(path)
    pages = [doc[0]] + ([doc[-1]] if doc.page_count > 1 else [])
    texts = [ws(p.get_text()) for p in pages]
    doc.close()
    for t in texts:
        m = UPDATED_RE.search(t)
        if m:
            return ws(m.group(1))
    for t in reversed(texts):  # imprint dates usually sit on the back page
        ms = [m for m in DATE_RE.finditer(t)]
        if ms:
            return ws(ms[-1].group(0))
    return None


def pdf_date_iso(s):
    m = re.match(r"D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?([+-Z])?(\d{2})?'?(\d{2})?", s or "")
    if not m:
        return None
    y, mo, d, h, mi, se, sign, oh, om = m.groups()
    iso = "%s-%s-%sT%s:%s:%s" % (y, mo, d, h or "00", mi or "00", se or "00")
    if sign in "+-" and sign and oh:
        iso += "%s%s:%s" % (sign, oh, om or "00")
    elif sign == "Z":
        iso += "Z"
    return iso


# ----------------------------------------------------------------------------- URLs
def resolve_url(filename, cache, log=print):
    if filename in cache:
        return cache[filename]
    stem = filename.upper()
    cats = list(URL_CATEGORIES)
    if "_FS" in stem or "FACT" in stem:
        pref = "FactSheets"
    elif "_HB" in stem or "HANDBOOK" in stem:
        pref = "Handbooks"
    else:
        pref = "Misc"
    cats.remove(pref); cats.insert(0, pref)
    found = None
    tries = []
    for cat in cats[:6]:
        url = URL_BASE.format(cat=cat, name=filename)
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": USER_AGENT})
        status, ctype = None, ""
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                status, ctype = r.status, r.headers.get("Content-Type", "")
                final = r.geturl()
        except urllib.error.HTTPError as ex:
            status = ex.code; final = url
        except Exception as ex:  # network error
            status = "ERR:%s" % type(ex).__name__; final = url
        tries.append({"url": url, "status": status, "contentType": ctype})
        log("  HEAD %s -> %s %s" % (url, status, ctype))
        time.sleep(1.0)
        if status == 200 and "pdf" in ctype.lower():
            found = final if final.lower().endswith(".pdf") else url
            break
    cache[filename] = {"url": found, "tries": tries,
                       "checkedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")}
    return cache[filename]


# ----------------------------------------------------------------------------- main
def build_doc(path, fetched_at, url_info, debug=False):
    fn = os.path.basename(path)
    res = ingest_pdf(path, debug)
    doc_id = "pdf:" + slugify(fn)
    with fitz.open(path) as d:
        meta = d.metadata or {}
    out_sections = []
    for sec in res["sections"]:
        total = sum(len(t) for _, t in sec["items"])
        if total < 40:
            continue
        sid = "%s#s%d" % (doc_id, len(out_sections))
        sents = [{"id": "%s.%d" % (sid, m), "text": t, "kind": k}
                 for m, (k, t) in enumerate(sec["items"])]
        out_sections.append({"id": sid, "headingPath": sec["headingPath"], "page": sec["page"],
                             "sentences": sents})
    d = {"id": doc_id, "kind": "pdf"}
    if url_info and url_info.get("url"):
        d["url"] = url_info["url"]
    else:
        d["url"] = FALLBACK_URL
        d["file"] = fn
    d["title"] = res["title"]
    d["fetchedAt"] = fetched_at
    lm = pdf_date_iso(meta.get("modDate"))
    if lm:
        d["lastModified"] = lm
    pd_ = find_pub_date(path, res["title"])
    if pd_:
        d["pubDate"] = pd_
    d["sourceFile"] = fn
    d["sections"] = out_sections
    return d


def drop_cross_doc_boilerplate(docs, min_docs=3):
    """Paragraph-level boilerplate shared by many publications (disclaimers, 'more info')."""
    if len(docs) < min_docs:
        return 0
    seen = collections.defaultdict(set)
    for d in docs:
        for s in d["sections"]:
            for x in s["sentences"]:
                seen[ws(x["text"]).lower()].add(d["id"])
    bad = {k for k, v in seen.items() if len(v) >= max(min_docs, len(docs) // 2 + 1) and len(k) > 25}
    dropped = 0
    for d in docs:
        secs = []
        for s in d["sections"]:
            keep = [x for x in s["sentences"] if ws(x["text"]).lower() not in bad]
            dropped += len(s["sentences"]) - len(keep)
            if sum(len(x["text"]) for x in keep) >= 40:
                s["sentences"] = keep
                secs.append(s)
        # renumber ids so they stay contiguous and stable for the same input
        for i, s in enumerate(secs):
            s["id"] = "%s#s%d" % (d["id"], i)
            for m, x in enumerate(s["sentences"]):
                x["id"] = "%s.%d" % (s["id"], m)
        d["sections"] = secs
    return dropped


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("--")]
    flags = {a for a in argv[1:] if a.startswith("--")}
    if len(args) != 2:
        print(__doc__); return 2
    src, out = args
    debug = "--debug" in flags
    files = sorted(f for f in os.listdir(src) if f.lower().endswith(".pdf"))
    cache = {}
    if os.path.exists(URL_CACHE):
        with open(URL_CACHE, encoding="utf-8") as fh:
            cache = json.load(fh)
    fetched_at = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    docs = []
    for fn in files:
        print("ingesting", fn)
        url_info = None
        if "--no-urls" not in flags:
            url_info = resolve_url(fn, cache)
            with open(URL_CACHE, "w", encoding="utf-8") as fh:
                json.dump(cache, fh, indent=2)
        else:
            url_info = cache.get(fn)
        docs.append(build_doc(os.path.join(src, fn), fetched_at, url_info, debug))
    dropped = drop_cross_doc_boilerplate(docs)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as fh:
        for d in docs:
            fh.write(json.dumps(d, ensure_ascii=False) + "\n")
    for d in docs:
        ns = sum(len(s["sentences"]) for s in d["sections"])
        print("%-28s sections=%3d sentences=%4d url=%s" % (d["sourceFile"], len(d["sections"]), ns, d["url"]))
    print("cross-doc boilerplate sentences dropped:", dropped)
    print("wrote", out)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
