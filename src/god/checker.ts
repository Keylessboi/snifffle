// Acceptance checks decide when a paid round succeeded, so a broken check turns every escalation
// into wasted money. Prove that the check accepts a known-good patch and rejects known-bad ones
// before a solve starts. These rounds call no model: they only run the user's verify command.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { stateDir } from "../shared/paths.ts"
import { cleanup, runRound, type Launcher } from "./runner.ts"
import type { Mount } from "./sandbox.ts"

export interface CheckerPatches { good: string; bad: string[] }

export interface CheckerOptions {
  repo: string
  verify: string
  patches: CheckerPatches
  launcher?: Launcher
  timeoutMs: number
  sandbox?: boolean
  sandboxReadOnly?: string[]
  verifyReadOnly?: string[]
  inputs?: string[]
  fixedMounts?: Mount[]
  gpu?: boolean
  allowBinary?: boolean
}

export interface CheckerRow {
  label: string
  patch: string | null
  expected: "pass" | "fail"
  verified: boolean
  output: string
}

export interface CheckerResult { ok: boolean; rows: CheckerRow[]; reason: string }

export function checkerTable(result: CheckerResult): string[] {
  const pad = (value: string, width: number) => value.padEnd(width)
  const lines = [`${pad("case", 22)} ${pad("want", 6)} ${pad("got", 6)} result`]
  for (const row of result.rows) {
    const got = row.verified ? "pass" : "fail"
    lines.push(`${pad(row.label, 22)} ${pad(row.expected, 6)} ${pad(got, 6)} ${got === row.expected ? "ok" : "FAIL"}`)
  }
  lines.push(`${result.ok ? "checker ok" : "checker FAILED"}: ${result.reason}`)
  return lines
}

/** Runs the check on no change, on the good patch and on every bad patch. No model is involved. */
export async function checkChecker(options: CheckerOptions): Promise<CheckerResult> {
  const cases: CheckerRow[] = [
    { label: "unmodified", patch: null, expected: "fail", verified: false, output: "" },
    { label: "good patch", patch: options.patches.good, expected: "pass", verified: false, output: "" },
    ...options.patches.bad.map((patch, index) => ({
      label: `bad patch ${index + 1}`, patch, expected: "fail" as const, verified: false, output: "",
    })),
  ]
  const rows: CheckerRow[] = []
  // Patch files are often kept in the project folder. Copy them out so every case sees the same
  // bytes and the harness never treats them as part of the checked tree.
  const scratch = mkdtempSync(join(stateDir(), "checker-"))
  try {
    for (const [index, item] of cases.entries()) {
      let verified = false
      let output = ""
      try {
        const copy = item.patch ? join(scratch, `case-${index}.patch`) : null
        if (item.patch && copy) writeFileSync(copy, readFileSync(item.patch))
        const round = await runRound({
          repo: options.repo, task: "", agents: 1, model: { providerID: "opencode", id: "checker" },
          verify: options.verify, verifyOnly: true, allowShell: false, timeoutMs: options.timeoutMs,
          launcher: options.launcher, sandbox: options.sandbox, sandboxReadOnly: options.sandboxReadOnly,
          verifyReadOnly: options.verifyReadOnly, inputs: options.inputs, fixedMounts: options.fixedMounts,
          gpu: options.gpu, allowBinary: options.allowBinary,
          ...(copy ? { seedPatch: copy } : {}),
        })
        const checked = round.agents[0]!
        verified = checked.verified === true
        output = checked.verifyOutput
        await cleanup(options.repo, round)
      } catch (error) {
        output = String(error instanceof Error ? error.message : error)
      }
      rows.push({ ...item, verified, output })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  const wrong = rows.filter((row) => (row.verified ? "pass" : "fail") !== row.expected)
  return {
    ok: wrong.length === 0,
    rows,
    reason: wrong.length
      ? wrong.map((row) => `${row.label} (${row.patch ?? "no changes"}) should ${row.expected} but did ${row.verified ? "pass" : "fail"}${row.output ? `: ${row.output.split("\n").slice(-1)[0]!.slice(0, 200)}` : ""}`).join("; ")
      : "the check passes the good patch and fails on no change and every bad patch",
  }
}
