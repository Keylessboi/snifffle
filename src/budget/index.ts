import { chmodSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { loadConfig } from "../shared/config.ts"
import type { Config } from "../shared/config.ts"
import { openDb, transaction } from "../shared/db.ts"
import { stateDir } from "../shared/paths.ts"
import { modelKey } from "../shared/types.ts"
import type { BudgetVerdict, GoUsage, Level, ModelRef } from "../shared/types.ts"
import { FALLBACK_CATALOG, cleanTokens, computeCost } from "./pricing.ts"
import type { PricedModel, TokenUsage } from "./pricing.ts"
import { defaultKeyPath, fetchUsage, readGoKey } from "./usage.ts"

export { computeCost, evaluateWhen, priceMultiplier, FALLBACK_CATALOG } from "./pricing.ts"
export type { CatalogCost, PricedModel, TokenUsage } from "./pricing.ts"
export { parseUsage, readGoKey, USAGE_URL, USER_AGENT } from "./usage.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const CACHE_TTL_MS = 60_000
/** Older live data is no longer authoritative, only a lower bound until its windows reset. */
const LIVE_MAX_AGE_MS = 10 * 60_000
const FETCH_TIMEOUT_MS = 5_000
/** Per-window limit as a share of the monthly allowance (opencode.ai/docs/go). */
const WINDOW_SHARE = { rolling: 0.2, weekly: 0.5, monthly: 1 } as const
/** An assumption, not a measurement; replaced by telemetry once enough tasks are recorded. */
export const DEFAULT_COST_PER_AGENT_USD = 0.5
const MIN_SAMPLES = 5
const NO_LIVE_DATA_CAP: Record<"ledger" | "unknown", Level> = { ledger: 3, unknown: 2 }

type WindowName = keyof typeof WINDOW_SHARE
const WINDOWS = Object.keys(WINDOW_SHARE) as WindowName[]

interface WindowState { percent: number; rateLimited: boolean }
type WindowStates = Record<WindowName, WindowState>

export interface TaskRecord {
  id: string
  level: Level
  agents: number
  startedAt: number
  endedAt: number
  costUsd: number
  /** null = no tests were run. */
  testsPassed: boolean | null
  /** null = the user has not said. */
  accepted: boolean | null
  models: string[]
}

export interface LevelStats {
  tasks: number
  costUsd: number
  testsRun: number
  testsPassed: number
  accepted: number
  rejected: number
}

export interface Stats extends LevelStats {
  avgCostUsd: number
  avgDurationMs: number
  byLevel: Partial<Record<Level, LevelStats>>
}

export interface EscalationEstimate {
  fits: boolean
  agents: number
  costPerAgentUsd: number
  costBasis: "caller" | "telemetry" | "default-assumption"
  /** Estimated percent each window would grow by. */
  neededPercent: Record<WindowName, number>
  /** Percent left before the reserve; null when there is no usage data. */
  headroomPercent: Record<WindowName, number> | null
  verdict: BudgetVerdict
  reason: string
}

export interface BudgetOptions {
  dbPath?: string
  config?: Config
  fetchImpl?: typeof fetch
  now?: () => number
  /** Raw /inference/go/v1/models response, or its `data` array. */
  goCatalog?: { data: PricedModel[] } | PricedModel[]
  env?: Record<string, string | undefined>
  keyPath?: string
  /**
   * Supplies a token held only in memory, such as OpenCode's own connection resolved through its
   * plugin API. Falls back to the environment variable and key file when it returns null.
   */
  keySource?: () => Promise<string | null>
}

export interface Budget {
  /** Returns the request's USD cost, or null if the model has no known price. */
  record(sessionID: string, model: ModelRef, tokens: TokenUsage, atMs?: number, requestId?: string): number | null
  usage(): Promise<GoUsage | null>
  verdict(): Promise<BudgetVerdict>
  /** Never touches the network. */
  verdictSync(): BudgetVerdict
  costOf(model: ModelRef, tokens: TokenUsage, atMs?: number): number | null
  fitsEscalation(agents: number, opts?: { costPerAgentUsd?: number }): Promise<EscalationEstimate>
  recordTask(task: TaskRecord): void
  /** Priced Go spend recorded on this machine since the given time. */
  spentSince(atMs: number): number
  stats(): Stats
  close(): void
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT UNIQUE, session_id TEXT NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
  reasoning INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  at INTEGER NOT NULL, cost_usd REAL, allowance_usd REAL
);
CREATE INDEX IF NOT EXISTS ledger_at ON ledger(provider, at);
CREATE TABLE IF NOT EXISTS usage_cache (id INTEGER PRIMARY KEY CHECK (id = 1), fetched_at INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, level INTEGER NOT NULL, agents INTEGER NOT NULL, started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL, cost_usd REAL NOT NULL, tests_passed INTEGER, accepted INTEGER, models TEXT NOT NULL
);
`

/** A new file's switch to WAL can report SQLITE_BUSY without waiting, so opening is retried. */
function openWithRetry(path: string): DatabaseSync {
  for (let attempt = 0; ; attempt++) {
    try {
      return openDb(path, SCHEMA)
    } catch (error) {
      if (attempt >= 50 || !/locked|busy/i.test(String(error))) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.floor(Math.random() * 40))
    }
  }
}

export function weekStartUtc(atMs: number): number {
  const d = new Date(atMs)
  const sinceMonday = (d.getUTCDay() + 6) % 7
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday)
}

/** Share of the pre-reserve budget still unused in the tightest window decides the level. */
function gradeLevel(headroom: number): Level {
  if (headroom > 0.5) return 4
  if (headroom > 0.35) return 3
  if (headroom > 0.2) return 2
  return 1
}

export function judge(
  windows: WindowStates, reservePercent: number, source: "usage-endpoint" | "ledger", note: string,
): BudgetVerdict {
  const limit = 100 - Math.min(100, Math.max(0, reservePercent))
  const summary = WINDOWS.map((w) => `${w === "rolling" ? "5h" : w} ${windows[w].percent.toFixed(1)}%`).join(", ")
  const blocked = WINDOWS.filter((w) => windows[w].rateLimited || windows[w].percent >= limit - 1e-9)
  if (blocked.length) {
    return {
      maxLevel: 0, allowPaid: false, source,
      reason: `paid inference stopped: ${blocked.join(", ")} at or over ${limit}% or rate-limited (${summary}). ${note}`.trim(),
    }
  }
  const headroom = Math.min(...WINDOWS.map((w) => (limit - windows[w].percent) / limit))
  const graded = gradeLevel(headroom)
  const maxLevel = source === "ledger" ? Math.min(graded, NO_LIVE_DATA_CAP.ledger) as Level : graded
  return { maxLevel, allowPaid: true, source, reason: `${summary}; stop at ${limit}%. ${note}`.trim() }
}

/** True once a reset that was still ahead when the reading was taken has happened. */
function resetSince(cached: { at: number; usage: GoUsage }, w: WindowName, t: number): boolean {
  const reset = Date.parse(cached.usage[w].resetsAt)
  return reset > cached.at && reset <= t
}

export function openBudget(opts: BudgetOptions = {}): Budget {
  const now = opts.now ?? Date.now
  const config = opts.config ?? loadConfig()
  const fetchImpl = opts.fetchImpl ?? fetch
  const env = opts.env ?? process.env
  const keyPath = opts.keyPath ?? defaultKeyPath()
  const catalogList = Array.isArray(opts.goCatalog) ? opts.goCatalog : opts.goCatalog?.data
  const catalog = new Map<string, PricedModel>(FALLBACK_CATALOG.map((m) => [m.id, m]))
  for (const m of catalogList ?? []) catalog.set(m.id, m)

  const dbPath = opts.dbPath ?? join(stateDir(), "budget.sqlite")
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const db = openWithRetry(dbPath)
  if (dbPath !== ":memory:") chmodSync(dbPath, 0o600)

  let snapshot: { at: number; usage: GoUsage } | null = null
  let lastAttempt: { at: number; noSubscription: boolean; problem: string | null } | null = null
  let inflight: Promise<void> | null = null

  function costOf(model: ModelRef, tokens: TokenUsage, atMs = now()): number | null {
    const entry = catalog.get(model.id)
    if (model.providerID === "opencode") {
      // Zen ids ending in -free are zero-priced; paid Zen prices are not in the Go catalog.
      return model.id.endsWith("-free") ? 0 : null
    }
    return computeCost(entry?.cost, tokens, atMs)
  }

  /** The newest snapshot, whether fetched here or by another process sharing the database. */
  function newestSnapshot(): { at: number; usage: GoUsage } | null {
    const row = db.prepare("SELECT fetched_at, body FROM usage_cache WHERE id=1").get() as
      { fetched_at: number; body: string } | undefined
    if (row && (!snapshot || row.fetched_at > snapshot.at)) snapshot = { at: row.fetched_at, usage: JSON.parse(row.body) }
    return snapshot
  }

  async function refresh(): Promise<void> {
    const t = now()
    const cached = newestSnapshot()
    const failedRecently = lastAttempt?.problem && t - lastAttempt.at < CACHE_TTL_MS
    // A snapshot is also stale as soon as any of its windows has reset.
    const fresh = cached && t - cached.at >= 0 && t - cached.at < CACHE_TTL_MS &&
      !WINDOWS.some((w) => resetSince(cached, w, t))
    if (failedRecently || (fresh && !lastAttempt?.problem)) return
    inflight ??= (async () => {
      const supplied = await opts.keySource?.().catch(() => null)
      const lookup = supplied ? { key: supplied } : readGoKey(env, keyPath)
      if (lookup.key === null) {
        lastAttempt = { at: now(), noSubscription: false, problem: lookup.problem }
        return
      }
      const outcome = await fetchUsage(lookup.key, fetchImpl, FETCH_TIMEOUT_MS)
      const at = now()
      if (!outcome.ok) {
        lastAttempt = { at, noSubscription: outcome.noSubscription, problem: outcome.problem }
        return
      }
      lastAttempt = { at, noSubscription: false, problem: null }
      snapshot = { at, usage: outcome.usage }
      try {
        db.prepare("INSERT INTO usage_cache VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET fetched_at=excluded.fetched_at, body=excluded.body")
          .run(at, JSON.stringify(outcome.usage))
      } catch { /* the in-memory copy still serves this process */ }
    })().finally(() => { inflight = null })
    await inflight
  }

  /** Percent of each window's limit that this machine's Go requests since `from[w]` account for. */
  function ledgerPercent(from: Record<WindowName, number>, until: number) {
    const query = db.prepare(
      `SELECT COALESCE(SUM(cost_usd / allowance_usd), 0) AS fraction, COUNT(*) AS n,
              COALESCE(SUM(cost_usd IS NULL OR (cost_usd > 0 AND allowance_usd IS NULL)), 0) AS unpriced
       FROM ledger WHERE provider='opencode-go' AND at >= ? AND at <= ?`)
    const percent = {} as Record<WindowName, number>
    let rows = 0
    let unpriced = 0
    for (const w of WINDOWS) {
      const r = query.get(from[w], until) as { fraction: number; n: number; unpriced: number }
      percent[w] = r.fraction / WINDOW_SHARE[w] * 100
      if (w === "monthly") { rows = r.n; unpriced = r.unpriced }
    }
    return { percent, rows, unpriced }
  }

  /** The verdict plus the per-window figures it was based on (null when there are none). */
  function assess(): { verdict: BudgetVerdict; windows: WindowStates | null } {
    const t = now()
    const reserve = config.budget.reservePercent
    const problem = lastAttempt?.problem ?? null
    if (lastAttempt?.noSubscription) {
      return {
        windows: null,
        verdict: { maxLevel: 0, allowPaid: false, source: "usage-endpoint", reason: `paid Go inference stopped: ${problem}` },
      }
    }
    const cached = newestSnapshot()
    // Records stamped slightly ahead of this clock must still count.
    const until = Number.MAX_SAFE_INTEGER
    // Local spend after the snapshot, so a burst inside the cache period counts.
    const since = cached
      ? ledgerPercent({ rolling: cached.at + 1, weekly: cached.at + 1, monthly: cached.at + 1 }, until).percent
      : null

    if (cached && t - cached.at <= LIVE_MAX_AGE_MS && !WINDOWS.some((w) => resetSince(cached, w, t))) {
      const windows = {} as WindowStates
      for (const w of WINDOWS) {
        windows[w] = { percent: cached.usage[w].percent + since![w], rateLimited: cached.usage[w].status === "rate-limited" }
      }
      return {
        windows,
        verdict: judge(windows, reserve, "usage-endpoint", problem ? `(cached; latest refresh failed: ${problem})` : ""),
      }
    }

    // Trailing 5h and 31d cover any window anchored inside them, so they cannot undercount local use.
    const local = ledgerPercent({ rolling: t - 5 * HOUR + 1, weekly: weekStartUtc(t), monthly: t - 31 * DAY }, until)
    const windows = {} as WindowStates
    let usedStale = false
    for (const w of WINDOWS) {
      let percent = local.percent[w]
      let rateLimited = false
      // Usage only grows until a window resets, so an old reading stays a valid lower bound until then.
      const old = cached?.usage[w]
      if (old && Date.parse(old.resetsAt) > t) {
        usedStale = true
        percent = Math.max(percent, old.percent + since![w])
        rateLimited = old.status === "rate-limited"
      }
      windows[w] = { percent, rateLimited }
    }
    const why = problem ? `No live usage: ${problem}.` : "No recent live usage."

    if (local.rows === 0 && !usedStale) {
      return {
        windows: null,
        verdict: {
          maxLevel: NO_LIVE_DATA_CAP.unknown, allowPaid: true, source: "unknown",
          reason: `${why} No ledger data either, so remaining quota is unknown. Paid use is allowed so a connected ` +
            `subscription is not locked out, capped at level ${NO_LIVE_DATA_CAP.unknown}; the provider's own limits still apply.`,
        },
      }
    }
    const result = judge(windows, reserve, "ledger",
      `${why} Estimate from this machine's ledger${usedStale ? " and an older live reading" : ""}; other usage is invisible.`)
    if (local.unpriced > 0) {
      result.reason += ` ${local.unpriced} request(s) had no known price or allowance and are not counted.`
      result.maxLevel = Math.min(result.maxLevel, NO_LIVE_DATA_CAP.unknown) as Level
    }
    return { windows, verdict: result }
  }

  /** The owner's ceiling sits on top of every other rule, and fails closed when usage is unknown. */
  function capped(): BudgetVerdict {
    const { verdict: result, windows } = assess()
    const cap = config.budget.monthlyCapPercent ?? null
    if (cap === null || !result.allowPaid) return result
    const stop = (reason: string): BudgetVerdict => ({ maxLevel: 0, allowPaid: false, source: result.source, reason })
    if (!windows) return stop(`paid inference stopped: a ${cap}% monthly cap is set but usage cannot be read. ${result.reason}`)
    if (windows.monthly.percent >= cap - 1e-9)
      return stop(`paid inference stopped: monthly use ${windows.monthly.percent.toFixed(2)}% reached the ${cap}% cap`)
    return { ...result, reason: `${result.reason} Monthly cap ${cap}%, used ${windows.monthly.percent.toFixed(2)}%.` }
  }

  const verdictSync = (): BudgetVerdict => capped()

  async function verdict(): Promise<BudgetVerdict> {
    await refresh()
    return verdictSync()
  }

  function costPerAgent(): { usd: number; basis: "telemetry" | "default-assumption" } {
    const samples = (db.prepare(
      "SELECT cost_usd / agents AS c FROM tasks WHERE agents > 0 AND cost_usd > 0 ORDER BY ended_at DESC LIMIT 50",
    ).all() as { c: number }[]).map((r) => r.c).sort((a, b) => a - b)
    if (samples.length < MIN_SAMPLES) return { usd: DEFAULT_COST_PER_AGENT_USD, basis: "default-assumption" }
    // 75th percentile: under-estimating is the expensive mistake.
    return { usd: samples[Math.ceil(samples.length * 0.75) - 1]!, basis: "telemetry" }
  }

  return {
    costOf,

    record(sessionID, model, tokens, atMs = now(), requestId) {
      const t = cleanTokens(tokens)
      const cost = costOf(model, t, atMs)
      const allowance = model.providerID === "opencode-go" ? catalog.get(model.id)?.go?.monthly_usage?.go : undefined
      db.prepare(
        `INSERT INTO ledger (request_id, session_id, provider, model, input, output, reasoning, cache_read, cache_write, at, cost_usd, allowance_usd)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(request_id) DO NOTHING`,
      ).run(requestId ?? null, sessionID, model.providerID, modelKey(model), t.input, t.output, t.reasoning,
        t.cacheRead, t.cacheWrite, Math.round(atMs), cost,
        typeof allowance === "number" && allowance > 0 ? allowance : null)
      return cost
    },

    async usage() {
      await refresh()
      return !lastAttempt?.problem && snapshot ? structuredClone(snapshot.usage) : null
    },

    verdict,
    verdictSync,

    async fitsEscalation(agents, options = {}) {
      if (!Number.isInteger(agents) || agents < 1) throw new RangeError(`agents must be a positive integer, got ${agents}`)
      await refresh()
      const { verdict: current, windows } = assess()
      const estimate = options.costPerAgentUsd !== undefined
        ? { usd: Math.max(0, options.costPerAgentUsd), basis: "caller" as const }
        : costPerAgent()
      const allowance = catalog.get(config.primary.id)?.go?.monthly_usage?.go ?? 100
      const neededPercent = {} as Record<WindowName, number>
      for (const w of WINDOWS) neededPercent[w] = agents * estimate.usd / (allowance * WINDOW_SHARE[w]) * 100

      // Mirrors the level ladder: 2 agents need level 3, 3 or more need level 4.
      const requiredLevel = agents >= 3 ? 4 : agents === 2 ? 3 : 1
      let headroomPercent: Record<WindowName, number> | null = null
      if (windows) {
        const limit = 100 - config.budget.reservePercent
        headroomPercent = {} as Record<WindowName, number>
        for (const w of WINDOWS) headroomPercent[w] = Math.max(0, limit - windows[w].percent)
      }
      const short = headroomPercent ? WINDOWS.filter((w) => neededPercent[w] > headroomPercent![w]) : []
      const levelOk = current.allowPaid && current.maxLevel >= requiredLevel && agents <= config.god.maxAgents
      const fits = levelOk && short.length === 0
      const reason = fits
        ? `${agents} agent(s) fit`
        : !current.allowPaid ? "paid inference is not allowed now"
        : agents > config.god.maxAgents ? `config.god.maxAgents is ${config.god.maxAgents}`
        : current.maxLevel < requiredLevel ? `needs level ${requiredLevel}, budget allows ${current.maxLevel}`
        : `estimated cost exceeds remaining headroom in: ${short.join(", ")}`
      return {
        fits, agents, costPerAgentUsd: estimate.usd, costBasis: estimate.basis,
        neededPercent, headroomPercent, verdict: current, reason,
      }
    },

    recordTask(task) {
      const bool = (v: boolean | null) => v === null ? null : Number(v)
      db.prepare("INSERT OR REPLACE INTO tasks VALUES (?,?,?,?,?,?,?,?,?)").run(
        task.id, task.level, task.agents, task.startedAt, task.endedAt, task.costUsd,
        bool(task.testsPassed), bool(task.accepted), JSON.stringify(task.models))
    },

    spentSince(atMs) {
      return Number((db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ledger WHERE provider = 'opencode-go' AND at >= ?").get(atMs) as { total: number }).total)
    },

    stats() {
      const rows = db.prepare(
        `SELECT level, COUNT(*) AS tasks, SUM(cost_usd) AS costUsd, COUNT(tests_passed) AS testsRun,
                COALESCE(SUM(tests_passed = 1), 0) AS testsPassed, COALESCE(SUM(accepted = 1), 0) AS accepted,
                COALESCE(SUM(accepted = 0), 0) AS rejected, SUM(MAX(ended_at - started_at, 0)) AS duration
         FROM tasks GROUP BY level ORDER BY level`,
      ).all() as unknown as (LevelStats & { level: Level; duration: number })[]
      const total: Stats = {
        tasks: 0, costUsd: 0, testsRun: 0, testsPassed: 0, accepted: 0, rejected: 0,
        avgCostUsd: 0, avgDurationMs: 0, byLevel: {},
      }
      let duration = 0
      for (const { level, duration: levelDuration, ...row } of rows) {
        total.byLevel[level] = { ...row }
        for (const k of ["tasks", "costUsd", "testsRun", "testsPassed", "accepted", "rejected"] as const) total[k] += row[k]
        duration += levelDuration
      }
      if (total.tasks) {
        total.avgCostUsd = total.costUsd / total.tasks
        total.avgDurationMs = duration / total.tasks
      }
      return total
    },

    close() { db.close() },
  }
}
