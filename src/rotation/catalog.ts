import { createHash } from "node:crypto"
import type { CatalogModel, ProviderID } from "../shared/types.ts"

export const CATALOG_URLS: Record<ProviderID, string> = {
  opencode: "https://opencode.ai/inference/v1/models",
  "opencode-go": "https://opencode.ai/inference/go/v1/models",
}
export const PROVIDERS = Object.keys(CATALOG_URLS) as ProviderID[]

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const obj = (v: unknown): Json => (isObject(v) ? v : {})
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null)

/**
 * Every number under `cost` (cache, tiers, other modalities) must be exactly 0. Conditions
 * ("when"), multiplier factors and unit labels are not prices. Anything unrecognised, such as
 * a price written as a string, counts as paid.
 */
function allZero(value: unknown): boolean {
  if (typeof value === "number") return value === 0
  if (Array.isArray(value)) return value.every(allZero)
  if (!isObject(value)) return false
  return Object.entries(value).every(([key, child]) => key === "when" || key === "factor" || key === "unit" || allZero(child))
}

export function isFreeCost(cost: unknown): boolean {
  const text = obj(obj(cost).text)
  return obj(text.input).price === 0 && obj(text.output).price === 0 && allZero(cost)
}

/** Returns null for entries too malformed to identify. Missing fields default to the cautious value. */
export function normalizeEntry(raw: unknown, providerID: ProviderID): CatalogModel | null {
  const entry = obj(raw)
  if (typeof entry.id !== "string" || !/^[\w.:-]+$/.test(entry.id)) return null
  const capabilities = obj(entry.capabilities)
  const efforts = obj(capabilities.reasoning).effort
  const go = obj(entry.go)
  const limit = obj(entry.limit)
  return {
    providerID,
    id: entry.id,
    name: typeof entry.name === "string" ? entry.name : entry.id,
    type: entry.type === "chat" ? "chat" : entry.type === "decision" ? "decision" : "other",
    free: isFreeCost(entry.cost),
    context: num(limit.context),
    output: num(limit.output),
    tools: obj(capabilities.tools).supported === true,
    efforts: Array.isArray(efforts) ? efforts.filter((e): e is string => typeof e === "string") : [],
    releaseDate: typeof entry.release_date === "string" ? entry.release_date : "",
    trainsOnData: bool(go.training),
    zeroRetention: bool(go.zdr),
    limitedRegions: go.limited_regions === true,
  }
}

export function normalizeCatalog(body: unknown, providerID: ProviderID): { models: CatalogModel[]; skipped: number } {
  const container = Array.isArray(body) ? body : (obj(body).data ?? obj(body).models)
  const entries = Array.isArray(container)
    ? container
    : Object.entries(obj(container)).map(([id, value]) => ({ id, ...obj(value) }))
  const byId = new Map<string, CatalogModel>()
  let skipped = 0
  for (const raw of entries) {
    const model = normalizeEntry(raw, providerID)
    if (!model) { skipped++; continue }
    const duplicate = byId.get(model.id)
    // Two listings for one id: if either has a price, the id is not safely free.
    byId.set(model.id, duplicate ? { ...model, free: model.free && duplicate.free } : model)
  }
  // An empty result means an unrecognised shape, which must not be read as "everything was removed".
  if (byId.size === 0) throw new Error(`catalog for ${providerID} has no readable model entries`)
  return { models: [...byId.values()], skipped }
}

export async function fetchCatalog(providerID: ProviderID, fetchImpl: typeof fetch = fetch): Promise<{ models: CatalogModel[]; skipped: number }> {
  const response = await fetchImpl(CATALOG_URLS[providerID], { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`catalog for ${providerID}: HTTP ${response.status}`)
  return normalizeCatalog(await response.json(), providerID)
}

/** Changes to any of these suggest a different model behind the same id. */
export function fingerprint(model: CatalogModel): string {
  const fields = [model.releaseDate, model.name, model.context, model.output, [...model.efforts].sort(), model.tools]
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 16)
}
