// OpenCode V2 plugin. Types are structural so the project keeps zero runtime dependencies;
// the shapes follow @opencode/plugin 2.4.3.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { openBoard, type Board } from "../board/index.ts"
import { openBudget } from "../budget/index.ts"
import { capToolOutput, dedupeToolResults } from "../context/index.ts"
import { applyCollapses, collapse, COLLAPSE_TOOL_DESCRIPTION, DEFAULT_COLLAPSE, newCollapseState, recall, RECALL_TOOL_DESCRIPTION, usageNote, type CollapseSettings, type CollapseState } from "../context/collapse.ts"
import { openRotation } from "../rotation/index.ts"
import { loadConfig } from "../shared/config.ts"
import { stateDir } from "../shared/paths.ts"
import { modelKey, type ModelRef, type ProviderID } from "../shared/types.ts"
import { chooseDefault, guardRequest, guardTaskCap, resolveModel, retryDecision, type Deps } from "./policy.ts"
import { boardTools } from "./board-tools.ts"
import { Asker, lastUserText, SessionTracer } from "../improve/session.ts"
import { clampShellTimeout, clockFromEnv, clockNote, idleNote } from "./clock.ts"

/**
 * Model-driven compaction is off unless config.context.modelCompaction is set, or an experiment arm puts
 * godmode-context.json ({"modelCompaction": {...}}) in the agent profile's OpenCode config folder.
 */
function collapseSettings(fromConfig: Partial<CollapseSettings> | undefined): CollapseSettings | null {
  let chosen = fromConfig
  const file = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "opencode", "godmode-context.json") : ""
  if (!chosen && file && existsSync(file)) chosen = (JSON.parse(readFileSync(file, "utf8")) as { modelCompaction?: Partial<CollapseSettings> }).modelCompaction
  if (!chosen) return null
  const settings = { ...DEFAULT_COLLAPSE, ...chosen }
  if (!(settings.budgetTokens >= 4096)) throw new Error("modelCompaction.budgetTokens must be at least 4096")
  return settings
}

/** One shell call may block the agent this long; longer commands continue in the background (PERF-1: 10–13 min blocks). */
const MAX_SHELL_MS = 5 * 60_000

/** Output of these is code the agent asked for by range, or instructions; cutting it would hide what matters. */
const NEVER_CAP = new Set(["read", "skill", "context_recall"])
const DIGEST_CHARS = 3000
const asRef = (m: { providerID: string; id: string }): ModelRef => ({ providerID: m.providerID as ProviderID, id: m.id })

/** A diagnostic that never takes a session down with it. */
const warn = (where: string, error: unknown) =>
  console.error(`[godmode] ${where}: ${error instanceof Error ? error.message : String(error)}`)

