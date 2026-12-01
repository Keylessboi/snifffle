import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { PROBE_AGENT_FILE, agenticTask, createWorkspace, textTask } from "../src/rotation/probes.ts"
import { classifyError, createEventParser, opencodeRunner, probeEnv } from "../src/rotation/runner.ts"
import type { ProbeRunRequest, ProbeRunResult } from "../src/rotation/runner.ts"
import { smartReply } from "./fixtures/rotation-fake-model.ts"

const result = (text: string): ProbeRunResult => ({ text, toolCalls: [], latencyMs: 1, error: null })
const request = (dir: string, prompt: string): ProbeRunRequest => ({ model: { providerID: "opencode", id: "x" }, prompt, dir, agent: "probe", timeoutMs: 5000 })

test("probe values are randomized and the graders accept correct answers every time", () => {
  assert.notEqual(textTask().prompt, textTask().prompt)
  for (let i = 0; i < 200; i++) {
    const task = textTask()
    const scores = task.grade(result(smartReply(request("", task.prompt)).text), "")
    assert.deepEqual(scores, { reasoning: 1, summarize: 1, structured: 1, instruction: 1 }, task.prompt)
  }
})

test("graders reject empty replies and penalise sloppy format", () => {
  const task = textTask()
  assert.deepEqual(task.grade(result(""), ""), { reasoning: 0, summarize: 0, structured: 0, instruction: 0 })
  const good = smartReply(request("", task.prompt)).text
  const wrapped = task.grade(result(`Sure!\n\`\`\`\n${good}\n\`\`\``), "")
  assert.deepEqual([wrapped.reasoning, wrapped.instruction], [1, 0.5])
})

test("the agentic grader checks file bytes, not the model's claims", () => {
  const task = agenticTask()
  const dir = createWorkspace(task)
  try {
    assert.deepEqual(task.grade(result("ANSWER: done, I edited it"), dir), { tools: 0, edit: 0 })
    const target = Number(/section only to (\d+)/.exec(task.prompt)![1])
    // Changing every max_retries, including the decoys, only earns partial credit.
    writeFileSync(join(dir, "settings.ini"), task.files["settings.ini"]!.replace(/max_retries = \d+/g, `max_retries = ${target}`))
    assert.equal(task.grade(result(""), dir).edit, 0.5)
    const reply = smartReply(request(dir, task.prompt))
    writeFileSync(join(dir, "settings.ini"), task.files["settings.ini"]!)
    smartReply(request(dir, task.prompt))
    assert.deepEqual(task.grade({ ...result(reply.text), toolCalls: reply.toolCalls }, dir), { tools: 1, edit: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the sandbox agent denies first and allows only file tools", () => {
  const rules = [...PROBE_AGENT_FILE.matchAll(/action: "?([\w*]+)"?, resource: "\*", effect: (\w+)/g)].map((m) => `${m[1]} ${m[2]}`)
  assert.equal(rules[0], "* deny")
  assert.deepEqual(rules.filter((r) => r.endsWith("allow")), ["read allow", "edit allow", "glob allow", "grep allow"])
  for (const action of ["shell", "webfetch", "websearch", "subagent", "external_directory"]) assert.ok(rules.includes(`${action} deny`))
  assert.equal(rules.at(-1), "external_directory deny")
})

test("probe environment disables the harness plugin and drops config redirects", () => {
  const env = probeEnv("/w", { PATH: "/bin", OPENCODE_CONFIG: "/x", OPENCODE_CONFIG_CONTENT: "{}", OPENCODE_PERMISSION: "{}" })
  assert.deepEqual(env, { PATH: "/bin", PWD: "/w", GODMODE_DISABLE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" })
})

test("errors are classified from OpenCode's structured shape", () => {
  const kind = (type: string, message = "x") => classifyError({ type, message }).kind
  assert.deepEqual(["provider.free-limit", "provider.rate-limit", "provider.quota", "provider.no-route", "provider.transport", "provider.unknown"].map((t) => kind(t)),
    ["free-limit", "rate-limit", "rate-limit", "unavailable", "transport", "error"])
  assert.equal(classifyError({ type: "provider.quota", message: "x", response: { body: '{"type":"FreeUsageLimitError"}' } }).kind, "free-limit")
  assert.equal(classifyError({ type: "provider.rate-limit", message: "x", retryAfterMs: 9000 }).retryAfterMs, 9000)
  assert.equal(classifyError({ message: "Rate limit hit, retry in 2 hours" }).retryAfterMs, 7_200_000)
  assert.equal(classifyError({ type: "provider.rate-limit", message: "x" }, 1000, 61_000).retryAfterMs, 60_000)
})

test("the parser reads the observed event shapes", () => {
  // Captured from opencode 2.4.3 with an invalid model id.
  const invalid = createEventParser()
  invalid.line('{"type":"error","timestamp":1796038210344,"sessionID":"ses_x","error":{"type":"provider.no-route","message":"Model unavailable: opencode/does-not-exist-xyz"}}')
  assert.equal(invalid.result(1, "").error?.kind, "unavailable")

  const good = createEventParser()
  for (const event of [
    { type: "step_start", part: {} },
    { type: "tool_use", part: { tool: "read", state: { status: "completed" } } },
    { type: "tool_use", part: { tool: "read", state: { status: "error", error: "Permission denied: external_directory" } } },
    { type: "step_finish", part: { reason: "tool-calls" } },
    { type: "text", part: { id: "a", text: "ANSWER: " } },
    { type: "text", part: { id: "a", text: "42" } },
    { type: "step_finish", part: { reason: "stop" } },
  ]) assert.equal(good.line(JSON.stringify(event)).stop, false)
  good.line("not json")
  const out = good.result(0, "")
  assert.deepEqual([out.text, out.toolCalls.length, out.error], ["ANSWER: 42", 2, null])

  assert.ok(createEventParser().result(0, "").error, "ending without a finished step is a failure")
  assert.equal(createEventParser().line(JSON.stringify({ type: "retry", error: { type: "provider.rate-limit", message: "slow down" } })).stop, true)
  assert.equal(createEventParser().line(JSON.stringify({ type: "tool_use", part: { tool: "shell", state: { status: "completed" } } })).stop, true)
})

test("the real runner kills a run on a limit retry, on timeout, and reports a missing binary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rotation-bin-"))
  const script = (name: string, body: string) => {
    const path = join(dir, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }
  try {
    const retry = script("retry", `echo '{"type":"retry","error":{"type":"provider.free-limit","message":"Free usage limit reached."}}'\nsleep 30`)
    const started = Date.now()
    assert.equal((await opencodeRunner(retry)(request(dir, "p"))).error?.kind, "free-limit")
    assert.ok(Date.now() - started < 4000, "process group was killed")
    assert.equal((await opencodeRunner(script("hang", "sleep 30"))({ ...request(dir, "p"), timeoutMs: 200 })).error?.kind, "timeout")
    assert.equal((await opencodeRunner(join(dir, "missing"))(request(dir, "p"))).error?.kind, "environment")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
