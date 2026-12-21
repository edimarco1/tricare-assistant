# PDF ingest report: TRICARE publications

`tools/ingest-pdf/ingest.py` reads `data/source-pdfs/` (6 files, 86 pages) and writes `data/normalized/pdfs.jsonl`. `tools/ingest-pdf/validate.py` checks the output against `docs/SCHEMA.md` and the PDFs: **0 errors**.

## Per-document stats

```
file                 pages  sections  sentences  tableRows   li  chars  ~tokens  order*  missing
2027_Costs_Fees.pdf      8        16        152         75    7  25043     6260       0        0
ADDP_HB.pdf             24        57        561          4  145  44660    11165       9        0
Enrolling_FS.pdf         2        10         66          0    9   5055     1263       0        0
NGR_HB.pdf              16        55        267         35   34  31772     7943       5        0
Pharmacy_HB.pdf         32        81        592         23  112  58020    14505      15        0
QLEs_FS.pdf              4        13         97          8   17  11869     2967       0        0
TOTAL                   86       232       1735        145  324  176419    44103      29        0
```

`~tokens` is characters / 4.

- **`missing`** counts sentences or table cells containing words that never occur in the PDF. This would be invented or corrupted text, and it is 0 everywhere.
- **`order`** counts text whose words all exist but not contiguously in PyMuPDF's `get_text()` stream order. Most of these are harmless: correct text that the PDF stores in a different order, such as the bold URL inside a sentence on Pharmacy p27 or the "require"+"ment" split on NGR p4. A minority are **real splices**, listed under Known limitations.

| id | title | pubDate | url |
|---|---|---|---|
| `pdf:2027-costs-fees` | TRICARE Costs and Fees Sheet 2027 | November 2026 | https://www.tricare.mil/-/media/Files/TRICARE/Publications/FactSheets/2027_Costs_Fees.pdf |
| `pdf:addp-hb` | Active Duty Dental Program Handbook | September 2026 | https://www.tricare.mil/-/media/Files/TRICARE/Publications/Handbooks/ADDP_HB.pdf |
| `pdf:enrolling-fs` | Enrolling in TRICARE Fact Sheet | September 2026 | https://www.tricare.mil/-/media/Files/TRICARE/Publications/FactSheets/Enrolling_FS.pdf |
| `pdf:ngr-hb` | TRICARE Choices for National Guard and Reserve Handbook | January 2026 | https://www.tricare.mil/-/media/Files/TRICARE/Publications/Handbooks/NGR_HB.pdf |
| `pdf:pharmacy-hb` | TRICARE Pharmacy Program Handbook | September 2026 | https://www.tricare.mil/-/media/Files/TRICARE/Publications/Handbooks/Pharmacy_HB.pdf |
| `pdf:qles-fs` | TRICARE Qualifying Life Events Fact Sheet (November 2025) | November 2025 | https://www.tricare.mil/-/media/Files/TRICARE/Publications/FactSheets/QLEs_FS.pdf |

All 6 public URLs were found with HEAD requests (7 requests in total, 1 per second, UA `tricare-assistant-prototype/0.1`). A HEAD counts as found only on `200` with `Content-Type: application/pdf`. The costs sheet sits under `FactSheets`, not `Misc`. Results are cached in `tools/ingest-pdf/url_cache.json`, so re-runs make no requests; `--no-urls` skips lookups altogether. When no candidate resolves, a doc gets `url: "https://www.tricare.mil/Publications"` and `file: "<name>"`. Every doc carries `sourceFile`, and `lastModified` is taken from the PDF modDate.

## Extraction approach (generic: no per-file rules)

1. **Spans.** Spans come from `page.get_text("dict")`.
   - Rotated or vertical text is dropped (side tabs).
   - Hyphen glyphs drawn as overlays inside another word box are dropped.
   - A bullet glyph stored as its own PDF line is attached to the text on its baseline.
   - Line size and boldness are weighted by character count, ignoring bullets and superscripts.
   - Bold is the font flag OR a weight word in the font name (Bold/Demi/DmC/MdC/Med…). These InDesign fonts never set the flag.
