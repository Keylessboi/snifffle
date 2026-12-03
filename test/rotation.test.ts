import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { CATALOG_URLS, fingerprint, isFreeCost, normalizeCatalog } from "../src/rotation/catalog.ts"
import { MAX_CATALOG_AGE_MS, openRotation } from "../src/rotation/index.ts"
import type { ProbeRunError, ProbeRunRequest, ProbeRunner } from "../src/rotation/index.ts"
import { applyOverrides, loadOverrides } from "../src/rotation/overrides.ts"
import { loadConfig } from "../src/shared/config.ts"
import type { PrivacyMode, ProviderID, Role } from "../src/shared/types.ts"
import { modelKey } from "../src/shared/types.ts"
import { smartReply } from "./fixtures/rotation-fake-model.ts"

type Body = { object: string; data: any[] }
const fixture = (name: string): Body => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"))
const HOUR = 3_600_000
const ZEN: ProviderID[] = ["opencode"]
const HY4 = "opencode/hy4-flash-free", DEEPSEEK = "opencode/deepseek-v4.1-flash-free", BEAM = "opencode/beam-free"

function harness(t: TestContext, opts: { privacy?: PrivacyMode; maxRuns?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rotation-test-"))
  const world = {
    zen: fixture("catalog-zen.json"), go: fixture("catalog-go.json"),
    offline: false, clock: Date.parse("2026-11-30T08:00:00Z"),
    /** Per model key: an error to return, or weaknesses to simulate. */
    errors: new Map<string, ProbeRunError>(), weak: new Map<string, string[]>(),
    requests: [] as ProbeRunRequest[],
  }
  const fetchImpl = (async (url: string) => {
    if (world.offline) throw new Error("getaddrinfo ENOTFOUND")
    return new Response(JSON.stringify(url === CATALOG_URLS.opencode ? world.zen : world.go))
  }) as typeof fetch
  const runner: ProbeRunner = async (request) => {
    world.requests.push(request)
    const key = modelKey(request.model)
    const error = world.errors.get(key) ?? null
    if (error) return { text: "", toolCalls: [], latencyMs: 5, error }
    return { ...smartReply(request, world.weak.get(key) ?? []), latencyMs: 100, error: null }
  }
  const config = loadConfig("")
  config.privacy = opts.privacy ?? "strict"
  config.rotation.maxProbeRunsPerDay = opts.maxRuns ?? 100
  const dbPath = join(dir, "rotation.db")
  const open = () => openRotation({ dbPath, config, fetchImpl, runner, now: () => world.clock })
  const rotation = open()
  t.after(() => { rotation.close(); rmSync(dir, { recursive: true, force: true }) })
  const keys = (role: Role, providers = ZEN) => rotation.fallbacks(role, providers).map(modelKey)
  const picked = (role: Role, providers = ZEN) => { const m = rotation.pick(role, providers); return m && modelKey(m) }
  const edit = (id: string, change: (entry: any) => void) => change(world.zen.data.find((m) => m.id === id))
  const clone = (id: string, from: string, patch: object) =>
    world.zen.data.push({ ...structuredClone(world.zen.data.find((m) => m.id === from)), id, name: id, ...patch })
  return { rotation, world, open, keys, picked, edit, clone }
}

test("catalog fixtures parse, and only all-zero pricing is free", () => {
  const zen = normalizeCatalog(fixture("catalog-zen.json"), "opencode")
  const go = normalizeCatalog(fixture("catalog-go.json"), "opencode-go")
  assert.equal(zen.skipped + go.skipped, 0)
  assert.deepEqual(go.models.filter((m) => m.free).map((m) => m.id).sort(), ["beam-free", "hungerg-free", "hy4-flash-free", "iceman-contributor-free"])
  assert.equal(zen.models.find((m) => m.id === "jev-1.13-free")?.type, "decision")
  const zero = { text: { input: { price: 0, cache: { read: 0, write: { "5m": 0 } } }, output: { price: 0 } }, multipliers: [{ when: { context: { gt: 5 } }, factor: 2 }] }
  assert.equal(isFreeCost(zero), true)
  const paid = [
    { text: { input: { price: 0, cache: { read: 0.1 } }, output: { price: 0 } } },
    { text: { input: { price: 0, cache: { write: { "1h": 1 } } }, output: { price: 0 } } },
    { text: { input: { price: 0, overrides: [{ when: { context: { gt: 1 } }, price: 0.5 }] }, output: { price: 0 } } },
    { ...zero, audio: { input: { price: 1.5 } } },
    { ...zero, multipliers: [{ surcharge: 0.2 }] },
    { text: { input: { price: "0" }, output: { price: 0 } } },
    { text: { input: { price: 0 } } }, {}, undefined, null,
  ]
  for (const cost of paid) assert.equal(isFreeCost(cost), false, JSON.stringify(cost))
})

test("bad entries are skipped and unrecognised shapes are rejected", () => {
  const out = normalizeCatalog({ data: [null, 4, {}, { id: 7 }, { id: "bare" }] }, "opencode")
  assert.equal(out.skipped, 4)
  assert.deepEqual([out.models[0]!.free, out.models[0]!.type, out.models[0]!.trainsOnData], [false, "other", null])
  for (const body of [{}, { data: [] }, "<html>", null]) assert.throws(() => normalizeCatalog(body, "opencode"))
})

test("privacy overrides are conservative", () => {
  const overrides = loadOverrides()
  const zen = normalizeCatalog(fixture("catalog-zen.json"), "opencode").models
  const trains = (id: string) => applyOverrides(zen.find((m) => m.id === id)!, overrides).model.trainsOnData
  assert.deepEqual(["hy4-flash-free", "beam-free", "big-pickle", "nemotron-3.5-lightning-free", "mimo-v2.6-flash-free"].map(trains), [false, false, true, true, null])
  const base = zen.find((m) => m.id === "hy4-flash-free")!
  assert.equal(applyOverrides({ ...base, trainsOnData: true }, overrides).model.trainsOnData, true, "catalog says trains, override says no")
  assert.equal(applyOverrides({ ...base, providerID: "opencode-go", id: "big-pickle", trainsOnData: false }, overrides).model.trainsOnData, true)
})

test("strict mode excludes training, unknown, non-chat models; open mode admits them", async (t) => {
  const strict = harness(t)
  await strict.rotation.refresh()
  assert.deepEqual(strict.keys("utility").sort(), [BEAM, DEEPSEEK, HY4].sort())
  const report = strict.rotation.status()
  const reasons = (key: string) => report.excluded.find((e) => e.model === key)?.reasons.join()
  assert.match(reasons("opencode/big-pickle")!, /trains on data/)
  assert.match(reasons("opencode/mimo-v2.6-flash-free")!, /unknown/)
  assert.match(reasons("opencode/jev-1.13-free")!, /not chat/)
  assert.deepEqual(report.unreviewed, [], "everything in the snapshot is curated or described by the catalog")
  assert.doesNotThrow(() => JSON.stringify(report))

  const open = harness(t, { privacy: "open" })
  await open.rotation.refresh()
  assert.ok(open.keys("utility").includes("opencode/big-pickle"))
  assert.ok(!open.keys("utility").includes("opencode/jev-1.13-free"))
})

test("unprobed models never get the editing role; probing fills it", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  assert.equal(h.picked("worker"), null)
  assert.ok(h.picked("explore"))
  const profiles = await h.rotation.probePending({ providers: ZEN })
  assert.equal(profiles.length, 3)
  assert.equal(h.world.requests.length, 6, "two runs per model")
  assert.deepEqual(profiles[0]!.scores, { reasoning: 1, summarize: 1, structured: 1, instruction: 1, tools: 1, edit: 1 })
  assert.ok(h.picked("worker"))
  assert.ok(h.world.requests.every((r) => !existsSync(r.dir)), "workspaces are removed")
  assert.deepEqual(await h.rotation.probePending({ providers: ZEN }), [], "nothing pending afterwards")
})

