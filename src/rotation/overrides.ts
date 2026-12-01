import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { CatalogModel, ProviderID } from "../shared/types.ts"

export interface Override {
  /** Exact model id, or a pattern where "*" matches any run of characters. */
  id: string
  providers: ProviderID[]
  trainsOnData: boolean | null
  zeroRetention: boolean | null
  limitedRegions?: boolean
  note: string
  source: string
  date: string
}

export const defaultOverridesPath = fileURLToPath(new URL("../../config/model-overrides.json", import.meta.url))

/** Throws on a malformed file: silently dropping a "trains on data" fact would be unsafe. */
export function loadOverrides(path = defaultOverridesPath): Override[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { models?: unknown }
  if (!Array.isArray(parsed.models)) throw new Error(`${path}: expected a "models" array`)
  const tri = (v: unknown) => v === null || typeof v === "boolean"
  return parsed.models.map((raw, index) => {
    const o = raw as Override
    if (typeof o?.id !== "string" || !Array.isArray(o.providers) || !tri(o.trainsOnData) || !tri(o.zeroRetention) || !o.source || !o.date)
      throw new Error(`${path}: models[${index}] needs id, providers, trainsOnData, zeroRetention, source and date`)
    return o
  })
}

function matches(pattern: string, id: string): boolean {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  return new RegExp(`^${source}$`).test(id)
}

export function applyOverrides(model: CatalogModel, overrides: Override[]): { model: CatalogModel; reviewed: boolean } {
  const sameId = overrides.filter((o) => matches(o.id, model.id))
  const scoped = sameId.filter((o) => o.providers.includes(model.providerID))
  const trains = [model.trainsOnData, ...scoped.map((o) => o.trainsOnData)]
  const retention = [model.zeroRetention, ...scoped.map((o) => o.zeroRetention)]
  return {
    reviewed: scoped.length > 0 || model.trainsOnData !== null,
    model: {
      ...model,
      // A "trains" statement counts even when it was made about another provider's copy of this id.
      trainsOnData: trains.includes(true) || sameId.some((o) => o.trainsOnData === true) ? true : trains.includes(false) ? false : null,
      zeroRetention: retention.includes(false) ? false : retention.includes(true) ? true : null,
      limitedRegions: model.limitedRegions || scoped.some((o) => o.limitedRegions === true),
    },
  }
}
