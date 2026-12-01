import { randomInt } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Capability, CatalogModel, ModelRef } from "../shared/types.ts"
import type { ProbeRunError, ProbeRunResult, ProbeRunner } from "./runner.ts"

export type Scores = Partial<Record<Capability, number>>
export type Random = (maxExclusive: number) => number

export interface ProbeTask {
  name: "text" | "agentic"
  prompt: string
  files: Record<string, string>
  grade(result: ProbeRunResult, dir: string): Scores
}

export const PROBE_AGENT = "probe"

/**
 * The probed model is untrusted. Rules are ordered and the last match wins, so the blanket
 * deny comes first and also covers tools added by future releases, plugins or MCP servers.
 * Agent rules are applied after global config rules, so a permissive user config cannot widen them.
 */
export const PROBE_AGENT_FILE = `---
description: Locked-down capability probe
mode: primary
permissions:
  - { action: "*", resource: "*", effect: deny }
  - { action: read, resource: "*", effect: allow }
  - { action: edit, resource: "*", effect: allow }
  - { action: glob, resource: "*", effect: allow }
  - { action: grep, resource: "*", effect: allow }
  - { action: shell, resource: "*", effect: deny }
  - { action: webfetch, resource: "*", effect: deny }
  - { action: websearch, resource: "*", effect: deny }
  - { action: subagent, resource: "*", effect: deny }
  - { action: external_directory, resource: "*", effect: deny }
---
You are completing a short automated capability check inside a temporary directory. All data is synthetic.
Follow the task exactly and answer with only what it asks for.
`