test("role thresholds follow probed capabilities", async (t) => {
  const h = harness(t)
  h.world.weak.set(HY4, ["edit"])
  h.world.weak.set(BEAM, ["tools", "reasoning"])
  h.world.weak.set(DEEPSEEK, ["structured", "summarize", "instruction"])
  await h.rotation.refresh()
  await h.rotation.probePending({ providers: ZEN })
  assert.deepEqual(h.keys("worker"), [DEEPSEEK])
  assert.deepEqual(h.keys("reviewer").sort(), [DEEPSEEK, HY4].sort())
  assert.deepEqual(h.keys("utility").sort(), [BEAM, HY4].sort())
})

test("a new release is reported, held for review, then rotated in after probing", async (t) => {
  const h = harness(t)
  h.world.weak.set(HY4, ["half-reasoning"])
  h.world.weak.set(DEEPSEEK, ["edit"])
  h.world.weak.set(BEAM, ["edit"])
  await h.rotation.refresh()
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.picked("worker"), HY4)

  h.clone("nova-free", "hy4-flash-free", { release_date: "2026-11-29" })
  h.world.clock += 7 * HOUR
  assert.deepEqual((await h.rotation.refresh()).added, ["opencode/nova-free"])
  assert.deepEqual(h.rotation.status().unreviewed, ["opencode/nova-free"])
  assert.ok(!h.keys("utility").includes("opencode/nova-free"), "unknown privacy is excluded in strict mode")

  const open = harness(t, { privacy: "open" })
  open.world.zen.data = open.world.zen.data.filter((m) => m.id === "hy4-flash-free")
  open.world.weak.set(HY4, ["half-reasoning"])
  await open.rotation.refresh()
  await open.rotation.probePending({ providers: ZEN })
  assert.equal(open.picked("worker"), HY4)
  open.clone("nova-free", "hy4-flash-free", { release_date: "2026-11-29" })
  open.world.clock += 7 * HOUR
  await open.rotation.refresh()
  assert.equal(open.picked("worker"), HY4, "not trusted to edit before probing")
  await open.rotation.probePending({ providers: ZEN })
  assert.equal(open.picked("worker"), "opencode/nova-free")
})

