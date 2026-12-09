import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { lateRereads, notice, shellReads, traceFromAgentLog, traceFromSessionLog, type SessionTrace } from "../src/improve/notice.ts"
import { libraryBrief, loadLibrary } from "../src/improve/library.ts"
import { runImprove, realExec, flatCost, verdict, pooled, HELD_OUT, LONGCTX_PRESSURE, type Exec, type ArmResult } from "../src/improve/pipeline.ts"
import { Asker, askNote, lastUserText, SessionTracer, userSaid } from "../src/improve/session.ts"
import { collectTraces, loadState, pending, recordAnswer, shouldAsk } from "../src/improve/state.ts"

const roots: string[] = []
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }) })
const tmp = () => { const r = mkdtempSync(join(tmpdir(), "gm-improve-")); roots.push(r); return r }
const NOW = Date.UTC(2026, 11, 6)

function trace(id: string, over: Partial<SessionTrace> = {}): SessionTrace {
  return { id, source: "run", endedAt: NOW - 3600_000, steps: 200, peakTokens: 150_000, reads: [], wallSeconds: 3600, waitSeconds: 0, compactions: 0, ...over }
}
const forgetful = (id: string) => trace(id, { reads: [{ path: "/w/agent-1/TASK.md", step: 1 }, { path: "a.py", step: 5 }, { path: "TASK.md", step: 120 }, { path: "a.py", step: 90 }] })

test("late re-reads are reads of the same file 30+ steps after its last read", () => {
  const late = lateRereads(forgetful("s"))
  assert.deepEqual(late.map((r) => [r.path, r.gap]), [["TASK.md", 119], ["a.py", 85]])
  assert.deepEqual(lateRereads(trace("s", { reads: [{ path: "x", step: 1 }, { path: "x", step: 20 }] })), [])
})

test("shell reads count cat, head, tail and sed -n of files, not writes or other commands", () => {
  assert.deepEqual(shellReads("cat TASK.md && sed -n 1,40p src/a.py | head"), ["TASK.md", "src/a.py"])
  assert.deepEqual(shellReads("sed -i s/a/b/ x.py; cat > out.txt <<EOF\nhi\nEOF\npython3 run.py"), ["out.txt"].filter(() => false))
  assert.deepEqual(shellReads("tail -n 20 build.log"), ["build.log"])
})

test("forgetting needs two long sessions with late re-reads; the question is in plain words", () => {
  assert.deepEqual(notice([forgetful("a")], NOW), [])
  assert.deepEqual(notice([forgetful("a"), trace("b")], NOW), [])
  const [f] = notice([forgetful("a"), forgetful("b"), trace("c", { peakTokens: 20_000, reads: forgetful("x").reads })], NOW)
  assert.equal(f!.id, "forgetting-long-sessions")
  assert.equal(f!.evidence.length, 2)
  assert.match(f!.question, /^I noticed that in 2 of our recent long sessions .* Would you like me to run tests, research a solution and open an upstream PR\?$/)
  assert.match(f!.evidence[0]!.detail, /task instructions re-read 1 time/)
})

test("old sessions fall out of the window; waiting needs a third of the time on jobs in two sessions", () => {
  assert.deepEqual(notice([forgetful("a"), { ...forgetful("b"), endedAt: NOW - 20 * 86_400_000 }], NOW), [])
  const found = notice([trace("a", { waitSeconds: 1500 }), trace("b", { waitSeconds: 2000 })], NOW)
  assert.equal(found[0]!.id, "waiting-on-jobs")
})

test("traces come from agent logs and from the plugin's session log", () => {
  const log = [
    { type: "step_finish", timestamp: 1000, part: { tokens: { input: 5000, cache: { read: 95_000 } } } },
    { type: "tool_use", timestamp: 2000, part: { tool: "shell", state: { input: { command: "cat TASK.md" } } } },
    { type: "tool_use", timestamp: 3000, part: { tool: "read", state: { input: { path: "/r/a.py" } } } },
    { type: "tool_use", timestamp: 3500, part: { tool: "context_collapse", state: { input: {} } } },
  ].map((e) => JSON.stringify(e)).join("\n")
  const t = traceFromAgentLog("run/agent-1", log, 42)
  assert.equal(t.peakTokens, 100_000)
  assert.deepEqual(t.reads.map((r) => r.path), ["TASK.md", "/r/a.py"])
  assert.equal(t.compactions, 1)
  assert.equal(t.wallSeconds, 2.5)
  assert.equal(t.waitSeconds, 42)

  const root = tmp()
  const tracer = new SessionTracer(root)
  tracer.request("ses_1", [{ role: "user", content: "x".repeat(300) }])
  tracer.tool("ses_1", "read", { path: "a.py" })
  tracer.tool("ses_1", "shell", { command: "sleep 200" }, 200)
  tracer.compaction("ses_1")
  tracer.request("../evil", [])
  const s = traceFromSessionLog("ses_1", readFileSync(join(root, "sessions", "ses_1.jsonl"), "utf8"))
  assert.equal(s.steps, 1)
  assert.ok(s.peakTokens > 100)
  assert.deepEqual(s.reads.map((r) => r.path), ["a.py"])
  assert.equal(s.waitSeconds, 200)
  assert.equal(s.compactions, 1)
})

