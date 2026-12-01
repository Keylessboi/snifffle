import type { DatabaseSync } from "node:sqlite"
import { openDb, transaction } from "../shared/db.ts"
import type { CapabilityProfile, CatalogModel, ProviderID } from "../shared/types.ts"

const SCHEMA = `
CREATE TABLE IF NOT EXISTS catalog_meta (provider TEXT PRIMARY KEY, fetched_at INTEGER, skipped INTEGER NOT NULL DEFAULT 0, error TEXT);
CREATE TABLE IF NOT EXISTS catalog (provider TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (provider, id));
CREATE TABLE IF NOT EXISTS profiles (key TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS health (key TEXT PRIMARY KEY, recent TEXT NOT NULL DEFAULT '', demoted_at INTEGER,
  probe_after INTEGER NOT NULL DEFAULT 0, probe_failures INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS cooldowns (scope TEXT PRIMARY KEY, until INTEGER NOT NULL, strikes INTEGER NOT NULL, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS limit_events (provider TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, free_limit INTEGER NOT NULL, PRIMARY KEY (provider, key));
CREATE TABLE IF NOT EXISTS probe_runs (day TEXT PRIMARY KEY, count INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS assignments (role TEXT NOT NULL, providers TEXT NOT NULL, key TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (role, providers));
CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, detail TEXT NOT NULL);
`

const MINUTE = 60_000, HOUR = 60 * MINUTE
export const COOLDOWN = {
  modelBase: 5 * MINUTE,
  providerBase: 30 * MINUTE,
  failureBase: 30 * MINUTE,
  unavailableBase: 6 * HOUR,
  violation: 7 * 24 * HOUR,
  /** Caps our own exponential growth. A longer server-stated retry-after is still honored. */
  max: 24 * HOUR,
  maxStated: 7 * 24 * HOUR,
  /** Distinct models limited within this window suggest the shared free allowance is gone. */
  exhaustionWindow: 15 * MINUTE,
  exhaustionModels: 3,
  /** OpenCode's explicit free-limit error needs less corroboration. */
  exhaustionFreeLimitModels: 2,
}

export const providerScope = (provider: ProviderID) => `provider:${provider}`

export interface Cooldown { scope: string; until: number; strikes: number; reason: string }
export interface Health { recent: string; demotedAt: number | null; probeAfter: number }
export interface CatalogMeta { fetchedAt: number | null; skipped: number; error: string | null }

export class Store {
  db: DatabaseSync
  constructor(path: string) { this.db = openDb(path, SCHEMA) }