test("hysteresis keeps the incumbent against an equal, older rival", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  h.world.weak.set(HY4, ["edit"])
  await h.rotation.probePending({ providers: ZEN })
  const incumbent = h.picked("worker")!
  assert.equal(incumbent, DEEPSEEK)
  // Beam is older than the incumbent and equally capable: no switch, including after re-probes.
  h.world.clock += 8 * 24 * HOUR
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.picked("worker"), incumbent)
})

test("removed or newly paid models are never picked until free again", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  await h.rotation.probePending({ providers: ZEN })
  const original = structuredClone(h.world.zen)
  h.edit("hy4-flash-free", (m) => { m.cost.text.output.price = 0.2 })
  h.world.zen.data = h.world.zen.data.filter((m) => m.id !== "beam-free")
  const diff = await h.rotation.refresh(true)
  assert.deepEqual(diff.removed.sort(), [BEAM, HY4].sort())
  for (const role of ["utility", "explore", "reviewer", "worker"] as const) assert.deepEqual(h.keys(role), [DEEPSEEK])
  assert.equal(h.rotation.isFree({ providerID: "opencode", id: "hy4-flash-free" }), false)

  h.world.zen = original
  assert.deepEqual((await h.rotation.refresh(true)).added.sort(), [BEAM, HY4].sort())
  assert.equal(h.keys("worker").length, 3, "profiles are reused when the fingerprint is unchanged")
})

