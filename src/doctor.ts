// Checks every OpenCode behaviour the harness depends on, against a chosen opencode binary.
// It runs in a throwaway profile on a free model: no stored sign-in is visible to the binary under
// test, no subscription allowance is spent, and a newer version cannot migrate your real data.
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { launch } from "./god/runner.ts"
import { install } from "./install.ts"
import { openRotation } from "./rotation/index.ts"

export interface Check { name: string; ok: boolean; detail: string }

/** Records which hooks fire. `block` makes one hook throw, to prove that throwing stops the request. */
const canary = (log: string) => `
import { appendFileSync } from "node:fs"
const note = (value) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + "\\n")
export default { id: "gm-canary", async setup(ctx) {
  const block = process.env.GM_CANARY_BLOCK
  const stop = (hook) => { if (block === hook) { const e = new Error("gm-canary-block"); e.name = "BudgetStop"; throw e } }
  for (const hook of ["experimental.model.resolve", "model.request"])
    await ctx.session.hook(hook, (e) => { note({ hook, kind: e.kind, provider: e.model.providerID }); stop(hook) })
  await ctx.session.hook("http.response", () => note({ hook: "http.response" }))
  await ctx.session.hook("context", (e) => {
    const results = e.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((p) => p.type === "tool-result")
    note({ hook: "context", tools: Object.keys(e.tools), results: results.map((p) => String(p.result?.value ?? JSON.stringify(p.result))).map((v) => ({ length: v.length, capped: v.includes("chars cut."), pointer: v.includes("Identical to the result") })) })
  })
  await ctx.tool.hook("execute.after", (e) => note({ hook: "execute.after", tool: e.tool }))
  await ctx.tool.transform((editor) => editor.add({
    name: "gm_canary_big", description: "Returns a long fixed text. Call when asked.",
    input: { type: "object", properties: {}, additionalProperties: false }, options: { codemode: false },
    execute: async () => ({ content: "canary line\\n".repeat(3000) }),
  }))
} }
`

type Entry = { hook: string; tools?: string[]; results?: { length: number; capped: boolean; pointer: boolean }[] }

export function judge(open: Entry[], blocked: Record<string, Entry[]>, ledgerRows: number, textEvents: boolean): Check[] {
  const fired = (name: string) => open.some((e) => e.hook === name)
  const results = open.flatMap((e) => e.results ?? [])
  const checks: Check[] = ["experimental.model.resolve", "model.request", "context", "http.response", "execute.after"]
    .map((name) => ({ name: `hook ${name} fires`, ok: fired(name), detail: "" }))
  checks.push(
    { name: "harness plugin loads and registers tools", ok: open.some((e) => e.tools?.includes("gm_status")), detail: "gm_status offered to the model" },
    { name: "long tool output is capped", ok: results.some((r) => r.capped), detail: "" },
    { name: "repeated tool output is deduplicated", ok: results.some((r) => r.pointer), detail: "needs the model to call the canary tool twice" },
    { name: "token events reach the budget ledger", ok: ledgerRows > 0, detail: `${ledgerRows} row(s)` },
    { name: "assistant text reaches JSON output", ok: textEvents, detail: "the research brief is read from text events" },
  )
  for (const [hook, entries] of Object.entries(blocked)) checks.push({
    name: `throwing in ${hook} prevents the request`,
    ok: entries.some((e) => e.hook === hook) && !entries.some((e) => e.hook === "http.response"),
    detail: "budget stop depends on this",
  })
  return checks
}

export async function doctor(binary = "opencode", model?: string): Promise<{ version: string; checks: Check[]; ok: boolean }> {
  const root = mkdtempSync(join(tmpdir(), "gm-doctor-"))
  const dirs = Object.fromEntries(["config", "data", "state", "cache", "gm", "project"].map((name) => [name, join(root, name)])) as Record<string, string>
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    ...process.env, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state, XDG_CACHE_HOME: dirs.cache,
    GODMODE_STATE_DIR: dirs.gm, OPENCODE_DISABLE_AUTOUPDATE: "1",
  }
  for (const name of ["GODMODE_DISABLE", "GODMODE_BOARD", "GODMODE_ACTOR", "OPENCODE_GO_API_KEY"]) delete env[name]
  try {
    let chosen = model
    if (!chosen) {
      const rotation = openRotation({ dbPath: join(root, "rotation.db") })
      await rotation.refresh()
      const pick = rotation.pick("explore", ["opencode"])
      rotation.close()
      if (!pick) throw new Error("No free model qualifies; pass --model provider/id")
      chosen = `${pick.providerID}/${pick.id}`
    }
    const version = (await promisify(execFile)(binary, ["--version"], { env, timeout: 60_000 })).stdout.trim()
    install(join(dirs.config!, "opencode"))
    const log = join(root, "canary.log")
    mkdirSync(join(dirs.project!, ".opencode", "plugins"), { recursive: true })
    writeFileSync(join(dirs.project!, ".opencode", "plugins", "canary.js"), canary(log))
    await promisify(execFile)("git", ["init", "-q"], { cwd: dirs.project! })

    const run = async (block: string): Promise<{ entries: Entry[]; text: boolean }> => {
      writeFileSync(log, "")
      const result = await launch(binary, ["run", "--standalone", "--format", "json", "-m", chosen!,
        "Call the gm_canary_big tool. When it returns, call gm_canary_big a second time. Then reply OK."],
        { cwd: dirs.project!, env: { ...env, GM_CANARY_BLOCK: block }, timeoutMs: 240_000 })
      const entries = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Entry)
      const text = result.stdout.split("\n").some((line) => {
        try {
          const event = JSON.parse(line)
          return event?.type === "text" && typeof event.part?.text === "string" && event.part.text.trim().length > 0
        } catch { return false }
      })
      return { entries, text }
    }
    const openRun = await run("")
    const open = openRun.entries
    let ledgerRows = 0
    try {
      const { DatabaseSync } = await import("node:sqlite")
      const db = new DatabaseSync(join(dirs.gm!, "budget.sqlite"), { readOnly: true })
      ledgerRows = Number((db.prepare("SELECT COUNT(*) AS n FROM ledger").get() as { n: number }).n)
      db.close()
    } catch { /* no ledger means the check fails */ }
    const blocked: Record<string, Entry[]> = {}
    for (const hook of ["experimental.model.resolve", "model.request"]) blocked[hook] = (await run(hook)).entries
    const checks = judge(open, blocked, ledgerRows, openRun.text)
    return { version, checks, ok: checks.every((c) => c.ok) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
