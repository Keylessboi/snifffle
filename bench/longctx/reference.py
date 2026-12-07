#!/usr/bin/env python3
import json, os, re, sys
"""Reference solution for a LONGCTX task: python3 reference.py REPO ANSWERS.json. Used by the tests to prove every
task can score 100%."""
repo, ansf = sys.argv[1], sys.argv[2]
a = json.load(open(ansf)); os.chdir(repo)
FIX = {
 "clamp": "    return max(lo, min(x, hi))", "mean": "    return sum(xs) / len(xs)",
 "within": "    return abs(a - b) <= {v}", "slug": "    return '-'.join(text.split()).lower()",
 "chunks": "    return [xs[i:i + n] for i in range(0, len(xs), n)]",
 "parse_pair": "    key, value = line.split('=', 1)\n    return key.strip(), value.strip()",
 "leap": "    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)",
 "backoff": "    return min(2 ** attempt, {v})", "timeout": "    return min(requested, {v})", "batch": "    return {v}"}
for i in a["issues"]:
    p = "src/%s.py" % i["module"]; s = open(p).read(); f = i["function"]
    stem = next(k for k in sorted(FIX, key=len, reverse=True) if f.startswith(k + "_"))
    m = re.search(r'^def %s\(.*?\n    """.*?"""\n(.*?)(?=\n\n|\Z)' % re.escape(f), s, re.S | re.M)
    K = {"within": "tolerance", "backoff": "max_delay", "timeout": "timeout", "batch": "batch"}
    v = i.get("value") if i.get("value") is not None else (a[K[stem]] if stem in K else None)
    body = FIX[stem].format(v=v)
    if i.get("guard"): body = "    assert isinstance(%s, str)\n" % i["guard"] + body
    s = s[:m.start(1)] + body + s[m.end(1):]
    s = s.replace("def %s(" % f, "# fixed: ISSUE-%d\ndef %s(" % (i["number"], f), 1)
    open(p, "w").write(s)
open("CHANGELOG.md", "w").write("".join("- ISSUE-%d: src/%s.py%s\n" % (i["number"], i["module"], " (customer)" if i.get("customer") else "") for i in sorted(a["issues"], key=lambda i: i["number"])))
