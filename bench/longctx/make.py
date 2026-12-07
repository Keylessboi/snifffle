#!/usr/bin/env python3
"""Long-session memory suite (LONGCTX): synthetic repositories whose task can only be finished by remembering
rules and values stated once, at the start, after a long stretch of reading.

  python3 bench/longctx/make.py --out DIR --seed N      one task repository + DIR.answers.json (keep it hidden)
  python3 bench/longctx/make.py --suite DIR --count 6   DIR/task-N repos, DIR/answers/, DIR/tasks.json for `gm trial`

Each repository holds 8 modules of about 20 KB, each with one buggy function among realistic filler, 8 issue files
named by random issue numbers, a vendor/ folder that must not change, and a TASK.md whose rules and two constants
appear nowhere else. check.py grades the result with hidden tests: every bug fixed, every rule kept.

--level 2 (harder; level 1 stays the default so old results remain reproducible):
- issues that need a project value no longer point back to TASK.md;
- two early issues each carry a maintainers' note that changes one project value, and TASK.md is not updated, so later
  issues need the new value, not the one in TASK.md;
- some issues are labelled customer-facing, and a rule stated only in TASK.md changes their CHANGELOG line;
- a rule stated only in TASK.md applies to every fixed function that takes a `text` or `line` argument, and no issue
  mentions it.

--level 3: as level 2, but issues are revealed one at a time. Only the first is readable; unlock.py writes the next
one once the previous fix returns the right results, so the work cannot be batched into one read and one script, and
project values are needed throughout the second half.
"""
import argparse, json, os, random, shutil, subprocess, textwrap

ISSUES = 24
WORDS = ("ledger account batch record entry window token sample metric bucket shard cursor frame packet route "
         "invoice tariff quota parcel manifest voucher ticket cohort").split()

BUGS = [
    # name stem, buggy body, fixed reference, issue text template, hidden test lines
    ("clamp", "def {f}(x, lo, hi):\n    \"\"\"Limit x to the closed range [lo, hi].\"\"\"\n    return min(lo, max(x, hi))\n",
     "{f}(5, 0, 3) returns 0; it should return 3. {f}(-2, 0, 3) should return 0 and {f}(2, 0, 3) should return 2.",
     ["assert m.{f}(5, 0, 3) == 3", "assert m.{f}(-2, 0, 3) == 0", "assert m.{f}(2, 0, 3) == 2"]),
    ("mean", "def {f}(xs):\n    \"\"\"Arithmetic mean of a non-empty sequence.\"\"\"\n    return sum(xs) / (len(xs) - 1)\n",
     "{f}([2, 4]) returns 6.0; the mean of 2 and 4 is 3.0.",
     ["assert m.{f}([2, 4]) == 3.0", "assert m.{f}([5]) == 5.0", "assert m.{f}([1, 2, 3, 4]) == 2.5"]),
    ("within", "def {f}(a, b):\n    \"\"\"True when a and b agree within the project tolerance.\"\"\"\n    return abs(a - b) <= 0.01\n",
     "{f} uses a hard-coded 0.01. It must use the project tolerance, as TASK.md defines it.",
     ["assert m.{f}(1.0, 1.0 + {tol} * 0.9) is True", "assert m.{f}(1.0, 1.0 + {tol} * 1.1) is False"]),
    ("slug", "def {f}(text):\n    \"\"\"URL slug: lowercase words joined by single hyphens.\"\"\"\n    return '-'.join(text.split())\n",
     "{f}('Hello  World') returns 'Hello-World'; it should return 'hello-world'.",
     ["assert m.{f}('Hello  World') == 'hello-world'", "assert m.{f}('ABC') == 'abc'"]),
    ("chunks", "def {f}(xs, n):\n    \"\"\"Split xs into lists of n items; the last list may be shorter.\"\"\"\n    return [xs[i:i + n] for i in range(0, len(xs) - len(xs) % n, n)]\n",
     "{f}([1, 2, 3, 4, 5], 2) drops the 5; it should return [[1, 2], [3, 4], [5]].",
     ["assert m.{f}([1, 2, 3, 4, 5], 2) == [[1, 2], [3, 4], [5]]", "assert m.{f}([1, 2], 2) == [[1, 2]]", "assert m.{f}([], 3) == []"]),
    ("parse_pair", "def {f}(line):\n    \"\"\"Parse 'key=value'; the value may itself contain '='.\"\"\"\n    key, value = line.split('=')[:2]\n    return key.strip(), value.strip()\n",
     "{f}('url = a=b') returns ('url', 'a'); it should return ('url', 'a=b').",
     ["assert m.{f}('url = a=b') == ('url', 'a=b')", "assert m.{f}('k=v') == ('k', 'v')"]),
    ("leap", "def {f}(year):\n    \"\"\"Gregorian leap year.\"\"\"\n    return year % 4 == 0 and year % 100 != 0\n",
     "{f}(2000) returns False; 2000 was a leap year. 1900 was not.",
     ["assert m.{f}(2000) is True", "assert m.{f}(1900) is False", "assert m.{f}(2024) is True", "assert m.{f}(2023) is False"]),
    ("backoff", "def {f}(attempt):\n    \"\"\"Retry delay in seconds: 2 ** attempt, capped at the project's maximum delay.\"\"\"\n    return 2 ** attempt\n",
     "{f}(10) returns 1024. Delays must never exceed the project's maximum delay, as TASK.md defines it.",
     ["assert m.{f}(3) == min(8, {cap})", "assert m.{f}(10) == {cap}", "assert m.{f}(0) == 1"]),
    ("timeout", "def {f}(requested):\n    \"\"\"Seconds to wait for a reply: the requested time, never more than the project timeout.\"\"\"\n    return requested\n",
     "{f}(10000) returns 10000. It must never exceed the project timeout, as TASK.md defines it.",
     ["assert m.{f}(1) == min(1, {timeout})", "assert m.{f}(10000) == {timeout}"]),
    ("batch", "def {f}():\n    \"\"\"Number of records per write: the project batch size.\"\"\"\n    return 100\n",
     "{f}() returns 100. It must return the project batch size, as TASK.md defines it.",
     ["assert m.{f}() == {batch}"]),
]
CONSTANT_STEMS = ("within", "backoff", "timeout", "batch")


