// Local record of every `gm solve` run, the raw material for reviewing what actually works.
// A passing verify command is recorded separately from the owner's verdict: they are not the same thing.
import { createHash } from "node:crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"
import { openDb } from "./shared/db.ts"
import { stateDir } from "./shared/paths.ts"
import type { ResearchRecord } from "./shared/types.ts"

export interface RoundLog {
  level: number
  reasons: string[]
  backend: string
  model: string
  effort: string | null
  /** This round ran on a free model and was not charged against the task cap. */
  free: boolean
  agents: {
    actor: string; verified: boolean | null; files: number; touchedTests: boolean; timedOut: boolean; errors: string[]
    skills: string[]; tools: number; steps: number
    tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
    costUsd: number
  }[]
  winner: string | null
  startedAt: number
  endedAt: number
}

export interface RunLog {
  id: string
  startedAt: number
  endedAt: number
  /** Hash only, unless the owner opts in to storing task text. */
  taskHash: string
  task: string | null
  harnessVersion: string
  /** Optional benchmark/session label, set by `gm trial`. */
  label?: string | null
  success: boolean
  stopped: string
  costUsd: number
  rounds: RoundLog[]
  /** null when the caller did not ask for research; otherwise what the round produced. */
  research: ResearchRecord | null
  verdict: "accepted" | "rejected" | null
  verdictReason: string | null
}

export const taskHash = (task: string) => createHash("sha256").update(task).digest("hex").slice(0, 16)

export function openRunLog(path = join(stateDir(), "runs.sqlite")) {
  const db = openDb(path, `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, body TEXT NOT NULL, verdict TEXT, verdict_reason TEXT, verdict_at INTEGER)`)
  if (path !== ":memory:") chmodSync(path, 0o600)
  type Row = { body: string; verdict: RunLog["verdict"]; verdict_reason: string | null }
  const hydrate = (row: Row): RunLog => ({ ...(JSON.parse(row.body) as RunLog), verdict: row.verdict, verdictReason: row.verdict_reason })
  return {
    save(run: RunLog): void {
      db.prepare("INSERT INTO runs (id, started_at, body) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
        .run(run.id, run.startedAt, JSON.stringify({ ...run, verdict: undefined, verdictReason: undefined }))
    },
    /** Accepts a unique id prefix. */
    get(prefix: string): RunLog | null {
      if (!/^[0-9a-f-]{4,}$/i.test(prefix)) return null
      const rows = db.prepare("SELECT body, verdict, verdict_reason FROM runs WHERE id LIKE ? LIMIT 2").all(`${prefix}%`) as unknown as Row[]
      return rows.length === 1 ? hydrate(rows[0]!) : null
    },
    list(limit = 20): RunLog[] {
      return (db.prepare("SELECT body, verdict, verdict_reason FROM runs ORDER BY started_at DESC LIMIT ?").all(limit) as unknown as Row[]).map(hydrate)
    },
    setVerdict(prefix: string, verdict: "accepted" | "rejected", reason: string): RunLog {
      const run = this.get(prefix)
      if (!run) throw new Error(`No single run matches "${prefix}"`)
      db.prepare("UPDATE runs SET verdict=?, verdict_reason=?, verdict_at=? WHERE id=?").run(verdict, reason.slice(0, 2000), Date.now(), run.id)
      return { ...run, verdict, verdictReason: reason }
    },
    close: () => db.close(),
  }
}
