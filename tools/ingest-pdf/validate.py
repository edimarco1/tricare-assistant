#!/usr/bin/env python3
"""Validate data/normalized/pdfs.jsonl against docs/SCHEMA.md and the source PDFs.

Usage: python tools/ingest-pdf/validate.py data/normalized/pdfs.jsonl [data/source-pdfs] [-v]

Checks
  * ids unique and well-formed (pdf:<slug>, <doc>#s<n>, <section>.<m>, contiguous from 0)
  * required fields present, kinds valid, no empty / <40-char sections
  * every sentence is verbatim page text (whitespace-normalised; line-break hyphens tolerated).
    Table rows are checked cell by cell ("Header: value" pieces checked separately).
    Failures are split into
      MISSING  - words that do not occur in the PDF at all (real error)
      ORDER    - all words exist but not contiguously in get_text() order (column/table
                 layout artefact; reported, not an error)
Prints per-document stats: pages, sections, sentences, table rows, list items, chars, ~tokens.
Exit code 1 on any error.
"""
import json
import os
import re
import sys
import unicodedata

import fitz

HYPH = "-‐‑­"
DOC_ID = re.compile(r"^pdf:[a-z0-9]+(?:-[a-z0-9]+)*$")
KINDS = {"text", "li", "table-row"}


def norm(s):
    s = unicodedata.normalize("NFC", s)
    return re.sub("[\\s" + re.escape(HYPH) + "]+", "", s)


def words(s):
    return set(w.lower() for w in re.findall(r"[A-Za-z0-9$%]+", s))


def check_piece(piece, doctext):
    return norm(piece) in doctext


def check_row(text, doctext):
    """Each ' | ' cell must be page text; 'Header: value' may be split at any ': '."""
    bad = []
    for part in text.split(" | "):
        if check_piece(part, doctext):
            continue
        ok = False
        for m in re.finditer(r": ", part):
            a, b = part[:m.start()], part[m.end():]
            if check_piece(a, doctext) and check_piece(b, doctext):
                ok = True
                break
            # merged header "H1, H2, H3: value"
            if check_piece(b, doctext) and all(check_piece(h, doctext) for h in a.split(", ")):
                ok = True
                break
        if not ok:
            bad.append(part)
    return bad


def main(argv):
    verbose = "-v" in argv
    args = [a for a in argv[1:] if not a.startswith("-")]
    if not args:
        print(__doc__); return 2
    path = args[0]
    src = args[1] if len(args) > 1 else os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(path))), "source-pdfs")
    errors, warnings = [], []
    seen = set()
    rows = []
    for ln, line in enumerate(open(path, encoding="utf-8"), 1):
        d = json.loads(line)
        did = d.get("id", "")
        for f in ("id", "kind", "url", "title", "fetchedAt", "sections"):
            if f not in d:
                errors.append("%s: missing field %s" % (did or "line %d" % ln, f))
        if d.get("kind") != "pdf":
            errors.append("%s: kind must be 'pdf'" % did)
        if not DOC_ID.match(did):
            errors.append("%s: malformed doc id" % did)
        if did in seen:
            errors.append("%s: duplicate doc id" % did)
        seen.add(did)
        pdf = os.path.join(src, d.get("sourceFile", ""))
        doctext, docwords, npages = "", set(), 0
        if os.path.exists(pdf):
            with fitz.open(pdf) as doc:
                npages = doc.page_count
                pages = [p.get_text() for p in doc]
                # second rendering in geometric order: catches text that the content stream
                # stores out of visual order
                pages += [p.get_text(sort=True) for p in doc]
            doctext = norm("".join(pages))
            docwords = words(" ".join(pages))
            # word pieces split into separate text objects ("require" + "ment") on one line
            with fitz.open(pdf) as doc:
                for p in doc:
                    ws_ = sorted(p.get_text("words"), key=lambda w: (round(w[3]), w[0]))
                    for w1, w2 in zip(ws_, ws_[1:]):
                        if abs(w1[3] - w2[3]) < 1 and 0 <= w2[0] - w1[2] < 1.5:
                            docwords |= words(w1[4] + w2[4])
        else:
            errors.append("%s: source PDF not found (%s)" % (did, pdf))
        n_sent = n_tr = n_li = chars = 0
        n_missing = n_order = 0
        for si, s in enumerate(d.get("sections", [])):
            sid = s.get("id")
            if sid != "%s#s%d" % (did, si):
                errors.append("%s: section id %r should be %s#s%d" % (did, sid, did, si))
            if sid in seen:
                errors.append("duplicate id %s" % sid)
            seen.add(sid)
            hp = s.get("headingPath")
            if not isinstance(hp, list) or not hp or not all(isinstance(h, str) and h.strip() for h in hp):
                errors.append("%s: bad headingPath %r" % (sid, hp))
            if "page" in s and not (isinstance(s["page"], int) and 1 <= s["page"] <= max(npages, 1)):
                errors.append("%s: bad page %r" % (sid, s.get("page")))
            sents = s.get("sentences", [])
            if not sents:
                errors.append("%s: empty section" % sid)
            elif sum(len(x.get("text", "")) for x in sents) < 40:
                errors.append("%s: section text < 40 chars" % sid)
            for mi, x in enumerate(sents):
                xid = x.get("id")
                if xid != "%s.%d" % (sid, mi):
                    errors.append("%s: sentence id %r should be %s.%d" % (sid, xid, sid, mi))
                if xid in seen:
                    errors.append("duplicate id %s" % xid)
                seen.add(xid)
                t = x.get("text", "")
                k = x.get("kind", "text")
                if k not in KINDS:
                    errors.append("%s: bad kind %r" % (xid, k))
                if not t.strip() or t != re.sub(r"\s+", " ", t).strip():
                    errors.append("%s: empty or not whitespace-normalised" % xid)
                n_sent += 1; chars += len(t)
                n_tr += k == "table-row"; n_li += k == "li"
                if not doctext:
                    continue
                if k == "table-row":
                    bad = check_row(t, doctext)
                else:
                    bad = [] if check_piece(t, doctext) else [t]
                for b in bad:
                    missing = words(b) - docwords
                    if missing:
                        n_missing += 1
                        errors.append("%s MISSING %s :: %s" % (xid, sorted(missing)[:5], b[:120]))
                    else:
                        n_order += 1
                        if verbose:
                            warnings.append("%s ORDER :: %s" % (xid, b[:140]))
        rows.append((d.get("sourceFile", did), npages, len(d.get("sections", [])), n_sent, n_tr, n_li,
                     chars, chars // 4, n_order, n_missing))
    hdr = ("file", "pages", "sections", "sentences", "tableRows", "li", "chars", "~tokens", "order*", "missing")
    w = [max(len(str(r[i])) for r in rows + [hdr]) for i in range(len(hdr))]
    fmt = "  ".join("%%-%ds" % w[0] if i == 0 else "%%%ds" % w[i] for i in range(len(hdr)))
    print(fmt % hdr)
    for r in rows:
        print(fmt % r)
    tot = [sum(r[i] for r in rows) for i in range(1, len(hdr))]
    print(fmt % tuple(["TOTAL"] + tot))
    print("* order = text whose words all exist in the PDF but not contiguously in get_text() order "
          "(multi-column / table reading-order differences); not an error")
    for wmsg in warnings[:200]:
        print("WARN", wmsg)
    for e in errors[:200]:
        print("ERROR", e)
    print("%d error(s), %d order warning(s)" % (len(errors), sum(r[8] for r in rows)))
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