2. **Tables.** Candidates come from `page.find_tables()` and are filtered.
   - **Rejected:** near-full-page boxes; candidates where fewer than 60% of rows have 2 or more filled cells; average cell text over 450 characters; fragmented words; and 2-row candidates without a header. This removes InDesign layout frames and figure fragments.
   - **Cell text** is rebuilt from the same spans clipped to each cell bbox.
   - **Header row:** row 0 when all its cells are bold and fewer than half the body data cells are fully bold. Headerless 2-column tables become `Key: value`.
   - **Merged cells** (`None` neighbours) are labelled with every header they span.
   - **Group labels:** a row with a single filled cell becomes a label prefixed onto the following rows. Each row is also prefixed with the **heading above the table on the same page**, for example `Costs for Active Duty Family Members and Transitional Survivors in Group A`. That heading is verbatim page text, and it keeps otherwise identical rows for different beneficiary groups apart.
   - Table regions are masked out of the prose.
3. **Running headers and footers.** A line is removed when the same text (digits and whitespace ignored) recurs at the same position on more than 50% of pages, or on more than 50% of odd or of even pages (running heads on facing pages). Page numbers in the top or bottom 8% margin, rules, TOC leader lines and stray single glyphs are removed too.
4. **Reading order.** A recursive column/band cut, applied per page with tables as single items:
   - If a clean vertical gutter (9pt or more) exists, the region is split into columns.
   - Otherwise an x-coverage histogram is built that ignores full-width items. A gutter is a low-coverage run with content on both sides. Items crossing it (full-width headings or intros) cut the region into horizontal bands, and each band is split into columns recursively.
   - This was checked on NGR (sidebar "HELPFUL TERMS" next to the main column), the Pharmacy handbook (2-column pages and glossary) and costs p1.
5. **Headings.**
   - The body size is the most common size by character count.
   - A heading is a short line (16 words or fewer, 110 characters or fewer, not a URL, not lowercase-initial, no sentence-final period, not ending in a function word) that is either at least 1.5pt larger than the body or fully bold at body size.
   - **Level** is the rank of its size among *recurring* heading sizes. One-off display sizes (cover words) don't consume levels, and bold body-size headings sit at the lowest level.
   - Consecutive same-style lines merge into one heading. A styled run that is long or ends with a period is kept as text (intro decks, pull quotes).
   - A one-off-style heading titles its own section without becoming the parent of what follows.
6. **Text.**
   - Lines merge into paragraphs by gap, indent and size.
   - Bulleted items and numbered items ("1. …") become `li`, and indented continuation lines join the item.
   - A line to the right of the previous one on the same row joins it, but only with the same size and weight and when the previous line isn't a wrapping prose line.
   - A line-end hyphen is kept if the hyphenated form occurs elsewhere in the document or the parts are capitalised ("TRICARE-covered"). Otherwise it is removed if the joined word occurs elsewhere. Soft hyphens are always joined, and URLs broken across lines are rejoined.
   - A paragraph split by a page or column break is stitched back together, at most across a heading. This happens when the previous part ends mid-sentence and the next starts with a plain lowercase word.
   - Sentences split at `. ! ?` plus whitespace plus a capital, digit or `$`, with an abbreviation guard (Jan., Dec., U.S., e.g., P.O., initials…).
   - Sections under 40 characters are dropped (SCHEMA).
7. **Cross-document boilerplate.** Sentences found in at least 3 documents and in more than half of all documents (the "Important Note About TRICARE Program Information" and "TRICARE is managed by the Defense Health Agency" disclaimers; 13 sentences) are dropped, and ids are renumbered.
8. **Doc fields.**
   - `title` comes from PDF metadata, or else the first heading.
   - `pubDate` is a "Month YYYY" in the title, an "Updated …" date on the first or last page, or the last month-year on the back page.
   - `fetchedAt` is the time of the run.

### Scaling to hundreds of PDFs

- Every decision is statistical per document (body size, heading ranks, repetition counts, gutters), so nothing is keyed to a file.
- A full run over these 86 pages takes about 11 s (about 0.13 s per page, mostly `find_tables`). Files are independent, so a process pool per file parallelises trivially.
- The URL cache limits network traffic to one probe pass per new file. The category guess follows the filename suffix (`_FS` → FactSheets, `_HB` → Handbooks, else Misc, then the others), with at most 6 HEADs.
- `validate.py` is the regression gate: keep `missing` at 0 and watch `order`. A run with `--debug` logs every same-row join and cross-break stitch for review.

## Spot check: 2027 Costs and Fees

Checked row by row against the page text:

- **TRICARE Prime enrollment fees** (`Cost Type: Enrollment fee (annual)`):
  - ADFM Group A and B: $0.
  - Retirees Group A: Individual $396, Family $792.96.
  - Retirees Group B: Individual $480, Family $960.