test("asking: once, later after three days, no only when the pattern has doubled, never is final", () => {
  const [f] = notice([forgetful("a"), forgetful("b")], NOW)
  assert.equal(shouldAsk(f!, undefined, NOW), true)
  let state = recordAnswer({}, f!, "later", NOW)
  assert.equal(shouldAsk(f!, state[f!.id], NOW + 86_400_000), false)
  assert.equal(shouldAsk(f!, state[f!.id], NOW + 4 * 86_400_000), true)
  state = recordAnswer(state, f!, "no", NOW)
  assert.equal(shouldAsk(f!, state[f!.id], NOW), false)
  assert.equal(shouldAsk({ ...f!, strength: f!.strength * 2 }, state[f!.id], NOW), true)
  state = recordAnswer(state, f!, "never", NOW)
  assert.equal(shouldAsk({ ...f!, strength: 1e9 }, state[f!.id], NOW), false)
  assert.equal(shouldAsk(f!, recordAnswer({}, f!, "yes", NOW)[f!.id], NOW), false)
})

function rootWithForgetfulRuns(): string {
  const root = tmp()
  for (const run of ["r1", "r2"]) {
    mkdirSync(join(root, "runs", run), { recursive: true })
    const events = [{ type: "step_finish", timestamp: NOW - 7200_000, part: { tokens: { input: 150_000 } } }]
    for (let step = 0; step < 130; step++) {
      if (step === 0 || step === 125) events.push({ type: "tool_use", timestamp: NOW - 7000_000 + step, part: { tool: "read", state: { input: { path: "TASK.md" } } } } as any)
      events.push({ type: "step_finish", timestamp: NOW - 3600_000 + step, part: { tokens: { input: 1000 } } })
    }
    writeFileSync(join(root, "runs", run, "agent-1.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"))
  }
  return root
}

test("an interactive session gets one stable question; an answer needs the user's own words", async () => {
  const root = rootWithForgetfulRuns()
  assert.equal(pending(root, NOW)[0]?.finding.id, "forgetting-long-sessions")
  const asker = new Asker(root, () => NOW)
  const note = asker.noteFor("ses_a")
  assert.match(note!, /ask them once, in these words:\n"I noticed that in 2 of our recent long sessions/)
  assert.equal(asker.noteFor("ses_a"), note, "same text every request")
  assert.equal(new Asker(root, () => NOW + 3600_000).noteFor("ses_b"), null, "another session does not ask the same thing right away")

  const started: string[] = []
  assert.match(await asker.answer("forgetting-long-sessions", "yes", "can you tell me more?", (id) => started.push(id)), /^not recorded/)
  assert.equal(started.length, 0)
  assert.match(await asker.answer("forgetting-long-sessions", "yes", "Yeah go ahead", (id) => started.push(id)), /^recorded "yes"/)
  assert.deepEqual(started, ["forgetting-long-sessions"])
  assert.equal(loadState(join(root, "improve", "state.json"))["forgetting-long-sessions"]!.answer, "yes")
  assert.deepEqual(pending(root, NOW), [])
})

test("answers are read from the newest user message", () => {
  assert.equal(lastUserText([{ role: "user", content: "a" }, { role: "assistant", content: [] }, { role: "user", content: [{ type: "text", text: "not now" }] }]), "not now")
  assert.equal(userSaid("later", "not now"), true)
  assert.equal(userSaid("never", "sure"), false)
  assert.match(askNote(notice([forgetful("a"), forgetful("b")], NOW)[0]!), /gm_improve_answer/)
})

test("pipeline: the audit rejects frozen files, weakened tests and a missing manifest", async () => {
  const { auditChange } = await import("../src/improve/pipeline.ts")
  assert.deepEqual(auditChange(["src/context/x.ts", "test/x.test.ts", "IMPROVE.json"], []), [])
  assert.deepEqual(auditChange(["bench/longctx/check.py", "IMPROVE.json"], []), ["changed a frozen file: bench/longctx/check.py"])
  assert.deepEqual(auditChange(["src/a.ts"], ["test/budget.test.ts"]), ["removed or weakened a test: test/budget.test.ts", "no IMPROVE.json manifest"])
  assert.match(auditChange(["src/improve/pipeline.ts", "IMPROVE.json"], [])[0]!, /frozen/)
})

test("pipeline: a fix is proposed only when clearly better at no more than twice the cost", async () => {
  const arm = (meanScore: number, passes: number, costUsd: number) => ({ label: "x", runs: 4, passes, meanScore, costUsd })
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.8, 1, 0.15)).better, true)
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.72, 1, 0.1)).better, false)
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.72, 2, 0.1)).better, false)
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.72, 3, 0.1)).better, true)
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.69, 3, 0.1)).better, false)
  assert.match(verdict(arm(0.5, 0, 0.1), arm(0.9, 3, 0.3)).why, /more than twice the cost/)
  assert.match(verdict(arm(1, 2, 0.06), arm(1, 2, 0.025)).why, /as good at 58% less cost/)
  assert.equal(verdict(arm(1, 2, 0.06), arm(0.9, 1, 0.025)).better, false)
  assert.equal(verdict(arm(1, 2, 0.06), arm(1, 2, 0.055)).better, false)
})

