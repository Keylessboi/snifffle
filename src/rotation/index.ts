import { join } from "node:path"
import { loadConfig } from "../shared/config.ts"
import { stateDir } from "../shared/paths.ts"
import type { CapabilityProfile, CatalogModel, ModelRef, ProviderID, Role } from "../shared/types.ts"
import { modelKey } from "../shared/types.ts"
import { PROVIDERS, fetchCatalog, fingerprint } from "./catalog.ts"
import { applyOverrides, loadOverrides } from "./overrides.ts"
import { runSuite, tasksFor } from "./probes.ts"
import { opencodeRunner } from "./runner.ts"
import { ROLE_NAMES, baseExclusions, rank } from "./select.ts"
import type { Candidate, Ranked } from "./select.ts"
import { COOLDOWN, Store, providerScope } from "./state.ts"
import type { CatalogDiff, Outcome, ProbeOptions, Rotation, RotationOptions, StatusReport } from "./types.ts"

export type { CatalogDiff, Outcome, ProbeOptions, Rotation, RotationOptions, StatusReport } from "./types.ts"
export type { ProbeRunError, ProbeRunRequest, ProbeRunResult, ProbeRunner } from "./runner.ts"
export { classifyError, opencodeRunner } from "./runner.ts"

/**
 * Past this age the cached catalog is no longer evidence that a model is free, so nothing is
 * picked. Four default TTLs: long enough to ride out an outage, short enough to bound exposure.
 */
export const MAX_CATALOG_AGE_MS = 24 * 3_600_000
/** A fetch time further in the future than this means the clock moved, so the cache's age is unknown. */
const CLOCK_SKEW_MS = 5 * 60_000
const PROBE_TIMEOUT_MS = 180_000
/** An expired profile with an unchanged fingerprint keeps counting this many TTLs while awaiting a re-probe. */
const PROFILE_GRACE_TTLS = 3

