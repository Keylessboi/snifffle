import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { frustrationHits, lateRereads, notice, shellReads, toolLabel, traceFromAgentLog, traceFromSessionLog, type SessionTrace } from "../src/improve/notice.ts"
import { runImprove, type Exec } from "../src/improve/pipeline.ts"
import { Asker, askNote, lastUserText, SessionTracer, userSaid } from "../src/improve/session.ts"
import { loadState, pending, recordAnswer, shouldAsk } from "../src/improve/state.ts"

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
  const { verdict } = await import("../src/improve/pipeline.ts")
  const arm = (meanScore: number, passes: number, costUsd: number) => ({ label: "x", runs: 4, passes, meanScore, costUsd })
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.8, 1, 0.15)).better, true)
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.72, 1, 0.1)).better, false)
  assert.equal(verdict(arm(0.7, 1, 0.1), arm(0.72, 2, 0.1)).better, true)
  assert.match(verdict(arm(0.5, 0, 0.1), arm(0.9, 3, 0.3)).why, /more than twice the cost/)
  assert.match(verdict(arm(1, 2, 0.06), arm(1, 2, 0.025)).why, /as good at 58% less cost/)
  assert.equal(verdict(arm(1, 2, 0.06), arm(0.9, 1, 0.025)).better, false)
  assert.equal(verdict(arm(1, 2, 0.06), arm(1, 2, 0.055)).better, false)
})

test("pipeline: the manifest needs a summary and a scope, and arm files stay inside the copy", async () => {
  const { readManifest, buildTask } = await import("../src/improve/pipeline.ts")
  const repo = tmp()
  assert.match(String(readManifest(repo)), /unreadable/)
  writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "x", scope: "everyone" }))
  assert.match(String(readManifest(repo)), /scope/)
  writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "x", scope: "local", profileFiles: ["../../etc/passwd"] }))
  assert.match(String(readManifest(repo)), /outside/)
  writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "x", scope: "universal", enable: { a: 1 } }))
  assert.deepEqual(readManifest(repo), { summary: "x", scope: "universal", enable: { a: 1 } })
  const [f] = notice([forgetful("a"), forgetful("b")], NOW)
  assert.match(buildTask(f!), /off by default[\s\S]*IMPROVE\.json/)
})

test("frustration phrases count in English and Chinese, not words that merely contain them", () => {
  assert.equal(frustrationHits("Ugh. Why does this keep failing? Same error again."), 3)
  assert.equal(frustrationHits("Read it through, that is enough. This approach doesn't work because the index is stale."), 0)
  assert.equal(frustrationHits("为什么又报错？还是不行。"), 2)
  assert.equal(toolLabel("shell", { command: "cd /w && npm test -- --watch" }), "npm (shell)")
  assert.equal(toolLabel("edit", { path: "a.ts" }), "edit")
})

test("the harness's own questions do not count as frustration", () => {
  const frustratedTrace = (id: string) => trace(id, { frustration: [{ step: 3, hits: 4, near: "npm (shell)" }] })
  const all = notice([forgetful("a"), forgetful("b"), frustratedTrace("c"), frustratedTrace("d"),
    trace("e", { wallSeconds: 7200, waitSeconds: 4000 }), trace("f", { wallSeconds: 7200, waitSeconds: 4000 })], NOW)
  assert.equal(all.length, 3)
  for (const f of all) assert.equal(frustrationHits(f.question), 0, f.id)
  const fr = all.find((f) => f.id === "frustrated-repeats")!
  assert.match(fr.question, /mostly around npm \(shell\)/)
  assert.equal(notice([frustratedTrace("c"), trace("d", { frustration: [{ step: 1, hits: 2 }] })], NOW).some((f) => f.id === "frustrated-repeats"), false)
})

test("the tracer counts each frustrated remark once, keeps no text, and notes the tool in use", () => {
  const root = tmp()
  const tracer = new SessionTracer(root)
  const history = [
    { role: "user", content: [{ type: "text", text: "fix the build" }] },
    { role: "assistant", content: [{ type: "reasoning", text: "Ugh, the same error again." }, { type: "text", text: "Trying once more." }] },
  ]
  tracer.tool("s1", "shell", { command: "npm run build" }, 5)
  tracer.request("s1", history)
  tracer.request("s1", [...history, { role: "assistant", content: [{ type: "reasoning", text: "Why does this keep happening?" }] }])
  const log = readFileSync(join(root, "sessions", "s1.jsonl"), "utf8")
  assert.doesNotMatch(log, /Ugh|keep happening/)
  const t = traceFromSessionLog("s1", log)
  assert.deepEqual(t.frustration?.map((f) => [f.hits, f.near]), [[2, "npm (shell)"], [1, "npm (shell)"]])
})

test("agent logs count frustration in text and reasoning parts", () => {
  const lines = [
    { type: "tool_use", timestamp: 1, part: { tool: "bash", state: { input: { command: "pytest -q" } } } },
    { type: "reasoning", timestamp: 2, part: { type: "reasoning", text: "Still failing. Ugh." } },
    { type: "step_finish", timestamp: 3, part: { tokens: { input: 10 } } },
  ].map((l) => JSON.stringify(l)).join("\n")
  assert.deepEqual(traceFromAgentLog("r", lines).frustration, [{ step: 0, hits: 2, near: "pytest (shell)" }])
})

test("the pipeline runs both arms under the same context pressure, and the fix's profile files on top", async () => {
  const root = tmp()
  const state = tmp()
  const saved = process.env.GODMODE_STATE_DIR
  process.env.GODMODE_STATE_DIR = state
  try {
    for (const d of ["bench/longctx/arms/auto32k", "src", "config"]) mkdirSync(join(root, d), { recursive: true })
    writeFileSync(join(root, "bench/longctx/arms/auto32k/budget.merge.json"), "{}")
    const calls: string[][] = []
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (cmd === "git" && args[0] === "clone") {
        const repo = args.at(-1)!
        mkdirSync(join(repo, "config"), { recursive: true })
        writeFileSync(join(repo, "IMPROVE.json"), JSON.stringify({ summary: "Keeps rules.", scope: "universal", enable: { x: { on: true } }, profileFiles: ["extra/notes.json"] }))
      }
      if (cmd === "git" && args.includes("status")) return { code: 0, stdout: "?? IMPROVE.json\n?? src/context/notes.ts\n M src/plugin/index.ts\n", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    }
    const finding = notice([forgetful("a"), forgetful("b")], NOW)[0]!
    const out = await runImprove({ finding, exec, root, log: () => {}, now: NOW, tasks: 2 })
    assert.match(String(out), /tested, not adopted/)
    const trials = calls.filter((c) => c.includes("trial"))
    assert.equal(trials.length, 2)
    const files = (c: string[]) => c.flatMap((a, i) => (c[i - 1] === "--profile-file" ? [a.replace(/^.*\//, "")] : []))
    assert.deepEqual(files(trials[0]!), ["budget.merge.json"])
    assert.deepEqual(files(trials[1]!), ["budget.merge.json", "notes.json"])
    assert.ok(trials[0]![1]!.startsWith(root) && !trials[1]![1]!.startsWith(join(root, "src")), "base arm uses the current harness, candidate the copy")
    const repo = calls.find((c) => c[1] === "clone")!.at(-1)!
    assert.deepEqual(JSON.parse(readFileSync(join(repo, "config", "local.json"), "utf8")), { x: { on: true } })
  } finally {
    if (saved === undefined) delete process.env.GODMODE_STATE_DIR
    else process.env.GODMODE_STATE_DIR = saved
  }
})