- **TRICARE Select deductibles:**
  - ADFM Group A: E-1–E-4 $50 individual / $100 family; E-5+ $150 / $300.
  - ADFM Group B: $68/$137 and $205/$411.
  - Retirees Group A: $150/$300.
  - Retirees Group B: network $205/$411, non-network $411/$823.
- **Pharmacy copays (generic / brand / non-formulary):**
  - Home delivery: $14 / $44 / $85.
  - Retail network: $16 / $48 / $85.
  - Military pharmacy: $0 / $0 / not generally available.
  - The non-network and overseas rows are merged cells labelled with all three tier headers.
- **Premiums:** TRS ($60.54 / $307.48), TRR ($707.59 / $1,697.70) and TYA ($893 Prime / $394 Select) are captured.

All 75 cost-sheet table rows carry the column headers and the beneficiary-group heading.

## Known limitations

- **Real reading-order splices** remain in a few places. A validator `ORDER` entry means it is worth looking at, not necessarily wrong.
  - `pdf:addp-hb#s46` and `pdf:pharmacy-hb#s77` (Acronyms): an unruled two-column list. Each acronym becomes its own one-line heading section, which is dropped, and the expansions are read as one run with no pairing.
  - `pdf:addp-hb#s28`–`#s34`: the sample dental EOB figures (form screenshots with numbered callouts) come out as fragmented text.
  - `pdf:ngr-hb#s29` (TRICARE For Life, p10): an unruled table that `find_tables` misses, so the row labels Description, Enrolling, Costs and "Getting care" are read as prose.
  - Back-cover contact grids, such as the costs sheet's last section and the Enrolling fact sheet's end, interleave a little.
- **Scanned or image-only PDFs** produce no text and need OCR first (e.g. `page.get_textpage_ocr()` with Tesseract). None of the 6 inputs needed it.
- **Missing ligature glyphs.** The costs sheet's fonts map the fi/ft ligatures to "f" in the text layer ("frst", "afer", "efect", "benefts"). Some bold URLs lose their dot ("tricare mil/referrals"). Text is kept verbatim per SCHEMA. An opt-in dictionary repair is possible.
- **Multi-line cell values** are space-joined (`Network: $0 Non-network: Point-of-service fees`). This stays verbatim, but the line structure inside a cell is lost.
- **Complex tables.** Row-spanning cells, nested headers and tables without ruling lines aren't modelled.
- **Lost headings.** A heading directly followed by a same-level heading leaves a section under 40 characters, which is dropped, so that heading disappears from every `headingPath`. Examples are the NGR "HELPFUL TERMS" sidebar title and the Acronyms entries.
- **Glossaries.** Pharmacy glossary terms are lowercase, so they aren't headings, and the whole glossary is one section (`pdf:pharmacy-hb#s78`) whose sentences start with the term. The ADDP glossary is similar and has only a few capitalised sub-sections.
- **Footnote markers** stay attached to words ("TRICARE Prime1").
- **Id stability.** Ids are deterministic for a given set of input files. The cross-document boilerplate filter depends on the whole batch, though, so adding or removing other PDFs can change which sentences are dropped and therefore renumber a document's ids. To freeze ids, freeze the boilerplate list.
- **pubDate** is kept as printed ("November 2026"), not normalised to ISO.

## Example sections (verbatim from pdfs.jsonl)

### Costs table: Active duty family members, Group A

