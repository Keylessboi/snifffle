import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkerCrashed, launch, type Launcher } from "../src/god/runner.ts"
import { failureSignature, solve, type SolveOptions } from "../src/god/solve.ts"
import { loadConfig } from "../src/shared/config.ts"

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

test("failure feeds back and escalates effort, then agent count", async () => {
  const seen: string[][] = []
  const result = await solve(options(writer(() => "wrong\n", seen), { maxRounds: 3 }))
  assert.equal(result.success, false)
  assert.deepEqual(result.rounds.map((r) => r.decision.level), [1, 2, 3])
  assert.equal(result.rounds[2]!.result.agents.length, 2)
  assert.ok(seen[0]!.includes("opencode-go/m#low"))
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
