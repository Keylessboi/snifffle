import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { launch, type Launcher } from "../src/god/runner.ts"
import type { SolveOptions } from "../src/god/solve.ts"
import { formatTrial, readTasks, runTrial, type TrialOptions } from "../src/god/trial.ts"
import type { RunLog } from "../src/runlog.ts"
import { loadConfig } from "../src/shared/config.ts"
import type { ModelRef } from "../src/shared/types.ts"

process.env.GODMODE_STATE_DIR = mkdtempSync(join(tmpdir(), "gm-trial-state-"))

const paid: ModelRef = { providerID: "opencode-go", id: "m" }
const free: ModelRef = { providerID: "opencode", id: "free" }

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "gm-trial-repo-"))
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir })
  git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t")
  writeFileSync(join(dir, "a.txt"), "0\n")
  git("add", "-A"); git("commit", "-qm", "init")
  return dir
}

function tasks(repos: string[]): string {
  const file = join(mkdtempSync(join(tmpdir(), "gm-trial-tasks-")), "tasks.json")
  writeFileSync(file, JSON.stringify(repos.map((dir) => ({ repo: dir, prompt: "make a.txt say 1", verify: "grep -qx 1 a.txt" }))))
  return file
}

const budget: SolveOptions["budget"] = {
  verdict: async () => ({ maxLevel: 4, allowPaid: true, reason: "ok", source: "ledger" }),
  fitsEscalation: (async () => ({ fits: true, reason: "" })) as never,
  costOf: () => 0.1, recordTask: () => {},
}

function options(launcher: Launcher, over: Partial<TrialOptions> = {}): TrialOptions {
  return {
    tasksFile: tasks([repo()]), model: paid, paid: true, repeats: 1,
    label: "smoke", config: loadConfig(undefined), budget, launcher, ...over,
  }
}

test("a paid trial records one fixed-model round per task and repeat, without applying patches", async () => {
  const dir = repo()
  const calls: string[][] = []
  const agent: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    calls.push(args)
    writeFileSync(join(opts.cwd, "a.txt"), "1\n")
    return { code: 0, timedOut: false, stdout: `${JSON.stringify({ type: "step_finish", part: { tokens: { input: 10, output: 2 } } })}\n`, stderr: "" }
  }
  const logged: RunLog[] = []
  const result = await runTrial(options(agent, { tasksFile: tasks([dir, dir]), repeats: 2, recordRun: (run) => logged.push(run) }))
  assert.deepEqual(result.rows.map((r) => [r.status, r.costUsd, r.steps]), [
    ["pass", 0.1, 1], ["pass", 0.1, 1], ["pass", 0.1, 1], ["pass", 0.1, 1],
  ])
  assert.deepEqual([result.totals.runs, result.totals.pass, result.totals.fail, result.totals.limited], [4, 4, 0, 0])
  assert.equal(result.totals.costUsd, 0.4)
  assert.equal(calls.length, 4, "no escalation or retries")
  for (const args of calls) assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", "opencode-go/m"])
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "0\n", "a trial never applies a patch")
  assert.equal(logged.length, 4)
  assert.ok(logged.every((run) => run.label === "smoke" && run.rounds.length === 1))
  const lines = formatTrial(result)
  assert.match(lines[0]!, /result\s+cost\s+steps/)
  assert.match(lines.at(-1)!, /total: 4 run\(s\), 4 pass, 0 fail, 0 limited, \$0\.4000, 4 steps/)
})

test("a free model's rate limit is limited, not a failed task, and costs nothing", async () => {
  const dir = repo()
  const limited: Launcher = async (command, args, opts) => command === "sh" ? launch(command, args, opts)
    : { code: 1, timedOut: false, stdout: "", stderr: "Free usage limit reached" }
  const logged: RunLog[] = []
  const result = await runTrial(options(limited, { model: free, paid: false, repeats: 2, tasksFile: tasks([dir]), recordRun: (run) => logged.push(run) }))
  assert.deepEqual(result.rows.map((r) => [r.status, r.costUsd]), [["limited", 0], ["limited", 0]])
  assert.equal(result.totals.limited, 2)
  assert.equal(result.totals.fail, 0)
  assert.ok(logged.every((run) => run.label === "smoke" && run.stopped === "model rate limit"))
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "0\n")
})

test("a trial arm can fix the effort; by default level 1 requests low", async () => {
  const efforts: (string | null)[] = []
  for (const effort of [undefined, "high"]) {
    const ok: Launcher = async (command, args, opts) => {
      if (command === "sh") return launch(command, args, opts)
      writeFileSync(join(opts.cwd, "a.txt"), "1\n")
      return { code: 0, timedOut: false, stdout: "", stderr: "" }
    }
    const logged: RunLog[] = []
    await runTrial(options(ok, { efforts: ["low", "high", "max"], ...(effort ? { effort } : {}), recordRun: (run) => logged.push(run) }))
    efforts.push(logged[0]!.rounds[0]!.effort)
  }
  assert.deepEqual(efforts, ["low", "high"])
})

test("a failing trial round runs once and does not escalate", async () => {
  const calls: string[][] = []
  const wrong: Launcher = async (command, args, opts) => {
    if (command === "sh") return launch(command, args, opts)
    calls.push(args)
    writeFileSync(join(opts.cwd, "a.txt"), "wrong\n")
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  const result = await runTrial(options(wrong))
  assert.deepEqual(result.rows.map((r) => [r.status, r.steps]), [["fail", 0]])
  assert.equal(calls.length, 1)
  assert.equal(result.totals.fail, 1)
})

test("task files are validated, and mounts accept either CLI strings or objects", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-trial-tasks-"))
  const file = join(dir, "tasks.json")
  writeFileSync(file, JSON.stringify([{ repo: "/r", prompt: "p", verify: "v", verifyRo: ["/checks"], mounts: [{ source: "/data", target: "/opt/data" }] }]))
  assert.deepEqual(readTasks(file)[0]!.mounts, [{ source: "/data", target: "/opt/data" }])
  writeFileSync(file, JSON.stringify([{ repo: "/r", verify: "v" }]))
  assert.throws(() => readTasks(file), /prompt/)
  writeFileSync(file, "[]")
  assert.throws(() => readTasks(file), /non-empty/)
})
