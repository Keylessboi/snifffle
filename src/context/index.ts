// Context-size reduction that keeps the request prefix byte-stable for DeepSeek's prompt cache.
// Everything here is pure except writeSpill().

import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export interface CapOptions { maxChars: number; spillDir?: string }
export interface CapResult {
  text: string
  truncated: boolean
  originalChars: number
  savedChars: number
  spillPath?: string
}

const ERROR_LINE =
  /\b(?:error|errors|err!|fail|fails|failed|failure|failures|exception|traceback|panic|panicked|fatal|assert\w*|denied|undefined reference|segmentation fault)(?!\w)|\w(?:Error|Exception)\b|[✖✗✘]|^not ok\b/i
const MAX_ERROR_LINE = 300

const dropTrailingHighSurrogate = (s: string): string => s.replace(/[\ud800-\udbff]$/, "")
const dropLeadingLowSurrogate = (s: string): string => s.replace(/^[\udc00-\udfff]/, "")

/**
 * Full text goes to a file named by its own hash: no caller-controlled path component, and the
 * same output always yields the same path. Returns undefined if it could not be saved safely.
 */
export function writeSpill(spillDir: string, text: string): string | undefined {
  try {
    const dir = resolve(spillDir)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Lone surrogates do not survive UTF-8, so hash and compare the bytes that get written.
    const bytes = Buffer.from(text, "utf8")
    const path = join(dir, `tool-output-${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.txt`)
    try {
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined
      // Reuse only a private regular file with the same content; never follow a planted symlink.
      const stat = lstatSync(path)
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || !readFileSync(path).equals(bytes)) return undefined
    }
    return path
  } catch {
    return undefined
  }
}

function headSlice(text: string, budget: number): string {
  const slice = text.slice(0, Math.max(0, budget))
  const nl = slice.lastIndexOf("\n")
  // Snap to a line boundary only when that gives up little; minified output has none nearby.
  return nl >= slice.length * 0.8 ? slice.slice(0, nl + 1) : dropTrailingHighSurrogate(slice)
}

function tailSlice(text: string, budget: number): string {
  if (budget <= 0) return ""
  const slice = text.slice(Math.max(0, text.length - budget))
  const nl = slice.indexOf("\n")
  return nl >= 0 && nl <= slice.length * 0.2 ? slice.slice(nl + 1) : dropLeadingLowSurrogate(slice)
}

/** Error lines from the cut region, taking alternately the first and last: root cause and final failure. */
function pickErrorLines(text: string, from: number, to: number, budget: number): string {
  if (to <= from || budget <= 0) return ""
  let lineNo = 1
  for (let i = text.indexOf("\n"); i >= 0 && i < from; i = text.indexOf("\n", i + 1)) lineNo++
  const seen = new Set<string>()
  const found: { at: number; line: string }[] = []
  text.slice(from, to).split("\n").forEach((raw, at) => {
    const match = ERROR_LINE.exec(raw)
    if (!match || seen.has(raw)) return
    seen.add(raw)
    let body = raw
    if (raw.length > MAX_ERROR_LINE) {
      const start = Math.max(0, match.index - 100)
      body = "..." + dropLeadingLowSurrogate(dropTrailingHighSurrogate(raw.slice(start, start + MAX_ERROR_LINE - 6))) + "..."
    }
    found.push({ at, line: `L${lineNo + at}: ${body}` })
  })
  const chosen: typeof found = []
  let used = 0
  for (let lo = 0, hi = found.length - 1, takeLow = true; lo <= hi; takeLow = !takeLow) {
    const candidate = takeLow ? found[lo++]! : found[hi--]!
    if (used + candidate.line.length + 1 > budget) continue
    used += candidate.line.length + 1
    chosen.push(candidate)
  }
  return chosen.sort((a, b) => a.at - b.at).map((c) => c.line + "\n").join("")
}

/**
 * Apply once, when the tool result is created and before it enters history. Re-capping history
 * later would rewrite the cached prefix. The result is never longer than maxChars.
 */
