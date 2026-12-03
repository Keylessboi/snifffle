import type { Capability, CapabilityProfile, CatalogModel, ModelRef, PrivacyMode, Role } from "../shared/types.ts"
import { modelKey } from "../shared/types.ts"

interface RoleSpec {
  /** Minimum score per required capability. */
  min: Partial<Record<Capability, number>>
  weight: Partial<Record<Capability, number>>
  needsTools: boolean
  edits: boolean
}

export const ROLES: Record<Role, RoleSpec> = {
  utility: {
    min: { instruction: 0.5, summarize: 0.75, structured: 0.5 },
    weight: { instruction: 1 / 3, summarize: 1 / 3, structured: 1 / 3 },
    needsTools: false, edits: false,
  },
  explore: { min: { tools: 1, instruction: 0.5 }, weight: { tools: 0.6, instruction: 0.4 }, needsTools: true, edits: false },
  reviewer: { min: { reasoning: 0.5, tools: 1 }, weight: { reasoning: 0.7, tools: 0.3 }, needsTools: true, edits: false },
  worker: { min: { edit: 1, tools: 1, reasoning: 0.5 }, weight: { edit: 0.3, tools: 0.2, reasoning: 0.5 }, needsTools: true, edits: true },
}
export const ROLE_NAMES = Object.keys(ROLES) as Role[]

const MIN_TOOL_CONTEXT = 32_000
/** A challenger that is not newer must be at least this much better to displace the incumbent. */
export const SWITCH_MARGIN = 0.08

export interface Candidate {
  model: CatalogModel
  /** Only a profile that matches the current fingerprint and is not too old. */
  profile: CapabilityProfile | null
  demoted: boolean
}

export interface Ranked extends Candidate {
  /** 0 proven for the role, 1 unprobed, 2 demoted by real-world failures. */
  tier: 0 | 1 | 2
  quality: number
}

/** Reasons a model cannot serve any role right now. Cooldowns are added by the caller. */
export function baseExclusions(model: CatalogModel, privacy: PrivacyMode): string[] {
  const reasons: string[] = []
  if (!model.free) reasons.push("not free")
  if (model.type !== "chat") reasons.push(`type is ${model.type}, not chat`)
  if (privacy !== "open" && model.trainsOnData !== false)
    reasons.push(model.trainsOnData ? "privacy: trains on data" : "privacy: training use unknown")
  return reasons
}

function assess(role: Role, candidate: Candidate): Ranked | null {
  const spec = ROLES[role]
  const { model, profile, demoted } = candidate
  if (spec.needsTools && (!model.tools || (model.context > 0 && model.context < MIN_TOOL_CONTEXT))) return null
  if (!profile) {
    if (spec.edits) return null
    return { ...candidate, tier: demoted ? 2 : 1, quality: 0 }
  }
  const required = Object.entries(spec.min) as [Capability, number][]
  if (required.some(([capability, min]) => (profile.scores[capability] ?? -1) < min)) return null
  if (demoted && spec.edits) return null
  const quality = (Object.entries(spec.weight) as [Capability, number][])
    .reduce((sum, [capability, weight]) => sum + weight * (profile.scores[capability] ?? 0), 0)
  return { ...candidate, tier: demoted ? 2 : 0, quality: Math.round(quality * 1000) / 1000 }
}

function compare(a: Ranked, b: Ranked): number {
  return a.tier - b.tier
    || b.quality - a.quality
    || b.model.releaseDate.localeCompare(a.model.releaseDate)
    || Number(a.model.limitedRegions) - Number(b.model.limitedRegions)
    || (a.profile?.medianLatencyMs ?? Infinity) - (b.profile?.medianLatencyMs ?? Infinity) || 0
    || modelKey(a.model).localeCompare(modelKey(b.model))
}

/**
 * Ranked list for a role, best first. The incumbent stays first unless a challenger is in a
 * better tier, is clearly better, or is a newer release that scores at least as well.
 */
export function rank(role: Role, candidates: Candidate[], incumbentKey?: string): Ranked[] {
  const ranked = candidates.map((c) => assess(role, c)).filter((r): r is Ranked => r !== null).sort(compare)
  const incumbent = ranked.find((r) => modelKey(r.model) === incumbentKey)
  if (!incumbent) return ranked
  const successor = ranked.find((r) => r !== incumbent && (
    r.tier < incumbent.tier || (r.tier === incumbent.tier && (
      r.quality >= incumbent.quality + SWITCH_MARGIN - 1e-9
      || (r.model.releaseDate > incumbent.model.releaseDate && r.quality >= incumbent.quality)))))
  const first = successor ?? incumbent
  return [first, ...ranked.filter((r) => r !== first)]
}

/**
 * Moves the preferred model to the front when it is in the list (the list holds only models usable now: qualified,
 * not cooling down). The free variant of the primary model goes first, so the free and paid sides of a task run the
 * same model, and a rotation incumbent chosen while the primary was cooling down does not keep it away for good.
 */
export function preferFirst(list: ModelRef[], preferred: ModelRef | undefined): ModelRef[] {
  const key = preferred && modelKey(preferred)
  const hit = list.find((m) => modelKey(m) === key)
  return hit ? [hit, ...list.filter((m) => m !== hit)] : list
}
