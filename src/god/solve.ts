// The adaptive loop: route, check budget, run a round, verify, and escalate only on evidence.
import type { ProfileExtras } from "./profile.ts"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { openBudget } from "../budget/index.ts"
import { isRateLimit } from "../plugin/policy.ts"
import { agentsFor, clamp, effortFor, escalate, route, type Decision } from "../router/index.ts"
import type { Config } from "../shared/config.ts"
import { modelKey, type Level, type ModelRef } from "../shared/types.ts"
import { taskHash, type RoundLog, type RunLog } from "../runlog.ts"
import { checkChecker, checkerTable, type CheckerPatches } from "./checker.ts"
import { carryPrompt, readDigest } from "./carry.ts"
import { runResearch, type ResearchReport } from "./research.ts"
import { applyPatch, checkerCrashed, cleanup, runRound, type AgentRun, type Launcher, type Relay, type RoundResult } from "./runner.ts"

/** Free models offered to the first round of a verified solve. */
export interface FreeFirst {
  /** The best qualified free coder, or null when none is ready. */
  pick(): ModelRef | null
  /** Ranked free alternatives, best first. The first round's model may appear here too. */
  fallbacks(): ModelRef[]
  /** Rotation feedback for a free attempt that ended before producing any patch. */
  recordFailure?(model: ModelRef, kind: "rate-limit" | "error"): void
}

export interface SolveOptions {
  repo: string
  task: string
  verify: string | null
  model: ModelRef
  /** True when requests to `model` draw on the subscription allowance. */
  paid: boolean
  /**
   * Use a qualified free coder for the first verified round. The caller enables this only when Go
   * is connected; without a verify command it is ignored.
   */
  freeFirst?: FreeFirst
  /** Reasoning efforts the model accepts; others are not requested. */
  efforts: string[]
  /** Request this effort in every paid round instead of the level's default (experiment arms). */
  effort?: string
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
  /** Prove the acceptance check with these patches before starting any model round. */
  checkerGood?: string
  checkerBad?: string[]
  /** One read-only research round before the first build round; "only" stops after it. Off unless the caller asks. */
  research?: boolean | "only"
  /** After a failed round, summarise it (with arXiv lookups) for the next round. On unless false. */
  carry?: boolean
  /** Written to the run log, for grouped benchmark runs. */
  label?: string | null
  allowBinary?: boolean
  /** Overrides the per-level task cap, in percent of the monthly allowance. */
  taskCapPercent?: number
  /** Lead-and-helpers mode: how many helpers each agent may start. */
  team?: number
  /** Third-party skills, plugins and settings for an experiment arm; needs the sandbox. */
  extras?: ProfileExtras
  recordRun?: (run: RunLog) => void
  storeTaskText?: boolean
  harnessVersion?: string
}

/** Bounds the free models tried after the first one errors, so a broken catalog cannot loop. */
export const MAX_FREE_FALLBACKS = 5
/** The handover between rounds is a short read-only job. */
export const HANDOVER_TIMEOUT_MS = 20 * 60_000

/** The paid model's monthly allowance in USD, so one percent of it is one dollar. */
const ALLOWANCE_USD = 100

export interface SolveResult {
  id: string
  success: boolean
  stopped: string
  rounds: { decision: Decision; result: RoundResult }[]
  research: ResearchReport | null
}

/** Timings, addresses and temp paths differ between identical failures. */
export const failureSignature = (output: string) =>
  output.replace(/\/\S+/g, "/…").replace(/0x[0-9a-f]+/gi, "0x…").replace(/\d+(\.\d+)?/g, "N").trim()

