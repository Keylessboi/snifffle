// Contracts shared by every module. Change only with all consumers in view.

export type ProviderID = "opencode" | "opencode-go"

export interface ModelRef { providerID: ProviderID; id: string }

export const modelKey = (m: ModelRef): string => `${m.providerID}/${m.id}`

export interface CatalogModel extends ModelRef {
  name: string
  type: "chat" | "decision" | "other"
  /** True only when every listed token price is exactly 0. */
  free: boolean
  context: number
  output: number
  tools: boolean
  efforts: string[]
  releaseDate: string
  /** null = the catalog and the curated overrides do not say. */
  trainsOnData: boolean | null
  zeroRetention: boolean | null
  limitedRegions: boolean
}

/** Work that can go to a free model. The paid primary coder is not rotated. */
export type Role = "utility" | "explore" | "reviewer" | "worker"

export type Capability = "instruction" | "tools" | "edit" | "reasoning" | "summarize" | "structured"

export interface CapabilityProfile {
  key: string
  /** Hash of the catalog fields that imply a different model; a change forces a re-probe. */
  fingerprint: string
  probedAt: number
  /** Pass fraction 0..1 for each capability actually probed. */
  scores: Partial<Record<Capability, number>>
  medianLatencyMs: number
}

/** Strict: only models documented as not training on data. Open: anything free. */
export type PrivacyMode = "strict" | "open"

export interface UsageWindow { status: "ok" | "rate-limited"; percent: number; resetsAt: string }
export interface GoUsage { rolling: UsageWindow; weekly: UsageWindow; monthly: UsageWindow }

/** 0 local tools, 1 flash, 2 flash high effort, 3 two agents, 4 up to four agents. */
export type Level = 0 | 1 | 2 | 3 | 4

/** What a solve run records about its optional pre-build research round. */
export interface ResearchRecord {
  ran: boolean
  /** provider/id of the model asked to research, even when the round did not produce a brief. */
  model: string | null
  costUsd: number
  /** Size of the brief that was saved, or zero when there was none. */
  briefChars: number
  /** Why research was skipped, failed or produced no usable brief. */
  reason: string
  briefPath: string | null
}

export interface BudgetVerdict {
  maxLevel: Level
  /** False means paid inference must not be sent. */
  allowPaid: boolean
  reason: string
  /** "unknown" when no live or ledger data exists. */
  source: "usage-endpoint" | "ledger" | "unknown"
}
