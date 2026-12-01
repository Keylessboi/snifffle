// Model-choice rules, kept free of OpenCode types so they can be tested without a server.
import type { Config } from "../shared/config.ts"
import { modelKey, type BudgetVerdict, type ModelRef, type ProviderID, type Role } from "../shared/types.ts"

export interface Deps {
  isFree(ref: ModelRef): boolean
  pick(role: Role, providers: ProviderID[]): ModelRef | null
  fallbacks(role: Role, providers: ProviderID[]): ModelRef[]
  /** True while the model, or its whole provider's free allowance, is cooling down. */
  coolingDown(ref: ModelRef): boolean
  verdict(): Promise<BudgetVerdict>
}

/**
 * Helper agents that run on the best free model for their role. This is decided per request because
 * OpenCode applies plugin agent transforms before it loads agent files, and it keeps rotation live.
 */
const HELPERS: ReadonlySet<string> = new Set(["gm-explore", "gm-reviewer", "gm-utility", "explore"])

export const AGENT_ROLES: Record<string, Role> = {
  "gm-explore": "explore", "gm-reviewer": "reviewer", "gm-utility": "utility",
  explore: "explore", title: "utility",
}

export class BudgetStop extends Error {
  override name = "BudgetStop"
}

export function chooseDefault(primary: ModelRef, fallback: ModelRef, connected: Set<string>, deps: Pick<Deps, "isFree" | "pick">): ModelRef | null {
  if (connected.has(primary.providerID)) return primary
  // The configured free fallback is limited-time; rotate once the catalog stops showing it as free.
  if (deps.isFree(fallback)) return fallback
  return deps.pick("worker", ["opencode"])
}

const sameModel = (a: ModelRef, b: ModelRef) => modelKey(a) === modelKey(b)

/**
 * Returns the model to serve this request with. OpenCode only allows a swap within one provider.
 * Throws BudgetStop when paid use must not happen and no free model can take over.
 */
export async function resolveModel(
  current: ModelRef, request: { agent: string; kind: string }, config: Config, deps: Deps,
): Promise<ModelRef> {
  const { providerID } = current
  const role: Role = request.kind === "title" ? "utility" : AGENT_ROLES[request.agent] ?? "worker"

  if (request.kind === "primary" && HELPERS.has(request.agent)) {
    const helper = deps.pick(role, [providerID])
    if (helper) return helper
    // No qualified free model: fall through to the ordinary rules for the session's model.
  }

  if (deps.isFree(current)) {
    if (!deps.coolingDown(current)) return current
    // Moving between free models is ordinary use; if all are cooling, keep the choice and let it fail visibly.
    return deps.fallbacks(role, [providerID]).find((m) => !sameModel(m, current)) ?? current
  }

  if (request.kind === "title") return deps.pick("utility", [providerID]) ?? current

  const subscription = providerID === "opencode-go"
  if (!subscription) return current
  const verdict = await deps.verdict()
  if (verdict.allowPaid) return current
  const free = deps.pick(role, [providerID])
  if (free) return free
  throw new BudgetStop(
    `God Mode stopped paid use: ${verdict.reason}. No free Go model currently passes the "${role}" requirements ` +
    `under the "${config.privacy}" privacy setting. Run \`gm status\` for reset times.`,
  )
}

/**
 * Second line of defence. It runs on the stable `model.request` hook, after model resolution, so the
 * stop still holds if a future OpenCode renames or drops the experimental resolve hook.
 */
export async function guardRequest(model: ModelRef, deps: Pick<Deps, "isFree" | "verdict">): Promise<void> {
  if (model.providerID !== "opencode-go" || deps.isFree(model)) return
  const verdict = await deps.verdict()
  if (!verdict.allowPaid) throw new BudgetStop(`God Mode stopped paid use: ${verdict.reason}. Run \`gm status\` for reset times.`)
}

export interface TaskCap { capUsd: number; since: number; spentSince(atMs: number): number }

/** Stops a running task at its cap. It counts all Go spend since the task began, so it errs toward stopping early. */
export function guardTaskCap(model: ModelRef, cap: TaskCap | null, isFree: (ref: ModelRef) => boolean): void {
  if (!cap || model.providerID !== "opencode-go" || isFree(model)) return
  const spent = cap.spentSince(cap.since)
  if (!(spent < cap.capUsd)) throw new BudgetStop(`God Mode stopped this task at its spending cap ($${spent.toFixed(4)} of $${cap.capUsd.toFixed(2)}).`)
}

export interface RetryInput { status?: number; message: string; attempt: number }

export const isRateLimit = (error: { status?: number; message: string }) =>
  error.status === 429 || /rate.?limit|usage limit|too many requests/i.test(error.message)

/** For free models: retry only when another model can take the request, so a limit is never hammered. */
export function retryDecision(current: ModelRef, error: RetryInput, agent: string, deps: Pick<Deps, "isFree" | "fallbacks">) {
  if (!deps.isFree(current) || !isRateLimit(error)) return null
  const alternative = deps.fallbacks(AGENT_ROLES[agent] ?? "worker", [current.providerID]).some((m) => !sameModel(m, current))
  return alternative && error.attempt <= 3 ? { retry: true as const, delay: 2000 } : { retry: false as const }
}
