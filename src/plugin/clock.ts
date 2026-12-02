// Time awareness for unattended agents. A budget stated only in the prompt is not enough: agents lose track of it
// (arXiv 2610.10833, "On the Clock"; observed in PERF-1 and PERF-2, where no agent saved its work before the limit).
// The harness therefore reports the clock itself, and restates the one rule that matters at the deadline.

export interface Clock { startedMs: number; deadlineMs: number }

/** Reads the clock the harness gives a sandboxed agent; null when the session is not time-limited. */
export function clockFromEnv(env: NodeJS.ProcessEnv): Clock | null {
  const startedMs = Number(env.GODMODE_STARTED_MS), deadlineMs = Number(env.GODMODE_DEADLINE_MS)
  return Number.isFinite(startedMs) && Number.isFinite(deadlineMs) && deadlineMs > startedMs ? { startedMs, deadlineMs } : null
}

/** Notes are sent at each tenth of the budget, and at every tool call in the last fifth. */
export function clockBucket(clock: Clock, now: number): number {
  const used = (now - clock.startedMs) / (clock.deadlineMs - clock.startedMs)
  if (used >= 0.8) return Math.floor(used * 100)
  return Math.max(0, Math.floor(used * 10) * 10)
}

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000))

/** The note to append to a tool result, or null when nothing new is worth saying. */
export function clockNote(clock: Clock, now: number, lastBucket: number): { text: string; bucket: number } | null {
  const bucket = clockBucket(clock, now)
  if (bucket <= lastBucket || bucket === 0) return null
  const used = minutes(now - clock.startedMs), total = minutes(clock.deadlineMs - clock.startedMs), left = minutes(clock.deadlineMs - now)
  const head = `[harness clock] ${used} of ${total} min used, about ${left} min left. You will be stopped at the limit without warning.`
  const rule = "Only what is in your working directory when you are stopped is judged; files elsewhere (such as /tmp) are lost."
  const text = bucket >= 80
    ? `${head} ${rule} Stop exploring: put your best result so far into the working directory now, write down what you measured, then use what time remains.`
    : `${head} ${rule} Keep your best result so far saved there as you go.`
  return { text, bucket }
}

/** Long commands block the agent; past this the shell tool moves the command to the background instead. */
export function clampShellTimeout(input: unknown, maxMs: number, clock: Clock | null, now: number): unknown {
  if (!input || typeof input !== "object") return input
  const wanted = (input as { timeout?: unknown }).timeout
  if (typeof wanted !== "number") return input
  const left = clock ? Math.max(60_000, clock.deadlineMs - now - 60_000) : Infinity
  const limit = Math.min(maxMs, left)
  return wanted > limit ? { ...input, timeout: limit } : input
}
