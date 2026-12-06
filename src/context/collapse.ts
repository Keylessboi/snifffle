// Model-driven compaction (after Devoto et al., "Letting Models Manage Their Own Context", arXiv 2611.34147):
// the model itself replaces a finished stretch of history with its own summary, and can read the originals back.
// Off unless configured. Pure except for the per-session state the caller keeps.
//
// Every user and assistant message carries a tag "[#n]", n being its index in the full history. Tool results
// belong to the assistant message before them. A collapse of "a".."b" replaces messages a..b (and the tool
// results after b) with one user message holding the summary. Tags, collapses and notes are deterministic, so
// the request prefix only changes where a collapse starts and DeepSeek's prompt cache holds everywhere else.

export interface CollapseSettings {
  /** Hard limit for one request, in estimated tokens. */
  budgetTokens: number
  /** Share of the budget from which a usage note rides on new tool results. */
  indicatorFrom: number
  /** Share of the budget from which the note says to consider collapsing. */
  nudgeAt: number
  /** Characters per token for the estimate. */
  charsPerToken: number
  /** Most characters context_recall returns in one call. */
  maxRecallChars: number
}

export const DEFAULT_COLLAPSE: CollapseSettings = {
  budgetTokens: 65_536, indicatorFrom: 0.5, nudgeAt: 0.85, charsPerToken: 3, maxRecallChars: 16_000,
}

export interface Collapse { from: number; to: number; summary: string; automatic: boolean }

export interface CollapseState {
  collapses: Collapse[]
  /** The full history as last seen, for recall and range checks. */
  original: readonly unknown[]
  /** Estimated tokens of the last request as sent. */
  lastTokens: number
}

export const newCollapseState = (): CollapseState => ({ collapses: [], original: [], lastTokens: 0 })

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null
const roleOf = (m: unknown) => (isObj(m) ? m.role : undefined)
const tagged = (m: unknown) => roleOf(m) === "user" || roleOf(m) === "assistant"

/** Keeps the prototype in case OpenCode's messages are class instances. */
function cloneWith<M>(template: M, fields: Obj): M {
  return Object.assign(Object.create(Object.getPrototypeOf(template)), template, fields) as M
}

function withTag<M>(message: M, index: number): M {
  if (!isObj(message)) return message
  const tag = { type: "text", text: `[#${index}]` }
  const content = message.content
  if (typeof content === "string") return cloneWith(message, { content: [tag, { type: "text", text: content }] })
  if (Array.isArray(content)) return cloneWith(message, { content: [tag, ...content] })
  return message
}

/** The last index a collapse ending at tag `to` covers: `to` plus the tool results that follow it. */
function rangeEnd(messages: readonly unknown[], to: number): number {
  let end = to
  while (end + 1 < messages.length && roleOf(messages[end + 1]) === "tool") end++
  return end
}

export function estimateTokens(messages: readonly unknown[], settings: CollapseSettings): number {
  let chars = 0
  for (const m of messages) chars += JSON.stringify(m)?.length ?? 0
  return Math.ceil(chars / settings.charsPerToken)
}

function summaryMessage<M>(template: M, c: Collapse, end: number): M {
  const head = c.automatic
    ? `[#${c.from}..${end} dropped automatically: the context budget was reached. context_recall reads them back.]`
    : `[#${c.from}..${end} collapsed by you. context_recall("${c.from}") reads the originals.]`
  return cloneWith(template, { role: "user", content: [{ type: "text", text: c.summary ? `${head}\n${c.summary}` : head }] })
}

/**
 * Builds the request from the full history: tags, then collapses, then the hard-limit fallback.
 * `fixedChars` is the size of what every request carries besides the messages (system prompt, tool definitions).
 */
export function applyCollapses<M>(original: readonly M[], state: CollapseState, settings: CollapseSettings, fixedChars = 0): M[] {
  const fixed = Math.ceil(fixedChars / settings.charsPerToken)
  state.original = original
  const userTemplate = original.find((m) => roleOf(m) === "user") ?? original[0]
  const build = (): M[] => {
    const out: M[] = []
    let i = 0
    const sorted = [...state.collapses].sort((a, b) => a.from - b.from)
    let next = 0
    while (i < original.length) {
      while (next < sorted.length && sorted[next]!.from < i) next++
      const c = sorted[next]
      if (c && c.from === i) {
        const end = rangeEnd(original, c.to)
        out.push(summaryMessage(userTemplate as M, c, end))
        i = end + 1
        next++
        continue
      }
      const m = original[i]!
      out.push(tagged(m) ? withTag(m, i) : m)
      i++
    }
    return out
  }
  let out = build()
  let tokens = fixed + estimateTokens(out, settings)
  // Fallback: drop the oldest uncollapsed stretch after the task message until the request fits the budget.
  while (tokens > settings.budgetTokens) {
    const victim = oldestFree(original, state)
    if (!victim) break
    state.collapses.push({ ...victim, summary: "", automatic: true })
    mergeAdjacentAutomatic(state)
    out = build()
    tokens = fixed + estimateTokens(out, settings)
  }
  state.lastTokens = tokens
  return out
}

/** The oldest tagged message after the first one, outside any collapse, and before the newest four. */
function oldestFree(original: readonly unknown[], state: CollapseState): { from: number; to: number } | null {
  const covered = (i: number) => state.collapses.some((c) => i >= c.from && i <= rangeEnd(original, c.to))
  const tags = original.map((m, i) => (tagged(m) ? i : -1)).filter((i) => i > 0)
  const limit = tags.length > 4 ? tags[tags.length - 4]! : -1
  for (const i of tags) {
    if (i >= limit) return null
    if (!covered(i)) {
      // Take a few messages at once so one request does not trigger a long chain of single drops.
      let to = i
      for (const j of tags) if (j > i && j < limit && !covered(j) && j - i <= 6) to = j
      return { from: i, to }
    }
  }
  return null
}

