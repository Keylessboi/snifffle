// Self-improvement, step 1: notice recurring trouble in the owner's sessions from what the tools recorded
// (token counts, tool calls, timings), never from what a model claimed. Pure functions over session traces.
import { shellParts } from "../god/spend.ts"

export interface SessionTrace {
  id: string
  /** "run" for an agent of `gm solve`/`gm trial`, "session" for an interactive OpenCode session. */
  source: "run" | "session"
  endedAt: number
  steps: number
  /** Largest context of one request, in tokens. */
  peakTokens: number
  /** File reads in order, with the step they happened at. */
  reads: { path: string; step: number }[]
  wallSeconds: number
  /** Seconds spent blocked on a long job (benchmark, build, sleep). */
  waitSeconds: number
  /** Times the context was compacted or cut (OpenCode's compaction, or ours). */
  compactions: number
}

export interface Evidence { session: string; detail: string }

export interface Finding {
  id: string
  title: string
  /** What the harness asks the owner, in plain words. */
  question: string
  evidence: Evidence[]
  /** How strong the pattern is, for ordering and for re-asking after a "no" only when it has grown a lot. */
  strength: number
  /** What a "yes" starts: the research question and the experiment that tests a fix. */
  plan: { research: string; experiment: string }
}

const LONG_SESSION_TOKENS = 100_000
/** A file read again this many steps after its last read counts as re-reading something already seen. */
const LATE_GAP = 30
const WINDOW_DAYS = 14

const base = (path: string) => path.replace(/\\/g, "/").replace(/^.*\/(agent-\d+|repo|work)\//, "")
const isTaskFile = (path: string) => /(^|\/)(TASK|AGENTS|README|CLAUDE)\.md$/i.test(path)

/** Reads of a path again at least LATE_GAP steps after it was last read. */
export function lateRereads(trace: SessionTrace): { path: string; step: number; gap: number }[] {
  const last = new Map<string, number>()
  const out: { path: string; step: number; gap: number }[] = []
  for (const r of trace.reads) {
    const p = base(r.path)
    const prev = last.get(p)
    if (prev !== undefined && r.step - prev >= LATE_GAP) out.push({ path: p, step: r.step, gap: r.step - prev })
    last.set(p, r.step)
  }
  return out
}

function forgetting(traces: SessionTrace[]): Finding | null {
  const evidence: Evidence[] = []
  let strength = 0
  for (const t of traces) {
    if (t.peakTokens < LONG_SESSION_TOKENS && t.compactions === 0) continue
    const late = lateRereads(t)
    const task = late.filter((r) => isTaskFile(r.path))
    if (late.length < 3 && task.length === 0) continue
    strength += late.length + 3 * task.length
    const parts = [`${Math.round(t.peakTokens / 1000)}K tokens at its peak`, `${late.length} file(s) read again long after the first read`]
    if (task.length) parts.push(`the task instructions re-read ${task.length} time(s), up to ${Math.max(...task.map((r) => r.gap))} steps later`)
    if (t.compactions) parts.push(`${t.compactions} compaction(s)`)
    evidence.push({ session: t.id, detail: parts.join(", ") })
  }
  if (evidence.length < 2) return null
  return {
    id: "forgetting-long-sessions",
    title: "Forgetting in long sessions",
    question: `I noticed that in ${evidence.length} of our recent long sessions I lost track of things I had already read, ` +
      "and went back to re-read them (sometimes the task's own instructions). Would you like me to run tests, research a " +
      "solution and open an upstream PR?",
    evidence, strength,
    plan: {
      research: "How can a coding agent keep task rules and facts it found earlier in a long session, without paying for " +
        "the whole history every request? Compare harness-driven compaction, model-driven compaction and notes.",
      experiment: "longctx",
    },
  }
}

function waiting(traces: SessionTrace[]): Finding | null {
  const evidence: Evidence[] = []
  let strength = 0
  for (const t of traces) {
    if (t.wallSeconds < 1800 || t.waitSeconds / t.wallSeconds < 0.3) continue
    strength += t.waitSeconds / 3600
    evidence.push({ session: t.id, detail: `${Math.round((100 * t.waitSeconds) / t.wallSeconds)}% of ${Math.round(t.wallSeconds / 60)} min spent waiting on long jobs` })
  }
  if (evidence.length < 2) return null
  return {
    id: "waiting-on-jobs",
    title: "Waiting on long jobs",
    question: `I noticed that in ${evidence.length} of our recent sessions I spent a third or more of the time just waiting ` +
      "for builds or benchmarks to finish. Would you like me to run tests, research a solution and open an upstream PR?",
    evidence, strength,
    plan: {
      research: "How can a coding agent make productive use of time while a long build or benchmark runs, without " +
        "disturbing the measurement?",
      experiment: "tests-only",
    },
  }
}

/** Findings from the last WINDOW_DAYS of traces, strongest first. */
export function notice(traces: SessionTrace[], now = Date.now()): Finding[] {
  const recent = traces.filter((t) => now - t.endedAt <= WINDOW_DAYS * 86_400_000)
  return [forgetting(recent), waiting(recent)].filter((f): f is Finding => f !== null).sort((a, b) => b.strength - a.strength)
}

/** Files a shell command prints whole or in part (cat, head, tail, sed -n, less, nl), for re-read detection. */
export function shellReads(command: string): string[] {
  const out: string[] = []
  for (const part of shellParts(command)) {
    for (const piece of part.split("|").slice(0, 1)) {
      const words = piece.trim().split(/\s+/)
      if (!/^(cat|head|tail|sed|less|nl|bat)$/.test(words[0] ?? "")) continue
      if (words[0] === "sed" && !words.includes("-n")) continue
      for (const w of words.slice(1)) if (!w.startsWith("-") && /[\w.-]+\.[A-Za-z0-9]{1,8}$/.test(w) && !/^['"]?\d/.test(w)) out.push(w.replace(/^['"]|['"]$/g, ""))
    }
  }
  return out
}