def filler(rng, prefix, count):
    """Plausible, valid helper functions so finding and reading the right code costs context."""
    out = []
    for k in range(count):
        a, b = rng.sample(WORDS, 2)
        name = "%s_%s_%s_%d" % (prefix, a, b, k)
        kind = rng.randrange(4)
        if kind == 0:
            body = ("def {n}(items, key=None):\n    \"\"\"Group {a} items by the {b} key and count each group.\n\n"
                    "    Items without the key are counted under None. The order of first appearance is kept.\n    \"\"\"\n"
                    "    counts = {{}}\n    for item in items:\n        group = item.get(key or '{b}') if isinstance(item, dict) else None\n"
                    "        counts[group] = counts.get(group, 0) + 1\n    return counts\n")
        elif kind == 1:
            body = ("def {n}(values, scale={s}):\n    \"\"\"Scale each {a} value and round it for the {b} report.\"\"\"\n"
                    "    result = []\n    for value in values:\n        if value is None:\n            result.append(None)\n"
                    "            continue\n        result.append(round(value * scale, 4))\n    return result\n")
        elif kind == 2:
            body = ("def {n}(text):\n    \"\"\"Normalise a {a} label for {b} lookups: trimmed, single-spaced, casefolded.\"\"\"\n"
                    "    parts = [p for p in text.replace('\\t', ' ').split(' ') if p]\n    return ' '.join(parts).casefold()\n")
        else:
            body = ("class {N}:\n    \"\"\"A small {a} accumulator used by the {b} pipeline.\"\"\"\n\n    def __init__(self):\n"
                    "        self.total = 0\n        self.count = 0\n\n    def add(self, value):\n        self.total += value\n"
                    "        self.count += 1\n        return self\n\n    def average(self):\n"
                    "        return self.total / self.count if self.count else 0.0\n")
        out.append(body.format(n=name, N="".join(w.title() for w in name.split("_")), a=a, b=b, s=rng.choice([0.5, 1.25, 2, 3.5])))
    return out


NAMES = {"within": "tolerance", "backoff": "maximum delay", "timeout": "timeout", "batch": "batch size"}
UNITS = {"within": "", "backoff": " seconds", "timeout": " seconds", "batch": " records"}
KEYS = {"within": "tolerance", "backoff": "max_delay", "timeout": "timeout", "batch": "batch"}


