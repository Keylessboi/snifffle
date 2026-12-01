// Generic evaluator for the `cost` object of the Go model catalog. Whenever a condition has a
// shape this code does not understand, the higher of the two possible prices is assumed.

export interface TokenUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface CatalogCost {
  text?: {
    input?: PriceNode & { cache?: CacheNode }
    output?: PriceNode
  }
  multipliers?: { when?: unknown; factor?: unknown }[]
}
interface CacheNode { read?: unknown; write?: unknown }
interface PriceNode { price?: unknown; cache?: CacheNode; overrides?: (PriceNode & { when?: unknown })[] }

export interface PricedModel {
  id: string
  cost?: CatalogCost
  /** USD per month included for this model on each plan. */
  go?: { monthly_usage?: Record<string, number> }
}

/** Snapshot of the public catalog (2026-11-30), used only when no catalog is supplied. */
export const FALLBACK_CATALOG: PricedModel[] = [{
  id: "deepseek-v4.1-flash",
  cost: {
    text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } },
    multipliers: [{
      when: {
        utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
        any: [
          { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
          { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
        ],
      },
      factor: 2,
    }],
  },
  go: { monthly_usage: { go: 100 } },
}]

/** Used when a multiplier has no usable factor: the only factor seen in the live catalog. */
const ASSUMED_FACTOR = 2

type Truth = boolean | null // null = cannot tell

const and = (values: Truth[]): Truth => values.includes(false) ? false : values.includes(null) ? null : true
const or = (values: Truth[]): Truth => values.includes(true) ? true : values.includes(null) ? null : false

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

function minutes(hhmm: unknown): number | null {
  const m = typeof hhmm === "string" ? /^(\d{1,2}):([0-5]\d)$/.exec(hhmm) : null
  if (!m) return null
  const total = Number(m[1]) * 60 + Number(m[2])
  return total <= 24 * 60 ? total : null
}

export function evaluateWhen(when: unknown, atMs: number): Truth {
  if (!isObj(when) || Object.keys(when).length === 0) return null
  const date = new Date(atMs)
  return and(Object.entries(when).map(([key, value]): Truth => {
    if (key === "any" || key === "all") {
      if (!Array.isArray(value) || value.length === 0) return null
      return (key === "any" ? or : and)(value.map((c) => evaluateWhen(c, atMs)))
    }
    if (key === "utc_days") {
      if (!isObj(value) || Object.keys(value).join() !== "in" || !Array.isArray(value.in)) return null
      if (!value.in.every((d) => DAYS.includes(d as string))) return null
      return value.in.includes(DAYS[date.getUTCDay()])
    }
    if (key === "utc_hours") {
      if (!isObj(value) || Object.keys(value).length === 0) return null
      const t = date.getUTCHours() * 60 + date.getUTCMinutes()
      return and(Object.entries(value).map(([op, bound]): Truth => {
        const b = minutes(bound)
        if (b === null) return null
        if (op === "gte") return t >= b
        if (op === "gt") return t > b
        if (op === "lt") return t < b
        if (op === "lte") return t <= b
        return null
      }))
    }
    return null
  }))
}

export function priceMultiplier(cost: CatalogCost, atMs: number): number {
  let factor = 1
  for (const m of cost.multipliers ?? []) {
    const f = typeof m?.factor === "number" && Number.isFinite(m.factor) && m.factor >= 0 ? m.factor : null
    const applies = m?.when === undefined ? true : evaluateWhen(m.when, atMs)
    // Several matching multipliers compound.
    if (f === null) { if (applies !== false) factor *= ASSUMED_FACTOR }
    else if (applies === true || (applies === null && f > 1)) factor *= f
  }
  return factor
}

const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null

/** A cache-write price may be keyed by TTL; the TTL is not reported, so take the dearest. */
function writePrice(v: unknown): number | null {
  if (isObj(v)) {
    const all = Object.values(v).map(num).filter((n): n is number => n !== null)
    return all.length ? Math.max(...all) : null
  }
  return num(v)
}

/** Base price, replaced by the matching context-size override with the highest threshold. */
function resolvePrice(node: PriceNode, contextTokens: number, pick: (n: PriceNode) => number | null): number | null {
  let price = pick(node)
  let best = -1
  const unknown: number[] = []
  for (const o of node.overrides ?? []) {
    const p = pick(o)
    if (p === null) continue
    const when = o.when
    const gt = isObj(when) && Object.keys(when).join() === "context" && isObj(when.context) &&
      Object.keys(when.context).join() === "gt" ? num(when.context.gt) : null
    if (gt === null) unknown.push(p)
    else if (contextTokens > gt && gt > best) { best = gt; price = p }
  }
  return unknown.length ? Math.max(price ?? 0, ...unknown) : price
}

export function cleanTokens(t: Partial<TokenUsage> | undefined): TokenUsage {
  const clean = (v: unknown) => Math.round(num(v) ?? 0)
  return {
    input: clean(t?.input), output: clean(t?.output), reasoning: clean(t?.reasoning),
    cacheRead: clean(t?.cacheRead), cacheWrite: clean(t?.cacheWrite),
  }
}

/**
 * USD for one request, or null if the catalog lacks a base input or output price.
 * `input` excludes cached tokens. `reasoning` is billed at the output price and assumed
 * not to be included in `output`; if it were, this overestimates.
 */
export function computeCost(cost: CatalogCost | undefined, tokens: TokenUsage, atMs: number): number | null {
  const inputNode = cost?.text?.input
  const outputNode = cost?.text?.output
  if (!cost || !inputNode || !outputNode) return null
  const t = cleanTokens(tokens)
  const context = t.input + t.cacheRead + t.cacheWrite
  const input = resolvePrice(inputNode, context, (n) => num(n.price))
  const output = resolvePrice(outputNode, context, (n) => num(n.price))
  if (input === null || output === null) return null
  // Context overrides nest `cache` beside `price`. A missing cache price falls back to full input price.
  const read = resolvePrice(inputNode, context, (n) => num(n.cache?.read)) ?? input
  const write = resolvePrice(inputNode, context, (n) => writePrice(n.cache?.write)) ?? input
  const perMillion = t.input * input + t.cacheRead * read + t.cacheWrite * write + (t.output + t.reasoning) * output
  return perMillion / 1e6 * priceMultiplier(cost, atMs)
}