test("pipeline: a higher mean that one task decides is not adopted (loop run 7's numbers)", async () => {
  const { verdict } = await import("../src/improve/pipeline.ts")
  const mk = (taskScores: number[], passes: number, costUsd: number) => ({ label: "x", runs: taskScores.length, passes, costUsd, flatCostUsd: costUsd,
    meanScore: taskScores.reduce((a, b) => a + b, 0) / taskScores.length, taskScores })
  const base = mk([0.875, 1, 0.1562, 0.9375, 0.9688, 0.8906], 1, 0.463)
  const cand = mk([0.8438, 0.875, 1, 0.8594, 0.9219, 1], 2, 0.489)
  const v = verdict(base, cand)
  assert.equal(v.better, false)
  assert.match(v.why, /better on 2 tasks, worse on 4/)
  // The same gain spread across tasks passes.
  assert.equal(verdict(mk([0.8, 0.8, 0.8, 0.8, 0.8, 0.8], 0, 0.4), mk([0.9, 0.9, 0.85, 0.9, 0.8, 0.9], 0, 0.4)).better, true)
  // Wins on most tasks, but one task carries the mean.
  assert.match(verdict(mk([0.9, 0.9, 0.9, 0.2, 0.9, 0.9], 0, 0.4), mk([0.92, 0.92, 0.92, 1, 0.5, 0.92], 0, 0.4)).why, /one task decides it/)
})

test("pipeline: the manifest needs a summary and a scope, and arm files stay inside the copy", async () => {
  const { readManifest, buildTask } = await import("../src/improve/pipeline.ts")
  const repo = tmp()
  assert.match(String(readManifest(repo)), /unreadable/)
  writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "x", scope: "everyone" }))
  assert.match(String(readManifest(repo)), /scope/)
  writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "x", scope: "local", evidence: "e", profileFiles: ["../../etc/passwd"] }))
  assert.match(String(readManifest(repo)), /outside/)
  writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "x", scope: "universal", enable: { a: 1 } }))
  assert.match(String(readManifest(repo)), /needs evidence/)
  writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "x", scope: "universal", evidence: "e", enable: { a: 1 } }))
  assert.deepEqual(readManifest(repo), { summary: "x", scope: "universal", evidence: "e", enable: { a: 1 } })
  const [f] = notice([forgetful("a"), forgetful("b")], NOW)
  assert.match(buildTask(f!), /off by default[\s\S]*IMPROVE\.json/)
})

