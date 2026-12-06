import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ModelRef, PrivacyMode } from "./types.ts"

export interface Config {
  primary: ModelRef
  /** Used for the primary agent until a Go subscription is connected. */
  primaryFallback: ModelRef
  privacy: PrivacyMode
  rotation: { catalogTtlMinutes: number; profileTtlDays: number; maxProbeRunsPerDay: number }
  budget: {
    reservePercent: number
    /** Hard ceiling on the monthly allowance, in percent. null leaves only the reserve. */
    monthlyCapPercent: number | null
    /** Per-task ceiling by level, in percent of the monthly allowance. */
    taskCapPercent: Record<number, number>
  }
  context: {
    maxToolOutputChars: number
    dedupeMinChars: number
    /** Model-driven compaction (context_collapse / context_recall); off when absent. */
    modelCompaction?: Partial<import("../context/collapse.ts").CollapseSettings>
  }
  god: { maxAgents: number; agentTimeoutMinutes: number }
  router: { backend: "heuristic" | "http"; url: string | null; timeoutMs: number }
}

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

type Json = Record<string, unknown>
function merge(base: Json, over: Json): Json {
  const out: Json = { ...base }
  for (const [k, v] of Object.entries(over)) {
    const prev = out[k]
    out[k] = v && typeof v === "object" && !Array.isArray(v) && prev && typeof prev === "object"
      ? merge(prev as Json, v as Json)
      : v
  }
  return out
}

/** config/godmode.json, then config/profile.<GODMODE_PROFILE>.json, then the untracked config/local.json. */
export function loadConfig(profile = process.env.GODMODE_PROFILE, root = projectRoot): Config {
  const read = (file: string) => JSON.parse(readFileSync(join(root, "config", file), "utf8")) as Json
  let config = read("godmode.json")
  if (profile) {
    const file = `profile.${profile}.json`
    if (!existsSync(join(root, "config", file))) throw new Error(`Unknown GODMODE_PROFILE "${profile}": config/${file} not found`)
    config = merge(config, read(file))
  }
  if (existsSync(join(root, "config", "local.json"))) config = merge(config, read("local.json"))
  const cap = (config.budget as Json).monthlyCapPercent
  // A mistyped cap must stop startup rather than silently mean "no cap".
  if (cap !== null && !(typeof cap === "number" && cap >= 0 && cap <= 100))
    throw new Error(`budget.monthlyCapPercent must be null or a number from 0 to 100, got ${JSON.stringify(cap)}`)
  return config as unknown as Config
}