function mergeAdjacentAutomatic(state: CollapseState): void {
  const sorted = [...state.collapses].sort((a, b) => a.from - b.from)
  const merged: Collapse[] = []
  for (const c of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && prev.automatic && c.automatic && c.from <= rangeEnd(state.original, prev.to) + 1) prev.to = Math.max(prev.to, c.to)
    else merged.push({ ...c })
  }
  state.collapses = merged
}

/** context_collapse: validates a range and records it. Returns a message for the model. */
export function collapse(state: CollapseState, from: number, to: number, summary: string): { ok: boolean; message: string } {
  const original = state.original
  const lastTagged = original.reduce<number>((acc, m, i) => (tagged(m) ? i : acc), -1)
  if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) return { ok: false, message: "from and to must be tags with from <= to" }
  if (from < 1) return { ok: false, message: "the task message [#0] stays; start at [#1] or later" }
  if (!tagged(original[from]) || !tagged(original[to])) return { ok: false, message: `#${from} and #${to} must both be tags you can see` }
  if (to >= lastTagged) return { ok: false, message: "the newest message cannot be collapsed; leave the current step in place" }
  const end = rangeEnd(original, to)
  for (const c of state.collapses) {
    const cEnd = rangeEnd(original, c.to)
    const inside = from >= c.from && end <= cEnd
    const overlaps = from <= cEnd && end >= c.from
    if (inside) return { ok: false, message: `#${from}..${to} is already collapsed into #${c.from}..${cEnd}` }
    if (overlaps && !(from <= c.from && end >= cEnd)) return { ok: false, message: `#${from}..${to} partly overlaps #${c.from}..${cEnd}; cover it whole or not at all` }
  }
  if (!summary.trim()) return { ok: false, message: "give a summary: facts, decisions, open items, file paths and exact values you still need" }
  // A wider collapse absorbs the ones inside it; their summaries are kept in front of the new one.
  const absorbed = state.collapses.filter((c) => c.from >= from && rangeEnd(original, c.to) <= end)
  state.collapses = state.collapses.filter((c) => !absorbed.includes(c))
  const kept = absorbed.filter((c) => c.summary).map((c) => c.summary)
  state.collapses.push({ from, to, summary: [...kept, summary.trim()].join("\n"), automatic: false })
  return { ok: true, message: `collapsed #${from}..${end}; context_recall("${from}") reads the originals` }
}

function render(message: unknown): string {
  if (!isObj(message)) return String(message)
  const content = message.content
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []
  const text = parts.map((p: unknown) => {
    if (!isObj(p)) return ""
    if (p.type === "text" || p.type === "reasoning") return String(p.text ?? "")
    if (p.type === "tool-call") return `tool call ${String(p.name ?? p.toolName ?? "")}: ${JSON.stringify(p.input ?? p.args ?? {})}`
    if (p.type === "tool-result") {
      const r = isObj(p.result) ? p.result : isObj(p.output) ? p.output : {}
      return `tool result ${String(p.name ?? p.toolName ?? "")}: ${typeof r.value === "string" ? r.value : JSON.stringify(r.value ?? r)}`
    }
    return ""
  }).filter(Boolean).join("\n")
  return `--- ${String(message.role)}\n${text}`
}

/** context_recall: the original messages of a tag or range "a" / "a..b", capped. */
export function recall(state: CollapseState, ref: string, settings: CollapseSettings): string {
  const m = /^\s*#?(\d+)(?:\s*\.\.\s*#?(\d+))?\s*$/.exec(ref)
  if (!m) return 'give a tag such as "12" or a range such as "12..20"'
  const from = Number(m[1])
  let to = m[2] !== undefined ? Number(m[2]) : from
  const owner = state.collapses.find((c) => from >= c.from && from <= rangeEnd(state.original, c.to))
  if (m[2] === undefined && owner && from === owner.from) to = owner.to
  if (from >= state.original.length) return `#${from} does not exist`
  const end = rangeEnd(state.original, Math.min(to, state.original.length - 1))
  const text = state.original.slice(from, end + 1).map((msg, k) => `[#${from + k}] ${render(msg)}`).join("\n")
  return text.length > settings.maxRecallChars
    ? `${text.slice(0, settings.maxRecallChars)}\n[cut at ${settings.maxRecallChars} characters; recall a narrower range]`
    : text
}

/** A note for a new tool result, or null below the indicator threshold. */
export function usageNote(state: CollapseState, settings: CollapseSettings): string | null {
  const share = state.lastTokens / settings.budgetTokens
  if (share < settings.indicatorFrom) return null
  const pct = Math.round(share * 100)
  const base = `[context: about ${pct}% of the ${Math.round(settings.budgetTokens / 1024)}K budget in use]`
  return share >= settings.nudgeAt
    ? `${base} Context is nearly full. Collapse older, finished work with context_collapse, keeping what you still need in the summary; anything over the budget is dropped automatically, oldest first.`
    : base
}

export const COLLAPSE_TOOL_DESCRIPTION =
  "Replace a finished stretch of this conversation, from tag [#from] to tag [#to], with your own summary, to free context. " +
  "Only worth it once the context note says usage is about 85% or more. The summary should keep what you still need: " +
  "facts found, decisions, rules from the task, file paths, exact values and open items. The originals stay readable with context_recall."
export const RECALL_TOOL_DESCRIPTION =
  'Read the original messages behind a collapsed or dropped stretch: a tag such as "12" or a range such as "12..20".'