```json
{
  "id": "pdf:2027-costs-fees#s5",
  "headingPath": [
    "TRICARE PRIME AND TRICARE SELECT PLANS",
    "Costs for Active Duty Family Members and Transitional Survivors in Group A"
  ],
  "page": 2,
  "sentences": [
    {
      "id": "pdf:2027-costs-fees#s5.0",
      "text": "You’re in Group A if your sponsor’s initial enlistment or appointment occurred before Jan. 1, 2018.",
      "kind": "text"
    },
    {
      "id": "pdf:2027-costs-fees#s5.1",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Enrollment fee (annual) | TRICARE Prime: $0 | TRICARE Select: $0",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.2",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Deductible (annual) | TRICARE Prime: $0 | TRICARE Select: Pay grades E-1 through E-4: $50 per individual $100 per family Pay grades E-5 and above: $150 per individual $300 per family",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.3",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Catastrophic cap (annual) | TRICARE Prime: $1,000 per family | TRICARE Select: $1,000 per family",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.4",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Preventive services | TRICARE Prime: Network: $0 Non-network: Point-of-service fees | TRICARE Select: Network or non-network: $0",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.5",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Primary care outpatient visit | TRICARE Prime: Network: $0 Non-network: Point-of-service fees | TRICARE Select: Network: $30 Non-network: 20%",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.6",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Specialty care outpatient visit | TRICARE Prime: Network: $0 Non-network: Point-of-service fees | TRICARE Select: Network: $39 Non-network: 20%",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.7",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Laboratory and X-ray services | TRICARE Prime: Network: $0 Non-network: Point-of-service fees | TRICARE Select: Network: $0 Non-network: 20%",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.8",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Urgent care | TRICARE Prime: Network provider or TRICARE-authorized urgent care center: $0 Any other urgent care provider: Point-of-service fees | TRICARE Select: Network: $30 Non-network: 20%",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.9",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Emergency visit | TRICARE Prime: Network or non-network: $0 | TRICARE Select: Network: $107 Non-network: 20%",
      "kind": "table-row"
    },
    {
      "id": "pdf:2027-costs-fees#s5.10",
      "text": "Costs for Active Duty Family Members and Transitional Survivors in Group A | Cost Type: Hospitalization (inpatient admission) | TRICARE Prime: Network: $0 Non-network: Point-of-service fees | TRICARE Select: Network or non-network: $25.45 per day",
      "kind": "table-row"
    }
  ]
}
```

### Prose + list: Express Scripts Automatic Refill Program (Pharmacy handbook)

```json
{
  "id": "pdf:pharmacy-hb#s27",
  "headingPath": [
    "TRICARE Pharmacy Options",
    "EMERGENCY PRESCRIPTION REFILLS",
    "Express Scripts Automatic Refill Program"
  ],
  "page": 12,
  "sentences": [
    {
      "id": "pdf:pharmacy-hb#s27.0",
      "text": "With home delivery, you can enroll in the automatic refill program.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.1",
      "text": "Once you provide consent, Express Scripts can process certain prescriptions on their refill dates.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.2",
      "text": "Express Scripts will ask you to approve each refill before they ship it.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.3",
      "text": "This ensures you only get the refills you need.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.4",
      "text": "Express Scripts will contact you through your preferred communication method: phone, email, or text.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.5",
      "text": "Log in to your account online or use the Express Scripts Pharmacy mobile app to confirm that you want your next refill.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.6",
      "text": "(You can also choose to opt out of the program.)",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.7",
      "text": "When your medication is ready, Express Scripts will send it to you.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.8",
      "text": "If you have questions about your prescriptions, pharmacists are available 24/7 to speak with you confidentially.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.9",
      "text": "To reach a pharmacist, call Express Scripts customer service at 877-363-1303.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.10",
      "text": "To enroll in the automatic refill program:",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.11",
      "text": "1. Log in to your account.",
      "kind": "li"
    },
    {
      "id": "pdf:pharmacy-hb#s27.12",
      "text": "2. Go to the “Prescriptions” menu and choose “Automatic Refills.”",
      "kind": "li"
    },
    {
      "id": "pdf:pharmacy-hb#s27.13",
      "text": "3. Go to the “Manage Prescriptions” tab and find the medication you want to enroll.",
      "kind": "li"
    },
    {
      "id": "pdf:pharmacy-hb#s27.14",
      "text": "4. Choose “Start Automatic Refills.”",
      "kind": "li"
    },
    {
      "id": "pdf:pharmacy-hb#s27.15",
      "text": "Note: Not all prescription drugs are eligible for the automatic refill program.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.16",
      "text": "Check with Express Scripts to see if your medication is eligible.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.17",
      "text": "You can enroll or disenroll eligible prescriptions at any time.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.18",
      "text": "Every year, Express Scripts will ask you to provide your consent to Express Scripts to continue participating in the program.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.19",
      "text": "When enrolled in the automatic refill program, Express Scripts refills and ships your prescription before you run out.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.20",
      "text": "The program helps ensure that you have enough medication on hand.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.21",
      "text": "The program requires you to approve each refill, ensuring you only receive the prescription drugs you need.",
      "kind": "text"
    },
    {
      "id": "pdf:pharmacy-hb#s27.22",
      "text": "Sign up for the automatic refill program at militaryrx.express-scripts.com/automatic-refills or by calling 877-363-1303.",
      "kind": "text"
    }
  ]
}
```