export async function solve(options: SolveOptions): Promise<SolveResult> {
  const { config, budget, log = () => {} } = options
  const started = Date.now()
  const rounds: SolveResult["rounds"] = []
  const id = randomUUID()
  const logged: RoundLog[] = []
  const safely = <T>(read: () => T, fallback: T): T => { try { return read() } catch { return fallback } }
  let research: ResearchReport | null = null
  let researchBrief: string | undefined
  let cost = 0
  const modelsUsed = new Set<string>()
  const capUsd = (level: Level) => (options.taskCapPercent ?? config.budget.taskCapPercent[level] ?? 0) / 100 * ALLOWANCE_USD
  const save = (success: boolean, stopped: string, cost: number) => options.recordRun?.({
    id, startedAt: started, endedAt: Date.now(), taskHash: taskHash(options.task), task: options.storeTaskText ? options.task : null,
    harnessVersion: options.harnessVersion ?? "unknown", label: options.label ?? null,
    success, stopped, costUsd: cost, rounds: logged, research, verdict: null, verdictReason: null,
  })
  if (options.checkerGood) {
    if (!options.verify) throw new Error("checker validation needs a --verify command")
    const patches: CheckerPatches = { good: options.checkerGood, bad: options.checkerBad ?? [] }
    const validation = await checkChecker({
      repo: options.repo, verify: options.verify, patches, launcher: options.launcher,
      timeoutMs: config.god.agentTimeoutMinutes * 60_000,
      sandbox: options.sandbox, sandboxReadOnly: options.sandboxReadOnly, verifyReadOnly: options.verifyReadOnly,
      inputs: options.inputs, fixedMounts: options.fixedMounts, gpu: options.gpu, allowBinary: options.allowBinary,
    })
    for (const line of checkerTable(validation)) log(line)
    if (!validation.ok) {
      const reason = `checker validation failed: ${validation.reason}`
      budget.recordTask({
        id, level: 0, agents: 0, startedAt: started, endedAt: Date.now(),
        costUsd: 0, testsPassed: null, accepted: null, models: [],
      })
      save(false, reason, 0)
      return { id, success: false, stopped: reason, rounds: [], research }
    }
  }
  let decision: Decision = options.startLevel !== undefined
    ? { level: options.startLevel, reasons: ["requested"], backend: "heuristic" }
    : await route(options.task, config)
  // `solve` is a request to change code, so it needs at least one model.
  if (decision.level === 0) decision = { ...decision, level: 1 }

  let feedback: string | undefined
  let seed = options.seedPatch
  let stopped = "round limit reached"
  let success = false
  let roundModel = options.model
  let roundPaid = options.paid
  let viaFreeFirst = false
  let freeFallbacks = 0
  /** Rounds that never reached a model; they do not count against maxRounds. */
  let unusedRounds = 0
  let failuresAtLevel = 0
  const freeTried = new Set<string>()

  const useFree = (model: ModelRef) => {
    roundModel = model
    roundPaid = false
    viaFreeFirst = true
    freeTried.add(modelKey(model))
  }
  const usePaid = (level: Level, reasons: string[]) => {
    roundModel = options.model
    roundPaid = options.paid
    viaFreeFirst = false
    failuresAtLevel = 0
    decision = { level, reasons, backend: decision.backend }
  }

  /**
   * The relay hands a running agent's session to the next model when its model becomes unavailable: the next
   * qualified free model, then the paid model within the budget and the task cap. The agent keeps its history and
   * working directory, so switching between free and paid needs no new round.
   */
  const relayRecorded = new Set<string>()
  const relayRound = { agents: 1, started: Date.now() }
  const relay: Relay = async (failed, reason) => {
    const key = failed.replace(/#.*$/, "")
    if (key !== modelKey(options.model) && !relayRecorded.has(key)) {
      const [providerID, ...id] = key.split("/")
      relayRecorded.add(key)
      safely(() => { options.freeFirst?.recordFailure?.({ providerID: providerID as ModelRef["providerID"], id: id.join("/") }, isRateLimit({ message: reason }) ? "rate-limit" : "error") }, undefined)
    }
    freeTried.add(key)
    const free = safely(() => options.freeFirst?.fallbacks() ?? [], []).find((m) => !freeTried.has(modelKey(m)))
    if (free) {
      freeTried.add(modelKey(free))
      log(`  relay: ${failed} unavailable; the session continues on ${modelKey(free)}`)
      return { model: free }
    }
    if (key === modelKey(options.model) || !options.paid) return null
    const verdict = await budget.verdict().catch(() => null)
    if (!verdict?.allowPaid) { log(`  relay: ${failed} unavailable; no free model left and paid use is not allowed (${verdict?.reason ?? "budget check failed"})`); return null }
    // Paid work that follows free work starts at level 1, as a paid round after a free one does. Parallel agents
    // cannot see each other's spending, so each gets an equal share, counted from the round's start.
    const left = (capUsd(1) - cost) / Math.max(1, relayRound.agents)
    if (!(left > 0)) { log(`  relay: ${failed} unavailable; no free model left and the task cap is spent`); return null }
    const effort = options.effort ?? effortFor(1)
    log(`  relay: ${failed} unavailable; no free model left, the session continues on ${modelKey(options.model)} (paid)`)
    return {
      model: options.model, ...(effort && options.efforts.includes(effort) ? { effort } : {}),
      env: { GODMODE_TASK_CAP_USD: String(left), GODMODE_TASK_SINCE: String(relayRound.started) },
    }
  }
  /** Prices each agent from its own ledger, which names the model of every request, so relayed runs are charged right. */
  const agentCost = (a: { tokens: AgentRun["tokens"]; ledger?: AgentRun["ledger"] }, model: ModelRef, paid: boolean) =>
    a.ledger?.length ? a.ledger.reduce((n, e) => n + (budget.costOf(e.model, e.tokens) ?? 0), 0) : paid ? budget.costOf(model, a.tokens) ?? 0 : 0

  const wantsResearch = options.research === true || options.research === "only"
  // The same free choice serves research and, when there is an acceptance check, the first build round.
  const firstFree = wantsResearch || options.verify ? safely(() => options.freeFirst?.pick() ?? null, null) : null
  if (wantsResearch) {
    const researchModel = firstFree ?? options.model
    const researchPaid = !firstFree && options.paid
    let skip: string | null = null
    if (researchPaid) {
      try {
        const verdict = await budget.verdict()
        if (!verdict.allowPaid) skip = `budget: ${verdict.reason}`
      } catch (error) { skip = `budget check failed: ${String(error instanceof Error ? error.message : error).slice(0, 200)}` }
    }
    if (skip) {
      research = { ran: false, model: modelKey(researchModel), costUsd: 0, briefChars: 0, reason: skip, briefPath: null, rateLimited: false, brief: null, runDir: null }
      log(`research: skipped (${skip})`)
    } else {
      try {
        const report = await runResearch({
          repo: options.repo, task: options.task, model: researchModel, paid: researchPaid,
          ...(firstFree ? {} : { effort: "low" }),
          timeoutMs: config.god.agentTimeoutMinutes * 60_000,
          launcher: options.launcher, costOf: (model, tokens) => budget.costOf(model, tokens),
          sandbox: options.sandbox, sandboxReadOnly: options.sandboxReadOnly, inputs: options.inputs,
          fixedMounts: options.fixedMounts, gpu: options.gpu,
          onLedger: (entries) => { for (const e of entries) budget.record?.(e.sessionID, e.model, e.tokens, e.atMs, e.requestId) },
          relay,
        })
        research = report
        cost += report.costUsd
        modelsUsed.add(report.model)
        researchBrief = report.brief ?? undefined
        log(report.brief
          ? `research: ${report.model}, ${report.briefChars} char brief saved to ${report.briefPath}`
          : `research: no usable brief (${report.reason}); continuing without it`)
        // The relay already recorded a limit it handed over; do not count the same failure twice.
        if (!report.brief && firstFree && !relayRecorded.has(modelKey(firstFree)))
          safely(() => { options.freeFirst?.recordFailure?.(firstFree, report.rateLimited ? "rate-limit" : "error") }, undefined)
      } catch (error) {
        const reason = String(error instanceof Error ? error.message : error).slice(0, 300)
        research = { ran: false, model: modelKey(researchModel), costUsd: 0, briefChars: 0, reason, briefPath: null, rateLimited: false, brief: null, runDir: null }
        log(`research: failed (${reason}); continuing without a brief`)
      }
    }
  }
  if (options.research === "only") {
    budget.recordTask({
      id, level: 0, agents: research?.brief ? 1 : 0, startedAt: started, endedAt: Date.now(),
      costUsd: cost, testsPassed: null, accepted: null, models: [...modelsUsed],
    })
    save(false, "research only", cost)
    return { id, success: false, stopped: "research only", rounds: [], research }
  }

  if (options.freeFirst && options.verify && firstFree) {
    useFree(firstFree)
    decision = { ...decision, reasons: [...decision.reasons, `free-first: ${modelKey(firstFree)}`] }
  }

  let handover: string | undefined
  /** A read-only agent summarises the failed round and looks up its problems on arXiv for the next one. */
  const writeHandover = async (result: RoundResult) => {
    const digests = result.agents
      .map((a) => ({ actor: a.actor, digest: readDigest(join(result.runDir, `${a.actor}.jsonl`)), verifyOutput: a.verifyOutput }))
      .filter((d) => d.digest)
    if (!digests.length) return
    const free = safely(() => options.freeFirst?.pick() ?? null, null)
    const model = free ?? options.model
    const paid = !free && options.paid
    if (paid) {
      const verdict = await budget.verdict().catch(() => null)
      if (!verdict?.allowPaid) { log("  handover: skipped (budget)"); return }
    }
    try {
      const report = await runResearch({
        repo: options.repo, task: options.task, prompt: carryPrompt(options.task, digests, handover), model, paid,
        ...(free ? {} : { effort: "low" }), timeoutMs: Math.min(HANDOVER_TIMEOUT_MS, config.god.agentTimeoutMinutes * 60_000),
        launcher: options.launcher, costOf: (m, tokens) => budget.costOf(m, tokens),
        sandbox: options.sandbox, sandboxReadOnly: options.sandboxReadOnly, inputs: options.inputs,
        fixedMounts: options.fixedMounts, gpu: options.gpu,
        onLedger: (entries) => { for (const e of entries) budget.record?.(e.sessionID, e.model, e.tokens, e.atMs, e.requestId) },
        relay,
      })
      cost += report.costUsd
      modelsUsed.add(report.model)
      if (report.brief) { handover = report.brief; log(`  handover: ${report.model}, ${report.briefChars} chars, saved to ${report.briefPath}`) }
      else log(`  handover: none (${report.reason})`)
    } catch (error) { log(`  handover: failed (${String(error instanceof Error ? error.message : error).slice(0, 200)})`) }
  }

  while (rounds.length - unusedRounds < options.maxRounds) {
    if (roundPaid) {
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
    if (roundPaid && cost >= capUsd(decision.level)) {
      stopped = `task cap: spent about $${cost.toFixed(4)} of $${capUsd(decision.level).toFixed(2)} allowed at level ${decision.level}`
      break
    }

    const agents = Math.max(1, agentsFor(decision.level, config.god.maxAgents))
    const wanted = options.effort ?? effortFor(decision.level)
    // Free-first models are not known to support the paid model's effort variants.
    const effort = viaFreeFirst ? undefined : wanted && options.efforts.includes(wanted) ? wanted : undefined
    log(`round ${rounds.length + 1}: level ${decision.level}, ${agents} agent(s), ${modelKey(roundModel)}${effort ? ` #${effort}` : ""}${viaFreeFirst ? " [free-first]" : ""} (${decision.reasons.join("; ")})`)
    modelsUsed.add(modelKey(roundModel))

    const roundStarted = Date.now()
    relayRound.agents = agents
    relayRound.started = roundStarted
    const result = await runRound({
      repo: options.repo, task: options.task, agents, model: roundModel, verify: options.verify,
      ...(options.label ? { label: options.label } : {}),
      allowShell: options.allowShell, timeoutMs: config.god.agentTimeoutMinutes * 60_000,
      ...(effort ? { effort } : {}), ...(feedback ? { feedback } : {}),
      ...(researchBrief ? { researchBrief } : {}),
      ...(handover ? { handover } : {}),
      ...(options.team ? { team: options.team } : {}),
      ...(options.extras ? { extras: options.extras } : {}),
      relay,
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
      ...(roundPaid ? { agentEnv: { GODMODE_TASK_CAP_USD: String((capUsd(decision.level) - cost) / agents), GODMODE_TASK_SINCE: String(roundStarted) } } : {}),
    })
    const freeRound = viaFreeFirst || !roundPaid
    rounds.push({ decision, result })
    logged.push({
      level: decision.level, reasons: decision.reasons, backend: decision.backend, model: modelKey(roundModel), effort: effort ?? null, free: freeRound,
      winner: result.winner?.actor ?? null, startedAt: roundStarted, endedAt: Date.now(),
      agents: result.agents.map((a) => ({
        actor: a.actor, verified: a.verified, files: a.files.length, rejected: a.rejected, touchedTests: a.touchedTests, timedOut: a.timedOut,
        errors: a.errors.slice(0, 3), skills: a.skills, tools: a.tools, steps: a.steps, tokens: a.tokens,
        costUsd: agentCost(a, roundModel, roundPaid),
      })),
    })
    for (const agent of result.agents) {
      cost += agentCost(agent, roundModel, roundPaid)
      log(`  ${agent.actor}: ${agent.files.length} file(s) changed, verify=${agent.verified}${agent.rejected ? `, rejected: ${agent.rejected.slice(0, 300)}` : ""}${agent.timedOut ? ", timed out" : ""}${agent.errors.length ? `, error: ${agent.errors[0]!.slice(0, 200)}` : ""}`)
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
    // A timed-out agent did work, so it counts as a real attempt, never as an error.
    if (result.agents.every((a) => !a.patchBytes && a.errors.length && !a.timedOut)) {
      const rateLimited = result.agents.some((a) => isRateLimit({ message: a.errors.join(" ") }))
      if (viaFreeFirst) {
        if (!relayRecorded.has(modelKey(roundModel)))
          safely(() => { options.freeFirst?.recordFailure?.(roundModel, rateLimited ? "rate-limit" : "error") }, undefined)
        // Free limits and crashes are not evidence about difficulty, and such a round does not use up one of
        // the task's rounds. Every remaining qualified free model is tried before the paid model.
        unusedRounds++
        const alternate = freeFallbacks < MAX_FREE_FALLBACKS
          ? safely(() => options.freeFirst?.fallbacks() ?? [], []).find((m) => !freeTried.has(modelKey(m)))
          : undefined
        if (alternate) {
          freeFallbacks++
          useFree(alternate)
          decision = { ...decision, reasons: [...decision.reasons, `free fallback: ${modelKey(alternate)}`] }
        } else {
          usePaid(1, ["free model unavailable; paid first round"])
        }
        continue
      }
      stopped = rateLimited ? "model rate limit" : "all agents errored"
      break
    }
    const failed = result.agents.find((a) => a.patchBytes && !a.rejected) ?? result.agents[0]!
    // Keep paid-for work: the next round continues from this attempt. A rejected patch is never reused.
    if (failed.patchBytes && !failed.rejected) seed = join(result.runDir, `${failed.actor}.patch`)
    feedback = failed.verifyOutput || `(the verify command "${options.verify}" failed without printing anything)`
    if (options.carry !== false && rounds.length - unusedRounds < options.maxRounds) await writeHandover(result)
    if (viaFreeFirst) {
      // A real free failure starts the paid phase at level 1, from the free attempt's patch.
      usePaid(1, ["free model failed verification; paid retry"])
      continue
    }
    failuresAtLevel++
    if (failuresAtLevel < 2) {
      // One same-level retry with the failure output and the previous patch.
      decision = { ...decision, reasons: ["same-level retry after verification failure"] }
      continue
    }
    if (decision.level >= 4) { stopped = "already at the highest level"; break }
    const stepped = escalate(decision.level, { failedRounds: 1, repeatedFailure: false })
    if (!stepped) { stopped = "already at the highest level"; break }
    decision = stepped
    failuresAtLevel = 0
  }

  budget.recordTask({
    id, level: Math.max(0, ...rounds.map((r) => r.decision.level)) as Level,
    agents: Math.max(0, ...rounds.map((r) => r.result.agents.length)), startedAt: started, endedAt: Date.now(),
    costUsd: cost, testsPassed: options.verify && rounds.length ? success : null, accepted: null,
    models: [...modelsUsed],
  })
  save(success, stopped, cost)
  if (!options.keep) for (const round of rounds) await cleanup(options.repo, round.result)
  return { id, success, stopped, rounds, research }
}
