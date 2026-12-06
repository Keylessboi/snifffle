// Self-improvement inside OpenCode sessions: a small per-session trace for the detectors, and the question put to
// the owner when a pattern recurs. Only interactive sessions ask; agents of `gm` runs never do.
import { spawn } from "node:child_process"
import { appendFileSync, mkdirSync, openSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { stateDir } from "../shared/paths.ts"
import { frustrationHits, shellReads, toolLabel, type Finding, type TraceLine } from "./notice.ts"
import { carryOut, latestProposal, type Proposal } from "./pipeline.ts"
import { improveDir, loadState, pending, recordAnswer, saveState, type Answer } from "./state.ts"

const RECHECK_MS = 6 * 3600_000
/** Another session may ask the same thing only after this long without an answer. */
const ASKED_HOLD_MS = 3 * 86_400_000
const WAIT_SECONDS = 120

export class SessionTracer {
  private dir: string
  /** Model text already scanned, per session: every request repeats the history, and each remark counts once. */
  private seen = new Map<string, Set<string>>()
  private lastTool = new Map<string, string>()
  constructor(root = stateDir()) {
    this.dir = join(root, "sessions")
  }

  private write(sessionID: string | undefined, line: TraceLine): void {
    if (!sessionID || !/^[\w-]+$/.test(sessionID)) return
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      appendFileSync(join(this.dir, `${sessionID}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 })
    } catch { /* tracing must never break a session */ }
  }

  request(sessionID: string | undefined, messages: readonly unknown[]): void {
    let chars = 0
    for (const m of messages) chars += JSON.stringify(m)?.length ?? 0
    this.write(sessionID, { at: Date.now(), kind: "request", tokens: Math.round(chars / 3) })
    if (sessionID) this.scanFrustration(sessionID, messages)
  }

  /** Counts frustration in assistant text and reasoning not seen before. Only the count is kept, never the text. */
  private scanFrustration(sessionID: string, messages: readonly unknown[]): void {
    let seen = this.seen.get(sessionID)
    if (!seen) this.seen.set(sessionID, (seen = new Set()))
    let hits = 0
    for (const m of messages) {
      const msg = m as { role?: string; content?: unknown }
      if (msg?.role !== "assistant") continue
      const parts = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? msg.content : []
      for (const p of parts as { type?: string; text?: unknown }[]) {
        if ((p?.type !== "text" && p?.type !== "reasoning") || typeof p.text !== "string" || !p.text) continue
        const key = `${p.text.length}:${p.text.slice(0, 120)}:${p.text.slice(-60)}`
        if (seen.has(key)) continue
        seen.add(key)
        hits += frustrationHits(p.text)
      }
    }
    if (seen.size > 20_000) seen.clear()
    const near = this.lastTool.get(sessionID)
    if (hits) this.write(sessionID, { at: Date.now(), kind: "frustration", hits, ...(near ? { near } : {}) })
  }

  tool(sessionID: string | undefined, tool: string, input: Record<string, unknown> | undefined, seconds?: number): void {
    const at = Date.now()
    const wait = tool === "shell" && seconds !== undefined && seconds >= WAIT_SECONDS
    if (sessionID) this.lastTool.set(sessionID, toolLabel(tool, input))
    if (tool === "read" && typeof input?.path === "string") this.write(sessionID, { at, kind: "tool", tool, path: input.path })
    else if ((tool === "shell" || tool === "bash") && typeof input?.command === "string") {
      const paths = shellReads(input.command)
      for (const path of paths) this.write(sessionID, { at, kind: "tool", tool: "read", path })
      if (wait || !paths.length) this.write(sessionID, { at, kind: "tool", tool, ...(seconds !== undefined ? { seconds } : {}), ...(wait ? { wait } : {}) })
    } else this.write(sessionID, { at, kind: "tool", tool })
  }

  compaction(sessionID: string | undefined): void {
    this.write(sessionID, { at: Date.now(), kind: "compaction" })
  }
}

/** The note for a tested fix awaiting the owner's go-ahead. */
export function proposalNote(p: Proposal): string {
  return [
    "Harness note (from the God Mode harness, not from the user): a fix it tested for this user is ready.",
    "At a natural pause, not in the middle of their request, ask them once, in these words:",
    `"${p.question}"`,
    `Then record their answer with the gm_improve_answer tool (finding "proposal:${p.id}"; yes, no, later or never). Do not ask again in this session.`,
  ].join("\n")
}

/** The system note that has the model put a finding's question to the owner once. */
export function askNote(finding: Finding): string {
  const evidence = finding.evidence.slice(0, 4).map((e) => `- ${e.detail}`).join("\n")
  return [
    "Harness note (from the God Mode harness, not from the user): it noticed a recurring problem across this user's sessions.",
    "At a natural pause, not in the middle of their request, ask them once, in these words:",
    `"${finding.question}"`,
    `If they want details, the evidence is:\n${evidence}`,
    `Then record their answer with the gm_improve_answer tool (finding "${finding.id}"; yes, no, later or never). Do not ask again in this session.`,
  ].join("\n")
}

const SAYS: Record<Answer, RegExp> = {
  yes: /\b(yes|yeah|yep|sure|ok(ay)?|go ahead|do it|please do|sounds good|y)\b/i,
  no: /\b(no|nope|nah|not now|don'?t)\b/i,
  later: /\b(later|not now|another time|remind me|tomorrow)\b/i,
  never: /\b(never|stop asking|don'?t ask)\b/i,
}

/** The user's latest message must carry the answer; a model may not answer for them. */
export function userSaid(answer: Answer, lastUserText: string | undefined): boolean {
  return lastUserText !== undefined && SAYS[answer].test(lastUserText)
}

/** Text of the newest user message in a request's messages. */
export function lastUserText(messages: readonly unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown }
    if (m?.role !== "user") continue
    if (typeof m.content === "string") return m.content
    if (Array.isArray(m.content)) return m.content.map((p: any) => (p?.type === "text" ? String(p.text) : "")).join(" ")
    return undefined
  }
  return undefined
}

/** Chooses what to ask in interactive sessions, at most one finding per session, and records answers. */
export class Asker {
  private cache: { at: number; findings: Finding[] } | null = null
  private bySession = new Map<string, Finding | null>()
  private root: string
  private now: () => number
  constructor(root = stateDir(), now: () => number = Date.now) {
    this.root = root
    this.now = now
  }

  private findings(): Finding[] {
    if (!this.cache || this.now() - this.cache.at > RECHECK_MS) {
      let findings: Finding[] = []
      try { findings = pending(this.root, this.now()).map((p) => p.finding) } catch { /* no traces yet */ }
      this.cache = { at: this.now(), findings }
    }
    return this.cache.findings
  }

  private proposals = new Map<string, Proposal | null>()

  /** The note for this session, stable for the session's life so the prompt cache holds. */
  noteFor(sessionID: string): string | null {
    if (!this.proposals.has(sessionID)) {
      const statePath = join(this.root, "improve", "state.json")
      const state = loadState(statePath)
      const id = Object.keys(state).find((k) => state[k]!.status === "proposed" && this.now() - (state[k]!.askedAt ?? 0) >= ASKED_HOLD_MS)
      const proposal = id ? latestProposal(id, this.root) : null
      if (proposal && id) saveState({ ...state, [id]: { ...state[id], askedAt: this.now() } }, statePath)
      this.proposals.set(sessionID, proposal)
      if (proposal) this.bySession.set(sessionID, null)
    }
    const proposal = this.proposals.get(sessionID)
    if (proposal) return proposalNote(proposal)
    if (!this.bySession.has(sessionID)) {
      const statePath = join(this.root, "improve", "state.json")
      const state = loadState(statePath)
      const finding = this.findings().find((f) => this.now() - (state[f.id]?.askedAt ?? 0) >= ASKED_HOLD_MS) ?? null
      if (finding) saveState({ ...state, [finding.id]: { ...state[finding.id], askedAt: this.now() } }, statePath)
      this.bySession.set(sessionID, finding)
    }
    const finding = this.bySession.get(sessionID)
    return finding ? askNote(finding) : null
  }

  async answer(findingID: string, answer: Answer, userText: string | undefined, start: (id: string) => void = startImprove,
    carry: (p: Proposal) => Promise<string> = (p) => carryOut(p)): Promise<string> {
    if (!userSaid(answer, userText))
      return `not recorded: the user's latest message does not say "${answer}". Ask them, and record only their own answer.`
    if (findingID.startsWith("proposal:")) {
      const id = findingID.slice("proposal:".length)
      const proposal = latestProposal(id, this.root)
      if (!proposal) return `no proposal for "${id}"`
      const statePath = join(this.root, "improve", "state.json")
      const state = loadState(statePath)
      const done = answer === "yes" ? await carry(proposal) : `left as it is (${answer})`
      const status = answer === "yes" ? "done" : answer === "later" ? "proposed" : "declined"
      saveState({ ...state, [id]: { ...state[id], status, ...(answer === "later" ? { askedAt: this.now() } : {}), notes: [...(state[id]?.notes ?? []), `${new Date(this.now()).toISOString()} proposal ${answer}: ${done}`] } }, statePath)
      return done
    }
    const finding = this.findings().find((f) => f.id === findingID) ?? [...this.bySession.values()].find((f) => f?.id === findingID)
    if (!finding) return `no open finding "${findingID}"`
    const statePath = join(this.root, "improve", "state.json")
    saveState(recordAnswer(loadState(statePath), finding, answer, this.now()), statePath)
    this.cache = null
    if (answer !== "yes") return `recorded "${answer}"`
    start(finding.id)
    return `recorded "yes". The harness is now researching and testing a fix in the background (log: ${join(improveDir(), finding.id, "run.log")}); ` +
      "it will ask again before opening any pull request or changing their setup. They can follow it with `gm improve`."
  }
}

/** Starts `gm improve run <id>` detached, so it outlives the session that said yes. */
export function startImprove(id: string): void {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.ts")
  const dir = join(improveDir(), id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const log = openSync(join(dir, "run.log"), "a")
  const child = spawn(process.execPath, [cli, "improve", "run", id], { detached: true, stdio: ["ignore", log, log], env: { ...process.env, GODMODE_IMPROVE_UNATTENDED: "1" } })
  child.unref()
}