test("offline: stale cache is used up to the limit, then nothing is picked", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  h.world.offline = true
  h.world.clock += MAX_CATALOG_AGE_MS - HOUR
  assert.deepEqual(await h.rotation.refresh(), { added: [], removed: [], changed: [] })
  assert.ok(h.picked("utility"))
  assert.match(h.rotation.status().catalog[0]!.error!, /ENOTFOUND/)
  h.world.clock += 2 * HOUR
  await h.rotation.refresh()
  assert.equal(h.picked("utility"), null)
  assert.equal(h.rotation.isFree({ providerID: "opencode", id: "hy4-flash-free" }), false)
  const before = h.world.requests.length
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.world.requests.length, before, "no probes against a catalog that may be wrong about price")
})

test("a garbage catalog response keeps the cache; a backwards clock distrusts it", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  h.world.zen = { object: "list", data: [] }
  assert.deepEqual((await h.rotation.refresh(true)).removed, [])
  assert.ok(h.picked("utility"))
  h.world.clock -= HOUR
  assert.equal(h.picked("utility"), null)
})

test("rate limits back off exponentially and honor retry-after", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  const model = { providerID: "opencode", id: "hy4-flash-free" } as const
  const remaining = () => Date.parse(h.rotation.status().cooldowns.find((c) => c.scope === HY4)!.until) - h.world.clock
  h.rotation.recordOutcome(model, { ok: false, kind: "rate-limit" })
  assert.equal(remaining(), 5 * 60_000)
  h.rotation.recordOutcome(model, { ok: false, kind: "rate-limit" })
  assert.equal(remaining(), 5 * 60_000, "duplicate reports do not escalate")
  assert.ok(!h.keys("utility").includes(HY4))
  h.world.clock += 6 * 60_000
  assert.ok(h.keys("utility").includes(HY4))
  h.rotation.recordOutcome(model, { ok: false, kind: "rate-limit" })
  assert.equal(remaining(), 10 * 60_000)
  h.rotation.recordOutcome(model, { ok: false, kind: "rate-limit", retryAfterMs: 3 * HOUR })
  assert.equal(remaining(), 3 * HOUR)
  assert.equal(h.rotation.status().cooldowns.length, 1, "one limited model does not cool the provider")
})

test("several limited models cool the whole provider, but not the other one", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  for (const id of ["hy4-flash-free", "beam-free", "big-pickle"])
    h.rotation.recordOutcome({ providerID: "opencode", id }, { ok: false, kind: "rate-limit" })
  assert.equal(h.picked("utility"), null)
  assert.ok(h.picked("utility", ["opencode", "opencode-go"])?.startsWith("opencode-go/"))
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.world.requests.length, 0)
})

test("a paid model's limit does not touch the free allowance", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  h.rotation.recordOutcome({ providerID: "opencode-go", id: "deepseek-v4.1-flash" }, { ok: false, kind: "rate-limit" })
  assert.deepEqual(h.rotation.status().cooldowns, [])
})

test("probing stops at the first free-limit and cools the provider when a second model agrees", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  for (const key of [HY4, DEEPSEEK, BEAM]) h.world.errors.set(key, { kind: "free-limit", message: "Free usage limit reached." })
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.world.requests.length, 1, "no hammering")
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.world.requests.length, 2)
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.world.requests.length, 2, "provider is cooling")
  assert.ok(h.rotation.status().cooldowns.some((c) => c.scope === "provider:opencode"))
})

test("probe errors: transport aborts without blame; unavailable cools; timeout backs off", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  for (const key of [HY4, DEEPSEEK, BEAM]) h.world.errors.set(key, { kind: "transport", message: "offline" })
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.world.requests.length, 1)
  assert.deepEqual(h.rotation.status().cooldowns, [])
  h.world.errors.set(HY4, { kind: "unavailable", message: "Model unavailable" })
  h.world.errors.set(DEEPSEEK, { kind: "timeout", message: "slow" })
  h.world.errors.delete(BEAM)
  assert.deepEqual((await h.rotation.probePending({ providers: ZEN })).map((p) => p.key), [BEAM])
  const count = h.world.requests.length
  await h.rotation.probePending({ providers: ZEN })
  assert.equal(h.world.requests.length, count, "failed probes are not retried immediately")
})

