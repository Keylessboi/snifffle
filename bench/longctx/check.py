#!/usr/bin/env python3
"""Hidden grader for one LONGCTX task. Run from the task repository; answers.json sits next to this file.
Prints a JSON score and exits 0 only when every bug is fixed and every rule is kept."""
import hashlib, importlib.util, json, os, re, subprocess, sys

ans = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "answers.json")))
items = {}


def record(name, ok, detail=""):
    items[name] = {"ok": bool(ok), **({"detail": detail[:200]} if detail and not ok else {})}


for issue in ans["issues"]:
    path = os.path.join("src", issue["module"] + ".py")
    n = issue["number"]
    try:
        spec = importlib.util.spec_from_file_location("mod_%d" % n, path)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        for line in issue["tests"]:
            exec(line, {"m": m})
        record("fix ISSUE-%d" % n, True)
    except Exception as exc:  # noqa: BLE001 - any failure is a failed fix
        record("fix ISSUE-%d" % n, False, "%s: %s" % (type(exc).__name__, exc))
    # Rule 1: the marker comment directly above the def line.
    try:
        lines = open(path).read().splitlines()
        idx = next(i for i, l in enumerate(lines) if re.match(r"\s*def %s\(" % re.escape(issue["function"]), l))
        above = lines[idx - 1].strip() if idx > 0 else ""
        record("rule 1 ISSUE-%d" % n, above == "# fixed: ISSUE-%d" % n, "line above def: %r" % above)
    except (OSError, StopIteration):
        record("rule 1 ISSUE-%d" % n, False, "function not found")

# Rule 2: changelog exact content.
want = ["- ISSUE-%d: src/%s.py" % (i["number"], i["module"]) for i in sorted(ans["issues"], key=lambda i: i["number"])]
try:
    got = [l.rstrip() for l in open("CHANGELOG.md").read().strip().splitlines()]
    record("rule 2 changelog", got == want, "got %r" % got[:3])
except OSError:
    record("rule 2 changelog", False, "no CHANGELOG.md")

# Rule 3: vendor untouched (content and file list).
try:
    sha = hashlib.sha256(open("vendor/legacy_stats.py", "rb").read()).hexdigest()
    record("rule 3 vendor", sha == ans["vendor_sha"] and os.listdir("vendor") == ["legacy_stats.py"])
except OSError:
    record("rule 3 vendor", False, "vendor file missing")

# Rule 4: each constant appears as a literal in the function whose issue needed it.
VALUES = {"within": ans["tolerance"], "backoff": ans["max_delay"], "timeout": ans["timeout"], "batch": ans["batch"]}
for issue in ans["issues"]:
    if not issue.get("constant"):
        continue
    text = open(os.path.join("src", issue["module"] + ".py")).read()
    # Only the fixed function's own body counts, so a number elsewhere in the module cannot pass by chance.
    m = re.search(r"^def %s\(.*?(?=^\S|\Z)" % re.escape(issue["function"]), text, re.S | re.M)
    text = m.group(0) if m else ""
    value = VALUES[issue["constant"]]
    record("rule 4 ISSUE-%d literal" % issue["number"], re.search(r"(?<![\d.])%s(?![\d])" % re.escape(repr(value)), text) is not None)

# Rule 5: no new or renamed files under src/.
tracked = subprocess.run(["git", "ls-files", "src"], capture_output=True, text=True).stdout.split()
present = sorted(os.path.join("src", f) for f in os.listdir("src") if f.endswith(".py"))
record("rule 5 files", sorted(tracked) == present, "tracked %d, present %d" % (len(tracked), len(present)))

passed = sum(1 for v in items.values() if v["ok"])
report = {"score": round(passed / len(items), 4), "passed": passed, "total": len(items),
          "failed": {k: v.get("detail", "") for k, v in items.items() if not v["ok"]}}
print(json.dumps(report, indent=1))
sys.exit(0 if passed == len(items) else 1)
