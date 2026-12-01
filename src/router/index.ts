import type { Config } from "../shared/config.ts"
import type { BudgetVerdict, Level } from "../shared/types.ts"

export interface Decision { level: Level; reasons: string[]; backend: "heuristic" | "http" }

/** Evidence gathered after a meaningful event, such as a verification run. */
export interface Signals {
  failedRounds: number
  /** The last two failing rounds produced the same verification output. */
  repeatedFailure: boolean
}

const MECHANICAL = /^\s*(please\s+)?(find|search|list|grep|show|print|count|locate|where (is|are))\b/i
const CHANGES_CODE = /\b(fix|implement|add|refactor|rewrite|change|update|remove|build|create|migrate)\b/i
const HARD: [RegExp, string][] = [
  [/\b(race condition|deadlock|concurren\w*|atomic\w*|memory (leak|corruption))\b/i, "concurrency or memory defect"],
  [/\b(architect\w*|redesign|migrat\w*|cross-cutting)\b/i, "architectural change"],
  [/\b(protocol|state machine|cryptograph\w*|consensus|reverse.engineer\w*)\b/i, "protocol or low-level analysis"],
  [/\b(intermittent|flaky|heisenbug|only (sometimes|in production))\b/i, "hard-to-reproduce failure"],
]

/** First guess from the task text. It never exceeds level 2: extra agents must be earned by evidence. */
export function assess(task: string): Decision {
  const hard = HARD.filter(([pattern]) => pattern.test(task)).map(([, reason]) => reason)
  if (hard.length) return { level: 2, reasons: hard, backend: "heuristic" }
  if (task.length < 200 && MECHANICAL.test(task) && !CHANGES_CODE.test(task))
    return { level: 0, reasons: ["read-only lookup"], backend: "heuristic" }
  return { level: 1, reasons: ["routine task"], backend: "heuristic" }
}

/** One step per failed round, so level 4 is only reachable after two agents have failed at level 3. */
export function escalate(current: Level, signals: Signals): Decision | null {
  if (signals.failedRounds === 0) return null
  if (current >= 4) return null
  const next = Math.max(current + 1, signals.repeatedFailure ? 3 : 1) as Level
  const why = signals.repeatedFailure ? "same failure repeated" : "verification failed"
  return { level: next, reasons: [why], backend: "heuristic" }
}

export function agentsFor(level: Level, maxAgents: number): number {
  return Math.min([0, 1, 1, 2, 4][level]!, maxAgents)
}

export function effortFor(level: Level): "low" | "high" | undefined {
  if (level <= 1) return level === 1 ? "low" : undefined
  return "high"
}

/** Budget and hardware ceilings always win over what the router wants. */
export function clamp(decision: Decision, verdict: BudgetVerdict, maxAgents: number): Decision {
  let level = Math.min(decision.level, verdict.maxLevel) as Level
  if (level >= 3 && maxAgents < 2) level = 2
  if (level === 4 && maxAgents < 3) level = 3
  if (level === decision.level) return decision
  return { ...decision, level, reasons: [...decision.reasons, `capped at level ${level}: ${verdict.reason}`] }
}

const isLoopback = (url: string) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)

/**
 * Optional local decision model (Laya or d1 behind a small HTTP service).
 * Only loopback is accepted, so task text cannot leave the machine through this path.
 * Any failure or slow answer falls back to the heuristic.
 */
export async function route(task: string, config: Config, fetchImpl: typeof fetch = fetch): Promise<Decision> {
  const fallback = assess(task)
  const { backend, url, timeoutMs } = config.router
  if (backend !== "http" || !url) return fallback
  try {
    if (!isLoopback(url)) return { ...fallback, reasons: [...fallback.reasons, "router URL is not loopback; ignored"] }
    const response = await fetchImpl(url, {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return fallback
    const { level } = (await response.json()) as { level?: unknown }
    if (level !== 0 && level !== 1 && level !== 2) return fallback
    return { level, reasons: ["local decision model"], backend: "http" }
  } catch {
    return fallback
  }
}
