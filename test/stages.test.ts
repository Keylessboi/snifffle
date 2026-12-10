import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { readPlan, runStages, stageArgs, statePath } from "../src/god/stages.ts"
import { realExec } from "../src/improve/pipeline.ts"

const tmp = () => mkdtempSync(join(tmpdir(), "gm-stages-"))

function repo(): string {
  const dir = tmp()
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a])
  git("init", "-q")
  git("config", "user.email", "owner@example.com")
  git("config", "user.name", "Owner")
  writeFileSync(join(dir, "README"), "game\n")
  git("add", "-A")
  git("commit", "-q", "-m", "start")
  return dir
}

function plan(r: string, extra: object = {}): string {
  const dir = tmp()
  const path = join(dir, "plan.json")
  writeFileSync(path, JSON.stringify({
    repo: r,
    stages: [
      { name: "encode", task: "Add the encoder tool.", verify: "test -f encode.out", verifyRo: ["checks"] },
      { name: "load", task: "Decompress on load.", verify: "test -f load.out", mounts: ["assets:/data"] },
      { name: "shader", task: "Decode in the shader.", verify: "test -f shader.out", gpu: true, rounds: 4 },
    ],
    ...extra,
  }))
  return path
}

test("a plan needs a check for every stage and distinct names", () => {
  const dir = tmp()
  const write = (o: object) => { const p = join(dir, `${Math.random()}.json`); writeFileSync(p, JSON.stringify(o)); return p }
  assert.throws(() => readPlan(write({ repo: ".", stages: [{ name: "a", task: "x" }] })), /needs a "verify" command/)
  assert.throws(() => readPlan(write({ repo: ".", stages: [{ name: "a", task: "x", verify: "true" }, { name: "a", task: "y", verify: "true" }] })), /two stages are named "a"/)
  assert.throws(() => readPlan(write({ repo: ".", stages: [] })), /non-empty/)
})

test("each stage's check also runs the earlier stages' checks, with their mounts and GPU", () => {
  const p = readPlan(plan("/r"))
  const first = stageArgs(p, 0)
  assert.equal(first[first.indexOf("--verify") + 1], "test -f encode.out")
  const last = stageArgs(p, 2)
  assert.equal(last[last.indexOf("--verify") + 1], "( test -f encode.out ) && ( test -f load.out ) && ( test -f shader.out )")
  assert.ok(last.includes("--gpu") && last.includes("--apply"))
  assert.match(last[last.indexOf("--mount") + 1]!, /\/assets:\/data$/)
  assert.match(last[last.indexOf("--verify-ro") + 1]!, /\/checks$/, "relative paths are taken from the plan's folder")
  assert.equal(last[last.indexOf("--rounds") + 1], "4")
  const alone = stageArgs(readPlan(plan("/r", { keepEarlier: false })), 2)
  assert.equal(alone[alone.indexOf("--verify") + 1], "test -f shader.out")
})

test("stages commit one by one, stop at the first failure and resume after it", async () => {
  const r = repo()
  const path = plan(r)
  let fail = "load"
  const calls: string[] = []
  const cli = async (args: string[]) => {
    const name = /test -f (\w+)\.out(?: \))?$/.exec(args[args.indexOf("--verify") + 1]!)![1]!
    calls.push(name)
    if (name === fail) return { code: 1, stdout: "check failed", stderr: "" }
    writeFileSync(join(r, `${name}.out`), "ok\n")
    return { code: 0, stdout: "", stderr: "" }
  }
  const first = await runStages(path, cli, realExec, () => {})
  assert.deepEqual(first, { passed: ["encode"], failed: "load", reason: "its check did not pass (check failed)" })
  const log = execFileSync("git", ["-C", r, "log", "--format=%an %s"]).toString()
  assert.match(log, /^Owner stage encode: Add the encoder tool\./, "committed under the owner's identity")
  fail = ""
  const second = await runStages(path, cli, realExec, () => {})
  assert.deepEqual(second, { passed: ["encode", "load", "shader"] })
  assert.deepEqual(calls, ["encode", "load", "load", "shader"], "encode is not solved again")
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(statePath(path), "utf8")).passed), ["encode", "load", "shader"])
})

test("a stage that applies nothing, or a dirty repository, stops the plan", async () => {
  const r = repo()
  const path = plan(r)
  const nothing = await runStages(path, async () => ({ code: 0, stdout: "", stderr: "" }), realExec, () => {})
  assert.deepEqual(nothing, { passed: [], failed: "encode", reason: "nothing was applied" })
  writeFileSync(join(r, "stray"), "x")
  const dirty = await runStages(path, async () => ({ code: 0, stdout: "", stderr: "" }), realExec, () => {})
  assert.match(dirty.reason!, /uncommitted changes/)
})
