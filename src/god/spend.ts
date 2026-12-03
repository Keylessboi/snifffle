// Where an agent's time and tokens went, read from its OpenCode transcript (`--format json`), to find what to optimise.
//
// Wall time: each tool call's own duration goes to its activity; the rest of the run is the model (waiting for and
// generating responses). Tokens: a step's output and reasoning go to the activities of the tools it called (its final
// text otherwise). Its new (uncached) input is mostly the previous step's tool results, so it is shared by their size.
// Cached input is the whole history re-sent every step: each tool result is charged for its size times the number
// of later steps that re-send it, and the rest goes to the prompt (system, task, brief). All shares are estimates
// from character counts; token totals are exact.

export const ACTIVITIES = [
  "benchmark", "profiling & analysis", "read files", "search files", "inspect game data", "image compare",
  "web & downloads", "write & edit", "build & run", "waiting on a job", "other shell", "other tool", "model",
] as const
export type Activity = (typeof ACTIVITIES)[number]

// Order matters: what a command starts with (reading, searching, writing) wins over names it merely mentions.
const RULES: [Activity, RegExp][] = [
  ["write & edit", /^(cat\s*>|cat\s*<<|tee\s|printf\s.*>|echo\s.*>|mkdir|cp\s|mv\s|sed\s+-i|chmod)/],
  ["read files", /^(cat|head|tail|less|sed\s+-n|awk|wc|file|stat|strings)\b/],
  ["search files", /^(grep|rg|find|ls|tree|locate|du)\b/],
  ["other shell", /^(ps|uptime|top|free|nproc|vmstat|sensors|uname|pgrep|kill|sleep|nvidia-smi|glxinfo)\b/],
  ["benchmark", /bench\.py|perfcheck|\/ab\.py|nested-display|pyrogenesis|\b(ab|pair|pair2|multiab|modab|screen|ssim2?|runbench)\.sh\b/],
  ["image compare", /\bcompare\s+-metric|\bmagick\b/],
  ["web & downloads", /\b(curl|wget)\b/],
  ["inspect game data", /zipfile|\.zip\b|unzip/],
  ["profiling & analysis", /profil|perf\s|\.prof|results\.json|json\.load/],
  ["build & run", /\b(make|cmake|cargo|npm|node|go build|gcc|g\+\+|clang)\b/],
]

/** When a command has several parts, the part that costs the most decides; a file written then run counts as running. */
const PRIORITY: Activity[] = ["benchmark", "image compare", "web & downloads", "build & run", "profiling & analysis",
  "inspect game data", "write & edit", "read files", "search files", "other shell"]

/**
 * Splits a shell command into the commands it runs. A here-document's body is file content when written with
 * cat/tee (dropped), and program text otherwise (kept with its command, so `python3 - <<EOF` is judged by its code).
 */
export function shellParts(command: string): string[] {
  const parts: string[] = []
  const lines = command.split("\n")
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!
    const here = /<<-?\s*['"]?(\w+)['"]?/.exec(line)
    if (here) {
      const body: string[] = []
      while (++i < lines.length && lines[i]!.trim() !== here[1]) body.push(lines[i]!)
      if (!/^\s*(cat|tee)\b/.test(line.replace(/^(\s*cd\s+\S+\s*(&&|;)\s*)+/, ""))) line += `\n${body.join("\n")}`
    }
    for (const piece of here ? [line] : line.split(/&&|\|\||;/)) {
      const cleaned = piece.trim().replace(/^(cd\s+\S+\s*)$/, "")
      if (cleaned) parts.push(cleaned)
    }
  }
  return parts
}

function classifyPart(part: string): Activity {
  for (const [activity, rule] of RULES) if (rule.test(part)) return activity
  return /^python3?\b/.test(part) ? "profiling & analysis" : "other shell"
}

/** A sleep of 10 s or more, or a loop that sleeps between checks. */
function isWaiting(command: string): boolean {
  if (/\b(for|while|until)\b[\s\S]*\bsleep\s+\d/.test(command)) return true
  return [...command.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)(m?)\b/g)].some((m) => Number(m[1]) * (m[2] ? 60 : 1) >= 10)
}