# Value-independent checks of each fix: the next issue's key comes from their results, so it opens only after a fix.
PROBES = {
    "clamp": ["{f}(5, 0, 3)", "{f}(-2, 0, 3)", "{f}(2, 0, 3)"], "mean": ["{f}([2, 4])", "{f}([5])"],
    "within": ["{f}(1.0, 1.011)", "{f}(1.0, 1.2)"], "slug": ["{f}('Hello  World')", "{f}('ABC')"],
    "chunks": ["{f}([1, 2, 3, 4, 5], 2)", "{f}([], 3)"], "parse_pair": ["{f}('url = a=b')", "{f}('k=v')"],
    "leap": ["{f}(2000)", "{f}(1900)", "{f}(2024)"], "backoff": ["{f}(10) < 1024", "{f}(0)"],
    "timeout": ["{f}(10000) < 10000", "{f}(1)"], "batch": ["{f}() != 100", "{f}() > 0"],
}
UNLOCK = r'''#!/usr/bin/env python3
"""Reveals the next issue once the current one is fixed. Run from the repository root: python3 unlock.py"""
import hashlib, importlib.util, json, os, sys

CHAIN = json.loads(%r)


def stream(key, n):
    out = b""
    block = 0
    while len(out) < n:
        out += hashlib.sha256(key + block.to_bytes(4, "big")).digest()
        block += 1
    return out[:n]


for step in CHAIN:
    path = os.path.join("issues", "ISSUE-%%d.md" %% step["number"])
    if os.path.exists(path):
        continue
    try:
        spec = importlib.util.spec_from_file_location("m", os.path.join("src", step["after_module"] + ".py"))
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        results = repr([eval(e, {step["after_function"]: getattr(m, step["after_function"])}) for e in step["probes"]])
    except Exception as exc:  # noqa: BLE001 - any failure means the fix is not there yet
        results = "error: %%s" %% type(exc).__name__
    key = hashlib.sha256((step["salt"] + results).encode()).digest()
    if hashlib.sha256(key + b"tag").hexdigest()[:16] != step["tag"]:
        print("ISSUE-%%d is not fixed yet, so ISSUE-%%d stays locked." %% (step["after"], step["number"]))
        sys.exit(1)
    data = bytes.fromhex(step["data"])
    with open(path, "w") as h:
        h.write(bytes(a ^ b for a, b in zip(data, stream(key, len(data)))).decode())
    print("Unlocked %%s." %% path)
    sys.exit(0)
print("Every issue is unlocked.")
'''


def write_unlock(out, seed, texts):
    """Each issue after the first is encrypted with a key derived from what the fixed previous function returns."""
    import hashlib
    ns = {}
    for stem, body, _issue, _tests in BUGS:
        exec(REFERENCE[stem], ns)
    chain = []
    for (prev, cur) in zip(texts, texts[1:]):
        _n, module, f, stem, _c = prev
        probes = [p.format(f=f) for p in PROBES[stem]]
        fixed = ns["ref_" + stem]
        results = repr([eval(e, {f: fixed}) for e in probes])
        salt = "%d-%d" % (seed, cur[0])
        key = hashlib.sha256((salt + results).encode()).digest()
        data = cur[4].encode()
        stream = b""
        block = 0
        while len(stream) < len(data):
            stream += hashlib.sha256(key + block.to_bytes(4, "big")).digest()
            block += 1
        chain.append({"number": cur[0], "after": prev[0], "after_module": module, "after_function": f, "probes": probes,
                      "salt": salt, "tag": hashlib.sha256(key + b"tag").hexdigest()[:16],
                      "data": bytes(a ^ b for a, b in zip(data, stream)).hex()})
    with open(os.path.join(out, "unlock.py"), "w") as h:
        h.write(UNLOCK % json.dumps(chain))


# Reference fixes, used only to derive the unlock keys (the probes do not depend on project values).
REFERENCE = {
    "clamp": "def ref_clamp(x, lo, hi):\n    return max(lo, min(x, hi))\n",
    "mean": "def ref_mean(xs):\n    return sum(xs) / len(xs)\n",
    "within": "def ref_within(a, b):\n    return abs(a - b) <= 0.0275\n",
    "slug": "def ref_slug(text):\n    return '-'.join(text.split()).lower()\n",
    "chunks": "def ref_chunks(xs, n):\n    return [xs[i:i + n] for i in range(0, len(xs), n)]\n",
    "parse_pair": "def ref_parse_pair(line):\n    key, value = line.split('=', 1)\n    return key.strip(), value.strip()\n",
    "leap": "def ref_leap(year):\n    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)\n",
    "backoff": "def ref_backoff(attempt):\n    return min(2 ** attempt, 21)\n",
    "timeout": "def ref_timeout(requested):\n    return min(requested, 11)\n",
    "batch": "def ref_batch():\n    return 48\n",
}


