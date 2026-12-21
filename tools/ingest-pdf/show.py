"""Print sections of one normalized doc: python tools/ingest-pdf/show.py data/normalized/pdfs.jsonl <id-substring> [maxchars]"""
import json, sys
path, key = sys.argv[1], sys.argv[2]
mx = int(sys.argv[3]) if len(sys.argv) > 3 else 400
for line in open(path, encoding="utf-8"):
    d = json.loads(line)
    if key not in d["id"]:
        continue
    print("#", d["id"], "|", d["title"], "|", d.get("pubDate"), "|", d["url"])
    for s in d["sections"]:
        print("\n==", s["id"], "p%s" % s.get("page"), " > ".join(s["headingPath"]))
        for x in s["sentences"]:
            print("  [%s] %s" % ({"text": "t", "li": "li", "table-row": "TR"}[x["kind"]], x["text"][:mx]))
