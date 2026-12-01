import { spawn } from "node:child_process"
import type { ModelRef } from "../shared/types.ts"
import { modelKey } from "../shared/types.ts"

export interface ProbeRunRequest { model: ModelRef; prompt: string; dir: string; agent: string; timeoutMs: number }

export interface ProbeRunError {
  /**
   * free-limit: OpenCode's free allowance error. unavailable: this model cannot be run.
   * transport/environment: the problem is on our side, so no model is blamed.
   * violation: a tool outside the sandbox allowlist ran. budget: our own daily cap.
   */
  kind: "rate-limit" | "free-limit" | "unavailable" | "transport" | "environment" | "timeout" | "violation" | "budget" | "error"
  message: string
  retryAfterMs?: number
}

export interface ProbeRunResult {
  text: string
  toolCalls: { tool: string; status: string }[]
  latencyMs: number
  error: ProbeRunError | null
}

export type ProbeRunner = (request: ProbeRunRequest) => Promise<ProbeRunResult>

const SANDBOX_TOOLS = new Set(["read", "edit", "write", "patch", "apply_patch", "glob", "grep", "list"])
const MAX_OUTPUT = 2_000_000

type Json = Record<string, any>

export function classifyError(raw: unknown, now = Date.now(), nextRetryAt?: unknown): ProbeRunError {
  const error = (typeof raw === "object" && raw ? raw : { message: String(raw) }) as Json
  const type = String(error.type ?? "")
  const message = String(error.message ?? type ?? "unknown error").slice(0, 500)
  const body = String(error.response?.body ?? "")
  const status = Number(error.status)
  let kind: ProbeRunError["kind"] = "error"
  if (type === "provider.free-limit" || /FreeUsageLimitError|free usage limit/i.test(`${body} ${message}`)) kind = "free-limit"
  else if (/^provider\.(rate-limit|quota|go-limit|budget-limit|model-budget-limit)$/.test(type) || status === 429
    || /rate.?limit|usage limit|too many requests/i.test(message)) kind = "rate-limit"
  else if (/^provider\.(no-route|auth|unsupported-operation|invalid-request)$/.test(type) || /model unavailable|model not found/i.test(message)) kind = "unavailable"
  else if (/^provider\.(transport|connect|timeout|internal)$/.test(type)) kind = "transport"

  let retryAfterMs = typeof error.retryAfterMs === "number" && error.retryAfterMs > 0 ? error.retryAfterMs : undefined
  if (retryAfterMs === undefined) {
    const stated = /(?:retry|reset)[^0-9]{0,24}(\d+)\s*(second|sec|minute|min|hour|day)/i.exec(`${message} ${body}`)
    if (stated) {
      const unit = stated[2]!.toLowerCase()
      retryAfterMs = Number(stated[1]) * (unit.startsWith("s") ? 1000 : unit.startsWith("m") ? 60_000 : unit === "hour" ? 3_600_000 : 86_400_000)
    }
  }
  if (retryAfterMs === undefined && nextRetryAt !== undefined) {
    const at = typeof nextRetryAt === "number" ? nextRetryAt : Date.parse(String(nextRetryAt))
    if (at > now) retryAfterMs = at - now
  }
  return retryAfterMs === undefined ? { kind, message } : { kind, message, retryAfterMs }
}

/** Folds the JSON lines of `opencode run --format json`. `stop` asks the caller to kill the run. */
export function createEventParser() {
  const texts = new Map<string, string>()
  const toolCalls: ProbeRunResult["toolCalls"] = []
  let error: ProbeRunError | null = null
  let finished = false
  let retries = 0
  return {
    line(line: string): { stop: boolean } {
      let event: Json
      try { event = JSON.parse(line) as Json } catch { return { stop: false } }
      const part: Json = event?.part ?? {}
      if (event?.type === "text") {
        const id = String(part.id ?? texts.size)
        texts.set(id, (texts.get(id) ?? "") + String(part.text ?? ""))
      } else if (event?.type === "tool_use") {
        const call = { tool: String(part.tool), status: String(part.state?.status) }
        toolCalls.push(call)
        if (call.status === "completed" && !SANDBOX_TOOLS.has(call.tool)) {
          error = { kind: "violation", message: `tool "${call.tool}" ran inside the probe sandbox` }
          return { stop: true }
        }
      } else if (event?.type === "step_finish") {
        if (part.reason !== "tool-calls") finished = true
      } else if (event?.type === "error") {
        error = classifyError(event.error)
      } else if (event?.type === "retry") {
        // OpenCode retries by itself. Never let it hammer a limit.
        const seen = classifyError(event.error, Date.now(), event.nextRetryAt)
        if (seen.kind === "rate-limit" || seen.kind === "free-limit" || ++retries > 1) {
          error = seen
          return { stop: true }
        }
      }
      return { stop: false }
    },
    result(exitCode: number | null, stderr: string): Omit<ProbeRunResult, "latencyMs"> {
      let failure = error
      if (!failure && (exitCode !== 0 || !finished)) {
        const detail = stderr.trim().slice(-500) || `opencode exited with ${exitCode} before finishing`
        failure = classifyError({ message: detail })
      }
      return { text: [...texts.values()].join("\n"), toolCalls, error: failure }
    },
  }
}

/** Drops variables that could point the child at other config and so change the sandbox. */
export function probeEnv(dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of Object.keys(env)) if (/^OPENCODE_(CONFIG|PERMISSION|SERVER)/.test(key)) delete env[key]
  // GODMODE_DISABLE keeps the globally installed harness plugin from recursing into probe sessions.
  return { ...env, PWD: dir, GODMODE_DISABLE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" }
}

/** Real runner. Free models only work through OpenCode, so every probe is a normal session. */
export function opencodeRunner(binary = process.env.GODMODE_OPENCODE_BIN ?? "opencode"): ProbeRunner {
  return (request) => new Promise((resolve) => {
    const started = Date.now()
    const parser = createEventParser()
    // --auto is deliberately absent: nothing outside the agent's allow rules may be approved.
    const child = spawn(binary, [
      "run", "--standalone", "--format", "json", "--archived", "--title", "godmode-probe",
      "--agent", request.agent, "--model", modelKey(request.model), request.prompt,
    ], { cwd: request.dir, env: probeEnv(request.dir), stdio: ["ignore", "pipe", "pipe"], detached: true })

    let buffer = "", stderr = "", received = 0
    let forced: ProbeRunError | null = null
    let stopped = false
    // The process group includes the private standalone server.
    const kill = () => {
      stopped = true
      try { if (child.pid) process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") }
    }
    const timer = setTimeout(() => { forced = { kind: "timeout", message: `no result after ${request.timeoutMs} ms` }; kill() }, request.timeoutMs)
    const onExit = () => kill()
    process.once("exit", onExit)

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      received += chunk.length
      if (received > MAX_OUTPUT) { forced = { kind: "error", message: "probe output too large" }; return kill() }
      buffer += chunk
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) if (!stopped && parser.line(line).stop) kill()
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000) })

    let settled = false
    const finish = (exitCode: number | null, spawnError?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.removeListener("exit", onExit)
      if (buffer && !stopped) parser.line(buffer)
      const result = parser.result(exitCode, stderr)
      const error = spawnError ? { kind: "environment" as const, message: spawnError.message } : forced ?? result.error
      resolve({ ...result, error, latencyMs: Date.now() - started })
    }
    child.on("error", (error) => finish(null, error))
    child.on("close", (exitCode) => finish(exitCode))
  })
}