/** A trace from an agent's OpenCode event log (agent-N.jsonl). */
export function traceFromAgentLog(id: string, jsonl: string, waitSeconds = 0): SessionTrace {
  const trace: SessionTrace = { id, source: "run", endedAt: 0, steps: 0, peakTokens: 0, reads: [], wallSeconds: 0, waitSeconds, compactions: 0 }
  let first = 0
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue
    let e: any
    try { e = JSON.parse(line) } catch { continue }
    const at = Number(e.timestamp) || 0
    if (at) { first ||= at; trace.endedAt = Math.max(trace.endedAt, at) }
    if (e.type === "step_finish") {
      trace.steps++
      const t = e.part?.tokens
      if (t) trace.peakTokens = Math.max(trace.peakTokens, (t.input ?? 0) + (t.cache?.read ?? 0))
    } else if (e.type === "tool_use") {
      const tool = e.part?.tool
      const input = e.part?.state?.input ?? {}
      if (tool === "read" && typeof input.path === "string") trace.reads.push({ path: input.path, step: trace.steps })
      if ((tool === "shell" || tool === "bash") && typeof input.command === "string")
        for (const path of shellReads(input.command)) trace.reads.push({ path, step: trace.steps })
      if (tool === "context_collapse") trace.compactions++
    } else if (e.type === "compaction" || e.part?.type === "compaction") trace.compactions++
  }
  trace.wallSeconds = first ? (trace.endedAt - first) / 1000 : 0
  return trace
}

/** One line of the plugin's own session trace (sessions/<id>.jsonl). */
export type TraceLine =
  | { at: number; kind: "request"; tokens: number }
  | { at: number; kind: "tool"; tool: string; path?: string; seconds?: number; wait?: boolean }
  | { at: number; kind: "compaction" }

export function traceFromSessionLog(id: string, jsonl: string): SessionTrace {
  const trace: SessionTrace = { id, source: "session", endedAt: 0, steps: 0, peakTokens: 0, reads: [], wallSeconds: 0, waitSeconds: 0, compactions: 0 }
  let first = 0
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue
    let e: TraceLine
    try { e = JSON.parse(line) as TraceLine } catch { continue }
    first ||= e.at
    trace.endedAt = Math.max(trace.endedAt, e.at)
    if (e.kind === "request") { trace.steps++; trace.peakTokens = Math.max(trace.peakTokens, e.tokens) }
    else if (e.kind === "tool") {
      if (e.tool === "read" && e.path) trace.reads.push({ path: e.path, step: trace.steps })
      if (e.wait && e.seconds) trace.waitSeconds += e.seconds
    } else if (e.kind === "compaction") trace.compactions++
  }
  trace.wallSeconds = first ? (trace.endedAt - first) / 1000 : 0
  return trace
}