/** The activity a tool call belongs to, from the tool name and, for the shell, its command. */
export function activityOf(tool: string, input: Record<string, unknown>): Activity {
  switch (tool) {
    case "read": return "read files"
    case "grep": case "glob": case "list": return "search files"
    case "write": case "edit": case "patch": case "multiedit": return "write & edit"
    case "webfetch": case "websearch": return "web & downloads"
    case "shell": case "bash": {
      const command = String(input.command ?? "")
      const found = new Set(shellParts(command).map(classifyPart))
      // `sleep 240; cat run.log` or a polling loop is the agent idling until a background job finishes, not reading.
      if (isWaiting(command) && !found.has("benchmark") && !found.has("build & run")) return "waiting on a job"
      return PRIORITY.find((a) => found.has(a)) ?? "other shell"
    }
    default: return "other tool"
  }
}

export interface Tokens { input: number; cacheRead: number; output: number; reasoning: number }
export interface ActivitySpend { activity: Activity; calls: number; seconds: number; tokens: Tokens; resultChars: number }
export interface Spend {
  wallSeconds: number
  steps: number
  calls: number
  totals: Tokens
  activities: ActivitySpend[]
  /** Tool calls ranked by the cached input they caused (result size times the later steps that re-sent it). */
  heaviest: { activity: Activity; what: string; resultChars: number; laterSteps: number }[]
  /** Minute-by-minute view: seconds of each activity in each minute. */
  timeline: Partial<Record<Activity, number>>[]
}

const zero = (): Tokens => ({ input: 0, cacheRead: 0, output: 0, reasoning: 0 })

interface Call { activity: Activity; what: string; start: number; end: number; chars: number; step: number }

export function analyse(jsonl: string): Spend {
  const calls: Call[] = []
  const steps: { tokens: Tokens; calls: Call[]; textChars: number }[] = []
  let first = Infinity, last = -Infinity
  let current: { tokens: Tokens; calls: Call[]; textChars: number } = { tokens: zero(), calls: [], textChars: 0 }
  for (const raw of jsonl.split("\n")) {
    let event: any
    try { event = JSON.parse(raw) } catch { continue }
    const at = Number(event?.timestamp)
    if (Number.isFinite(at)) { first = Math.min(first, at); last = Math.max(last, at) }
    const part = event?.part ?? {}
    if (part.type === "tool") {
      const input = part.state?.input ?? {}
      const time = part.state?.time ?? {}
      const start = Number(time.start ?? at), end = Number(time.end ?? at)
      if (Number.isFinite(start)) first = Math.min(first, start)
      const output = String(part.state?.output ?? part.state?.error ?? "")
      const what = String(input.command ?? input.filePath ?? input.path ?? input.url ?? part.tool).replace(/\s+/g, " ").slice(0, 160)
      const call: Call = { activity: activityOf(String(part.tool), input), what, start, end: Math.max(start, end), chars: output.length, step: steps.length }
      calls.push(call)
      current.calls.push(call)
    } else if (part.type === "text") current.textChars += String(part.text ?? "").length
    else if (part.type === "step-finish") {
      const t = part.tokens ?? {}
      current.tokens = { input: t.input ?? 0, cacheRead: t.cache?.read ?? 0, output: t.output ?? 0, reasoning: t.reasoning ?? 0 }
      steps.push(current)
      current = { tokens: zero(), calls: [], textChars: 0 }
    }
  }
  if (current.calls.length) steps.push(current)

  const by = new Map<Activity, ActivitySpend>(ACTIVITIES.map((a) => [a, { activity: a, calls: 0, seconds: 0, tokens: zero(), resultChars: 0 }]))
  const add = (activity: Activity, key: keyof Tokens, amount: number) => { by.get(activity)!.tokens[key] += amount }
  const totals = zero()
  for (const call of calls) {
    const a = by.get(call.activity)!
    a.calls++
    a.seconds += (call.end - call.start) / 1000
    a.resultChars += call.chars
  }
  // Tool time can overlap when calls run in parallel; the model's share is what no tool covered.
  const covered = mergedSeconds(calls)
  const wallSeconds = Number.isFinite(first) ? (last - first) / 1000 : 0
  by.get("model")!.seconds = Math.max(0, wallSeconds - covered)

  steps.forEach((step, i) => {
    for (const key of Object.keys(totals) as (keyof Tokens)[]) totals[key] += step.tokens[key]
    // Output and reasoning: what this step decided to do.
    const own = step.calls.length ? step.calls : null
    for (const key of ["output", "reasoning"] as const) {
      if (!own) add("model", key, step.tokens[key])
      else for (const call of own) add(call.activity, key, step.tokens[key] / own.length)
    }
    // New input: mostly the previous step's tool results.
    const previous = i > 0 ? steps[i - 1]!.calls : []
    const previousChars = previous.reduce((n, c) => n + c.chars, 0)
    if (!previousChars) add("model", "input", step.tokens.input)
    else for (const call of previous) add(call.activity, "input", step.tokens.input * call.chars / previousChars)
  })
  // Cached input: every earlier result is re-sent on every later step.
  const weight = new Map<Call, number>()
  for (const call of calls) weight.set(call, call.chars * Math.max(0, steps.length - 1 - call.step))
  const promptWeight = steps.length * Math.max(0, (steps[0]?.tokens.input ?? 0) * 4) // prompt chars ≈ 4 per token
  const allWeight = [...weight.values()].reduce((n, w) => n + w, 0) + promptWeight
  if (allWeight > 0) {
    for (const [call, w] of weight) add(call.activity, "cacheRead", totals.cacheRead * w / allWeight)
    add("model", "cacheRead", totals.cacheRead * promptWeight / allWeight)
  }

  const timeline: Partial<Record<Activity, number>>[] = []
  if (Number.isFinite(first)) {
    const minutes = Math.max(1, Math.ceil(wallSeconds / 60))
    for (let m = 0; m < minutes; m++) timeline.push({})
    for (const call of calls) spread(timeline, call.activity, call.start - first, call.end - first)
    for (const slot of timeline) {
      const tools = Object.values(slot).reduce((n, s) => n + (s ?? 0), 0)
      slot.model = Math.max(0, 60 - tools)
    }
    const tail = wallSeconds - (minutes - 1) * 60
    const end = timeline[minutes - 1]!
    end.model = Math.max(0, (end.model ?? 0) - (60 - tail))
  }

  const heaviest = calls.map((c) => ({ activity: c.activity, what: c.what, resultChars: c.chars, laterSteps: Math.max(0, steps.length - 1 - c.step) }))
    .sort((a, b) => b.resultChars * b.laterSteps - a.resultChars * a.laterSteps).slice(0, 10)
  return {
    wallSeconds, steps: steps.length, calls: calls.length, totals,
    activities: [...by.values()].filter((a) => a.calls || a.seconds || Object.values(a.tokens).some(Boolean)),
    heaviest, timeline,
  }
}

