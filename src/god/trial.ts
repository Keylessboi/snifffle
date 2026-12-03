// Fixed-model benchmark rounds: one round, one agent, no escalation and no patch application.
// Results go to the same run log as `solve`, tagged with a label so repeats can be grouped.
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { taskHash, type RunLog } from "../runlog.ts"
import type { Config } from "../shared/config.ts"
import { type ModelRef } from "../shared/types.ts"
import { parseMount, type Mount } from "./sandbox.ts"
import { solve, type SolveOptions } from "./solve.ts"
import { checkExtras, type ProfileExtras } from "./profile.ts"

export interface TrialTask {
  repo: string
  prompt: string
  verify: string
  seed?: string
  inputs?: string[]
  verifyRo?: string[]
  mounts?: Mount[]
  gpu?: boolean
}

export interface TrialOptions {
  tasksFile: string
  model: ModelRef
  /** Whether this model draws on the paid allowance; free models report zero cost. */
  paid: boolean
  repeats: number
  label?: string
  config: Config
  budget: SolveOptions["budget"]
  launcher?: SolveOptions["launcher"]
  sandbox?: boolean
  /** Let agents run shell commands unattended. Real coding tasks need it; it requires the sandbox. */
  allowShell?: boolean
  /** Effort variants the model accepts; level 1 then requests "low", the same as `gm solve`. */
  efforts?: string[]
  /** Fixed effort for every run, as an experiment arm; must be one of `efforts`. */
  effort?: string
  /** Run a research round first, as an experiment arm. */
  research?: boolean
  /** Lead-and-helpers mode, as an experiment arm. */
  team?: number
  /** Third-party skills, plugins and settings, as an experiment arm. */
  extras?: ProfileExtras
  keep?: boolean
  harnessVersion?: string
  log?: (line: string) => void
  recordRun?: (run: RunLog) => void
}

export type TrialStatus = "pass" | "fail" | "limited"

export interface TrialRow {
  task: string
  repeat: number
  status: TrialStatus
  costUsd: number
  steps: number
  wallMs: number
  stopped: string
}

export interface TrialTotals {
  runs: number; pass: number; fail: number; limited: number
  costUsd: number; steps: number; wallMs: number
}

export interface TrialResult { rows: TrialRow[]; totals: TrialTotals }

const required = (value: unknown, where: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${where} must be a non-empty string`)
  return value
}
const requireBoolean = (value: unknown, where: string): boolean => {
  if (typeof value !== "boolean") throw new Error(`${where} must be true or false`)
  return value
}
const list = (value: unknown, where: string): string[] => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error(`${where} must be an array of strings`)
  return value as string[]
}

function taskMounts(value: unknown, where: string): Mount[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${where} must be an array`)
  return value.map((mount, i) => {
    if (typeof mount === "string") return parseMount(mount)
    const object = mount as Record<string, unknown> | null
    if (object && typeof object.source === "string" && typeof object.target === "string" && object.target.startsWith("/"))
      return { source: object.source, target: object.target }
    throw new Error(`${where}[${i}] must be "SOURCE:/TARGET" or { source, target }`)
  })
}

/** Reads the task list. Mounts accept the CLI's "SOURCE:/TARGET" form or `{ source, target }`. */
export function readTasks(file: string): TrialTask[] {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
  if (!Array.isArray(parsed) || !parsed.length) throw new Error("--tasks must be a non-empty JSON array")
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new Error(`task ${index + 1} must be an object`)
    const task = entry as Record<string, unknown>
    const where = `task ${index + 1}`
    const mounts = taskMounts(task.mounts, `${where}.mounts`)
    return {
      repo: required(task.repo, `${where}.repo`),
      prompt: required(task.prompt, `${where}.prompt`),
      verify: required(task.verify, `${where}.verify`),
      ...(task.seed === undefined ? {} : { seed: required(task.seed, `${where}.seed`) }),
      ...(task.gpu === undefined ? {} : { gpu: requireBoolean(task.gpu, `${where}.gpu`) }),
      ...(mounts.length ? { mounts } : {}),
      ...Object.fromEntries(["inputs", "verifyRo"].map((key) => [key, list(task[key], `${where}.${key}`)])),
    }
  })
}

