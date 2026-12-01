// Go key lookup and the usage endpoint. The key is held in memory only: it is never logged,
// stored, or copied into an error or reason string.

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { GoUsage, UsageWindow } from "../shared/types.ts"

export const USAGE_URL = "https://opencode.ai/inference/go/v1/usage"
export const USER_AGENT = "deepseek-god-mode/0.1"

export const defaultKeyPath = (): string => join(homedir(), ".config", "deepseek-god-mode", "go.key")

export type KeyLookup = { key: string } | { key: null; problem: string }

// Printable ASCII without spaces. Anything else would make the header layer throw, echoing the value.
const KEY_SHAPE = /^[\x21-\x7e]{1,500}$/

export function readGoKey(env: Record<string, string | undefined>, keyPath: string): KeyLookup {
  const fromEnv = env.OPENCODE_GO_API_KEY?.trim()
  if (fromEnv) {
    return KEY_SHAPE.test(fromEnv) ? { key: fromEnv } : { key: null, problem: "OPENCODE_GO_API_KEY is malformed" }
  }
  let fd: number
  try {
    // NONBLOCK keeps a FIFO at this path from hanging the process.
    fd = openSync(keyPath, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { key: null, problem: code === "ENOENT" ? "no Go key configured" : `cannot open ${keyPath} (${code})` }
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { key: null, problem: `${keyPath} is not a regular file` }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      return { key: null, problem: `refusing ${keyPath}: it is accessible to group or others (run chmod 600)` }
    }
    const key = readFileSync(fd, "utf8").trim()
    return KEY_SHAPE.test(key) ? { key } : { key: null, problem: `${keyPath} is empty or malformed` }
  } catch {
    return { key: null, problem: `cannot read ${keyPath}` }
  } finally {
    closeSync(fd)
  }
}

function parseWindow(v: unknown): UsageWindow | null {
  if (typeof v !== "object" || v === null) return null
  const w = v as Record<string, unknown>
  if (w.status !== "ok" && w.status !== "rate-limited") return null
  if (typeof w.percent !== "number" || !Number.isFinite(w.percent) || w.percent < 0) return null
  if (typeof w.resetsAt !== "string" || Number.isNaN(Date.parse(w.resetsAt))) return null
  return { status: w.status, percent: w.percent, resetsAt: w.resetsAt }
}

export function parseUsage(body: unknown): GoUsage | null {
  const usage = (body as { usage?: Record<string, unknown> } | null)?.usage
  const rolling = parseWindow(usage?.rolling)
  const weekly = parseWindow(usage?.weekly)
  const monthly = parseWindow(usage?.monthly)
  return rolling && weekly && monthly ? { rolling, weekly, monthly } : null
}

export type FetchOutcome =
  | { ok: true; usage: GoUsage }
  | { ok: false; noSubscription: boolean; problem: string }

export async function fetchUsage(key: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<FetchOutcome> {
  const fail = (problem: string, noSubscription = false): FetchOutcome => ({ ok: false, noSubscription, problem })
  try {
    const response = await fetchImpl(USAGE_URL, {
      headers: { Authorization: `Bearer ${key}`, "User-Agent": USER_AGENT, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status === 401) return fail("usage endpoint rejected the key (401)")
    if (response.status === 403) return fail("usage endpoint reports no Go subscription for this key (403)", true)
    if (!response.ok) return fail(`usage endpoint returned HTTP ${response.status}`)
    const usage = parseUsage(await response.json())
    return usage ? { ok: true, usage } : fail("usage endpoint returned an unrecognised body")
  } catch {
    // The underlying message is dropped on purpose: transport errors can quote request headers.
    return fail("usage endpoint unreachable or timed out")
  }
}