export function openRotation(options: RotationOptions = {}): Rotation {
  const config = options.config ?? loadConfig()
  const overrides = loadOverrides(options.overridesPath)
  const fetchImpl = options.fetchImpl ?? fetch
  const runner = options.runner ?? opencodeRunner()
  const now = options.now ?? Date.now
  const store = new Store(options.dbPath ?? join(stateDir(), "rotation.db"))
  const ttlMs = config.rotation.catalogTtlMinutes * 60_000
  const profileTtlMs = config.rotation.profileTtlDays * 86_400_000
  const today = () => new Date(now()).toISOString().slice(0, 10)
  let closed = false
  let probeNotes: string[] = []

  const catalogAge = (provider: ProviderID): number | null => {
    const { fetchedAt } = store.meta(provider)
    return fetchedAt === null ? null : now() - fetchedAt
  }
  const usableCatalog = (provider: ProviderID): boolean => {
    const age = catalogAge(provider)
    return age !== null && age >= -CLOCK_SKEW_MS && age <= MAX_CATALOG_AGE_MS
  }
  /** Overrides are applied on read so that editing the file takes effect without a refetch. */
  const resolved = (model: CatalogModel) => applyOverrides(model, overrides)

  const needsProbe = (model: CatalogModel): "new" | "changed" | "demoted" | "expired" | null => {
    const key = modelKey(model)
    const profile = store.profile(key)
    if (!profile) return "new"
    if (profile.fingerprint !== fingerprint(model)) return "changed"
    if (store.health(key).demotedAt !== null) return "demoted"
    return now() - profile.probedAt > profileTtlMs ? "expired" : null
  }

  const candidate = (model: CatalogModel): Candidate => {
    const key = modelKey(model)
    const profile = store.profile(key)
    const valid = profile !== null && profile.fingerprint === fingerprint(model)
      && now() - profile.probedAt <= profileTtlMs * PROFILE_GRACE_TTLS
    return { model, profile: valid ? profile : null, demoted: store.health(key).demotedAt !== null }
  }

  const exclusions = (model: CatalogModel): string[] => {
    const reasons = baseExclusions(model, config.privacy)
    if (!usableCatalog(model.providerID)) reasons.push("catalog is too old to trust")
    for (const scope of [providerScope(model.providerID), modelKey(model)]) {
      const cooldown = store.cooldown(scope)
      if (cooldown && cooldown.until > now())
        reasons.push(`cooling down until ${new Date(cooldown.until).toISOString()} (${cooldown.reason})`)
    }
    return reasons
  }

  const eligible = (providers: ProviderID[]): CatalogModel[] =>
    providers.flatMap((p) => store.models(p)).map((m) => resolved(m).model).filter((m) => exclusions(m).length === 0)

  const select = (role: Role, providers: ProviderID[], persist: boolean): Ranked[] => {
    const set = [...new Set(providers)].filter((p) => PROVIDERS.includes(p)).sort()
    if (closed || set.length === 0) return []
    const setKey = set.join(",")
    const ranked = rank(role, eligible(set).map(candidate), store.assignment(role, setKey))
    if (persist && ranked[0]) {
      const key = modelKey(ranked[0].model)
      // Losing a race to record the assignment must not make the pick fail.
      if (store.assignment(role, setKey) !== key) try { store.assign(role, setKey, key, now()) } catch { /* busy */ }
    }
    return ranked
  }
  const ref = (r: Ranked): ModelRef => ({ providerID: r.model.providerID, id: r.model.id })

  async function refreshProvider(provider: ProviderID, force: boolean, diff: CatalogDiff): Promise<void> {
    const age = catalogAge(provider)
    if (!force && age !== null && age >= -CLOCK_SKEW_MS && age < ttlMs) return
    const startedAt = now()
    let fetched: Awaited<ReturnType<typeof fetchCatalog>>
    try {
      fetched = await fetchCatalog(provider, fetchImpl)
    } catch (error) {
      // Keep the stale cache; MAX_CATALOG_AGE_MS bounds how long it is trusted.
      if (!closed) store.catalogError(provider, String(error instanceof Error ? error.message : error))
      return
    }
    if (closed) return
    store.transaction(() => {
      const previousFetch = store.meta(provider).fetchedAt
      if (previousFetch !== null && previousFetch > startedAt && previousFetch <= now() + CLOCK_SKEW_MS) return // another process stored newer data
      const before = new Map(store.models(provider).map((m) => [m.id, m]))
      const free = fetched.models.filter((m) => m.free)
      const record = (kind: keyof CatalogDiff, model: CatalogModel, detail = "") => {
        diff[kind].push(modelKey(model))
        store.log(startedAt, kind, modelKey(model), detail)
      }
      for (const model of free) {
        const old = before.get(model.id)
        if (!old) record("added", model)
        else if (JSON.stringify(old) !== JSON.stringify(model))
          record("changed", model, fingerprint(old) === fingerprint(model) ? "metadata" : "capability fingerprint")
      }
      const kept = new Set(free.map((m) => m.id))
      for (const [id, old] of before) if (!kept.has(id))
        record("removed", old, fetched.models.some((m) => m.id === id) ? "no longer free" : "no longer listed")
      store.replaceCatalog(provider, free, startedAt, fetched.skipped)
    })
  }

  async function refresh(force = false): Promise<CatalogDiff> {
    const diff: CatalogDiff = { added: [], removed: [], changed: [] }
    for (const provider of PROVIDERS) await refreshProvider(provider, force, diff)
    return diff
  }

  const PRIORITY = { new: 0, changed: 1, demoted: 2, expired: 3 }

  async function probePending(opts: ProbeOptions = {}): Promise<CapabilityProfile[]> {
    await refresh(false)
    probeNotes = []
    const providers = opts.providers ?? ["opencode"]
    const limit = opts.limit ?? Infinity
    const queue = providers.flatMap((p) => (usableCatalog(p) ? eligible([p]) : []))
      .flatMap((model) => {
        const reason = needsProbe(model)
        return reason && store.health(modelKey(model)).probeAfter <= now() ? [{ model, reason }] : []
      })
      .sort((a, b) => PRIORITY[a.reason] - PRIORITY[b.reason]
        || b.model.releaseDate.localeCompare(a.model.releaseDate) || modelKey(a.model).localeCompare(modelKey(b.model)))

    const profiles: CapabilityProfile[] = []
    const halted = new Set<ProviderID>()
    let attempted = 0
    for (const { model: queued } of queue) {
      if (closed || attempted >= limit) break
      const { providerID } = queued
      const key = modelKey(queued)
      if (halted.has(providerID)) continue
      // Re-read: earlier probes or another process may have changed the catalog or cooldowns.
      const raw = store.model(providerID, queued.id)
      if (!raw) continue
      const model = resolved(raw).model
      if (exclusions(model).length > 0 || !needsProbe(model)) continue
      const tasks = tasksFor(model)
      // Do not start a suite that the daily cap would cut in half: partial results are discarded.
      if (config.rotation.maxProbeRunsPerDay - store.probeRunsOn(today()) < tasks.length) {
        probeNotes.push("daily probe-run limit reached")
        break
      }
      if (!store.lease(key, now(), tasks.length * PROBE_TIMEOUT_MS + 60_000)) continue
      attempted++
      try {
        const result = await runSuite(model, tasks, runner,
          () => store.claimProbeRun(today(), config.rotation.maxProbeRunsPerDay), PROBE_TIMEOUT_MS)
        const error = result.error
        if (!error) {
          const profile: CapabilityProfile = {
            key, fingerprint: fingerprint(model), probedAt: now(),
            scores: result.scores, medianLatencyMs: result.medianLatencyMs,
          }
          store.saveProfile(profile)
          store.succeeded(providerID, key, now())
          store.log(now(), "probed", key, JSON.stringify(profile.scores))
          profiles.push(profile)
          continue
        }
        probeNotes.push(`${key}: ${error.kind}: ${error.message}`)
        if (error.kind === "rate-limit" || error.kind === "free-limit") {
          store.rateLimited(providerID, key, now(), error.retryAfterMs, error.kind === "free-limit")
          // The free allowance may be shared, so stop spending requests on this provider now.
          if (error.kind === "free-limit") halted.add(providerID)
        } else if (error.kind === "unavailable") {
          store.coolModel(key, now(), COOLDOWN.unavailableBase, "unavailable")
        } else if (error.kind === "violation") {
          store.coolModel(key, now(), COOLDOWN.violation, "sandbox violation")
          break
        } else if (error.kind === "transport" || error.kind === "environment") {
          halted.add(providerID)
          store.log(now(), "probe-aborted", key, error.message)
        } else if (error.kind === "budget") {
          break
        } else {
          store.probeFailed(key, now(), `${error.kind}: ${error.message}`)
        }
      } finally {
        if (!closed) store.release(key)
      }
    }
    return profiles
  }

  function isFree(target: ModelRef): boolean {
    try {
      return !closed && usableCatalog(target.providerID) && store.model(target.providerID, target.id)?.free === true
    } catch {
      return false
    }
  }

  function coolingDown(target: ModelRef): boolean {
    try {
      return !closed && [providerScope(target.providerID), modelKey(target)]
        .some((scope) => (store.cooldown(scope)?.until ?? 0) > now())
    } catch {
      return false
    }
  }

  function recordOutcome(target: ModelRef, outcome: Outcome): void {
    if (closed) return
    try {
      // Paid and unknown models are ignored: their limits say nothing about the free allowance.
      if (!store.model(target.providerID, target.id)) return
      const key = modelKey(target)
      if (outcome.ok) store.succeeded(target.providerID, key, now())
      else if (outcome.kind === "rate-limit") store.rateLimited(target.providerID, key, now(), outcome.retryAfterMs, false)
      else store.failed(key, now())
    } catch (error) {
      // Called from plugin hooks, where a locked database must not break the session.
      console.error(`rotation: could not record outcome for ${modelKey(target)}: ${String(error)}`)
    }
  }

  function status(): StatusReport {
    const iso = (at: number) => new Date(at).toISOString()
    const all = PROVIDERS.flatMap((p) => store.models(p)).map(resolved)
    return {
      generatedAt: iso(now()),
      privacy: config.privacy,
      catalog: PROVIDERS.map((provider) => {
        const meta = store.meta(provider)
        const age = catalogAge(provider)
        return {
          provider, fetchedAt: meta.fetchedAt === null ? null : iso(meta.fetchedAt),
          ageMinutes: age === null ? null : Math.round(age / 60_000), usable: usableCatalog(provider),
          freeModels: store.models(provider).length, skippedEntries: meta.skipped, error: meta.error,
        }
      }),
      assignments: store.assignments().map((a) => ({ role: a.role as Role, providers: a.providers, model: a.key, since: iso(a.since) })),
      ranked: Object.fromEntries(ROLE_NAMES.map((role) => [role, select(role, PROVIDERS, false).map((r) => modelKey(r.model))])) as Record<Role, string[]>,
      cooldowns: store.activeCooldowns(now()).map((c) => ({ ...c, until: iso(c.until) })),
      excluded: all.map(({ model }) => ({ model: modelKey(model), reasons: exclusions(model) })).filter((e) => e.reasons.length > 0),
      unreviewed: all.filter((r) => !r.reviewed && r.model.type === "chat").map((r) => modelKey(r.model)),
      models: all.map(({ model }) => ({
        model: modelKey(model), name: model.name, trainsOnData: model.trainsOnData, zeroRetention: model.zeroRetention,
        limitedRegions: model.limitedRegions, needsProbe: model.type === "chat" ? needsProbe(model) : null,
        scores: candidate(model).profile?.scores ?? null,
      })),
      probeRuns: { today: store.probeRunsOn(today()), max: config.rotation.maxProbeRunsPerDay },
      lastProbeNotes: [...probeNotes],
      changes: store.changes(30).map((c) => ({ ...c, at: iso(c.at) })),
    }
  }

  // pick/fallbacks run inside plugin hooks: a database hiccup must mean "no model", not a crash.
  const safely = (role: Role, providers: ProviderID[], persist: boolean): ModelRef[] => {
    try { return select(role, providers, persist).map(ref) } catch { return [] }
  }

  return {
    refresh,
    probePending,
    pick: (role, providers) => safely(role, providers, true)[0] ?? null,
    fallbacks: (role, providers) => safely(role, providers, false),
    isFree,
    coolingDown,
    recordOutcome,
    status,
    close() {
      if (closed) return
      closed = true
      store.close()
    },
  }
}
