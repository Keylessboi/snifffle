import type { CapabilityProfile, ModelRef, PrivacyMode, ProviderID, Role } from "../shared/types.ts"
import type { Config } from "../shared/config.ts"
import type { ProbeRunner } from "./runner.ts"

export interface CatalogDiff { added: string[]; removed: string[]; changed: string[] }

export interface Outcome {
  ok: boolean
  kind?: "rate-limit" | "error" | "bad-output"
  retryAfterMs?: number
}

export interface ProbeOptions {
  providers?: ProviderID[]
  /** Maximum number of models (not runs) to probe in this call. */
  limit?: number
}

export interface RotationOptions {
  dbPath?: string
  config?: Config
  fetchImpl?: typeof fetch
  runner?: ProbeRunner
  now?: () => number
  overridesPath?: string
}

export interface StatusReport {
  generatedAt: string
  privacy: PrivacyMode
  catalog: { provider: ProviderID; fetchedAt: string | null; ageMinutes: number | null; usable: boolean; freeModels: number; skippedEntries: number; error: string | null }[]
  /** Last assignment made by pick(), per role and provider set. */
  assignments: { role: Role; providers: string; model: string; since: string }[]
  /** Current ranking per role across all providers; computing it does not change assignments. */
  ranked: Record<Role, string[]>
  cooldowns: { scope: string; until: string; strikes: number; reason: string }[]
  excluded: { model: string; reasons: string[] }[]
  /** Free models with no curated entry and no catalog statement about training. */
  unreviewed: string[]
  models: { model: string; name: string; trainsOnData: boolean | null; zeroRetention: boolean | null; limitedRegions: boolean; needsProbe: string | null; scores: CapabilityProfile["scores"] | null }[]
  probeRuns: { today: number; max: number }
  /** Why the most recent probePending() call skipped or abandoned models. */
  lastProbeNotes: string[]
  changes: { at: string; kind: string; subject: string; detail: string }[]
}

export interface Rotation {
  refresh(force?: boolean): Promise<CatalogDiff>
  probePending(opts?: ProbeOptions): Promise<CapabilityProfile[]>
  pick(role: Role, providers: ProviderID[]): ModelRef | null
  fallbacks(role: Role, providers: ProviderID[]): ModelRef[]
  isFree(ref: ModelRef): boolean
  /** True while this model, or its provider's whole free allowance, is cooling down. */
  coolingDown(ref: ModelRef): boolean
  recordOutcome(ref: ModelRef, outcome: Outcome): void
  status(): StatusReport
  close(): void
}
