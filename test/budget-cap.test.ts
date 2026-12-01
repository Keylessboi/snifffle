import assert from "node:assert/strict"
import { test } from "node:test"
import { openBudget } from "../src/budget/index.ts"
import { loadConfig } from "../src/shared/config.ts"

const base = loadConfig(undefined)
const capped = { ...base, budget: { ...base.budget, reservePercent: 10, monthlyCapPercent: 19 } }
const at = Date.parse("2026-12-01T12:00:00Z")
const live = (monthly: number) => (async () => new Response(JSON.stringify({ usage: {
  rolling: { status: "ok", percent: 1, resetsAt: "2026-12-01T15:00:00Z" },
  weekly: { status: "ok", percent: 1, resetsAt: "2026-12-07T00:00:00Z" },
  monthly: { status: "ok", percent: monthly, resetsAt: "2026-12-30T00:00:00Z" },
} }))) as typeof fetch
const open = (fetchImpl: typeof fetch, key = true) => openBudget({
  dbPath: ":memory:", config: capped, now: () => at, fetchImpl, env: key ? { OPENCODE_GO_API_KEY: "k" } : {}, keyPath: "/nonexistent",
})

test("paid use stops at the owner's monthly cap", async () => {
  assert.equal((await open(live(18)).verdict()).allowPaid, true)
  assert.equal((await open(live(19)).verdict()).allowPaid, false)
})

test("local spend since the last reading counts against the cap", async () => {
  const budget = open(live(18))
  await budget.verdict()
  // 2M output tokens at $0.60/M is $1.20, or 1.2% of the $100 allowance (off-peak).
  budget.record("s", { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    { input: 0, output: 2_000_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, at + 1000)
  assert.equal(budget.verdictSync().allowPaid, false)
})

test("with a cap set, unreadable usage blocks paid requests", async () => {
  assert.equal((await open(live(0), false).verdict()).allowPaid, false)
})
