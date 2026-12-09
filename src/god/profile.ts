// A throwaway OpenCode profile for one agent. The agent never sees the owner's OpenCode data, server
// password, session history or refresh token: only a copy of the sign-in's access token.
import { execFile, execFileSync } from "node:child_process"
import { chmodSync, cpSync, existsSync, writeFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { install } from "../install.ts"
import { forceRemove } from "../shared/fs.ts"
import { stateDir } from "../shared/paths.ts"
import type { ModelRef, ProviderID } from "../shared/types.ts"

/**
 * Third-party additions for an experiment arm. They are added only after the profile's unsandboxed setup step,
 * so their code first runs inside the agent's sandbox.
 */
export interface ProfileExtras {
  /** Folders whose subfolders each hold a SKILL.md; copied into the profile's skills. */
  skills?: string[]
  /**
   * Plugins: an npm spec pinned to an exact version ("name@1.2.3"), or a local folder with an index.js
   * (a checkout at a fixed commit), which is copied into the profile.
   */
  plugins?: string[]
  /** Files copied into the profile's OpenCode config folder by name (a plugin's own settings). */
  files?: string[]
  /** Folders whose entries are copied into the agent's home folder (a plugin that reads ~/.name). */
  home?: string[]
  /** OpenCode agent to run instead of gm-worker, such as a plugin's own orchestrator. */
  agent?: string
}

const PINNED = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@\d+\.\d+\.\d+$/i
export function checkExtras(extras: ProfileExtras): void {
  for (const spec of extras.plugins ?? [])
    if (!PINNED.test(spec) && !existsSync(join(spec, "index.js")))
      throw new Error(`plugin "${spec}" must be name@X.Y.Z (an exact version) or a folder with an index.js`)
  for (const dir of extras.skills ?? [])
    if (!existsSync(dir) || !readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory() && existsSync(join(dir, e.name, "SKILL.md"))))
      throw new Error(`${dir} has no skill folders (each needs a SKILL.md)`)
  for (const file of extras.files ?? []) if (!existsSync(file)) throw new Error(`profile file ${file} not found`)
  for (const dir of extras.home ?? []) if (!existsSync(dir)) throw new Error(`home folder ${dir} not found`)
}

type Json = Record<string, unknown>
const isJsonObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
function mergeJson(base: Json, over: Json): Json {
  const out: Json = { ...base }
  for (const [k, v] of Object.entries(over)) out[k] = isJsonObj(v) && isJsonObj(out[k]) ? mergeJson(out[k] as Json, v) : v
  return out
}

/** Adds an experiment's skills, plugins and settings files to a built profile. */
export function addExtras(configDir: string, extras: ProfileExtras, homeDir?: string): void {
  checkExtras(extras)
  if (homeDir) for (const dir of extras.home ?? []) for (const entry of readdirSync(dir))
    cpSync(resolve(dir, entry), join(homeDir, entry), { recursive: true, dereference: true })
  const opencode = join(configDir, "opencode")
  for (const dir of extras.skills ?? []) for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !existsSync(join(dir, entry.name, "SKILL.md"))) continue
    const target = join(opencode, "skills", entry.name)
    // Our own skills keep their names; an extra with the same name would silently replace one.
    if (existsSync(target)) throw new Error(`extra skill "${entry.name}" clashes with an installed skill`)
    cpSync(resolve(dir, entry.name), target, { recursive: true, dereference: true })
  }
  for (const file of extras.files ?? []) {
    // A file named *.merge.json is merged into the profile's opencode.jsonc (an arm's model limit or compaction
    // setting) instead of replacing it, so the harness's own settings stay.
    if (basename(file).endsWith(".merge.json")) {
      const path = join(opencode, "opencode.jsonc")
      const merged = mergeJson(JSON.parse(readFileSync(path, "utf8")), JSON.parse(readFileSync(file, "utf8")))
      writeFileSync(path, JSON.stringify(merged, null, 2))
    } else cpSync(resolve(file), join(opencode, basename(file)), { dereference: true })
  }
  if (extras.plugins?.length) {
    const plugins = extras.plugins.map((spec) => {
      if (PINNED.test(spec)) return spec
      // OpenCode V2 takes a local plugin as an absolute folder path; the copy lives inside the profile.
      const target = join(opencode, "extra-plugins", basename(resolve(spec)))
      cpSync(resolve(spec), target, { recursive: true, dereference: true, filter: (src) => basename(src) !== ".git" })
      return target
    })
    const path = join(opencode, "opencode.jsonc")
    const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    // V2's key; V1 used "plugin".
    writeFileSync(path, JSON.stringify({ ...config, plugins }, null, 2))
  }
}

