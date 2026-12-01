import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { install, uninstall } from "../src/install.ts"
import { BudgetStop, chooseDefault, guardRequest, resolveModel, retryDecision, type Deps } from "../src/plugin/policy.ts"
import { loadConfig } from "../src/shared/config.ts"
import type { ModelRef } from "../src/shared/types.ts"

const config = loadConfig(undefined)
const paid: ModelRef = config.primary
const freeGo: ModelRef = { providerID: "opencode-go", id: "free-go" }
const freeA: ModelRef = { providerID: "opencode", id: "a" }
const freeB: ModelRef = { providerID: "opencode", id: "b" }

const deps = (over: Partial<Deps> = {}): Deps => ({
  isFree: (m) => m.id !== paid.id,
  pick: () => freeGo,
  fallbacks: () => [freeA, freeB],
  coolingDown: () => false,
  verdict: async () => ({ maxLevel: 4, allowPaid: true, reason: "ok", source: "usage-endpoint" }),
  ...over,
})
const stopped = async () => ({ maxLevel: 0 as const, allowPaid: false, reason: "weekly limit reached", source: "usage-endpoint" as const })
const primary = { agent: "build", kind: "primary" }

test("paid requests pass while the budget allows", async () => {
  assert.deepEqual(await resolveModel(paid, primary, config, deps()), paid)
})

test("an exhausted budget moves to a free Go model, or stops the request", async () => {
  assert.deepEqual(await resolveModel(paid, primary, config, deps({ verdict: stopped })), freeGo)
  await assert.rejects(resolveModel(paid, primary, config, deps({ verdict: stopped, pick: () => null })), BudgetStop)
  // Compaction is paid inference too, so it must be stopped as well.
  await assert.rejects(resolveModel(paid, { agent: "compaction", kind: "compaction" }, config, deps({ verdict: stopped, pick: () => null })), BudgetStop)
})

test("titles use a free utility model, and cooled free models are rotated", async () => {
  assert.deepEqual(await resolveModel(paid, { agent: "title", kind: "title" }, config, deps()), freeGo)
  assert.deepEqual(await resolveModel(freeA, primary, config, deps({ coolingDown: () => true })), freeB)
  assert.deepEqual(await resolveModel(freeA, primary, config, deps({ coolingDown: () => true, fallbacks: () => [] })), freeA)
})

test("the second guard blocks paid Go requests on its own", async () => {
  await assert.rejects(guardRequest(paid, deps({ verdict: stopped })), BudgetStop)
  await guardRequest(freeGo, deps({ verdict: stopped }))
  await guardRequest({ providerID: "opencode", id: paid.id }, deps({ verdict: stopped }))
  await guardRequest(paid, deps())
})

test("helper agents use the free model picked for their role, else the budget rules apply", async () => {
  const asked: string[] = []
  const d = deps({ pick: (role) => { asked.push(role); return freeGo } })
  assert.deepEqual(await resolveModel(paid, { agent: "gm-explore", kind: "primary" }, config, d), freeGo)
  assert.deepEqual(asked, ["explore"])
  await assert.rejects(resolveModel(paid, { agent: "gm-reviewer", kind: "primary" }, config, deps({ pick: () => null, verdict: stopped })), BudgetStop)
})

test("a limited free model is retried only if another model can take over", () => {
  const limit = { status: 429, message: "x", attempt: 1 }
  assert.equal(retryDecision(freeA, limit, "build", deps())?.retry, true)
  assert.equal(retryDecision(freeA, limit, "build", deps({ fallbacks: () => [freeA] }))?.retry, false)
  assert.equal(retryDecision(freeA, { ...limit, attempt: 4 }, "build", deps())?.retry, false)
  assert.equal(retryDecision(paid, limit, "build", deps()), null)
})

test("the default model follows the subscription, then the free fallback, then rotation", () => {
  const d = { isFree: () => true, pick: () => freeB }
  assert.deepEqual(chooseDefault(paid, freeA, new Set(["opencode-go"]), d), paid)
  assert.deepEqual(chooseDefault(paid, freeA, new Set(["opencode"]), d), freeA)
  assert.deepEqual(chooseDefault(paid, freeA, new Set(["opencode"]), { ...d, isFree: () => false }), freeB)
})

test("install refuses to overwrite foreign files and uninstall removes only its own", () => {
  const target = mkdtempSync(join(tmpdir(), "gm-cfg-"))
  mkdirSync(join(target, "plugins"))
  writeFileSync(join(target, "plugins", "godmode.ts"), "mine")
  assert.throws(() => install(target), /Not overwriting/)
  assert.equal(readFileSync(join(target, "plugins", "godmode.ts"), "utf8"), "mine")
  const clean = mkdtempSync(join(tmpdir(), "gm-cfg-"))
  const made = install(clean)
  assert.equal(install(clean).length, made.length)
  assert.equal(uninstall(clean).length, made.length)
})
