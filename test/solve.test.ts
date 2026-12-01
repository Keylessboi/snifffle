import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkerCrashed, launch, type Launcher } from "../src/god/runner.ts"
import { failureSignature, solve, type SolveOptions } from "../src/god/solve.ts"
import type { RoundLog, RunLog } from "../src/runlog.ts"
import { loadConfig } from "../src/shared/config.ts"
import { modelKey, type ModelRef } from "../src/shared/types.ts"

process.env.GODMODE_STATE_DIR = mkdtempSync(join(tmpdir(), "gm-state-"))

function options(launcher: Launcher, over: Partial<SolveOptions> = {}): SolveOptions {
  const dir = mkdtempSync(join(tmpdir(), "gm-solve-"))
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir })
  git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t")
  writeFileSync(join(dir, "a.txt"), "0\n"); git("add", "-A"); git("commit", "-qm", "init")
  const ok = { maxLevel: 4 as const, allowPaid: true, reason: "ok", source: "ledger" as const }
  return {
    repo: dir, task: "make a.txt say 1", verify: "grep -qx 1 a.txt", model: { providerID: "opencode-go", id: "m" },
    paid: true, efforts: ["low", "high"], config: loadConfig(undefined), allowShell: false, apply: false, keep: false, maxRounds: 4, launcher,
    budget: { verdict: async () => ok, fitsEscalation: (async () => ({ fits: true, reason: "" })) as never, costOf: () => 0.1, recordTask: () => {} },
    ...over,
  }
}

const writer = (content: (call: number) => string, seen: string[][] = []): Launcher => {
  let calls = 0
  return async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    seen.push(args)
    writeFileSync(join(opts.cwd, "a.txt"), content(++calls))
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
}

test("a real failure retries once at the same level, then escalates effort and agent count", async () => {
  const seen: string[][] = []
  const result = await solve(options(writer(() => "wrong\n", seen), { maxRounds: 5 }))
  assert.equal(result.success, false)
  assert.deepEqual(result.rounds.map((r) => r.decision.level), [1, 1, 2, 2, 3])
  assert.deepEqual(result.rounds.map((r) => r.result.agents.length), [1, 1, 1, 1, 2])
  assert.ok(seen[0]!.includes("opencode-go/m#low"))
  assert.ok(seen[1]!.includes("opencode-go/m#low"))
  assert.ok(seen[2]!.includes("opencode-go/m#high"))
  assert.match(seen[1]!.at(-1)!, /previous round failed/)
})

test("it stops as soon as verification passes", async () => {
  const result = await solve(options(writer((n) => (n === 2 ? "1\n" : "x\n"))))
  assert.equal(result.stopped, "verified")
  assert.equal(result.rounds.length, 2)
})

test("a crashing acceptance check stops the run instead of paying for a stronger round", async () => {
  const checks = mkdtempSync(join(tmpdir(), "gm-checks-"))
  writeFileSync(join(checks, "check.py"), "raise BrokenPipeError\n")
  const result = await solve(options(writer(() => "1\n"), { verify: `python3 ${join(checks, "check.py")}`, verifyReadOnly: [checks] }))
  assert.equal(result.rounds.length, 1)
  assert.match(result.stopped, /check itself crashed/)
  assert.equal(checkerCrashed('Traceback (most recent call last):\n  File "/repo/tool.py", line 1\n', [checks]), false)
})

test("a later round continues from the failed attempt instead of starting over", async () => {
  const seen: string[] = []
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    const before = readFileSync(join(opts.cwd, "a.txt"), "utf8")
    seen.push(before)
    writeFileSync(join(opts.cwd, "a.txt"), before === "0\n" ? "half\n" : "1\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const result = await solve(options(agent))
  assert.deepEqual(seen, ["0\n", "half\n"])
  assert.equal(result.stopped, "verified")
})

const paidModel: ModelRef = { providerID: "opencode-go", id: "m" }
const freeA: ModelRef = { providerID: "opencode", id: "free-a" }
const freeB: ModelRef = { providerID: "opencode", id: "free-b" }

test("free-first fails on a free coder, then starts paid at level 1 from that patch", async () => {
  const seenModels: string[] = []
  const seenFiles: string[] = []
  const logged: RoundLog[] = []
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    seenModels.push(args[args.indexOf("--model") + 1]!)
    const before = readFileSync(join(opts.cwd, "a.txt"), "utf8")
    seenFiles.push(before)
    writeFileSync(join(opts.cwd, "a.txt"), before === "0\n" ? "wrong\n" : "1\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const result = await solve(options(agent, {
    startLevel: 2, maxRounds: 3, freeFirst: { pick: () => freeA, fallbacks: () => [freeA] },
    recordRun: (run) => logged.push(...run.rounds),
  }))
  assert.equal(result.stopped, "verified")
  assert.deepEqual(result.rounds.map((r) => r.decision.level), [2, 1])
  assert.deepEqual(seenModels, ["opencode/free-a", "opencode-go/m#low"])
  assert.deepEqual(seenFiles, ["0\n", "wrong\n"], "the paid round continues from the free patch")
  assert.deepEqual(logged.map((r) => [r.model, r.free]), [
    ["opencode/free-a", true], ["opencode-go/m", false],
  ])
})