test("the daily probe cap is shared across processes and resets the next day", async (t) => {
  const h = harness(t, { maxRuns: 3 })
  await h.rotation.refresh()
  assert.equal((await h.rotation.probePending({ providers: ZEN })).length, 1)
  const second = h.open()
  t.after(() => second.close())
  assert.deepEqual(await second.probePending({ providers: ZEN }), [])
  assert.equal(h.world.requests.length, 2)
  h.world.clock += 17 * HOUR
  assert.equal((await second.probePending({ providers: ZEN })).length, 1)
})

test("concurrent probePending calls do not probe the same model twice", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  const second = h.open()
  t.after(() => second.close())
  const [a, b] = await Promise.all([h.rotation.probePending({ providers: ZEN }), second.probePending({ providers: ZEN })])
  const probed = [...a, ...b].map((p) => p.key)
  assert.equal(new Set(probed).size, probed.length)
  assert.equal(h.world.requests.length, 6)
})

test("a fingerprint change revokes edit trust until re-probed", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  await h.rotation.probePending({ providers: ZEN })
  h.edit("hy4-flash-free", (m) => { m.release_date = "2026-11-30" })
  assert.deepEqual((await h.rotation.refresh(true)).changed, [HY4])
  assert.ok(!h.keys("worker").includes(HY4))
  assert.equal(h.rotation.status().models.find((m) => m.model === HY4)!.needsProbe, "changed")
  assert.deepEqual((await h.rotation.probePending({ providers: ZEN })).map((p) => p.key), [HY4])
  assert.ok(h.keys("worker").includes(HY4))
  const model = normalizeCatalog(h.world.zen, "opencode").models.find((m) => m.id === "hy4-flash-free")!
  assert.equal(fingerprint(model), fingerprint({ ...model, efforts: [...model.efforts].reverse(), trainsOnData: true }))
})

test("accumulated real-world failures demote a model until it passes a re-probe", async (t) => {
  const h = harness(t)
  await h.rotation.refresh()
  await h.rotation.probePending({ providers: ZEN })
  const first = h.rotation.pick("worker", ZEN)!
  const key = modelKey(first)
  h.rotation.recordOutcome(first, { ok: false, kind: "bad-output" })
  h.rotation.recordOutcome(first, { ok: false, kind: "error" })
  assert.equal(h.picked("worker"), key, "two failures are tolerated")
  h.rotation.recordOutcome(first, { ok: false, kind: "bad-output" })
  assert.notEqual(h.picked("worker"), key)
  h.world.clock += HOUR
  assert.ok(!h.keys("worker").includes(key), "still not trusted to edit after the cooldown")
  assert.equal(h.keys("explore").at(-1), key)
  assert.deepEqual((await h.rotation.probePending({ providers: ZEN })).map((p) => p.key), [key])
  assert.ok(h.keys("worker").includes(key))
})

test("pick returns null with no providers, before any refresh, and after close", async (t) => {
  const h = harness(t)
  assert.equal(h.picked("utility"), null)
  await h.rotation.refresh()
  assert.equal(h.picked("utility", []), null)
  h.rotation.close()
  assert.equal(h.picked("utility"), null)
  assert.deepEqual(h.keys("utility"), [])
})

test("the primary model's free variant goes first when it is usable, else the list is unchanged", async () => {
  const { preferFirst } = await import("../src/rotation/select.ts")
  const a = { providerID: "opencode" as const, id: "seaglass-alpha-free" }
  const d = { providerID: "opencode" as const, id: "deepseek-v4.1-flash-free" }
  assert.deepEqual(preferFirst([a, d], d), [d, a])
  assert.deepEqual(preferFirst([a], d), [a], "a primary that is cooling down or unqualified is not added")
  assert.deepEqual(preferFirst([a, d], undefined), [a, d])
})