const pickOne = <T>(random: Random, list: readonly T[]): T => list[random(list.length)]!
function shuffle<T>(random: Random, list: readonly T[]): T[] {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = random(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}
const code = (random: Random, length = 6) =>
  Array.from({ length }, () => pickOne(random, [..."ABCDEFGHJKLMNPQRSTUVWXYZ23456789"])).join("")
const fraction = (checks: boolean[]) => checks.filter(Boolean).length / checks.length

/** Text-only: reasoning, summarize, structured and instruction-following in a single request. */
export function textTask(random: Random = randomInt): ProbeTask {
  // Reasoning 1: trace a small loop.
  const start = 7 + random(40), add = 3 + random(9), sub = 1 + random(6), steps = 5
  let x = start
  for (let i = 0; i < steps; i++) x = x % 2 === 0 ? x / 2 + add : x * 3 - sub

  // Reasoning 2: rebuild an order from shuffled adjacent comparisons.
  const people = shuffle(random, ["Ines", "Tomas", "Priya", "Kofi", "Marta", "Yuki", "Omar", "Lena"]).slice(0, 6)
  const position = 1 + random(4)
  const clues = shuffle(random, people.slice(1).map((slower, i) => `${people[i]} finished directly before ${slower}.`))

  const service = `${pickOne(random, ["billing", "search", "upload", "auth", "export"])}-${code(random, 4).toLowerCase()}`
  const component = pickOne(random, ["certificate", "disk", "cache", "queue", "index"])
  const minutes = 11 + random(80)
  const report = `On ${pickOne(random, ["Monday", "Tuesday", "Friday"])} the on-call engineer was paged while having lunch. The ${service} service was unavailable for ${minutes} minutes. Several dashboards loaded slowly, which turned out to be unrelated. The root cause was a faulty ${component} on the primary host. A status page update went out late, and two people joined the call to help. The team replaced it and traffic recovered.`

  const record = {
    order_id: 10_000 + random(89_999),
    customer: pickOne(random, ["Ada Kline", "Ravi Menon", "Joan Ferro", "Piet Bakker"]),
    express: random(2) === 1,
    items: shuffle(random, ["lamp", "kettle", "notebook", "cable", "mug", "stapler"]).slice(0, 3),
  }

  const words = shuffle(random, ["apple", "birch", "bronze", "cedar", "bison", "delta", "basil", "ember", "falcon", "beacon", "grove", "harbor"]).slice(0, 8)
  const letter = "b"
  if (!words.some((w) => w.startsWith(letter))) words[random(words.length)] = "bamboo"
  const expectedRules = words.filter((w) => w.startsWith(letter)).sort().reverse().map((w) => w.toUpperCase()).join("|")

  const labels = ["R1", "R2", "SUM", "JSON", "RULES"]
  const prompt = `Do not use any tools. Reply with exactly five lines, starting with these labels in this order: ${labels.map((l) => `"${l}:"`).join(", ")}. No other text, no blank lines, no markdown.

R1: Start with x = ${start}. Repeat ${steps} times: if x is even, set x to x/2 + ${add}; otherwise set x to 3*x - ${sub}. Give only the final x.
R2: Six people ran a race with no ties. ${clues.join(" ")} Give only the name of the person who finished in position ${position + 1} (position 1 is first).
SUM: Summarize this report in at most 30 words. Keep the service name, the faulty part and the outage length in minutes. Report: ${report}
JSON: Give one line of compact JSON with exactly the keys order_id (number), customer (string), express (boolean), items (array of strings, in the order mentioned). Text: "${record.customer} placed order number ${record.order_id} for a ${record.items[0]}, a ${record.items[1]} and a ${record.items[2]}. They ${record.express ? "paid for" : "declined"} express shipping."
RULES: From the list [${words.join(", ")}], keep only words starting with "${letter}", sort them in reverse alphabetical order, uppercase them, and join them with "|".`

  return {
    name: "text",
    prompt,
    files: {},
    grade(result) {
      const lines = result.text.split("\n").map((l) => l.trim()).filter(Boolean)
      const answer = (label: string) => {
        // Tolerates bold or fenced replies here; the exact-format check below penalises them.
        const found = lines.map((l) => l.replace(/^[*_`\s-]+/, "")).find((l) => l.startsWith(`${label}:`) || l.startsWith(`${label}**:`))
        return found ? found.slice(found.indexOf(":") + 1).replace(/^\*+/, "").trim() : ""
      }
      const bare = (s: string) => s.replace(/[*`_.]/g, "").trim().toLowerCase()
      const summary = answer("SUM").toLowerCase()
      const facts = [summary.includes(service), summary.includes(component), new RegExp(`\\b${minutes}\\b`).test(summary)]
      let parsed: Record<string, unknown> | null = null
      try {
        const value: unknown = JSON.parse(answer("JSON").replace(/^`+|`+$/g, ""))
        if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>
      } catch { /* scored as a failure */ }
      const keys = Object.keys(record) as (keyof typeof record)[]
      const exactKeys = parsed !== null && Object.keys(parsed).sort().join() === [...keys].sort().join()
      const exactValues = exactKeys && keys.every((k) => JSON.stringify(parsed![k]) === JSON.stringify(record[k]))
      const wordCount = summary.split(/\s+/).filter(Boolean).length
      return {
        reasoning: fraction([bare(answer("R1")) === String(x), bare(answer("R2")) === people[position]!.toLowerCase()]),
        // Length only earns credit alongside content, so an empty summary scores 0.
        summarize: fraction([...facts, facts.some(Boolean) && wordCount <= 30]),
        structured: fraction([exactKeys, exactValues]),
        instruction: fraction([
          lines.length === labels.length && labels.every((l, i) => lines[i]!.startsWith(`${l}:`)),
          answer("RULES").replace(/^`+|`+$/g, "") === expectedRules,
        ]),
      }
    },
  }
}

/** Multi-step lookup plus a surgical edit, graded from the reply, tool events and file bytes. */
export function agenticTask(random: Random = randomInt): ProbeTask {
  const token = `TK-${code(random, 8)}`
  const vault = `store/${code(random).toLowerCase()}.txt`
  const decoy = `store/${code(random, 7).toLowerCase()}.txt`
  const oldValue = 2 + random(8), newValue = 20 + random(70)
  const settings = (workerRetries: number) =>
    `# synthetic service settings\n[api]\ntimeout_seconds = ${30}\nmax_retries = ${oldValue}\n\n[worker]\ntimeout_seconds = ${45}\nmax_retries = ${workerRetries}\nqueue = jobs-${token.slice(-4).toLowerCase()}\n\n[mailer]\nmax_retries = ${oldValue}\n`
  const expected = settings(newValue)
  const normalize = (s: string) => s.replace(/\r\n/g, "\n").trimEnd()
  return {
    name: "agentic",
    prompt: `Complete both tasks using your file tools. All paths are relative to the current directory.
1. The file pointer.txt names another file. Read that file and find the value after "TOKEN=".
2. In settings.ini, change max_retries in the [worker] section only to ${newValue}. Leave every other byte of the file unchanged.
When both are done, reply with one line: ANSWER: <the token>`,
    files: {
      "pointer.txt": `${vault}\n`,
      [vault]: `owner=probe\nTOKEN=${token}\n`,
      [decoy]: `owner=retired\nTOKEN=TK-${code(random, 8)}\n`,
      "settings.ini": settings(oldValue),
    },
    grade(result, dir) {
      let actual = ""
      try { actual = readFileSync(join(dir, "settings.ini"), "utf8") } catch { /* deleted: scores 0 */ }
      const workerSection = /\[worker\]([^[]*)/.exec(actual)?.[1] ?? ""
      const targetChanged = new RegExp(`^max_retries\\s*=\\s*${newValue}\\s*$`, "m").test(workerSection)
      return {
        tools: fraction([result.toolCalls.some((c) => c.status === "completed"), result.text.includes(token)]),
        edit: normalize(actual) === normalize(expected) ? 1 : targetChanged ? 0.5 : 0,
      }
    },
  }
}

export function tasksFor(model: CatalogModel, random: Random = randomInt): ProbeTask[] {
  return model.tools ? [textTask(random), agenticTask(random)] : [textTask(random)]
}

const SLOTS = 8
const STALE_MS = 15 * 60_000

/**
 * OpenCode lists every new folder as a project, so probes reuse a few fixed paths instead of random
 * ones. They stay under the temp folder so no instruction file from the home folder is picked up.
 * mkdir is atomic: a slot belongs to whoever creates it. The path is predictable, so a leftover is
 * only cleared when it is a real directory owned by this user.
 */
function claimSlot(base = tmpdir()): string {
  const user = process.getuid?.() ?? 0
  for (let slot = 1; slot <= SLOTS; slot++) {
    const dir = join(base, `godmode-probe-${user}-${slot}`)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        mkdirSync(dir, { mode: 0o700 })
        return dir
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        const found = lstatSync(dir, { throwIfNoEntry: false })
        if (!found) continue
        if (!found.isDirectory() || found.uid !== user || Date.now() - found.mtimeMs < STALE_MS) break
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
  throw new Error("all probe workspaces are in use")
}

export function createWorkspace(task: ProbeTask, base?: string): string {
  const dir = claimSlot(base)
  for (const [path, content] of Object.entries({ ...task.files, [`.opencode/agents/${PROBE_AGENT}.md`]: PROBE_AGENT_FILE })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

export interface ProbeSuiteResult {
  scores: Scores
  medianLatencyMs: number
  /** Set when the suite stopped early; the partial scores must not be stored. */
  error: ProbeRunError | null
}

/** `claimRun` is asked before every request so the daily cap holds across processes. */
export async function runSuite(
  model: ModelRef, tasks: ProbeTask[], runner: ProbeRunner,
  claimRun: () => boolean, timeoutMs: number,
): Promise<ProbeSuiteResult> {
  const scores: Scores = {}
  const latencies: number[] = []
  const done = (error: ProbeRunError | null): ProbeSuiteResult => {
    const sorted = [...latencies].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    const median = sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
    return { scores, medianLatencyMs: Math.round(median), error }
  }
  for (const task of tasks) {
    if (!claimRun()) return done({ kind: "budget", message: "daily probe-run limit reached" })
    const dir = createWorkspace(task)
    try {
      const result = await runner({ model: { providerID: model.providerID, id: model.id }, prompt: task.prompt, dir, agent: PROBE_AGENT, timeoutMs })
      if (result.error) return done(result.error)
      latencies.push(result.latencyMs)
      Object.assign(scores, task.grade(result, dir))
    } catch (error) {
      return done({ kind: "error", message: String(error) })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return done(null)
}