test("the pipeline runs both arms under the same context pressure, and the fix's profile files on top", async () => {
  const root = tmp()
  const state = tmp()
  const saved = process.env.GODMODE_STATE_DIR
  process.env.GODMODE_STATE_DIR = state
  try {
    for (const d of [`bench/longctx/arms/${LONGCTX_PRESSURE}`, "src", "config"]) mkdirSync(join(root, d), { recursive: true })
    writeFileSync(join(root, `bench/longctx/arms/${LONGCTX_PRESSURE}/budget.merge.json`), "{}")
    const calls: string[][] = []
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (cmd === "git" && args[0] === "clone") {
        const repo = args.at(-1)!
        mkdirSync(join(repo, "config"), { recursive: true })
        writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "Keeps rules.", scope: "universal", evidence: "late re-reads of TASK.md", enable: { x: { on: true } }, profileFiles: ["extra/notes.json"] }))
      }
      if (cmd === "git" && args.includes("status")) return { code: 0, stdout: "?? IMPROVE.json\n?? src/context/notes.ts\n M src/plugin/index.ts\n", stderr: "" }
      if (cmd === "python3" && args.includes("--suite")) {
        const suite = args[args.indexOf("--suite") + 1]!
        mkdirSync(suite, { recursive: true })
        writeFileSync(join(suite, "tasks.json"), JSON.stringify([{ repo: "t1" }, { repo: "t2" }]))
      }
      return { code: 0, stdout: "", stderr: "" }
    }
    const finding = notice([forgetful("a"), forgetful("b")], NOW)[0]!
    const out = await runImprove({ finding, exec, root, log: () => {}, now: NOW, tasks: 2 })
    assert.match(String(out), /tested, not adopted/)
    const build = calls.find((c) => c.includes("solve") && c.includes("--verify"))!
    const modules = join(calls.find((c) => c[1] === "clone")!.at(-1)!, "node_modules")
    assert.ok(build.includes("--verify-ro") && build.includes(modules), "the check gets the copy's dev tools read-only")
    assert.doesNotMatch(build[build.indexOf("--verify") + 1]!, /npm (ci|install)/, "the check has no network, so it must not install")
    const trials = calls.filter((c) => c.includes("trial"))
    assert.equal(trials.length, 4)
    const files = (c: string[]) => c.flatMap((a, i) => (c[i - 1] === "--profile-file" ? [a.replace(/^.*\//, "")] : []))
    assert.deepEqual(files(trials[0]!), ["budget.merge.json"])
    assert.deepEqual(files(trials[1]!), ["budget.merge.json", "notes.json"])
    // Arms alternate which goes first, one task at a time.
    const order = trials.map((c) => `${c[c.indexOf("--tasks") + 1]!.replace(/^.*\//, "")} ${c[c.indexOf("--label") + 1]!.replace(/^.*-/, "")}`)
    assert.deepEqual(order, ["task-1.json base", "task-1.json cand", "task-2.json cand", "task-2.json base"])
    assert.ok(trials[0]![1]!.startsWith(root) && !trials[1]![1]!.startsWith(join(root, "src")), "base arm uses the current harness, candidate the copy")
    const lib = loadLibrary(join(state, "improve"))
    assert.equal(lib.length, 1)
    assert.deepEqual([lib[0]!.outcome, lib[0]!.evidence], ["rejected", "late re-reads of TASK.md"])
    assert.match(libraryBrief(join(state, "improve")), /rejected: Keeps rules\. Result: tested, not adopted/)
    const repo = calls.find((c) => c[1] === "clone")!.at(-1)!
    assert.deepEqual(JSON.parse(readFileSync(join(repo, "config", "local.json"), "utf8")), { x: { on: true } })
  } finally {
    if (saved === undefined) delete process.env.GODMODE_STATE_DIR
    else process.env.GODMODE_STATE_DIR = saved
  }
})

test("research and build see a snapshot without history or the held-out experiment; the change returns to the copy", async () => {
  const root = tmp()
  const state = tmp()
  const saved = process.env.GODMODE_STATE_DIR
  process.env.GODMODE_STATE_DIR = state
  try {
    for (const d of [`bench/longctx/arms/${LONGCTX_PRESSURE}`, "docs/experiments", "src", "test"]) mkdirSync(join(root, d), { recursive: true })
    writeFileSync(join(root, `bench/longctx/arms/${LONGCTX_PRESSURE}/budget.merge.json`), "{}")
    writeFileSync(join(root, "bench/longctx/make.py"), "# the grader's secrets\n")
    writeFileSync(join(root, "docs/experiments/log.md"), "# results\n")
    writeFileSync(join(root, "test/longctx.test.ts"), "// held out\n")
    writeFileSync(join(root, "src/a.ts"), "export const a = 1\n")
    const g = (...args: string[]) => realExec("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args])
    await g("init", "-q"); await g("add", "-A"); await g("commit", "-qm", "one"); await g("commit", "-q", "--allow-empty", "-m", "two")
    const seen: { held: string[]; commits: string }[] = []
    const exec: Exec = async (cmd, args, opts) => {
      if (cmd === "git" || cmd === "tar") return realExec(cmd, args, opts)
      const at = args.indexOf("--repo")
      if (args.includes("solve") && at > 0) {
        const sight = args[at + 1]!
        seen.push({ held: HELD_OUT.filter((p) => existsSync(join(sight, p))), commits: (await realExec("git", ["-C", sight, "rev-list", "--count", "HEAD"])).stdout.trim() })
        if (args.includes("--verify")) {
          writeFileSync(join(sight, "IMPROVE.json"), JSON.stringify({ summary: "Keeps rules.", scope: "universal", evidence: "late re-reads", enable: { x: { on: true } } }))
          writeFileSync(join(sight, "src/a.ts"), "export const a = 2\n")
        }
      }
      return { code: 0, stdout: "", stderr: "" }
    }
    const finding = notice([forgetful("a"), forgetful("b")], NOW)[0]!
    await runImprove({ finding, exec, root, log: () => {}, now: NOW, tasks: 2 })
    assert.deepEqual(seen, [{ held: [], commits: "1" }, { held: [], commits: "1" }])
    const repo = join(state, "improve", finding.id, new Date(NOW).toISOString().replace(/[:.]/g, "-"), "repo")
    assert.equal(readFileSync(join(repo, "src/a.ts"), "utf8"), "export const a = 2\n")
    assert.ok(existsSync(join(repo, "IMPROVE.json")))
    for (const p of HELD_OUT) assert.ok(existsSync(join(repo, p)), `${p} is back for the experiment`)
  } finally {
    if (saved === undefined) delete process.env.GODMODE_STATE_DIR
    else process.env.GODMODE_STATE_DIR = saved
  }
})

test("traces leave out the loop's own experiment runs", () => {
  const root = tmp()
  for (const [run, label] of [["r1", "LONGCTX3CAL-t0-C"], ["r2", "IMPROVE-x-base"], ["r3", null], ["r4", "my-own-label"]] as const) {
    mkdirSync(join(root, "runs", run), { recursive: true })
    writeFileSync(join(root, "runs", run, "agent-1.jsonl"), "")
    if (label) writeFileSync(join(root, "runs", run, "label"), label)
  }
  assert.deepEqual(collectTraces(root).map((t) => t.id.split("/")[0]).sort(), ["r3", "r4"])
})

test("arms are compared at equal prices, not at whatever hour each ran", () => {
  const step = (input: number, read: number, output: number) => JSON.stringify({ type: "step_finish", part: { tokens: { input, output, reasoning: 0, cache: { read, write: 0 } } } })
  const log = [step(1_000_000, 0, 0), "not json", step(0, 1_000_000, 1_000_000)].join("\n")
  assert.ok(Math.abs(flatCost(log, "deepseek-v4.1-flash")! - (0.15 + 0.003 + 0.6)) < 1e-9)
  assert.equal(flatCost(log, "unknown-model"), null)
  // Loop run 5: the base arm ran in the 2x peak window, the fix after it. Billed 44% cheaper, 12% dearer at equal prices.
  const arm = (costUsd: number, flatCostUsd: number) => ({ label: "x", runs: 6, passes: 6, meanScore: 1, costUsd, flatCostUsd })
  const v = verdict(arm(0.336, 0.168), arm(0.188, 0.188))
  assert.equal(v.better, false)
  assert.match(v.why, /\$0\.188 vs \$0\.168 at equal prices \(billed \$0\.188 vs \$0\.336\)/)
})

test("a first-set win must hold on fresh tasks, judged on all twelve (loop run 11's numbers)", () => {
  const arm = (label: string, s: number[], passes: number, cost: number): ArmResult =>
    ({ label, runs: s.length, passes, meanScore: s.reduce((a, b) => a + b, 0) / s.length, costUsd: cost, flatCostUsd: cost, taskScores: s })
  const base1 = arm("b1", [0.7969, 0.9375, 0.9375, 0.9219, 0.8594, 0.0625], 0, 0.438)
  const cand1 = arm("c1", [0.9375, 1, 0.875, 0.9375, 0.875, 0.8281], 1, 0.505)
  assert.match(verdict(base1, cand1).why, /without its best task the fix gains 3\.4 points: one task decides it/,
    "one base run stopped after 7 steps; the other five tasks gain 3.4 points")
  const base2 = arm("b2", [1, 0.875, 1, 0.8594, 1, 0.9062], 3, 0.605)
  const cand2 = arm("c2", [0.9219, 0.9375, 0.8906, 1, 0.9219, 1], 2, 0.558)
  const both = [pooled(base1, base2), pooled(cand1, cand2)] as const
  assert.equal(both[0].runs, 12)
  assert.equal(both[1].taskScores!.length, 12)
  assert.match(verdict(...both).why, /one task decides it/)
  assert.equal(verdict(...both).better, false)
})