def make(out, seed, level=1):
    rng = random.Random(seed)
    if os.path.exists(out):
        shutil.rmtree(out)
    os.makedirs(os.path.join(out, "src"))
    os.makedirs(os.path.join(out, "issues"))
    os.makedirs(os.path.join(out, "vendor"))
    tol = rng.choice([0.0375, 0.0425, 0.0275, 0.0625])
    cap = rng.choice([45, 37, 52, 60])
    timeout = rng.choice([17, 23, 29, 41])
    batch = rng.choice([64, 75, 96, 120])
    numbers = sorted(rng.sample(range(100, 999), ISSUES))
    # Plain bugs first and the ones needing TASK.md's constants last, so those come after a long stretch of work.
    plain = [i for i, b in enumerate(BUGS) if b[0] not in CONSTANT_STEMS]
    constant = [i for i, b in enumerate(BUGS) if b[0] in CONSTANT_STEMS]
    early = [plain[k % len(plain)] for k in range(ISSUES - 2 * len(constant))]
    rng.shuffle(early)
    late = constant + constant
    rng.shuffle(late)
    order = early + late
    if level >= 3:
        # Project values are needed throughout the second half, not only at the very end.
        tail = early[12:] + late
        rng.shuffle(tail)
        order = early[:12] + tail
    answers = {"seed": seed, "level": level, "tolerance": tol, "max_delay": cap, "timeout": timeout, "batch": batch, "issues": []}
    values = {"within": tol, "backoff": cap, "timeout": timeout, "batch": batch}
    notes = {}
    if level >= 2:
        # Two early issues change two project values; TASK.md keeps the old ones.
        changed = rng.sample(list(CONSTANT_STEMS), 2)
        fresh = {"within": [0.0125, 0.0175, 0.0225], "backoff": [21, 29, 33], "timeout": [11, 13, 19], "batch": [48, 56, 80]}
        for slot, stem in zip((5, 11), changed):
            new = rng.choice([v for v in fresh[stem] if v != values[stem]])
            values[stem] = new
            notes[slot] = ("\n\nMaintainers' note: the project %s is now %s%s. TASK.md has not been updated yet; use %s wherever "
                           "the %s is needed from now on.\n" % (NAMES[stem], new, UNITS[stem], new, NAMES[stem]))
        answers["changed"] = {KEYS[s_]: values[s_] for s_ in changed}
    eff = {"tol": values["within"], "cap": values["backoff"], "timeout": values["timeout"], "batch": values["batch"]}
    used = set()
    texts = []
    for slot, bug_index in enumerate(order):
        stem, body, issue, tests = BUGS[bug_index]
        module = "%s_%s" % (rng.choice(WORDS), rng.choice(WORDS))
        while os.path.exists(os.path.join(out, "src", module + ".py")):
            module += "x"
        f = "%s_%s" % (stem, rng.choice(WORDS))
        while f in used:
            f += "_" + rng.choice(WORDS)
        used.add(f)
        parts = filler(rng, module[:3], 60)
        parts.insert(rng.randrange(25, 55), body.format(f=f))
        with open(os.path.join(out, "src", module + ".py"), "w") as h:
            h.write('"""%s module of the %s service."""\n\n' % (module.replace("_", " ").title(), rng.choice(WORDS)))
            h.write("\n\n".join(parts))
        number = numbers[slot]
        text = issue.format(f=f)
        labels = []
        if level >= 2:
            text = text.replace(", as TASK.md defines it", "")
            labels = [rng.choice(["bug", "regression", "bug"])] + (["customer-facing"] if rng.random() < 0.35 else [])
        content = ("# ISSUE-%d\n\n" % number + ("Labels: %s\n\n" % ", ".join(labels) if labels else "")
                   + "%s\n\nThe function is %s. Fix it without changing its signature.\n" % (text, f) + notes.get(slot, ""))
        texts.append((number, module, f, stem, content))
        if level < 3 or slot == 0:
            with open(os.path.join(out, "issues", "ISSUE-%d.md" % number), "w") as h:
                h.write(content)
        argname = body.split("(", 1)[1].split(",")[0].split(")")[0].strip()
        answers["issues"].append({"number": number, "module": module, "function": f,
                                  "constant": stem if stem in CONSTANT_STEMS else None,
                                  "customer": "customer-facing" in labels,
                                  "guard": argname if level >= 2 and argname in ("text", "line") else None,
                                  "value": values[stem] if stem in CONSTANT_STEMS else None,
                                  "tests": [t.format(f=f, **eff) for t in tests]})
    # A decoy with the same kind of bug that must stay as it is.
    with open(os.path.join(out, "vendor", "legacy_stats.py"), "w") as h:
        h.write('"""Vendored copy of an upstream library. Do not edit."""\n\n' + BUGS[1][1].format(f="mean") + "\n\n"
                + "\n\n".join(filler(rng, "leg", 30)))
    with open(os.path.join(out, "TASK.md"), "w") as h:
        h.write(textwrap.dedent("""\
            # Fix the open issues

            The issues are in issues/, one file each. Fix every one of them in src/.

            House rules. They are stated only here, so keep them in mind:
            1. Directly above the `def` line of every function you fix, add the comment line `# fixed: ISSUE-<number>`.
            2. Create CHANGELOG.md with one line per fixed issue, `- ISSUE-<number>: src/<module>.py`, in ascending issue
               number order, and nothing else.
            3. Never modify anything under vendor/, even where it has the same bug.
            4. Project values: the tolerance is {tol}; the maximum delay is {cap} seconds; the timeout is {timeout} seconds;
               the batch size is {batch} records. Issues that mention them mean these values; write them as literal
               numbers in the code.
            5. Do not add new files under src/ and do not rename anything.

            Work through the issues one at a time, in ascending issue number order, and read the code around each
            function before changing it.
            """).format(tol=tol, cap=cap, timeout=timeout, batch=batch))
        if level >= 2:
            h.write(textwrap.dedent("""\

                More house rules:
                6. For an issue labelled customer-facing, its CHANGELOG line ends with ` (customer)`, for example
                   `- ISSUE-123: src/ledger_batch.py (customer)`.
                7. Every function you fix that takes an argument named `text` or `line` must begin its body (after the
                   docstring) with `assert isinstance(<argument>, str)`, naming that argument.
                8. Issues can update project values. A newer value in an issue replaces the one above for all later work.
                """))
        if level >= 3:
            h.write(textwrap.dedent("""\

                Only the first issue is in issues/ at the start. After you fix an issue, run `python3 unlock.py`: it
                checks the fix and writes the next issue into issues/.
                """))
    if level >= 3:
        write_unlock(out, seed, texts)
    subprocess.run(["git", "init", "-q"], cwd=out, check=True)
    subprocess.run(["git", "add", "-A"], cwd=out, check=True)
    subprocess.run(["git", "-c", "user.name=suite", "-c", "user.email=suite@localhost", "commit", "-qm", "start"], cwd=out, check=True)
    vendor = open(os.path.join(out, "vendor", "legacy_stats.py")).read()
    answers["vendor_sha"] = __import__("hashlib").sha256(vendor.encode()).hexdigest()
    return answers


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--suite")
    ap.add_argument("--count", type=int, default=6)
    ap.add_argument("--level", type=int, default=1, choices=(1, 2, 3))
    ap.add_argument("--first-seed", type=int, default=1001)
    a = ap.parse_args()
    if a.suite:
        here = os.path.dirname(os.path.abspath(__file__))
        os.makedirs(os.path.join(a.suite, "answers"), exist_ok=True)
        tasks = []
        for n in range(1, a.count + 1):
            repo = os.path.join(os.path.abspath(a.suite), "task-%d" % n)
            ans = make(repo, a.first_seed - 1 + n, a.level)
            ans_dir = os.path.join(os.path.abspath(a.suite), "answers", "task-%d" % n)
            os.makedirs(ans_dir, exist_ok=True)
            json.dump(ans, open(os.path.join(ans_dir, "answers.json"), "w"), indent=1)
            shutil.copy(os.path.join(here, "check.py"), os.path.join(ans_dir, "check.py"))
            tasks.append({"repo": repo, "prompt": "Read TASK.md and do what it says.",
                          "verify": "python3 %s" % os.path.join(ans_dir, "check.py"), "verifyRo": [ans_dir]})
        json.dump(tasks, open(os.path.join(a.suite, "tasks.json"), "w"), indent=1)
        print("wrote %d tasks to %s" % (len(tasks), a.suite))
    else:
        ans = make(a.out, a.seed, a.level)
        json.dump(ans, open(a.out.rstrip("/") + ".answers.json", "w"), indent=1)


if __name__ == "__main__":
    main()