export function capToolOutput(text: string, opts: CapOptions): CapResult {
  const { maxChars, spillDir } = opts
  if (!Number.isInteger(maxChars) || maxChars <= 0) throw new RangeError(`maxChars must be a positive integer, got ${maxChars}`)
  if (text.length <= maxChars) return { text, truncated: false, originalChars: text.length, savedChars: 0 }

  const spillPath = spillDir ? writeSpill(spillDir, text) : undefined
  const saved = spillPath ? `Full output saved to ${spillPath}` : "Full output was not saved"
  const marker = (cut: number) => `\n[... ${cut} of ${text.length} chars cut. ${saved} ...]\n`
  const errorTitle = "[error lines from the cut part:]\n"
  const errorEnd = "[... end of excerpt ...]\n"

  const room = maxChars - marker(text.length).length
  let out: string
  if (room < 40) {
    // No space for a useful excerpt plus the full notice.
    out = dropTrailingHighSurrogate("[output cut] " + text.slice(0, maxChars)).slice(0, maxChars)
    out = dropTrailingHighSurrogate(out)
  } else {
    const head = headSlice(text, Math.floor(room * 0.4))
    const errorBudget = Math.floor(room * 0.25) - errorTitle.length - errorEnd.length
    // Provisional tail bounds the scan so lines already visible at the end are not repeated.
    const reservedTail = tailSlice(text, room - head.length - Math.floor(room * 0.25))
    const errors = pickErrorLines(text, head.length, text.length - reservedTail.length, errorBudget)
    const block = errors ? errorTitle + errors + errorEnd : ""
    const tail = errors ? reservedTail : tailSlice(text, room - head.length)
    out = head + marker(text.length - head.length - tail.length) + block + tail
  }
  return {
    text: out, truncated: true, originalChars: text.length, savedChars: text.length - out.length,
    ...(spillPath ? { spillPath } : {}),
  }
}

export interface DedupeOptions { minChars: number }
export interface DedupeResult<M> { messages: M[]; savedChars: number }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)

export const dedupePointer = (id: string, name: string | undefined): string =>
  `[Identical to the result of earlier tool call ${JSON.stringify(id)}${name ? ` (${name})` : ""} above; not repeated.]`

/**
 * Replace later byte-identical text tool results with a pointer to the first one. Each decision
 * depends only on what precedes it, so transform(history[:n]) is a prefix of transform(history).
 * Run it on every request: skipping it on some turns would change the cached bytes.
 */
export function dedupeToolResults<M>(messages: readonly M[], opts: DedupeOptions): DedupeResult<M> {
  const firstByValue = new Map<string, { id: string; name: string | undefined }>()
  const seenIds = new Set<string>()
  let savedChars = 0

  const visit = (part: unknown): unknown => {
    if (!isObj(part) || part.type !== "tool-result") return part
    const id = typeof part.id === "string" && part.id !== "" ? part.id : undefined
    // A reused call id would make a pointer ambiguous, so only a fresh id can become a target.
    const freshId = id !== undefined && !seenIds.has(id)
    if (id !== undefined) seenIds.add(id)
    const result = part.result
    // Provider-executed results may have to be replayed verbatim to the provider.
    if (part.providerExecuted === true || !isObj(result) || result.type !== "text") return part
    const value = result.value
    if (typeof value !== "string" || value.length < opts.minChars) return part
    const first = firstByValue.get(value)
    if (!first) {
      if (freshId) firstByValue.set(value, { id, name: typeof part.name === "string" ? part.name : undefined })
      return part
    }
    const pointer = dedupePointer(first.id, first.name)
    if (first.id === id || pointer.length >= value.length) return part
    savedChars += value.length - pointer.length
    return { ...part, result: { ...result, value: pointer } }
  }

  const out = messages.map((message): M => {
    if (!isObj(message) || message.role !== "tool" || !Array.isArray(message.content)) return message
    const original: unknown[] = message.content
    const content = original.map(visit)
    return content.some((p, i) => p !== original[i]) ? { ...message, content } as M : message
  })
  return { messages: out, savedChars }
}

export interface SavingsSnapshot {
  outputsCapped: number
  /** Chars kept out of history by capping; each tool result is counted once. */
  capSavedChars: number
  dedupeRequests: number
  /** What dedupe removed from the most recent request. */
  lastDedupeSavedChars: number
  /** Sum over requests of chars not sent. Mostly cache-priced chars: not a token, cost or quota figure. */
  dedupeCharsNotSentTotal: number
}

export function createSavingsStats() {
  const s: SavingsSnapshot = {
    outputsCapped: 0, capSavedChars: 0, dedupeRequests: 0, lastDedupeSavedChars: 0, dedupeCharsNotSentTotal: 0,
  }
  return {
    addCap(result: CapResult): void {
      if (!result.truncated) return
      s.outputsCapped++
      s.capSavedChars += result.savedChars
    },
    addDedupe(result: { savedChars: number }): void {
      s.dedupeRequests++
      s.lastDedupeSavedChars = result.savedChars
      s.dedupeCharsNotSentTotal += result.savedChars
    },
    snapshot: (): SavingsSnapshot => ({ ...s }),
  }
}
