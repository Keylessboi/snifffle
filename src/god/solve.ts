// The adaptive loop: route, check budget, run a round, verify, and escalate only on evidence.
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { openBudget } from "../budget/index.ts"
import { isRateLimit } from "../plugin/policy.ts"
import { agentsFor, clamp, effortFor, escalate, route, type Decision } from "../router/index.ts"
import type { Config } from "../shared/config.ts"
import { modelKey, type Level, type ModelRef } from "../shared/types.ts"
import { taskHash, type RoundLog, type RunLog } from "../runlog.ts"
import { applyPatch, checkerCrashed, cleanup, runRound, type Launcher, type RoundResult } from "./runner.ts"

export interface SolveOptions {
  repo: string
  task: string
  verify: string | null
  model: ModelRef
  /** True when requests to `model` draw on the subscription allowance. */
  paid: boolean
  /** Reasoning efforts the model accepts; others are not requested. */
  efforts: string[]
  config: Config
  budget: Pick<ReturnType<typeof openBudget>, "verdict" | "fitsEscalation" | "costOf" | "recordTask"> & Partial<Pick<ReturnType<typeof openBudget>, "record">>
  allowShell: boolean
  apply: boolean
  keep: boolean
  startLevel?: Level
  maxRounds: number
  launcher?: Launcher
  log?: (line: string) => void
  sandbox?: boolean
  sandboxReadOnly?: string[]
  verifyReadOnly?: string[]
  inputs?: string[]
  fixedMounts?: { source: string; target: string }[]
  gpu?: boolean
  /** Start the first round from an earlier patch, to resume interrupted work. */
  seedPatch?: string
  allowBinary?: boolean
  /** Overrides the per-level task cap, in percent of the monthly allowance. */
  taskCapPercent?: number
  recordRun?: (run: RunLog) => void
  storeTaskText?: boolean
  harnessVersion?: string
}

/** The paid model's monthly allowance in USD, so one percent of it is one dollar. */
const ALLOWANCE_USD = 100

export interface SolveResult { id: string; success: boolean; stopped: string; rounds: { decision: Decision; result: RoundResult }[] }

/** Timings, addresses and temp paths differ between identical failures. */
export const failureSignature = (output: string) =>
  output.replace(/\/\S+/g, "/…").replace(/0x[0-9a-f]+/gi, "0x…").replace(/\d+(\.\d+)?/g, "N").trim()

