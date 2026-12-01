// A throwaway OpenCode profile for one agent. The agent never sees the owner's OpenCode data, server
// password, session history or refresh token: only a copy of the sign-in's access token.
import { execFile } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { install } from "../install.ts"
import { stateDir } from "../shared/paths.ts"
import type { ModelRef, ProviderID } from "../shared/types.ts"

export interface AgentProfile {
  root: string
  env: Record<string, string>
  /** Mounted over the usual state folder inside the sandbox. */
  state: string
}

const hostData = () => join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "opencode.db")

/** Copies credential rows with every renewal secret removed. Values are never logged. */
export function copyAccessOnly(sourceDb: string, targetDb: string): number {
  if (!existsSync(sourceDb)) return 0
  const source = new DatabaseSync(sourceDb, { readOnly: true })
  const target = new DatabaseSync(targetDb)
  try {
    const rows = source.prepare("SELECT * FROM credential WHERE integration_id IN ('opencode','opencode-go')").all() as Record<string, any>[]
    for (const row of rows) {
      const value = JSON.parse(String(row.value)) as Record<string, unknown>
      if ("refresh" in value) value.refresh = ""
      row.value = JSON.stringify(value)
      const columns = Object.keys(row)
      target.prepare(`INSERT OR REPLACE INTO credential (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
        .run(...columns.map((c) => row[c]))
    }
    return rows.length
  } finally {
    source.close()
    target.close()
  }
}

function snapshotDb(from: string, to: string): void {
  if (!existsSync(from)) return
  const db = new DatabaseSync(from, { readOnly: true })
  try { db.prepare("VACUUM INTO ?").run(to) } finally { db.close() }
}

export async function createProfile(root: string, opencodeBin = "opencode"): Promise<AgentProfile> {
  const dirs = Object.fromEntries(["config", "data", "state", "cache", "gm"].map((name) => [name, join(root, name)])) as Record<string, string>
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  install(join(dirs.config!, "opencode"))
  const env = {
    XDG_CONFIG_HOME: dirs.config!, XDG_DATA_HOME: dirs.data!, XDG_STATE_HOME: dirs.state!, XDG_CACHE_HOME: dirs.cache!,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  }
  // OpenCode creates its own database schema; the credential is added afterwards.
  await promisify(execFile)(opencodeBin, ["models", "--standalone"], { env: { ...process.env, ...env, GODMODE_DISABLE: "1" }, timeout: 120_000 })
  copyAccessOnly(hostData(), join(dirs.data!, "opencode", "opencode.db"))
  for (const name of ["budget.sqlite", "rotation.db"]) snapshotDb(join(stateDir(), name), join(dirs.gm!, name))
  return { root, env, state: dirs.gm! }
}

export interface LedgerEntry {
  sessionID: string; model: ModelRef; atMs: number; requestId: string
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
}

/** The ledger an agent wrote is untrusted: only token counts are taken, and the host re-prices them. */
export function readAgentLedger(profile: Pick<AgentProfile, "state">, since: number): LedgerEntry[] {
  const path = join(profile.state, "budget.sqlite")
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && !stat.isFile()) return []
  }
  if (!existsSync(path)) return []
  try {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const rows = db.prepare("SELECT * FROM ledger WHERE at >= ? AND request_id IS NOT NULL LIMIT 20000").all(since) as Record<string, any>[]
      const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
      return rows.map((r) => {
        // The ledger stores the full "provider/model" key in its model column.
        const id = String(r.model).replace(`${r.provider}/`, "")
        return {
          sessionID: String(r.session_id), model: { providerID: String(r.provider) as ProviderID, id }, atMs: count(r.at), requestId: String(r.request_id),
          tokens: { input: count(r.input), output: count(r.output), reasoning: count(r.reasoning), cacheRead: count(r.cache_read), cacheWrite: count(r.cache_write) },
        }
      })
    } finally { db.close() }
  } catch {
    return []
  }
}

export const destroyProfile = (profile: Pick<AgentProfile, "root">) => rmSync(profile.root, { recursive: true, force: true })