function mergedSeconds(calls: Call[]): number {
  const spans = calls.map((c) => [c.start, c.end] as const).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0])
  let total = 0, start = -Infinity, end = -Infinity
  for (const [s, e] of spans) {
    if (s > end) { if (end > start) total += end - start; start = s; end = e }
    else end = Math.max(end, e)
  }
  if (end > start) total += end - start
  return total / 1000
}

function spread(timeline: Partial<Record<Activity, number>>[], activity: Activity, fromMs: number, toMs: number): void {
  for (let m = Math.max(0, Math.floor(fromMs / 60_000)); m < timeline.length && m * 60_000 < toMs; m++) {
    const seconds = (Math.min(toMs, (m + 1) * 60_000) - Math.max(fromMs, m * 60_000)) / 1000
    if (seconds > 0) timeline[m]![activity] = Math.min(60, (timeline[m]![activity] ?? 0) + seconds)
  }
}

/** A plain-text table for the terminal. */
export function spendTable(spend: Spend): string[] {
  const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "-")
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(Math.round(n)))
  const lines = [
    `wall ${(spend.wallSeconds / 60).toFixed(1)} min, ${spend.steps} model steps, ${spend.calls} tool calls; tokens: input ${k(spend.totals.input)}, cached ${k(spend.totals.cacheRead)}, output ${k(spend.totals.output)}, reasoning ${k(spend.totals.reasoning)}`,
    "activity               calls   time        new input   cached input   output+reasoning",
  ]
  const rows = [...spend.activities].sort((a, b) => b.seconds - a.seconds)
  for (const a of rows) lines.push(
    `${a.activity.padEnd(22)} ${String(a.calls).padStart(5)}   ${`${(a.seconds / 60).toFixed(1)}m ${pct(a.seconds, spend.wallSeconds)}`.padEnd(11)} ${pct(a.tokens.input, spend.totals.input).padStart(9)}   ${pct(a.tokens.cacheRead, spend.totals.cacheRead).padStart(12)}   ${pct(a.tokens.output + a.tokens.reasoning, spend.totals.output + spend.totals.reasoning).padStart(16)}`)
  lines.push("", "results that cost the most context (size x later steps that re-sent it):")
  for (const h of spend.heaviest.slice(0, 5)) lines.push(`  ${k(h.resultChars)} chars x ${h.laterSteps} steps  [${h.activity}] ${h.what.slice(0, 90)}`)
  return lines
}
