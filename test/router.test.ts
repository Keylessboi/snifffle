import assert from "node:assert/strict"
import { test } from "node:test"
import { agentsFor, assess, clamp, escalate, route } from "../src/router/index.ts"
import { loadConfig } from "../src/shared/config.ts"

const config = loadConfig(undefined)

test("initial assessment never spends more than one agent", () => {
  assert.equal(assess("find all callers of parseConfig").level, 0)
  assert.equal(assess("find the bug and fix it").level, 1)
  assert.equal(assess("add a --json flag").level, 1)
  assert.equal(assess("redesign the consensus protocol to remove the race condition").level, 2)
})

test("escalation is one step per failure, repeated failure jumps to two agents, and it ends", () => {
  assert.equal(escalate(1, { failedRounds: 0, repeatedFailure: false }), null)
  assert.equal(escalate(1, { failedRounds: 1, repeatedFailure: false })?.level, 2)
  assert.equal(escalate(1, { failedRounds: 2, repeatedFailure: true })?.level, 3)
  assert.equal(escalate(3, { failedRounds: 3, repeatedFailure: true })?.level, 4)
  assert.equal(escalate(4, { failedRounds: 4, repeatedFailure: true }), null)
})

test("budget and hardware ceilings cap the level", () => {
  const d = { level: 4 as const, reasons: [], backend: "heuristic" as const }
  assert.equal(clamp(d, { maxLevel: 2, allowPaid: true, reason: "low headroom", source: "ledger" }, 4).level, 2)
  assert.equal(clamp(d, { maxLevel: 4, allowPaid: true, reason: "", source: "ledger" }, 2).level, 3)
  assert.equal(clamp(d, { maxLevel: 4, allowPaid: true, reason: "", source: "ledger" }, 1).level, 2)
  assert.equal(agentsFor(4, 2), 2)
})

const http = (url: string) => ({ ...config, router: { backend: "http" as const, url, timeoutMs: 50 } })

test("a non-loopback router URL never receives the task", async () => {
  let called = false
  const result = await route("secret task", http("http://example.com/decide"), (async () => { called = true }) as never)
  assert.equal(called, false)
  assert.equal(result.backend, "heuristic")
})

test("local router answers are validated and failures fall back", async () => {
  const reply = (body: unknown) => (async () => new Response(JSON.stringify(body))) as typeof fetch
  assert.equal((await route("x", http("http://127.0.0.1:1/d"), reply({ level: 2 }))).backend, "http")
  assert.equal((await route("x", http("http://127.0.0.1:1/d"), reply({ level: 4 }))).backend, "heuristic")
  assert.equal((await route("x", http("http://127.0.0.1:1/d"), (async () => { throw new Error("down") }) as never)).backend, "heuristic")
})
