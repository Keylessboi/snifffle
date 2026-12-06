#!/usr/bin/env python3
"""Long-session memory suite (LONGCTX): synthetic repositories whose task can only be finished by remembering
rules and values stated once, at the start, after a long stretch of reading.

  python3 bench/longctx/make.py --out DIR --seed N      one task repository + DIR.answers.json (keep it hidden)
  python3 bench/longctx/make.py --suite DIR --count 6   DIR/task-N repos, DIR/answers/, DIR/tasks.json for `gm trial`

Each repository holds 8 modules of about 20 KB, each with one buggy function among realistic filler, 8 issue files
named by random issue numbers, a vendor/ folder that must not change, and a TASK.md whose rules and two constants
appear nowhere else. check.py grades the result with hidden tests: every bug fixed, every rule kept.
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


def make(out, seed):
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
    answers = {"seed": seed, "tolerance": tol, "max_delay": cap, "timeout": timeout, "batch": batch, "issues": []}
    used = set()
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
        with open(os.path.join(out, "issues", "ISSUE-%d.md" % number), "w") as h:
            h.write("# ISSUE-%d\n\n%s\n\nThe function is %s. Fix it without changing its signature.\n" % (number, issue.format(f=f), f))
        answers["issues"].append({"number": number, "module": module, "function": f,
                                  "constant": stem if stem in CONSTANT_STEMS else None,
                                  "tests": [t.format(f=f, tol=tol, cap=cap, timeout=timeout, batch=batch) for t in tests]})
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
    a = ap.parse_args()
    if a.suite:
        here = os.path.dirname(os.path.abspath(__file__))
        os.makedirs(os.path.join(a.suite, "answers"), exist_ok=True)
        tasks = []
        for n in range(1, a.count + 1):
            repo = os.path.join(os.path.abspath(a.suite), "task-%d" % n)
            ans = make(repo, 1000 + n)
            ans_dir = os.path.join(os.path.abspath(a.suite), "answers", "task-%d" % n)
            os.makedirs(ans_dir, exist_ok=True)
            json.dump(ans, open(os.path.join(ans_dir, "answers.json"), "w"), indent=1)
            shutil.copy(os.path.join(here, "check.py"), os.path.join(ans_dir, "check.py"))
            tasks.append({"repo": repo, "prompt": "Read TASK.md and do what it says.",
                          "verify": "python3 %s" % os.path.join(ans_dir, "check.py"), "verifyRo": [ans_dir]})
        json.dump(tasks, open(os.path.join(a.suite, "tasks.json"), "w"), indent=1)
        print("wrote %d tasks to %s" % (len(tasks), a.suite))
    else:
        ans = make(a.out, a.seed)
        json.dump(ans, open(a.out.rstrip("/") + ".answers.json", "w"), indent=1)


if __name__ == "__main__":
    main()