test("a free limit or error moves sideways once, then to paid, without raising the level", async () => {
  const models: string[] = []
  const caps: (string | undefined)[] = []
  let verdicts = 0
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    const model = args[args.indexOf("--model") + 1]!
    models.push(model)
    caps.push(opts.env.GODMODE_TASK_CAP_USD)
    if (model !== modelKey(paidModel) && !model.includes("#")) return { code: 1, timedOut: false, stdout: "", stderr: "Free usage limit reached" }
    writeFileSync(join(opts.cwd, "a.txt"), "1\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const base = options(agent, {
    maxRounds: 4, startLevel: 2, taskCapPercent: 1,
    freeFirst: { pick: () => freeA, fallbacks: () => [freeA, freeB] },
  })
  base.budget.verdict = async () => {
    verdicts++
    return { maxLevel: 4, allowPaid: true, reason: "ok", source: "ledger" }
  }
  const result = await solve(base)
  assert.equal(result.stopped, "verified")
  assert.deepEqual(models, ["opencode/free-a", "opencode/free-b", "opencode-go/m#low"])
  assert.deepEqual(result.rounds.map((r) => r.decision.level), [2, 2, 1])
  assert.deepEqual(caps, [undefined, undefined, "1"], "free rounds are never charged against task caps")
  assert.equal(verdicts, 1, "the budget is consulted only for the paid round")
})

test("free-first is ignored without a verify command", async () => {
  const seen: string[][] = []
  const logged: RoundLog[] = []
  const result = await solve(options(writer(() => "1\n", seen), {
    verify: null, maxRounds: 1, freeFirst: { pick: () => freeA, fallbacks: () => [freeA] },
    recordRun: (run) => logged.push(...run.rounds),
  }))
  assert.equal(result.stopped, "no verify command")
  assert.ok(seen[0]!.includes("opencode-go/m#low"))
  assert.equal(logged[0]!.free, false)
})

test("parallel agents split the remaining task cap, since they cannot see each other's spending", async () => {
  const caps: number[] = []
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    caps.push(Number(opts.env.GODMODE_TASK_CAP_USD))
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  await solve(options(agent, { startLevel: 3, maxRounds: 1, taskCapPercent: 1 }))
  assert.deepEqual(caps, [0.5, 0.5])
})

test("an exhausted budget starts no agents", async () => {
  const base = options(writer(() => "1\n"))
  base.budget.verdict = async () => ({ maxLevel: 0, allowPaid: false, reason: "limit", source: "ledger" })
  const result = await solve(base)
  assert.equal(result.rounds.length, 0)
  assert.match(result.stopped, /budget/)
})

test("a rate limit stops the loop instead of escalating", async () => {
  const limited: Launcher = async (command, args, opts) => command === "sh" ? launch(command, args, opts)
    : { code: 1, timedOut: false, stdout: "", stderr: "Free usage limit reached" }
  const result = await solve(options(limited))
  assert.equal(result.rounds.length, 1)
  assert.equal(result.stopped, "model rate limit")
})

test("failure signatures ignore timings and paths", () => {
  assert.equal(failureSignature("fail in 3.2s at /tmp/a/x:10"), failureSignature("fail in 9s at /tmp/b/y:44"))
})

function checkerPatch(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gm-solve-patch-"))
  const file = join(dir, "p.patch")
  writeFileSync(file, `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-0\n+${content}\n`)
  return file
}

test("a checker that accepts bad patches stops solve before any model round", async () => {
  const launcher: Launcher = async (command, args, opts) => {
    if (command !== "sh") throw new Error("no model round should start")
    return launch(command, args, opts)
  }
  const logged: RunLog[] = []
  const result = await solve(options(launcher, {
    verify: "test -f a.txt", checkerGood: checkerPatch("1"), checkerBad: [checkerPatch("wrong")],
    recordRun: (run) => logged.push(run),
  }))
  assert.equal(result.rounds.length, 0)
  assert.match(result.stopped, /checker validation failed/)
  assert.match(result.stopped, /unmodified/)
  assert.equal(logged.length, 1)
  assert.equal(logged[0]!.rounds.length, 0)
})

test("a validated checker lets solve proceed with its normal round", async () => {
  const seen: string[][] = []
  const launcher: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    seen.push(args)
    writeFileSync(join(opts.cwd, "a.txt"), "1\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const result = await solve(options(launcher, {
    checkerGood: checkerPatch("1"), checkerBad: [checkerPatch("wrong")],
  }))
  assert.equal(result.stopped, "verified")
  assert.equal(seen.length, 1, "the checker itself starts no model round")
})
