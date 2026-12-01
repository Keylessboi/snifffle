import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkChecker, checkerTable, type CheckerOptions } from "../src/god/checker.ts"
import { launch, type Launcher } from "../src/god/runner.ts"

process.env.GODMODE_STATE_DIR = mkdtempSync(join(tmpdir(), "gm-checker-state-"))

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "gm-checker-repo-"))
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir })
  git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t")
  writeFileSync(join(dir, "answer.txt"), "wrong\n")
  git("add", "-A"); git("commit", "-qm", "init")
  return dir
}

/** A real patch, kept outside the repository so the tree stays clean. */
function patchFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gm-checker-patch-"))
  const file = join(dir, "p.patch")
  writeFileSync(file, `diff --git a/answer.txt b/answer.txt\n--- a/answer.txt\n+++ b/answer.txt\n@@ -1 +1 @@\n-wrong\n+${content}\n`)
  return file
}

/** The check runs for real; no agent command is ever issued. */
const modelCalls: string[][] = []
const fake: Launcher = async (command, args, options) => {
  if (command !== "sh") { modelCalls.push(args); throw new Error("checker validation called a model") }
  return launch(command, args, options)
}

function options(over: Partial<CheckerOptions> = {}): CheckerOptions {
  return {
    repo: repo(), verify: "grep -qx right answer.txt", patches: { good: patchFile("right"), bad: [patchFile("almost")] },
    launcher: fake, timeoutMs: 20_000, ...over,
  }
}

test("a good checker passes the known-good patch and rejects no change and bad patches", async () => {
  modelCalls.length = 0
  const result = await checkChecker(options())
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.rows.map((r) => [r.label, r.expected, r.verified]), [
    ["unmodified", "fail", false], ["good patch", "pass", true], ["bad patch 1", "fail", false],
  ])
  assert.deepEqual(modelCalls, [], "no model round is started")
  const table = checkerTable(result).join("\n")
  assert.match(table, /unmodified\s+fail\s+fail\s+ok/)
  assert.match(table, /good patch\s+pass\s+pass\s+ok/)
  assert.match(table, /checker ok/)
})

test("a check that passes without any change is rejected", async () => {
  const result = await checkChecker(options({ verify: "true" }))
  assert.equal(result.ok, false)
  assert.match(result.reason, /unmodified/)
  assert.match(checkerTable(result).join("\n"), /unmodified\s+fail\s+pass\s+FAIL/)
})

test("a check that lets a bad patch through is rejected", async () => {
  const result = await checkChecker(options({ verify: "! grep -qx wrong answer.txt" }))
  assert.equal(result.ok, false)
  assert.match(result.reason, /bad patch 1/)
  assert.deepEqual(result.rows.map((r) => r.verified), [false, true, true])
})

test("patch files kept inside the project do not make the repository dirty", async () => {
  const dir = repo()
  writeFileSync(join(dir, "good.patch"), `diff --git a/answer.txt b/answer.txt\n--- a/answer.txt\n+++ b/answer.txt\n@@ -1 +1 @@\n-wrong\n+right\n`)
  const result = await checkChecker(options({ repo: dir, patches: { good: join(dir, "good.patch"), bad: [] } }))
  assert.equal(result.ok, true, result.reason)
})

test("a good patch that does not apply is reported, not silently ignored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-checker-patch-"))
  const stale = join(dir, "p.patch")
  writeFileSync(stale, "diff --git a/answer.txt b/answer.txt\n--- a/answer.txt\n+++ b/answer.txt\n@@ -1 +1 @@\n-missing\n+right\n")
  const result = await checkChecker(options({ patches: { good: stale, bad: [] } }))
  assert.equal(result.ok, false)
  assert.match(result.reason, /good patch/)
})