export async function solve(options: SolveOptions): Promise<SolveResult> {
  const { config, budget, log = () => {} } = options
  const started = Date.now()
  const rounds: SolveResult["rounds"] = []
  const id = randomUUID()
  const logged: RoundLog[] = []
  const capUsd = (level: Level) => (options.taskCapPercent ?? config.budget.taskCapPercent[level] ?? 0) / 100 * ALLOWANCE_USD
  const save = (success: boolean, stopped: string, cost: number) => options.recordRun?.({
    id, startedAt: started, endedAt: Date.now(), taskHash: taskHash(options.task), task: options.storeTaskText ? options.task : null,
    harnessVersion: options.harnessVersion ?? "unknown", success, stopped, costUsd: cost, rounds: logged, verdict: null, verdictReason: null,
  })
  let decision: Decision = options.startLevel !== undefined
    ? { level: options.startLevel, reasons: ["requested"], backend: "heuristic" }
    : await route(options.task, config)
  // `solve` is a request to change code, so it needs at least one model.
  if (decision.level === 0) decision = { ...decision, level: 1 }

  let feedback: string | undefined
  let seed = options.seedPatch
  let signature: string | undefined
  let cost = 0
  let stopped = "round limit reached"
  let success = false

  while (rounds.length < options.maxRounds) {
    if (options.paid) {
      const verdict = await budget.verdict()
      if (!verdict.allowPaid) { stopped = `budget: ${verdict.reason}`; break }
      decision = clamp(decision, verdict, config.god.maxAgents)
      if (decision.level >= 3) {
        const fit = await budget.fitsEscalation(agentsFor(decision.level, config.god.maxAgents))
        if (!fit.fits) decision = { ...decision, level: 2, reasons: [...decision.reasons, fit.reason] }
      }
    } else {
      // Free allowances are small and shared, so extra parallel agents are held to two.
      decision = { ...decision, level: Math.min(decision.level, 3) as Level }
    }
    if (decision.level === 0) { stopped = "budget allows no cloud inference"; break }
    if (options.paid && cost >= capUsd(decision.level)) {
      stopped = `task cap: spent about $${cost.toFixed(4)} of $${capUsd(decision.level).toFixed(2)} allowed at level ${decision.level}`
      break
    }

    const agents = Math.max(1, agentsFor(decision.level, config.god.maxAgents))
    const wanted = effortFor(decision.level)
    const effort = wanted && options.efforts.includes(wanted) ? wanted : undefined
    log(`round ${rounds.length + 1}: level ${decision.level}, ${agents} agent(s), ${modelKey(options.model)}${effort ? ` #${effort}` : ""} (${decision.reasons.join("; ")})`)

    const roundStarted = Date.now()
    const result = await runRound({
      repo: options.repo, task: options.task, agents, model: options.model, verify: options.verify,
      allowShell: options.allowShell, timeoutMs: config.god.agentTimeoutMinutes * 60_000,
      ...(effort ? { effort } : {}), ...(feedback ? { feedback } : {}),
      ...(options.launcher ? { launcher: options.launcher } : {}),
      ...(options.inputs ? { inputs: options.inputs } : {}),
      ...(options.fixedMounts ? { fixedMounts: options.fixedMounts } : {}),
      ...(options.gpu ? { gpu: true } : {}),
      ...(seed ? { seedPatch: seed } : {}),
      ...(options.allowBinary ? { allowBinary: true } : {}),
      onLedger: (entries) => { for (const e of entries) budget.record?.(e.sessionID, e.model, e.tokens, e.atMs, e.requestId) },
      ...(options.sandbox ? { sandbox: true, sandboxReadOnly: options.sandboxReadOnly ?? [], verifyReadOnly: options.verifyReadOnly ?? [] } : {}),
      // The plugin enforces what is left of the cap while the agents are still running. Each agent has a
      // private ledger and cannot see its peers' spending, so each gets an equal share.
      ...(options.paid ? { agentEnv: { GODMODE_TASK_CAP_USD: String((capUsd(decision.level) - cost) / agents), GODMODE_TASK_SINCE: String(roundStarted) } } : {}),
    })
    rounds.push({ decision, result })
    logged.push({
      level: decision.level, reasons: decision.reasons, backend: decision.backend, model: modelKey(options.model), effort: effort ?? null,
      winner: result.winner?.actor ?? null, startedAt: roundStarted, endedAt: Date.now(),
      agents: result.agents.map((a) => ({
        actor: a.actor, verified: a.verified, files: a.files.length, touchedTests: a.touchedTests, timedOut: a.timedOut,
        errors: a.errors.slice(0, 3), skills: a.skills, tools: a.tools, tokens: a.tokens,
        costUsd: options.paid ? budget.costOf(options.model, a.tokens) ?? 0 : 0,
      })),
    })
    for (const agent of result.agents) {
      cost += options.paid ? budget.costOf(options.model, agent.tokens) ?? 0 : 0
      log(`  ${agent.actor}: ${agent.files.length} file(s) changed, verify=${agent.verified}${agent.timedOut ? ", timed out" : ""}${agent.errors.length ? `, error: ${agent.errors[0]!.slice(0, 200)}` : ""}`)
    }
    log(`  ${result.reason}`)

    if (result.winner) {
      success = true
      stopped = "verified"
      if (options.apply) { await applyPatch(options.repo, result.runDir, result.winner); log("  patch applied to the repository") }
      break
    }
    if (!options.verify) { stopped = "no verify command"; break }
    if (result.agents.some((a) => a.verified === false && checkerCrashed(a.verifyOutput, options.verifyReadOnly ?? []))) {
      stopped = "the acceptance check itself crashed: fix it, then run `gm verify` on the saved patch (no model cost)"
      break
    }
    // A run that never reached the model says nothing about task difficulty: stop, do not escalate.
    if (result.agents.every((a) => !a.patch && a.errors.length)) {
      stopped = result.agents.some((a) => isRateLimit({ message: a.errors.join(" ") })) ? "model rate limit" : "all agents errored"
      break
    }
    const failed = result.agents.find((a) => a.patch && !a.rejected) ?? result.agents[0]!
    // Keep paid-for work: the next round continues from this attempt. A rejected patch is never reused.
    if (failed.patch && !failed.rejected) seed = join(result.runDir, `${failed.actor}.patch`)
    const next = failureSignature(failed.verifyOutput)
    const stepped = escalate(decision.level, { failedRounds: rounds.length, repeatedFailure: next === signature })
    signature = next
    feedback = failed.verifyOutput || `(the verify command "${options.verify}" failed without printing anything)`
    if (!stepped) { stopped = "already at the highest level"; break }
    decision = stepped
  }

  budget.recordTask({
    id, level: Math.max(0, ...rounds.map((r) => r.decision.level)) as Level,
    agents: Math.max(0, ...rounds.map((r) => r.result.agents.length)), startedAt: started, endedAt: Date.now(),
    costUsd: cost, testsPassed: options.verify && rounds.length ? success : null, accepted: null,
    models: [modelKey(options.model)],
  })
  save(success, stopped, cost)
  if (!options.keep) for (const round of rounds) await cleanup(options.repo, round.result)
  return { id, success, stopped, rounds }
}
