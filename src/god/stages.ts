// A large change in checked stages: each stage is one `solve` with its own check, applied and committed before the
// next starts, and each stage's check also runs every earlier stage's check, so a later stage cannot quietly break
// an earlier one. A model that loses its way in one long session can still finish a long job one short job at a time.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import type { Exec } from "../improve/pipeline.ts"

export interface Stage {
  name: string
  task: string
  /** Shell command that passes only when this stage is done. Keep it outside the repository (see verifyRo). */
  verify: string
  verifyRo?: string[]
  inputs?: string[]
  mounts?: string[]
  gpu?: boolean
  rounds?: number
  level?: number
}

export interface StagePlan {
  repo: string
  stages: Stage[]
  /** Run earlier stages' checks with each later stage (default true). */
  keepEarlier?: boolean
}

export interface StageState { passed: Record<string, string> }

/** Reads and checks a plan; relative paths are taken from the plan's folder. */
export function readPlan(path: string): StagePlan {
  const base = dirname(resolve(path))
  const raw = JSON.parse(readFileSync(path, "utf8")) as StagePlan
  if (!raw || typeof raw.repo !== "string" || !Array.isArray(raw.stages) || !raw.stages.length) throw new Error("a stage plan needs \"repo\" and a non-empty \"stages\" list")
  const names = new Set<string>()
  for (const [i, s] of raw.stages.entries()) {
    if (!s || typeof s.name !== "string" || !/^[\w.-]+$/.test(s.name)) throw new Error(`stage ${i + 1} needs a "name" of letters, digits, dot, dash or underscore`)
    if (names.has(s.name)) throw new Error(`two stages are named "${s.name}"`)
    names.add(s.name)
    if (typeof s.task !== "string" || !s.task.trim()) throw new Error(`stage "${s.name}" needs a "task"`)
    if (typeof s.verify !== "string" || !s.verify.trim()) throw new Error(`stage "${s.name}" needs a "verify" command: without a check a stage cannot pass`)
  }
  const abs = (p: string) => resolve(base, p)
  return {
    repo: abs(raw.repo), keepEarlier: raw.keepEarlier ?? true,
    stages: raw.stages.map((s) => ({
      ...s, verifyRo: (s.verifyRo ?? []).map(abs), inputs: (s.inputs ?? []).map(abs),
      mounts: (s.mounts ?? []).map((m) => { const [src, dst] = m.split(":"); return `${abs(src!)}:${dst}` }),
    })),
  }
}

/** The `solve` arguments for stage i: its own check, joined with the earlier stages' checks when keepEarlier. */
export function stageArgs(plan: StagePlan, i: number): string[] {
  const stage = plan.stages[i]!
  const checked = plan.keepEarlier === false ? [stage] : plan.stages.slice(0, i + 1)
  const uniq = (xs: string[]) => [...new Set(xs)]
  const verify = checked.length === 1 ? stage.verify : checked.map((s) => `( ${s.verify} )`).join(" && ")
  return [
    "solve", stage.task, "--repo", plan.repo, "--verify", verify, "--apply", "--allow-shell",
    ...uniq(checked.flatMap((s) => s.verifyRo ?? [])).flatMap((p) => ["--verify-ro", p]),
    ...uniq(checked.flatMap((s) => s.inputs ?? [])).flatMap((p) => ["--input", p]),
    ...uniq(checked.flatMap((s) => s.mounts ?? [])).flatMap((m) => ["--mount", m]),
    ...(checked.some((s) => s.gpu) ? ["--gpu"] : []),
    ...(stage.rounds ? ["--rounds", String(stage.rounds)] : []),
    ...(stage.level ? ["--level", String(stage.level)] : []),
  ]
}

export function statePath(planPath: string): string { return `${resolve(planPath)}.state.json` }

function loadState(path: string): StageState {
  try { return JSON.parse(readFileSync(path, "utf8")) as StageState } catch { return { passed: {} } }
}

/**
 * Runs the stages in order. A stage that passed before, at a commit still in the repository's history, is skipped,
 * so a stopped plan resumes where it stopped. Stops at the first stage that does not pass.
 */
export async function runStages(planPath: string, cli: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
  exec: Exec, log: (line: string) => void = console.error): Promise<{ passed: string[]; failed?: string; reason?: string }> {
  const plan = readPlan(planPath)
  if (!existsSync(plan.repo)) throw new Error(`repository not found: ${plan.repo}`)
  const state = loadState(statePath(planPath))
  const passed: string[] = []
  for (const [i, stage] of plan.stages.entries()) {
    const at = state.passed[stage.name]
    if (at && (await exec("git", ["-C", plan.repo, "merge-base", "--is-ancestor", at, "HEAD"])).code === 0) {
      log(`stage ${i + 1}/${plan.stages.length} ${stage.name}: passed earlier (${at.slice(0, 8)}), skipped`)
      passed.push(stage.name)
      continue
    }
    const dirty = await exec("git", ["-C", plan.repo, "status", "--porcelain"])
    if (dirty.stdout.trim()) return { passed, failed: stage.name, reason: "the repository has uncommitted changes; commit or stash them first" }
    log(`stage ${i + 1}/${plan.stages.length} ${stage.name}: solving`)
    const out = await cli(stageArgs(plan, i))
    const applied = await exec("git", ["-C", plan.repo, "status", "--porcelain"])
    if (out.code !== 0 || !applied.stdout.trim()) {
      const why = out.code !== 0 ? `its check did not pass (${out.stdout.slice(-300).trim()})` : "nothing was applied"
      return { passed, failed: stage.name, reason: why }
    }
    await exec("git", ["-C", plan.repo, "add", "-A"])
    // The owner's own git identity when the repository has one; a plain marker otherwise.
    const who = (await exec("git", ["-C", plan.repo, "config", "user.email"])).code === 0 ? [] : ["-c", "user.name=gm stages", "-c", "user.email=gm-stages@localhost"]
    const commit = await exec("git", ["-C", plan.repo, ...who, "commit", "-q", "-m", `stage ${stage.name}: ${stage.task.split("\n")[0]!.slice(0, 60)}`])
    if (commit.code !== 0) return { passed, failed: stage.name, reason: `could not commit: ${commit.stderr.slice(-200)}` }
    const head = (await exec("git", ["-C", plan.repo, "rev-parse", "HEAD"])).stdout.trim()
    state.passed[stage.name] = head
    writeFileSync(statePath(planPath), JSON.stringify(state, null, 2))
    log(`stage ${i + 1}/${plan.stages.length} ${stage.name}: passed, committed ${head.slice(0, 8)}`)
    passed.push(stage.name)
  }
  return { passed }
}
