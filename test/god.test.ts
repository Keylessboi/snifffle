import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { applyPatch, cleanup, launch, parseRunOutput, runRound, scrubEnv, type Launcher } from "../src/god/runner.ts"

process.env.GODMODE_STATE_DIR = mkdtempSync(join(tmpdir(), "gm-state-"))

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "gm-repo-"))
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir })
  git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t")
  writeFileSync(join(dir, "answer.txt"), "wrong\n")
  git("add", "-A"); git("commit", "-qm", "init")
  return dir
}

/** agent-1 writes a wrong answer, agent-2 a right one; verify runs for real. */
const fakeAgents: Launcher = async (command, args, options) => {
  if (command === "sh") return launch(command, args, options)
  const actor = options.env.GODMODE_ACTOR
  writeFileSync(join(options.cwd, "answer.txt"), actor === "agent-2" ? "right\n" : "still wrong\n")
  return { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ type: "step_finish", part: { tokens: { input: 10, output: 2, cache: { read: 5 } } } }) }
}

const base = { task: "fix answer.txt", agents: 2, model: { providerID: "opencode" as const, id: "m" }, allowShell: false, timeoutMs: 20_000, launcher: fakeAgents }

test("only a verified patch wins and can be applied; the source tree is untouched until then", async () => {
  const dir = repo()
  const result = await runRound({ ...base, repo: dir, verify: "grep -qx right answer.txt" })
  assert.equal(result.winner?.actor, "agent-2")
  assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), "wrong\n")
  assert.equal(result.agents[0]!.verified, false)
  assert.equal(result.agents[0]!.tokens.cacheRead, 5)
  await assert.rejects(applyPatch(dir, result.runDir, result.agents[0]!))
  await applyPatch(dir, result.runDir, result.winner!)
  assert.equal(readFileSync(join(dir, "answer.txt"), "utf8"), "right\n")
  await cleanup(dir, result)
  assert.equal(execFileSync("git", ["worktree", "list"], { cwd: dir }).toString().trim().split("\n").length, 1)
})

test("without a verify command nothing is auto-selected", async () => {
  const result = await runRound({ ...base, repo: repo(), verify: null })
  assert.equal(result.winner, null)
})

test("a dirty repository is refused", async () => {
  const dir = repo()
  writeFileSync(join(dir, "new.txt"), "x")
  await assert.rejects(runRound({ ...base, repo: dir, verify: null }), /uncommitted/)
})

test("timeouts kill the whole process group", async () => {
  const started = Date.now()
  const result = await launch("sh", ["-c", "sleep 30 & sleep 30"], { cwd: tmpdir(), env: process.env, timeoutMs: 300 })
  assert.equal(result.timedOut, true)
  assert.ok(Date.now() - started < 5000)
})

test("the Go key is not inherited, and junk output lines are ignored", () => {
  assert.equal(scrubEnv({ OPENCODE_GO_API_KEY: "k", PATH: "p" }).OPENCODE_GO_API_KEY, undefined)
  assert.equal(parseRunOutput("not json\n{\"type\":\"error\",\"error\":\"boom\"}\n").errors.length, 1)
})

test("stopping the harness also stops the agents it launched", async () => {
  const { spawn } = await import("node:child_process")
  const marker = `gm-orphan-${process.pid}-${Date.now()}`
  const runner = new URL("../src/god/runner.ts", import.meta.url).href
  const script = `import { launch } from ${JSON.stringify(runner)}; launch("sh", ["-c", "exec -a ${marker} sleep 60"], { cwd: "/tmp", env: process.env, timeoutMs: 60000 })`
  const harness = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" })
  const running = () => execFileSync("ps", ["-eo", "args"]).toString().includes(marker)
  for (let i = 0; i < 50 && !running(); i++) await new Promise((r) => setTimeout(r, 100))
  assert.ok(running(), "the child should have started")
  harness.kill("SIGTERM")
  await new Promise((r) => harness.on("exit", r))
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(running(), false)
})

test("a patch larger than any output buffer is collected from a file and verified (PERF-5)", async () => {
  const dir = repo()
  const big: Launcher = async (command, args, options) => {
    if (command === "sh") return launch(command, args, options)
    const { randomBytes } = await import("node:crypto")
    writeFileSync(join(options.cwd, "big.bin"), randomBytes(70 * 1024 * 1024))
    return { code: 0, timedOut: false, stderr: "", stdout: "" }
  }
  const result = await runRound({ ...base, agents: 1, repo: dir, launcher: big, allowBinary: true, verify: "test $(wc -c < big.bin) -eq 73400320" })
  const run = result.agents[0]!
  assert.equal(run.rejected, null)
  assert.deepEqual(run.binaryFiles, ["big.bin"])
  assert.ok(run.patchBytes > 64 * 1024 * 1024)
  assert.equal(run.patch, "")
  assert.equal(run.verified, true)
  assert.equal(result.winner?.actor, "agent-1")
  await cleanup(dir, result)
})

test("a tree whose changes cannot be collected is rejected with the reason and kept by cleanup", async () => {
  const dir = repo()
  const { chmodSync, existsSync, mkdirSync } = await import("node:fs")
  const locked: Launcher = async (command, args, options) => {
    if (command === "sh") return launch(command, args, options)
    mkdirSync(join(options.cwd, "locked")); writeFileSync(join(options.cwd, "locked", "work.txt"), "paid for\n")
    chmodSync(join(options.cwd, "locked"), 0o000)
    return { code: 0, timedOut: false, stderr: "", stdout: "" }
  }
  const result = await runRound({ ...base, agents: 1, repo: dir, launcher: locked, verify: "true" })
  const run = result.agents[0]!
  assert.match(run.rejected ?? "", /^its changes could not be collected: /)
  assert.equal(run.verified, false)
  await cleanup(dir, result)
  assert.ok(existsSync(join(run.worktree, "locked")))
  chmodSync(join(run.worktree, "locked"), 0o755)
})