async function setup(ctx: any) {
  // Probe sessions test bare model behaviour and must not recurse into the harness.
  if (process.env.GODMODE_DISABLE === "1") return

  const config = loadConfig()
  const rotation = openRotation({ config })
  // OpenCode stores a console sign-in under "opencode" and a pasted Go key under "opencode-go".
  // The token stays in memory and is only ever sent to the Go usage endpoint.
  const goToken = async (): Promise<string | null> => {
    for (const id of ["opencode-go", "opencode"]) {
      const connection = await ctx.integration.connection.active(id)
      if (!connection) continue
      const value = await ctx.integration.connection.resolve(connection)
      const token = value?.type === "key" ? value.key : value?.type === "oauth" ? value.access : null
      if (token) return token
    }
    return null
  }
  const budget = openBudget({ config, keySource: goToken })
  const spillRoot = join(stateDir(), "spill")
  const connected = new Set<string>()
  const actor = process.env.GODMODE_ACTOR
  const board: Board | null = process.env.GODMODE_BOARD && actor ? openBoard(process.env.GODMODE_BOARD) : null
  const digestSeq = new Map<string, number>()
  const compaction = collapseSettings(config.context.modelCompaction)
  const collapseStates = new Map<string, CollapseState>()
  let lastContextSession = ""
  // Self-improvement: every session leaves a small trace; only interactive sessions (not agents of gm runs) ask.
  const tracer = new SessionTracer()
  const interactive = !process.env.GODMODE_DEADLINE_MS && !process.env.GODMODE_ACTOR && process.env.GODMODE_IMPROVE_UNATTENDED !== "1"
  const asker = interactive ? new Asker() : null
  const userTexts = new Map<string, string | undefined>()
  const collapseState = (sessionID: string | undefined) => {
    const id = sessionID ?? lastContextSession
    let state = collapseStates.get(id)
    if (!state) { state = newCollapseState(); collapseStates.set(id, state) }
    return state
  }

  // A first run has no catalog, so wait briefly; later runs use the cache and refresh behind the scenes.
  const refreshed = rotation.refresh().catch((error) => warn("catalog refresh", error))
  if (!rotation.status().catalog.some((c) => c.usable))
    await Promise.race([refreshed, new Promise((done) => setTimeout(done, 5000).unref())])

  const deps: Deps = {
    isFree: (ref) => rotation.isFree(ref),
    pick: (role, providers) => rotation.pick(role, providers),
    fallbacks: (role, providers) => rotation.fallbacks(role, providers),
    coolingDown: (ref) => rotation.coolingDown(ref),
    verdict: () => budget.verdict(),
  }

  await ctx.model.transform((editor: any) => {
    connected.clear()
    for (const id of ["opencode", "opencode-go"]) if (editor.list(id).length) connected.add(id)
    const choice = chooseDefault(config.primary, config.primaryFallback, connected, deps)
    if (choice && editor.get(choice.providerID, choice.id)) editor.default.set(choice.providerID, choice.id)
  })

  // Keeps the shared usage cache fresh, which is how the `gm` command line sees live usage.
  const pollUsage = () => { void budget.usage().catch((error) => warn("usage", error)) }
  pollUsage()
  const usageTimer = setInterval(pollUsage, 5 * 60_000)
  usageTimer.unref()

  // Rotation: pick up new, withdrawn and newly limited free models while a long session runs.
  const timer = setInterval(async () => {
    try { await rotation.refresh() } catch (error) { warn("rotation", error) }
  }, 15 * 60_000)
  timer.unref()

  await ctx.session.hook("experimental.model.resolve", async (event: any) => {
    // BudgetStop must propagate: it is what prevents the paid request.
    const choice = await resolveModel(asRef(event.model), { agent: event.agent, kind: event.kind }, config, deps)
    if (modelKey(choice) !== modelKey(asRef(event.model))) event.model = { providerID: choice.providerID, id: choice.id }
  })

  const taskCap = process.env.GODMODE_TASK_CAP_USD
    ? { capUsd: Number(process.env.GODMODE_TASK_CAP_USD), since: Number(process.env.GODMODE_TASK_SINCE), spentSince: (at: number) => budget.spentSince(at) }
    : null

  await ctx.session.hook("model.request", async (event: any) => {
    await guardRequest(asRef(event.model), deps)
    guardTaskCap(asRef(event.model), taskCap, deps.isFree)
  })

  await ctx.session.hook("http.response", (event: any) => {
    try {
      const ref = asRef(event.model)
      if (!rotation.isFree(ref)) return
      if (event.response.status === 429) {
        const seconds = Number(event.response.headers.get("retry-after"))
        rotation.recordOutcome(ref, { ok: false, kind: "rate-limit", ...(seconds > 0 ? { retryAfterMs: seconds * 1000 } : {}) })
      } else rotation.recordOutcome(ref, event.response.ok ? { ok: true } : { ok: false, kind: "error" })
    } catch (error) { warn("outcome", error) }
  })

  await ctx.session.hook("retry", (event: any) => {
    const decision = retryDecision(asRef(event.model),
      { status: event.error.status, message: event.error.message, attempt: event.attempt }, event.agent, deps)
    if (decision) event.decision = decision
  })

  // Runs on every request: the rewrite is deterministic, so the cached prefix stays byte-identical.
  await ctx.session.hook("context", (event: any) => {
    lastContextSession = event.sessionID ?? lastContextSession
    try {
      const original = event.messages
      const { messages } = dedupeToolResults(original, { minChars: config.context.dedupeMinChars })
      event.messages = messages.map((message: any, i: number) => message === original[i]
        ? message
        // Keep the prototype in case OpenCode's messages are class instances.
        : Object.assign(Object.create(Object.getPrototypeOf(original[i])), message))
    } catch (error) { warn("dedupe", error) }
    try {
      if (asker && event.sessionID) userTexts.set(event.sessionID, lastUserText(event.messages))
      if (asker && event.sessionID && Array.isArray(event.system)) {
        const note = asker.noteFor(event.sessionID)
        // The same text on every request of the session, so the cached prefix holds.
        if (note) event.system.push(note)
      }
    } catch (error) { warn("improve", error) }
    if (compaction) {
      // Runs after dedupe so tags and collapses are computed over the same messages every request.
      try {
        const state = collapseState(event.sessionID)
        const automatic = state.collapses.filter((c) => c.automatic).length
        const fixedChars = (JSON.stringify(event.system ?? [])?.length ?? 0) + (JSON.stringify(event.tools ?? {})?.length ?? 0)
        event.messages = applyCollapses(event.messages, state, compaction, fixedChars)
        const added = state.collapses.filter((c) => c.automatic).length - automatic
        if (added > 0) {
          warn("collapse", new Error(`budget reached at ${state.lastTokens} tokens; dropped ${added} oldest stretch(es)`))
          tracer.compaction(event.sessionID)
        }
      } catch (error) { warn("collapse", error) }
    }
    tracer.request(event.sessionID, event.messages)
  })

  const clock = clockFromEnv(process.env)
  const clockSeen = new Map<string, number>()

  const shellStarted = new Map<string, { command: string; at: number }>()
  const idleMs = new Map<string, number>()
  await ctx.tool.hook("execute.before", (event: any) => {
    try {
      if (event.tool === "shell") {
        event.input = clampShellTimeout(event.input, MAX_SHELL_MS, clock, Date.now())
        shellStarted.set(event.callID ?? event.sessionID, { command: String(event.input?.command ?? ""), at: Date.now() })
      }
    } catch (error) { warn("shell timeout", error) }
  })

  await ctx.session.hook("compaction", (event: any) => { tracer.compaction(event?.sessionID) })

  await ctx.tool.hook("execute.after", (event: any) => {
    try {
      const started = shellStarted.get(event.callID ?? event.sessionID)
      tracer.tool(event.sessionID, event.tool, event.input ?? (started ? { command: started.command } : undefined),
        started ? (Date.now() - started.at) / 1000 : undefined)
    } catch (error) { warn("trace", error) }
    if (event.status !== "completed") return
    try {
      let content = typeof event.result.content === "string" ? [{ type: "text", text: event.result.content }] : [...(event.result.content ?? [])]
      let changed = false
      if (clock) {
        // Appended to a new tool result, so no earlier bytes change and the prompt cache holds.
        const note = clockNote(clock, Date.now(), clockSeen.get(event.sessionID) ?? 0)
        if (note) { clockSeen.set(event.sessionID, note.bucket); content.push({ type: "text", text: note.text }); changed = true }
      }
      const started = event.tool === "shell" ? shellStarted.get(event.callID ?? event.sessionID) : undefined
      if (started) {
        shellStarted.delete(event.callID ?? event.sessionID)
        const elapsed = Date.now() - started.at
        const idle = (idleMs.get(event.sessionID) ?? 0) + elapsed
        const note = idleNote(started.command, elapsed, idle)
        if (note) { idleMs.set(event.sessionID, idle); content.push({ type: "text", text: note }); changed = true }
      }
      if (!NEVER_CAP.has(event.tool) && !event.tool.startsWith("board_")) {
        content = content.map((part: any) => {
          if (part.type !== "text") return part
          const capped = capToolOutput(part.text, { maxChars: config.context.maxToolOutputChars, spillDir: join(spillRoot, event.sessionID) })
          changed ||= capped.truncated
          return capped.truncated ? { ...part, text: capped.text } : part
        })
      }
      if (compaction) {
        // Written once into a new tool result, so the cached prefix keeps the same bytes.
        const note = usageNote(collapseState(event.sessionID), compaction)
        if (note) { content.push({ type: "text", text: note }); changed = true }
      }
      if (board) {
        // Peer findings ride on a new tool result, appended to history, so no earlier bytes change.
        const digest = board.digest(digestSeq.get(event.sessionID) ?? 0, DIGEST_CHARS, actor)
        digestSeq.set(event.sessionID, digest.lastSeq)
        if (digest.text) { content.push({ type: "text", text: digest.text }); changed = true }
      }
      if (changed) event.result = { ...event.result, content }
    } catch (error) { warn("tool output", error) }
  })

  await ctx.tool.transform((editor: any) => {
    editor.add({
      name: "gm_status",
      description: "Report God Mode budget headroom and current free-model assignments.",
      input: { type: "object", properties: {}, additionalProperties: false },
      options: { codemode: false },
      execute: async () => {
        const verdict = await budget.verdict()
        const { assignments, cooldowns, unreviewed } = rotation.status()
        return { content: JSON.stringify({ budget: verdict, assignments, cooldowns, unreviewed }, null, 2) }
      },
    })
    if (board) for (const tool of boardTools(board, actor!)) editor.add(tool)
    if (asker) editor.add({
      name: "gm_improve_answer",
      description: "Record the user's answer to a question the God Mode harness asked them about improving itself. Only for that question, with the user's own answer.",
      input: { type: "object", properties: { finding: { type: "string" }, answer: { type: "string", enum: ["yes", "no", "later", "never"] } }, required: ["finding", "answer"], additionalProperties: false },
      options: { codemode: false },
      execute: async (input: any, ctx: any) => ({ content: await asker.answer(String(input.finding), input.answer, userTexts.get(ctx?.sessionID ?? lastContextSession)) }),
    })
    if (compaction) {
      editor.add({
        name: "context_collapse",
        description: COLLAPSE_TOOL_DESCRIPTION,
        input: { type: "object", properties: { from: { type: "integer" }, to: { type: "integer" }, summary: { type: "string" } }, required: ["from", "to", "summary"], additionalProperties: false },
        options: { codemode: false },
        execute: async (input: any, ctx: any) => ({ content: collapse(collapseState(ctx?.sessionID), Number(input.from), Number(input.to), String(input.summary ?? "")).message }),
      })
      editor.add({
        name: "context_recall",
        description: RECALL_TOOL_DESCRIPTION,
        input: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"], additionalProperties: false },
        options: { codemode: false },
        execute: async (input: any, ctx: any) => ({ content: recall(collapseState(ctx?.sessionID), String(input.tag ?? ""), compaction) }),
      })
    }
  })

  // Token ledger. step.started names the model; step.ended carries the counts.
  const stop = new AbortController()
  const stepModels = new Map<string, ModelRef>()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: stop.signal }) as AsyncIterable<any>) {
        if (event.type === "session.step.started") stepModels.set(event.data.assistantMessageID, asRef(event.data.model))
        else if (event.type === "session.step.ended") {
          const model = stepModels.get(event.data.assistantMessageID)
          if (!model) continue
          stepModels.delete(event.data.assistantMessageID)
          const t = event.data.tokens
          budget.record(event.data.sessionID, model,
            { input: t.input, output: t.output, reasoning: t.reasoning, cacheRead: t.cache.read, cacheWrite: t.cache.write },
            Date.now(), event.data.assistantMessageID)
        }
      }
    } catch (error) { if (!stop.signal.aborted) warn("event stream", error) }
  })()

  return () => {
    stop.abort()
    clearInterval(timer)
    clearInterval(usageTimer)
    board?.close()
    budget.close()
    rotation.close()
  }
}

export default { id: "godmode", setup }