export async function runTrial(options: TrialOptions): Promise<TrialResult> {
  if (!Number.isInteger(options.repeats) || options.repeats < 1) throw new Error("--repeats must be a positive integer")
  const tasks = readTasks(options.tasksFile)
  const rows: TrialRow[] = []
  for (const task of tasks) {
    for (let repeat = 1; repeat <= options.repeats; repeat++) {
      const started = Date.now()
      const logged: RunLog[] = []
      const record = (run: RunLog) => { logged.push(run); options.recordRun?.(run) }
      let success = false
      let stopped = "unknown"
      try {
        const result = await solve({
          repo: task.repo, task: task.prompt, verify: task.verify,
          model: options.model, paid: options.paid, efforts: options.efforts ?? [], ...(options.effort ? { effort: options.effort } : {}),
          config: options.config, budget: options.budget, launcher: options.launcher,
          startLevel: 1, maxRounds: 1, research: options.research ?? false, apply: false, keep: options.keep ?? false,
          allowShell: options.allowShell ?? false, sandbox: options.sandbox, label: options.label ?? null,
          harnessVersion: options.harnessVersion, log: options.log,
          recordRun: record,
          ...(task.seed ? { seedPatch: task.seed } : {}),
          ...(task.inputs?.length ? { inputs: task.inputs } : {}),
          ...(task.verifyRo?.length ? { verifyReadOnly: task.verifyRo } : {}),
          ...(task.mounts?.length ? { fixedMounts: task.mounts } : {}),
          ...(task.gpu ? { gpu: true } : {}),
          ...(options.team ? { team: options.team } : {}),
          ...(options.extras ? { extras: options.extras } : {}),
        })
        success = result.success
        stopped = result.stopped
      } catch (error) {
        stopped = String(error instanceof Error ? error.message : error)
        if (!logged.length) record({
          id: randomUUID(), startedAt: started, endedAt: Date.now(), taskHash: taskHash(task.prompt), task: null,
          harnessVersion: options.harnessVersion ?? "unknown", label: options.label ?? null,
          success: false, stopped, costUsd: 0, rounds: [], research: null, verdict: null, verdictReason: null,
        })
      }
      // A free model's limit is an availability fact, not evidence that the task was solved wrong.
      const status: TrialStatus = success ? "pass" : !options.paid && stopped === "model rate limit" ? "limited" : "fail"
      const run = logged[0]
      rows.push({
        task: task.prompt, repeat, status,
        costUsd: run?.costUsd ?? 0,
        steps: run?.rounds.reduce((sum, round) => sum + round.agents.reduce((n, agent) => n + agent.steps, 0), 0) ?? 0,
        wallMs: run ? Math.max(0, run.endedAt - run.startedAt) : Date.now() - started,
        stopped,
      })
    }
  }
  const totals: TrialTotals = { runs: rows.length, pass: 0, fail: 0, limited: 0, costUsd: 0, steps: 0, wallMs: 0 }
  for (const row of rows) {
    totals[row.status]++
    totals.costUsd += row.costUsd
    totals.steps += row.steps
    totals.wallMs += row.wallMs
  }
  return { rows, totals }
}

export function formatTrial(result: TrialResult): string[] {
  const pad = (value: string, width: number) => value.slice(0, width).padEnd(width)
  const lines = [`${pad("task", 30)} ${pad("run", 4)} ${pad("result", 8)} ${pad("cost", 8)} ${pad("steps", 6)} wall`]
  for (const row of result.rows) lines.push(
    `${pad(row.task, 30)} ${pad(String(row.repeat), 4)} ${pad(row.status, 8)} ${pad(`$${row.costUsd.toFixed(4)}`, 8)} ${pad(String(row.steps), 6)} ${(row.wallMs / 1000).toFixed(1)}s`,
  )
  const t = result.totals
  lines.push(`total: ${t.runs} run(s), ${t.pass} pass, ${t.fail} fail, ${t.limited} limited, $${t.costUsd.toFixed(4)}, ${t.steps} steps, ${(t.wallMs / 1000).toFixed(1)}s`)
  return lines
}
