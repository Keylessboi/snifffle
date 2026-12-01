import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { openBudget, computeCost, evaluateWhen, parseUsage, readGoKey, weekStartUtc, USAGE_URL } from "../src/budget/index.ts"
import type { BudgetOptions, PricedModel, TaskRecord } from "../src/budget/index.ts"
import { loadConfig } from "../src/shared/config.ts"
import type { GoUsage, ModelRef } from "../src/shared/types.ts"

const root = mkdtempSync(join(tmpdir(), "gm-budget-"))
after(() => rmSync(root, { recursive: true, force: true }))
const catalog = JSON.parse(readFileSync(new URL("./fixtures/catalog-go.json", import.meta.url), "utf8")) as { data: PricedModel[] }
const flash: ModelRef = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const costOfModel = (id: string) => catalog.data.find((m) => m.id === id)!.cost!
const tok = (o: Partial<{ input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }> = {}) =>
  ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, ...o })
const M = 1_000_000
const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} != ${b}`)
const at = (iso: string) => Date.parse(iso)
// 2026-11-30 is a Monday.
const NOON = at("2026-11-30T12:00:00Z")
const KEY = "sk-test-SECRET-123456"

test("weekday peak multiplier boundaries", () => {
  const price = (iso: string) => computeCost(costOfModel("deepseek-v4.1-flash"), tok({ input: M }), at(iso))
  const peak = ["2026-11-30T01:00:00Z", "2026-11-30T03:59:59Z", "2026-11-30T06:00:00Z", "2026-12-04T09:59:00Z"]
  const off = ["2026-11-30T00:59:59Z", "2026-11-30T04:00:00Z", "2026-11-30T05:59:00Z", "2026-11-30T10:00:00Z",
    "2026-11-29T02:00:00Z", "2026-12-05T07:00:00Z"]
  for (const iso of peak) close(price(iso), 0.3)
  for (const iso of off) close(price(iso), 0.15)
})

test("token classes are priced separately and reasoning is billed as output", () => {
  close(computeCost(costOfModel("deepseek-v4.1-flash"), tok({ input: M, output: M, reasoning: M, cacheRead: M }), NOON),
    0.15 + 1.2 + 0.003)
  close(computeCost(costOfModel("deepseek-v4.1-flash"), tok({ cacheWrite: M }), NOON), 0.15)
  close(computeCost(costOfModel("deepseek-v4.1-flash"), tok({ input: -5, output: Number.NaN }), NOON), 0)
})

test("context overrides and TTL-keyed cache writes", () => {
  const grok = costOfModel("grok-4.7")
  close(computeCost(grok, tok({ input: 200_000 }), NOON), 0.4)
  close(computeCost(grok, tok({ input: 200_001, output: M }), NOON), 200_001 * 4 / M + 12)
  close(computeCost(grok, tok({ input: 1, cacheRead: 300_000 }), NOON), 4 / M + 0.3)
  close(computeCost(costOfModel("qwen4-max"), tok({ cacheWrite: M }), NOON), 3)
  for (const m of catalog.data) {
    const c = computeCost(m.cost, tok({ input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 }), NOON)
    if (m.cost) assert.ok(c !== null && Number.isFinite(c) && c >= 0, m.id)
  }
})

test("unknown condition shapes assume the higher price", () => {
  const base = { text: { input: { price: 1 }, output: { price: 1 } } }
  const price = (multipliers: object[]) => computeCost({ ...base, multipliers }, tok({ input: M }), NOON)
  close(price([{ when: { moon_phase: "full" }, factor: 3 }]), 3)
  close(price([{ when: { moon_phase: "full" }, factor: 0.5 }]), 1)
  close(price([{ when: { utc_hours: { between: ["1", "2"] } }, factor: 2 }]), 2)
  close(price([{ when: {}, factor: 2 }]), 2)
  close(price([{ when: { moon_phase: 1 } }]), 2)
  close(price([{ factor: 0.5 }]), 0.5)
  // A known-false clause still decides an AND despite an unknown sibling.
  assert.equal(evaluateWhen({ utc_days: { in: ["sun"] }, moon_phase: 1 }, NOON), false)
  assert.equal(evaluateWhen({ any: [{ x: 1 }, { utc_days: { in: ["mon"] } }] }, NOON), true)
  close(computeCost({ text: { input: { price: 1, overrides: [{ when: { weird: 1 }, price: 5 }] }, output: { price: 1 } } },
    tok({ input: M }), NOON), 5)
  assert.equal(computeCost({ text: { input: { price: 1 } } }, tok(), NOON), null)
  assert.equal(computeCost(undefined, tok(), NOON), null)
})

type Reading = number | [number, "rate-limited"]
function usageBody(rolling: Reading, weekly: Reading, monthly: Reading, t = NOON): { usage: GoUsage } {
  const w = (r: Reading, hours: number) => ({
    status: Array.isArray(r) ? r[1] : "ok" as const, percent: Array.isArray(r) ? r[0] : r,
    resetsAt: new Date(t + hours * 3_600_000).toISOString(),
  })
  return { usage: { rolling: w(rolling, 3), weekly: w(weekly, 100), monthly: w(monthly, 500) } }
}

let n = 0
/** Independent of this machine's untracked config/local.json. */
const uncapped = () => ({ ...loadConfig(""), budget: { reservePercent: 10, monthlyCapPercent: null, taskCapPercent: {} } })

function setup(over: Partial<BudgetOptions> & { respond?: () => Response | Promise<Response> } = {}) {
  const clock = { t: NOON }
  const calls: { url: string; init: RequestInit }[] = []
  const state = { respond: over.respond ?? (() => Response.json(usageBody(0, 0, 0, clock.t))) }
  const dir = join(root, `s${n++}`)
  const options: BudgetOptions = {
    dbPath: join(dir, "budget.sqlite"), config: uncapped(), goCatalog: catalog, now: () => clock.t,
    env: { OPENCODE_GO_API_KEY: KEY }, keyPath: join(dir, "no-such-key"),
    fetchImpl: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return state.respond() }) as typeof fetch,
    ...over,
  }
  return { clock, calls, state, dir, options, budget: openBudget(options) }
}
const noKey = { env: {} }

test("usage sends the key only to the endpoint, caches briefly, and dedupes in-flight calls", async () => {
  const { budget, calls, clock } = setup()
  await Promise.all([budget.usage(), budget.verdict(), budget.usage()])
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, USAGE_URL)
  const headers = calls[0]!.init.headers as Record<string, string>
  assert.equal(headers.Authorization, `Bearer ${KEY}`)
  assert.equal(headers["User-Agent"], "deepseek-god-mode/0.1")
  assert.equal(calls[0]!.init.redirect, "error")
  clock.t += 59_000
  await budget.usage()
  assert.equal(calls.length, 1)
  clock.t += 2_000
  await budget.usage()
  assert.equal(calls.length, 2)
})

test("reserve applies to every window and the level shrinks with headroom", async () => {
  const cases: [Reading, Reading, Reading, number, boolean][] = [
    [0, 0, 0, 4, true], [44, 0, 0, 4, true], [46, 0, 0, 3, true], [0, 60, 0, 2, true], [0, 0, 75, 1, true],
    [89.9, 0, 0, 1, true], [90, 0, 0, 0, false], [0, 90, 0, 0, false], [0, 0, 100, 0, false],
    [[5, "rate-limited"], 0, 0, 0, false],
  ]
  for (const [r, w, m, level, paid] of cases) {
    const { budget, clock } = setup({ respond: () => Response.json(usageBody(r, w, m)) })
    clock.t = NOON
    const v = await budget.verdict()
    assert.deepEqual([v.maxLevel, v.allowPaid, v.source], [level, paid, "usage-endpoint"], `${r}/${w}/${m}: ${v.reason}`)
    assert.deepEqual(budget.verdictSync(), v)
  }
})

test("a custom reserve moves the cut-off", async () => {
  const config = { ...loadConfig(""), budget: { reservePercent: 40, monthlyCapPercent: null, taskCapPercent: {} } }
  const { budget } = setup({ config, respond: () => Response.json(usageBody(0, 60, 0)) })
  assert.equal((await budget.verdict()).allowPaid, false)
})

test("no key and no data is explicitly unknown, paid allowed at level 2", async () => {
  const { budget, calls } = setup(noKey)
  const v = await budget.verdict()
  assert.deepEqual([v.source, v.allowPaid, v.maxLevel], ["unknown", true, 2])
  assert.match(v.reason, /no Go key.*unknown/)
  assert.equal(await budget.usage(), null)
  assert.equal(calls.length, 0)
})

test("ledger fallback estimates all three windows", async () => {
  // $100 allowance: 5h limit $20, week $50. 20M output tokens off-peak = $12 = 60% of the 5h window.
  const { budget, clock } = setup(noKey)
  close(budget.record("s", flash, tok({ output: 20 * M }), clock.t), 12)
  let v = await budget.verdict()
  assert.deepEqual([v.source, v.allowPaid, v.maxLevel], ["ledger", true, 2])
  assert.match(v.reason, /5h 60.0%, weekly 24.0%, monthly 12.0%/)
  budget.record("s", flash, tok({ output: 10 * M }), clock.t)
  assert.equal((await budget.verdict()).allowPaid, false)
  clock.t += 5 * 3_600_000
  v = await budget.verdict()
  assert.deepEqual([v.allowPaid, v.maxLevel], [true, 3], "ledger is capped at 3")
  assert.match(v.reason, /5h 0.0%, weekly 36.0%, monthly 18.0%/)
  clock.t = at("2026-12-07T00:00:00Z")
  assert.match(budget.verdictSync().reason, /weekly 0.0%, monthly 18.0%/)
  clock.t += 32 * 86_400_000
  assert.equal(budget.verdictSync().source, "unknown")
})

test("weekly window starts Monday 00:00 UTC", () => {
  assert.equal(weekStartUtc(NOON), at("2026-11-30T00:00:00Z"))
  assert.equal(weekStartUtc(at("2026-11-29T23:59:59Z")), at("2026-11-23T00:00:00Z"))
  assert.equal(weekStartUtc(at("2026-11-30T00:00:00Z")), at("2026-11-30T00:00:00Z"))
})

test("each model counts against its own allowance; free is zero; unpriced is flagged", async () => {
  const { budget } = setup(noKey)
  budget.record("s", { providerID: "opencode-go", id: "deepseek-v4-pro" }, tok({ input: M }), NOON) // $0.66 of $15
  budget.record("s", { providerID: "opencode", id: "deepseek-v4.1-flash-free" }, tok({ input: 999 * M }), NOON)
  assert.match(budget.verdictSync().reason, /monthly 4.4%/)
  assert.equal(budget.record("s", { providerID: "opencode-go", id: "mystery" }, tok({ input: M }), NOON), null)
  assert.equal(budget.costOf({ providerID: "opencode", id: "paid-zen" }, tok(), NOON), null)
  const v = budget.verdictSync()
  assert.equal(v.maxLevel, 2)
  assert.match(v.reason, /1 request\(s\) had no known price/)
})

test("record is idempotent with a requestId and works without a catalog", () => {
  const { budget } = setup({ ...noKey, goCatalog: undefined })
  budget.record("s", flash, tok({ output: 10 * M }), NOON, "msg-1")
  budget.record("s", flash, tok({ output: 10 * M }), NOON, "msg-1")
  assert.match(budget.verdictSync().reason, /monthly 6.0%/)
  close(budget.costOf(flash, tok({ input: M }), at("2026-11-30T02:00:00Z")), 0.3)
})

test("spend after a live reading is added to it", async () => {
  const { budget, clock } = setup({ respond: () => Response.json(usageBody(80, 0, 0)) })
  assert.equal((await budget.verdict()).allowPaid, true)
  clock.t += 1000
  budget.record("s", flash, tok({ output: 4 * M }), clock.t) // $2.40 = 12% of the 5h window
  assert.equal(budget.verdictSync().allowPaid, false)
})

test("an old reading stays a lower bound until its window resets", async () => {
  const { budget, clock, state } = setup({ respond: () => Response.json(usageBody([100, "rate-limited"], 20, 20)) })
  await budget.verdict()
  state.respond = () => { throw new Error("offline") }
  clock.t += 30 * 60_000
  let v = await budget.verdict()
  assert.deepEqual([v.source, v.allowPaid], ["ledger", false])
  assert.equal(await budget.usage(), null)
  clock.t = NOON + 3 * 3_600_000 + 1
  v = await budget.verdict()
  assert.equal(v.allowPaid, true, v.reason)
  assert.match(v.reason, /5h 0.0%, weekly 20.0%/)
})

test("a reset inside the cache period forces a refetch; a past resetsAt as delivered is trusted", async () => {
  const soon = usageBody(95, 0, 0)
  soon.usage.rolling.resetsAt = new Date(NOON + 10_000).toISOString()
  const { budget, clock, calls, state } = setup({ respond: () => Response.json(soon) })
  assert.equal((await budget.verdict()).allowPaid, false)
  state.respond = () => Response.json(usageBody(0, 0, 0, clock.t))
  clock.t += 11_000
  assert.equal((await budget.verdict()).allowPaid, true)
  assert.equal(calls.length, 2)

  const idle = usageBody(0, 50, 0)
  idle.usage.rolling.resetsAt = new Date(NOON - 1000).toISOString()
  const other = setup({ respond: () => Response.json(idle) })
  assert.equal((await other.budget.verdict()).source, "usage-endpoint")
})

test("verdictSync never fetches and sees another instance's reading", async () => {
  const first = setup({ respond: () => Response.json(usageBody(95, 0, 0)) })
  const second = openBudget(first.options)
  assert.equal(second.verdictSync().source, "unknown")
  assert.equal(first.calls.length, 0)
  await first.budget.verdict()
  assert.equal(second.verdictSync().allowPaid, false)
  await second.usage()
  assert.equal(first.calls.length, 1)
})

test("401, 403, bad bodies and transport errors; the key never leaks or persists", async () => {
  const outcomes: [() => Response, boolean, string][] = [
    [() => new Response("", { status: 401 }), true, "unknown"],
    [() => new Response("", { status: 403 }), false, "usage-endpoint"],
    [() => new Response("", { status: 500 }), true, "unknown"],
    [() => Response.json({ usage: { rolling: { percent: "3" } } }), true, "unknown"],
    [() => new Response("<html>"), true, "unknown"],
    [() => { throw new TypeError(`bad header Bearer ${KEY}`) }, true, "unknown"],
  ]
  for (const [respond, paid, source] of outcomes) {
    const { budget, dir, calls } = setup({ respond })
    const v = await budget.verdict()
    assert.deepEqual([v.allowPaid, v.source], [paid, source], v.reason)
    assert.ok(!JSON.stringify(v).includes("SECRET"))
    await budget.verdict()
    assert.equal(calls.length, 1, "failures are cached too")
    budget.record("s", flash, tok({ input: 1 }), NOON)
    for (const f of readdirSync(dir)) assert.ok(!readFileSync(join(dir, f)).includes("SECRET"))
    assert.equal(statSync(join(dir, "budget.sqlite")).mode & 0o077, 0)
    budget.close()
  }
  assert.equal(parseUsage(null), null)
})

test("key file must be private and well formed; env wins", () => {
  const path = join(root, "go.key")
  writeFileSync(path, `${KEY}\n`)
  for (const mode of [0o644, 0o640, 0o604, 0o620]) {
    chmodSync(path, mode)
    const r = readGoKey({}, path)
    assert.ok(r.key === null && /group or others/.test(r.problem), mode.toString(8))
  }
  chmodSync(path, 0o600)
  assert.deepEqual(readGoKey({}, path), { key: KEY })
  assert.deepEqual(readGoKey({ OPENCODE_GO_API_KEY: "env-key" }, path), { key: "env-key" })
  const bad = readGoKey({ OPENCODE_GO_API_KEY: "two words SECRET" }, path)
  assert.ok(bad.key === null && !bad.problem.includes("SECRET"))
  writeFileSync(path, "")
  assert.equal(readGoKey({}, path).key, null)
  assert.equal(readGoKey({}, root).key, null)
  assert.equal(readGoKey({}, join(root, "absent")).key, null)
})

test("escalation estimate respects headroom, level and unknown data", async () => {
  const roomy = setup()
  let e = await roomy.budget.fitsEscalation(2)
  assert.ok(e.fits, e.reason)
  assert.equal(e.costBasis, "default-assumption")
  close(e.neededPercent.rolling, 5)
  assert.equal(e.headroomPercent!.rolling, 90)
  assert.match((await roomy.budget.fitsEscalation(4)).reason, /maxAgents/)
  const expensive = await roomy.budget.fitsEscalation(2, { costPerAgentUsd: 10 })
  assert.ok(!expensive.fits && /rolling/.test(expensive.reason))

  const tight = setup({ respond: () => Response.json(usageBody(75, 0, 0)) })
  assert.equal((await tight.budget.fitsEscalation(2)).fits, false)
  assert.equal((await tight.budget.fitsEscalation(1)).fits, true)

  const blind = setup(noKey)
  assert.equal((await blind.budget.fitsEscalation(2)).fits, false)
  e = await blind.budget.fitsEscalation(1)
  assert.ok(e.fits && e.headroomPercent === null)

  const none = setup({ respond: () => new Response("", { status: 403 }) })
  assert.equal((await none.budget.fitsEscalation(1)).fits, false)
  await assert.rejects(roomy.budget.fitsEscalation(0), RangeError)
})

test("task telemetry upserts, aggregates and informs the estimate", async () => {
  const { budget } = setup()
  assert.equal(budget.stats().tasks, 0)
  assert.equal(budget.stats().avgCostUsd, 0)
  const task = (id: string, over: Partial<TaskRecord> = {}): TaskRecord => ({
    id, level: 3, agents: 2, startedAt: 0, endedAt: 1000, costUsd: 2, testsPassed: true, accepted: null,
    models: ["opencode-go/deepseek-v4.1-flash"], ...over,
  })
  budget.recordTask(task("a"))
  budget.recordTask(task("a", { accepted: true }))
  budget.recordTask(task("b", { testsPassed: false, accepted: false }))
  budget.recordTask(task("c", { level: 1, agents: 1, testsPassed: null, endedAt: 4000, costUsd: 5 }))
  const s = budget.stats()
  assert.deepEqual([s.tasks, s.costUsd, s.testsRun, s.testsPassed, s.accepted, s.rejected, s.avgDurationMs], [3, 9, 2, 1, 1, 1, 2000])
  assert.equal(s.byLevel[3]!.tasks, 2)
  budget.recordTask(task("d"))
  budget.recordTask(task("e"))
  const e = await budget.fitsEscalation(1)
  assert.deepEqual([e.costBasis, e.costPerAgentUsd], ["telemetry", 1])
})
