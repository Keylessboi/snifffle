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

test("a free limit relays the agent sideways, then to paid, inside one round", async () => {
  const models: string[] = []
  const caps: (string | undefined)[] = []
  let verdicts = 0
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    const model = args[args.indexOf("--model") + 1]!
    models.push(model)
    caps.push(opts.env.GODMODE_TASK_CAP_USD)
    if (model !== modelKey(paidModel) && !model.includes("#")) {
      const error = JSON.stringify({ type: "error", error: { type: "provider.free-limit", message: "Free usage limit reached", status: 429 } })
      return { code: 1, timedOut: false, stdout: error + "\n", stderr: "" }
    }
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
  assert.deepEqual(models, ["opencode/free-a", "opencode/free-b", "opencode-go/m#low"], "paid after free starts at level 1's effort")
  assert.deepEqual(result.rounds.map((r) => r.decision.level), [2], "the switch needs no new round")
  assert.deepEqual(caps, [undefined, undefined, "1"], "free rounds are never charged against task caps")
  assert.equal(verdicts, 1, "the budget is consulted only for the paid round")
})

test("every qualified free model is tried before paid, and limited free rounds do not use up rounds", async () => {
  const freeC: ModelRef = { providerID: "opencode-go", id: "free-c" }
  const models: string[] = []
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    const model = args[args.indexOf("--model") + 1]!
    models.push(model)
    if (model.startsWith("opencode/")) return { code: 1, timedOut: false, stdout: "", stderr: "Free usage limit reached" }
    writeFileSync(join(opts.cwd, "a.txt"), model === "opencode-go/free-c" ? "wrong\n" : "1\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const result = await solve(options(agent, { maxRounds: 2, freeFirst: { pick: () => freeA, fallbacks: () => [freeA, freeB, freeC] } }))
  assert.deepEqual(models, ["opencode/free-a", "opencode/free-b", "opencode-go/free-c", "opencode-go/m#low"])
  assert.equal(result.stopped, "verified", "two limited free rounds did not consume the two real rounds")
})

test("a timed-out agent is a real attempt: the model is not blamed and the run goes on", async () => {
  const failures: string[] = []
  const models: string[] = []
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    const model = args[args.indexOf("--model") + 1]!
    models.push(model)
    if (model === "opencode/free-a") return { code: null, timedOut: true, stdout: "", stderr: "" }
    writeFileSync(join(opts.cwd, "a.txt"), "1\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const result = await solve(options(agent, {
    maxRounds: 3, freeFirst: { pick: () => freeA, fallbacks: () => [freeA, freeB], recordFailure: (m) => failures.push(modelKey(m)) },
  }))
  assert.deepEqual(failures, [], "a timeout says nothing about the model")
  assert.deepEqual(models, ["opencode/free-a", "opencode-go/m#low"], "it moves to the paid retry like any failed attempt")
  assert.equal(result.stopped, "verified")
  // A paid agent that times out is retried too, instead of stopping as "all agents errored".
  let calls = 0
  const slow: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    if (++calls === 1) return { code: null, timedOut: true, stdout: "", stderr: "" }
    writeFileSync(join(opts.cwd, "a.txt"), "1\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const paid = await solve(options(slow, { maxRounds: 3 }))
  assert.equal(paid.stopped, "verified")
  assert.equal(paid.rounds.length, 2)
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

test("a failed round's lessons reach the next round through a read-only handover", async () => {
  const prompts: string[] = []
  const handoverPrompts: string[] = []
  let worker = 0
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    const prompt = args.at(-1)!
    if (args.includes("gm-researcher")) {
      handoverPrompts.push(prompt)
      return { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ type: "text", part: { id: "t", text: "1. Measured: writing 'wrong' fails the check." } }) + "\n" }
    }
    prompts.push(prompt)
    writeFileSync(join(opts.cwd, "a.txt"), ++worker === 1 ? "wrong\n" : "1\n")
    const tool = { type: "tool", part: { type: "tool", tool: "shell", state: { input: { command: "echo wrong > a.txt" }, output: "done" } } }
    return { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify(tool) + "\n" }
  }
  // The handover is paid here (no free model), and its cost counts against the task cap like any round.
  const result = await solve(options(agent, { maxRounds: 3, taskCapPercent: 5 }))
  assert.equal(result.stopped, "verified")
  assert.equal(handoverPrompts.length, 1, "one handover, after the one failed round")
  assert.match(handoverPrompts[0]!, /echo wrong > a\.txt/, "the summarizer sees the failed attempt's tool calls")
  assert.match(handoverPrompts[0]!, /research it in several kinds of source/)
  assert.doesNotMatch(prompts[0]!, /<handover>/)
  assert.match(prompts[1]!, /<handover>\n1\. Measured: writing 'wrong' fails the check\.\n<\/handover>/)
  worker = 0
  const off = await solve(options(agent, { maxRounds: 3, taskCapPercent: 5, carry: false }))
  assert.equal(off.stopped, "verified")
  assert.equal(handoverPrompts.length, 1, "carry: false skips the handover")
})