  private get<T>(sql: string, ...args: (string | number | null)[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined
  }
  private all<T>(sql: string, ...args: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...args) as T[]
  }
  private run(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).run(...args)
  }
  transaction<T>(fn: () => T): T { return transaction(this.db, fn) }

  log(at: number, kind: string, subject: string, detail = ""): void {
    this.run("INSERT INTO changes (at, kind, subject, detail) VALUES (?, ?, ?, ?)", at, kind, subject, detail.slice(0, 500))
    this.run("DELETE FROM changes WHERE seq <= (SELECT MAX(seq) FROM changes) - 500")
  }
  changes(limit: number) {
    return this.all<{ at: number; kind: string; subject: string; detail: string }>("SELECT at, kind, subject, detail FROM changes ORDER BY seq DESC LIMIT ?", limit)
  }

  // Catalog. Only free models are cached: anything absent is treated as unusable.
  meta(provider: ProviderID): CatalogMeta {
    const row = this.get<{ fetched_at: number | null; skipped: number; error: string | null }>("SELECT * FROM catalog_meta WHERE provider = ?", provider)
    return { fetchedAt: row?.fetched_at ?? null, skipped: row?.skipped ?? 0, error: row?.error ?? null }
  }
  catalogError(provider: ProviderID, message: string): void {
    this.run("INSERT INTO catalog_meta (provider, error) VALUES (?, ?) ON CONFLICT (provider) DO UPDATE SET error = excluded.error", provider, message)
  }
  models(provider: ProviderID): CatalogModel[] {
    return this.all<{ json: string }>("SELECT json FROM catalog WHERE provider = ? ORDER BY id", provider).map((r) => JSON.parse(r.json) as CatalogModel)
  }
  model(provider: ProviderID, id: string): CatalogModel | null {
    const row = this.get<{ json: string }>("SELECT json FROM catalog WHERE provider = ? AND id = ?", provider, id)
    return row ? (JSON.parse(row.json) as CatalogModel) : null
  }
  /** Call inside a transaction. */
  replaceCatalog(provider: ProviderID, models: CatalogModel[], fetchedAt: number, skipped: number): void {
    this.run("DELETE FROM catalog WHERE provider = ?", provider)
    for (const model of models) this.run("INSERT INTO catalog (provider, id, json) VALUES (?, ?, ?)", provider, model.id, JSON.stringify(model))
    this.run("INSERT OR REPLACE INTO catalog_meta (provider, fetched_at, skipped, error) VALUES (?, ?, ?, NULL)", provider, fetchedAt, skipped)
  }

  profile(key: string): CapabilityProfile | null {
    const row = this.get<{ json: string }>("SELECT json FROM profiles WHERE key = ?", key)
    return row ? (JSON.parse(row.json) as CapabilityProfile) : null
  }
  saveProfile(profile: CapabilityProfile): void {
    this.transaction(() => {
      this.run("INSERT OR REPLACE INTO profiles (key, json) VALUES (?, ?)", profile.key, JSON.stringify(profile))
      this.ensureHealth(profile.key)
      this.run("UPDATE health SET recent = '', demoted_at = NULL, probe_after = 0, probe_failures = 0 WHERE key = ?", profile.key)
      this.run("DELETE FROM cooldowns WHERE scope = ? AND reason IN ('failures', 'unavailable')", profile.key)
    })
  }

  private ensureHealth(key: string): void { this.run("INSERT OR IGNORE INTO health (key) VALUES (?)", key) }
  health(key: string): Health {
    const row = this.get<{ recent: string; demoted_at: number | null; probe_after: number }>("SELECT * FROM health WHERE key = ?", key)
    return { recent: row?.recent ?? "", demotedAt: row?.demoted_at ?? null, probeAfter: row?.probe_after ?? 0 }
  }

  cooldown(scope: string): Cooldown | null {
    return this.get<Cooldown>("SELECT * FROM cooldowns WHERE scope = ?", scope) ?? null
  }
  activeCooldowns(now: number): Cooldown[] {
    return this.all<Cooldown>("SELECT * FROM cooldowns WHERE until > ? ORDER BY scope", now)
  }
  /**
   * Exponential backoff. Reports arriving while the scope is already cooling (several processes
   * hitting one limit) do not add strikes; they can only extend the end time.
   */
  private cool(scope: string, now: number, base: number, reason: string, statedMs = 0): void {
    const previous = this.cooldown(scope)
    const active = previous !== null && previous.until > now
    const strikes = active ? Math.max(previous.strikes, 1) : (previous?.strikes ?? 0) + 1
    const backoff = Math.min(base * 2 ** Math.min(strikes - 1, 20), COOLDOWN.max)
    const stated = Number.isFinite(statedMs) ? Math.min(Math.max(statedMs, 0), COOLDOWN.maxStated) : 0
    const until = Math.max(now + Math.max(backoff, stated), active ? previous.until : 0)
    this.run("INSERT OR REPLACE INTO cooldowns (scope, until, strikes, reason) VALUES (?, ?, ?, ?)", scope, until, strikes, reason)
    if (!active) this.log(now, "cooldown", scope, `${reason}, until ${new Date(until).toISOString()}`)
  }
  coolModel(key: string, now: number, base: number, reason: string): void {
    this.transaction(() => this.cool(key, now, base, reason))
  }

  rateLimited(provider: ProviderID, key: string, now: number, retryAfterMs: number | undefined, freeLimit: boolean): void {
    this.transaction(() => {
      this.cool(key, now, COOLDOWN.modelBase, freeLimit ? "free-limit" : "rate-limit", retryAfterMs)
      this.run("DELETE FROM limit_events WHERE at < ?", now - COOLDOWN.exhaustionWindow)
      this.run(`INSERT INTO limit_events (provider, key, at, free_limit) VALUES (?, ?, ?, ?)
        ON CONFLICT (provider, key) DO UPDATE SET at = excluded.at, free_limit = MAX(free_limit, excluded.free_limit)`, provider, key, now, freeLimit ? 1 : 0)
      const seen = this.get<{ models: number; free: number }>("SELECT COUNT(*) AS models, COALESCE(SUM(free_limit), 0) AS free FROM limit_events WHERE provider = ?", provider)!
      if (seen.models >= COOLDOWN.exhaustionModels || seen.free >= COOLDOWN.exhaustionFreeLimitModels)
        this.cool(providerScope(provider), now, COOLDOWN.providerBase, "free allowance appears exhausted", retryAfterMs)
    })
  }

  succeeded(provider: ProviderID, key: string, now: number): void {
    this.transaction(() => {
      this.ensureHealth(key)
      this.run("UPDATE health SET recent = substr(recent || '1', -10) WHERE key = ?", key)
      // Backoff restarts from the base after a success. Active cooldowns are left to expire.
      this.run("UPDATE cooldowns SET strikes = 0 WHERE scope IN (?, ?) AND until <= ? AND reason != 'failures'", key, providerScope(provider), now)
      this.run("DELETE FROM limit_events WHERE provider = ? AND key = ?", provider, key)
    })
  }

  /** Demotes after 3 failures in a row, or 5 among the last 10 outcomes. */
  failed(key: string, now: number): void {
    this.transaction(() => {
      this.ensureHealth(key)
      const recent = (this.health(key).recent + "0").slice(-10)
      const demote = recent.endsWith("000") || recent.split("0").length - 1 >= 5
      this.run("UPDATE health SET recent = ? WHERE key = ?", demote ? "" : recent, key)
      if (!demote) return
      this.run("UPDATE health SET demoted_at = ? WHERE key = ?", now, key)
      this.log(now, "demoted", key, "repeated real-world failures; re-probe required")
      this.cool(key, now, COOLDOWN.failureBase, "failures")
    })
  }

  probeFailed(key: string, now: number, reason: string): void {
    this.transaction(() => {
      this.ensureHealth(key)
      const row = this.get<{ probe_failures: number }>("SELECT probe_failures FROM health WHERE key = ?", key)!
      const wait = Math.min(HOUR * 2 ** Math.min(row.probe_failures, 20), COOLDOWN.max)
      this.run("UPDATE health SET probe_failures = probe_failures + 1, probe_after = ? WHERE key = ?", now + wait, key)
      this.log(now, "probe-failed", key, reason)
    })
  }

  /** Stops two processes from spending quota on the same model at once. */
  lease(key: string, now: number, durationMs: number): boolean {
    return this.transaction(() => {
      this.ensureHealth(key)
      return this.run("UPDATE health SET lease_until = ? WHERE key = ? AND lease_until <= ?", now + durationMs, key, now).changes === 1
    })
  }
  release(key: string): void { this.run("UPDATE health SET lease_until = 0 WHERE key = ?", key) }

  probeRunsOn(day: string): number {
    return this.get<{ count: number }>("SELECT count FROM probe_runs WHERE day = ?", day)?.count ?? 0
  }
  claimProbeRun(day: string, max: number): boolean {
    return this.transaction(() => {
      if (this.probeRunsOn(day) >= max) return false
      this.run("INSERT INTO probe_runs (day, count) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET count = count + 1", day)
      return true
    })
  }

  assignment(role: string, providers: string): string | undefined {
    return this.get<{ key: string }>("SELECT key FROM assignments WHERE role = ? AND providers = ?", role, providers)?.key
  }
  assign(role: string, providers: string, key: string, now: number): void {
    this.transaction(() => {
      if (this.assignment(role, providers) === key) return
      this.run("INSERT OR REPLACE INTO assignments (role, providers, key, since) VALUES (?, ?, ?, ?)", role, providers, key, now)
      this.log(now, "assignment", role, `${key} (${providers})`)
    })
  }
  assignments() {
    return this.all<{ role: string; providers: string; key: string; since: number }>("SELECT * FROM assignments ORDER BY role, providers")
  }

  close(): void { this.db.close() }
}