export interface AgentProfile {
  root: string
  env: Record<string, string>
  /** Mounted over the usual state folder inside the sandbox. */
  state: string
}

/** How long an agent waits for a provider's response headers before OpenCode retries. */
export const HEADER_TIMEOUT_MS = 60_000

/**
 * How long an agent waits between streamed chunks before OpenCode retries. A stream that went quiet after its
 * headers held one build agent for 82 minutes (loop run 8, HARNESS-14); the model streams its reasoning, so a
 * healthy response is never silent this long.
 */
export const CHUNK_TIMEOUT_MS = 180_000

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
      // A pasted API key never expires, so it only enters a sandbox when the owner says so.
      if (value.type !== "oauth" && process.env.GODMODE_ALLOW_KEY_IN_SANDBOX !== "1") continue
      if (value.type === "oauth") {
        // Allowlist, so a new field in a future OpenCode is not copied by default. The account metadata
        // (email, account and organisation ids) is not needed to make requests.
        row.value = JSON.stringify({ type: "oauth", methodID: value.methodID, access: value.access, refresh: "", expires: value.expires, metadata: {} })
      }
      if ("label" in row) row.label = "agent"
      const columns = Object.keys(row)
      target.prepare(`INSERT OR REPLACE INTO credential (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
        .run(...columns.map((c) => row[c]))
    }
    return Number((target.prepare("SELECT COUNT(*) AS n FROM credential").get() as { n: number }).n)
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

/**
 * Adds read permission for the sandbox's read-only mounts to an agent definition. Without it OpenCode's read tool
 * refuses them as external directories, agents dump the files through the shell instead (more context), and a
 * researcher, which has no shell, reports them as unreadable (PERF-1 audit). Writes stay impossible: the sandbox
 * mounts these paths read-only, and the edit rules are unchanged.
 */
export function allowReadOnlyDirs(agentMarkdown: string, dirs: string[]): string {
  if (!dirs.length) return agentMarkdown
  const end = agentMarkdown.indexOf("\n---", 4)
  if (!agentMarkdown.startsWith("---\n") || end < 0 || !/\npermissions:\n/.test(agentMarkdown.slice(0, end))) return agentMarkdown
  const rules = dirs.map((dir) => `\n  - action: external_directory\n    resource: ${JSON.stringify(`${dir.replace(/\/+$/, "")}/*`)}\n    effect: allow`).join("")
  return agentMarkdown.slice(0, end) + rules + agentMarkdown.slice(end)
}

/** `state` sits outside `root`, so the agent, which can write `root`, cannot swap it for a link. */
export async function createProfile(root: string, state: string, opencodeBin = "opencode", readOnlyDirs: string[] = [], extras: ProfileExtras = {}): Promise<AgentProfile> {
  try {
    const profile = await build(root, state, opencodeBin)
    addExtras(join(root, "config"), extras, join(root, "home"))
    const agents = join(root, "config", "opencode", "agents")
    if (readOnlyDirs.length && existsSync(agents)) for (const name of readdirSync(agents)) {
      const path = join(agents, name)
      // The installed definitions are links into the project; the profile gets its own edited copies.
      const text = readFileSync(path, "utf8")
      forceRemove(path)
      writeFileSync(path, allowReadOnlyDirs(text, readOnlyDirs), { mode: 0o600 })
    }
    return profile
  } catch (error) {
    destroyProfile({ root, state })
    throw error
  }
}

async function build(root: string, state: string, opencodeBin: string): Promise<AgentProfile> {
  const dirs: Record<string, string> = { ...Object.fromEntries(["config", "data", "state", "cache"].map((name) => [name, join(root, name)])), gm: state }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  install(join(dirs.config!, "opencode"))
  // OpenCode's search tool needs a provider key or an interactive choice, which an unattended run cannot give,
  // so it is turned off; agents search by fetching keyless search pages instead (see gm-researcher).
  // A stalled provider cost one agent 300 s before its retry (PERF-1 audit); a minute is ample for headers.
  const stall = { options: { headerTimeout: HEADER_TIMEOUT_MS, chunkTimeout: CHUNK_TIMEOUT_MS } }
  writeFileSync(join(dirs.config!, "opencode", "opencode.jsonc"), JSON.stringify({
    $schema: "https://opencode.ai/config.json", websearch: false, provider: { opencode: stall, "opencode-go": stall },
  }, null, 2))
  const env = {
    XDG_CONFIG_HOME: dirs.config!, XDG_DATA_HOME: dirs.data!, XDG_STATE_HOME: dirs.state!, XDG_CACHE_HOME: dirs.cache!,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  }
  // OpenCode creates its own database schema; the credential is added afterwards.
  // This step is not sandboxed, and OpenCode loads plugins from the folder it starts in and its
  // parents. So it starts in a new empty folder, with its own HOME and none of our environment.
  const empty = mkdtempSync(join(tmpdir(), "gm-init-"))
  try {
    await promisify(execFile)(opencodeBin, ["models", "--standalone"], {
      cwd: empty, timeout: 120_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: empty, LANG: process.env.LANG ?? "C.UTF-8", ...env, GODMODE_DISABLE: "1" },
    })
  } finally {
    forceRemove(empty)
  }
  copyAccessOnly(hostData(), join(dirs.data!, "opencode", "opencode.db"))
  for (const name of ["budget.sqlite", "rotation.db"]) snapshotDb(join(stateDir(), name), join(dirs.gm!, name))
  return { root, env, state }
}

export interface LedgerEntry {
  sessionID: string; model: ModelRef; atMs: number; requestId: string
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
}

const READER = join(dirname(fileURLToPath(import.meta.url)), "read-ledger.ts")
const LEDGER_LIMIT_BYTES = 64 * 1024 * 1024

/** The ledger an agent wrote is untrusted: only token counts are taken, and the host re-prices them. */
export function readAgentLedger(profile: Pick<AgentProfile, "state">, since: number, timeoutMs = 60_000): LedgerEntry[] {
  const path = join(profile.state, "budget.sqlite")
  const directory = lstatSync(profile.state, { throwIfNoEntry: false })
  if (!directory?.isDirectory()) return []
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.size > LEDGER_LIMIT_BYTES)) return []
  }
  if (!existsSync(path)) return []
  try {
    const out = execFileSync(process.execPath, [READER, path, String(since)], { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" })
    const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
    return (JSON.parse(out) as Record<string, unknown>[]).map((r) => {
      // The ledger stores the full "provider/model" key in its model column.
      const id = String(r.model).replace(`${r.provider}/`, "")
      return {
        sessionID: String(r.session_id), model: { providerID: String(r.provider) as ProviderID, id }, atMs: count(r.at), requestId: String(r.request_id),
        tokens: { input: count(r.input), output: count(r.output), reasoning: count(r.reasoning), cacheRead: count(r.cache_read), cacheWrite: count(r.cache_write) },
      }
    })
  } catch {
    return []
  }
}

export function destroyProfile(profile: Pick<AgentProfile, "root" | "state">): void {
  for (const path of [profile.root, profile.state]) forceRemove(path)
}

/**
 * Deletes profiles left by a run that crashed, was killed or lost power; each holds a token copy.
 * A folder is only removed when no live harness process owns it.
 */
export function reapProfiles(runsDir: string, onState?: (state: string) => void): number {
  let removed = 0
  for (const run of existsSync(runsDir) ? readdirSync(runsDir) : []) {
    const dir = join(runsDir, run)
    let owner = 0
    try { owner = Number(readFileSync(join(dir, "owner.pid"), "utf8")) } catch { /* no owner recorded */ }
    if (owner > 0) try { process.kill(owner, 0); continue } catch { /* the owner is gone */ }
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (!name.isDirectory() || !/^(profile|state)-agent-\d+$/.test(name.name)) continue
      // A killed run's spending was never merged; take it before the record is deleted.
      if (name.name.startsWith("state-")) try { onState?.(join(dir, name.name)) } catch { /* removal still happens */ }
      if (forceRemove(join(dir, name.name))) removed++
    }
  }
  return removed
}