test("a model that becomes unavailable mid-task hands its live session to the next model", async () => {
  const calls: string[][] = []
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    calls.push(args)
    const model = args[args.indexOf("--model") + 1]!
    const session = JSON.stringify({ type: "step_start", sessionID: "ses_abc123", part: { type: "step-start" } })
    if (model === "opencode/free-a") {
      writeFileSync(join(opts.cwd, "a.txt"), "half\n")
      const error = JSON.stringify({ type: "error", sessionID: "ses_abc123", error: { type: "provider.free-limit", message: "Free usage limit reached", status: 429 } })
      return { code: 1, timedOut: false, stderr: "", stdout: `${session}\n${error}\n` }
    }
    assert.equal(readFileSync(join(opts.cwd, "a.txt"), "utf8"), "half\n", "the working directory is unchanged")
    writeFileSync(join(opts.cwd, "a.txt"), "1\n")
    return { code: 0, timedOut: false, stderr: "", stdout: `${session}\n` }
  }
  const failures: string[] = []
  const result = await solve(options(agent, {
    maxRounds: 1, freeFirst: { pick: () => freeA, fallbacks: () => [freeA], recordFailure: (m, kind) => failures.push(`${modelKey(m)} ${kind}`) },
  }))
  assert.equal(result.stopped, "verified")
  assert.equal(calls.length, 2)
  const second = calls[1]!
  assert.equal(second[second.indexOf("--session") + 1], "ses_abc123", "the same session continues")
  assert.equal(second[second.indexOf("--model") + 1], "opencode-go/m#low")
  assert.match(second.at(-1)!, /Continue the task from where you stopped/)
  assert.deepEqual(failures, ["opencode/free-a rate-limit"])
  assert.deepEqual(result.rounds[0]!.result.agents[0]!.models, ["opencode/free-a", "opencode-go/m#low"])
  assert.deepEqual(result.rounds[0]!.result.agents[0]!.errors, [], "the handed-over error does not mark the agent as failed")
})

test("relay details: byte offsets, the agent's own session, and no relay on stderr text alone", async () => {
  const { modelUnavailable, sessionOf } = await import("../src/god/runner.ts")
  assert.equal(sessionOf('{"sessionID":"ses_main1"}\n{"sessionID":"ses_child2"}'), "ses_main1")
  assert.equal(modelUnavailable('{"type":"provider.free-limit","status":429}'), true)
  assert.equal(modelUnavailable("AssertionError: expected 3 got 4"), false)
  const calls: string[] = []
  // A crash whose stderr mentions a rate limit is not a reason to switch models.
  const crash: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    calls.push(args[args.indexOf("--model") + 1]!)
    return { code: 1, timedOut: false, stdout: "", stderr: "test server said: 429 rate limit" }
  }
  await solve(options(crash, { maxRounds: 1, freeFirst: { pick: () => freeA, fallbacks: () => [freeA, freeB] } }))
  assert.equal(calls.filter((m) => m === "opencode/free-a").length, 1)
  // Non-ASCII output before a limit must not hide the limit's error event from the relay.
  const models: string[] = []
  const unicode: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    const model = args[args.indexOf("--model") + 1]!
    models.push(model)
    const text = JSON.stringify({ type: "text", sessionID: "ses_u1", part: { type: "text", text: "Résumé — naïve ✓ ".repeat(50) } })
    if (model === "opencode/free-a") {
      const error = JSON.stringify({ type: "error", sessionID: "ses_u1", error: { message: "Free usage limit reached", status: 429 } })
      return { code: 1, timedOut: false, stderr: "", stdout: `${text}\n${error}\n` }
    }
    if (model === "opencode/free-b") {
      const error = JSON.stringify({ type: "error", sessionID: "ses_u1", error: { message: "Too many requests", status: 429 } })
      return { code: 1, timedOut: false, stderr: "", stdout: `${text}\n${error}\n` }
    }
    writeFileSync(join(opts.cwd, "a.txt"), "1\n")
    return { code: 0, timedOut: false, stderr: "", stdout: `${text}\n` }
  }
  const result = await solve(options(unicode, { maxRounds: 1, freeFirst: { pick: () => freeA, fallbacks: () => [freeA, freeB] } }))
  assert.deepEqual(models, ["opencode/free-a", "opencode/free-b", "opencode-go/m#low"])
  assert.equal(result.stopped, "verified")
})
