// Self-improvement, step 2: what the owner was asked and answered, so the harness asks once and does not nag.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { analyse } from "../god/spend.ts"
import { stateDir } from "../shared/paths.ts"
import { notice, traceFromAgentLog, traceFromSessionLog, type Finding, type SessionTrace } from "./notice.ts"

export type Answer = "yes" | "no" | "later" | "never"
export interface Record_ {
  answer?: Answer
  answeredAt?: number
  /** Strength of the pattern when the owner said no; it is asked again only once it has doubled. */
  strengthAtAnswer?: number
  askedAt?: number
  /** Where a "yes" got to: researched, tested, proposed (PR open or local change offered), done, failed. */
  status?: string
  notes?: string[]
}
export type ImproveState = Record<string, Record_>

const LATER_DAYS = 3

export function improveDir(): string { return join(stateDir(), "improve") }
const statePath = () => join(improveDir(), "state.json")

export function loadState(path = statePath()): ImproveState {
  try { return JSON.parse(readFileSync(path, "utf8")) as ImproveState } catch { return {} }
}
export function saveState(state: ImproveState, path = statePath()): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 })
  writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

/** Whether to put this finding to the owner now. */
export function shouldAsk(finding: Finding, record: Record_ | undefined, now = Date.now()): boolean {
  if (!record?.answer) return true
  switch (record.answer) {
    case "never": return false
    case "yes": return false
    case "later": return now - (record.answeredAt ?? 0) >= LATER_DAYS * 86_400_000
    case "no": return finding.strength >= 2 * (record.strengthAtAnswer ?? Infinity)
  }
}

export function recordAnswer(state: ImproveState, finding: Finding, answer: Answer, now = Date.now()): ImproveState {
  const prev = state[finding.id] ?? {}
  return { ...state, [finding.id]: { ...prev, answer, answeredAt: now, strengthAtAnswer: finding.strength, ...(answer === "yes" ? { status: "accepted" } : {}) } }
}

/** Labels of runs made by the improvement loop's experiments and the long-session suite. */
export const EXPERIMENT_LABEL = /^(IMPROVE-|LONGCTX)/

/**
 * Every trace the harness has: agents of `gm` runs, and interactive sessions the plugin traced. Parsed traces are
 * cached by file size and modification time, so a session start only reads logs that are new or still growing.
 */
export function collectTraces(root = stateDir()): SessionTrace[] {
  const cachePath = join(root, "improve", "traces-cache.json")
  let cache: Record<string, { key: string; trace: SessionTrace }> = {}
  try { cache = JSON.parse(readFileSync(cachePath, "utf8")) } catch { /* first run */ }
  const next: typeof cache = {}
  const traces: SessionTrace[] = []
  const load = (path: string, parse: (text: string) => SessionTrace) => {
    let key: string
    try { const st = statSync(path); key = `${st.size}:${st.mtimeMs}` } catch { return }
    const hit = cache[path]
    const trace = hit && hit.key === key ? hit.trace : parse(readFileSync(path, "utf8"))
    next[path] = { key, trace }
    traces.push(trace)
  }
  const runs = join(root, "runs")
  if (existsSync(runs)) for (const run of readdirSync(runs)) {
    let files: string[] = []
    try { files = readdirSync(join(runs, run)) } catch { continue }
    // The loop's own experiments and benchmark suites are not the owner's sessions; counting them would let the
    // loop's tests feed its own evidence.
    try { if (EXPERIMENT_LABEL.test(readFileSync(join(runs, run, "label"), "utf8"))) continue } catch { /* unlabelled */ }
    for (const f of files) {
      if (!/^agent-\d+\.jsonl$/.test(f)) continue
      load(join(runs, run, f), (text) => {
        let wait = 0
        try { wait = analyse(text).activities.find((a) => a.activity === "waiting on a job")?.seconds ?? 0 } catch { /* partial log */ }
        return traceFromAgentLog(`${run}/${f.replace(/\.jsonl$/, "")}`, text, wait)
      })
    }
  }
  const sessions = join(root, "sessions")
  if (existsSync(sessions)) for (const f of readdirSync(sessions))
    if (f.endsWith(".jsonl")) load(join(sessions, f), (text) => traceFromSessionLog(f.replace(/\.jsonl$/, ""), text))
  try {
    mkdirSync(join(root, "improve"), { recursive: true, mode: 0o700 })
    writeFileSync(`${cachePath}.tmp`, JSON.stringify(next), { mode: 0o600 })
    renameSync(`${cachePath}.tmp`, cachePath)
  } catch { /* a read-only state folder only loses the cache */ }
  return traces
}

/** Findings worth asking about now. */
export function pending(root = stateDir(), now = Date.now()): { finding: Finding; record: Record_ | undefined }[] {
  const state = loadState(join(root, "improve", "state.json"))
  return notice(collectTraces(root), now).filter((f) => shouldAsk(f, state[f.id], now)).map((finding) => ({ finding, record: state[finding.id] }))
}
