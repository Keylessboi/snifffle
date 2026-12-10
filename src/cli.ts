#!/usr/bin/env node
import { execFile, spawn } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs, promisify } from "node:util"
import { openBudget } from "./budget/index.ts"
import { doctor } from "./doctor.ts"
import { update } from "./update.ts"
import { parseMount, sandboxAvailable } from "./god/sandbox.ts"
import { solve, type FreeFirst } from "./god/solve.ts"
import { applyPatch, cleanup, runRound } from "./god/runner.ts"
import { checkChecker, checkerTable } from "./god/checker.ts"
import { formatTrial, runTrial } from "./god/trial.ts"
import { checkExtras, type ProfileExtras } from "./god/profile.ts"
import { analyse, spendTable } from "./god/spend.ts"
import { openRunLog } from "./runlog.ts"
import { install, uninstall, writeTimerUnits } from "./install.ts"
import { chooseDefault } from "./plugin/policy.ts"
import { openRotation } from "./rotation/index.ts"
import { preferFirst } from "./rotation/select.ts"
import { assess } from "./router/index.ts"
import { loadConfig } from "./shared/config.ts"
import { modelKey, type Level, type ModelRef, type ProviderID } from "./shared/types.ts"
import { notice } from "./improve/notice.ts"
import { carryOut, latestProposal, runImprove } from "./improve/pipeline.ts"
import { startImprove } from "./improve/session.ts"
import { collectTraces, loadState, recordAnswer, saveState, shouldAsk, type Answer } from "./improve/state.ts"
import { createInterface } from "node:readline/promises"

const HELP = `gm <command>
  install | uninstall       link the plugin, agents and skills into OpenCode's global config
  doctor [--opencode PATH] [--model provider/id]
                            check everything the harness needs from OpenCode (free model, isolated profile)
  update [--apply] [--to X.Y.Z]
                            test a newer OpenCode release; upgrade only if every check passes
  timer                     schedule daily free-model probing with a systemd user timer
  status                    budget headroom and free-model assignments
  rotate [--limit N]        refresh free-model catalogs and probe new or changed models
  route "<task>"            show the level the router would start at
  solve "<task>" [--repo DIR] [--verify CMD] [--apply] [--allow-shell] [--level 1-4]
                 [--rounds N] [--model provider/id] [--keep] [--task-cap PERCENT] [--no-free-first]
                  [--no-research | --research only]  (a read-only brief precedes the first build round)
                 [--sandbox-ro PATH]... [--verify-ro PATH]... [--input DIR]... [--mount SRC:DST]... [--gpu] [--seed PATCH] [--allow-binary] [--no-sandbox] [--store-task]
                 [--checker-good PATCH] [--checker-bad PATCH]... [--team N] [--skills DIR]... [--plugin NAME@X.Y.Z|DIR]... [--profile-file FILE]... [--profile-home DIR]... [--agent NAME]   (alias: run)
  verify --repo DIR --seed PATCH --verify CMD [--verify-ro PATH]... [--input DIR]... [--apply]
                            check a saved patch again without calling any model
  check-checker --repo DIR --verify CMD --good PATCH [--bad PATCH]...
                             test the check on known patches before paying for a model round
  stages PLAN.json          a large change in checked stages: one solve per stage, each applied and committed before
                            the next; each stage's check also runs the earlier stages' checks; resumes where it stopped
  image-check REF OUT [--min-psnr DB] [--max-diff N] [--alpha]
                            compare two images (PNG or PPM) for a check: PSNR, largest channel difference;
                            exits 1 when a limit is missed
  trial --tasks FILE.json --model provider/id [--repeats N] [--label TEXT] [--allow-shell] [--research on] [--effort low|high|max] [--no-sandbox]
                 [--team N] [--skills DIR]... [--plugin NAME@X.Y.Z|DIR]... [--profile-file FILE]... [--profile-home DIR]... [--agent NAME]
                             one fixed-model round per task and repeat; no escalation, no patches
  spend <run-dir|agent.jsonl>... [--json]
                            where agents spent wall time and tokens, by activity
  runs                      recent runs
  explain <id>              why a run did what it did, and what it cost
  accept <id> --reason R    record your verdict; verification passing is not acceptance
  reject <id> --reason R
  budget | models           headroom, or free-model assignments
  stats                     recorded task outcomes
  improve [answer ID yes|no|later|never | run ID | approve ID] [--json]
                            what the harness noticed in your sessions; it asks before researching, testing and
                            proposing a fix, and again before opening an upstream PR or changing your setup`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" }, verify: { type: "string" }, apply: { type: "boolean" }, "allow-shell": { type: "boolean" },
    level: { type: "string" }, rounds: { type: "string" }, model: { type: "string" }, keep: { type: "boolean" },
    "task-cap": { type: "string" }, team: { type: "string" }, skills: { type: "string", multiple: true }, plugin: { type: "string", multiple: true }, "profile-file": { type: "string", multiple: true }, "profile-home": { type: "string", multiple: true }, agent: { type: "string" }, "no-free-first": { type: "boolean" }, research: { type: "string" }, "no-research": { type: "boolean" }, "sandbox-ro": { type: "string", multiple: true }, "verify-ro": { type: "string", multiple: true }, input: { type: "string", multiple: true }, mount: { type: "string", multiple: true }, gpu: { type: "boolean" }, "allow-binary": { type: "boolean" }, seed: { type: "string" }, "no-sandbox": { type: "boolean" }, "store-task": { type: "boolean" },
    good: { type: "string" }, bad: { type: "string", multiple: true },
    "checker-good": { type: "string" }, "checker-bad": { type: "string", multiple: true },
    tasks: { type: "string" }, effort: { type: "string" }, repeats: { type: "string" }, label: { type: "string" },
    json: { type: "boolean" }, "min-psnr": { type: "string" }, "max-diff": { type: "string" }, alpha: { type: "boolean" }, reason: { type: "string" }, limit: { type: "string" }, opencode: { type: "string" }, to: { type: "string" }, help: { type: "boolean", short: "h" },
  },
})
const [command, ...rest] = positionals

function integer(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`)
  return n
}

/** Providers OpenCode can actually use right now, as reported by OpenCode itself. */
async function openCodeModels(): Promise<Set<string>> {
  // From a neutral folder, so listing models never loads plugins from whatever repository we are in.
  const { stdout } = await promisify(execFile)("opencode", ["models"], { cwd: tmpdir(), env: { ...process.env, GODMODE_DISABLE: "1" }, timeout: 90_000 })
  return new Set(stdout.split("\n").map((l) => l.trim()).filter((l) => /^[\w-]+\/\S+$/.test(l)))
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))

/** An experiment arm's third-party additions; they need the sandbox, since a plugin's code runs in the agent. */
function extrasFrom(values: { skills?: string[] | undefined; plugin?: string[] | undefined; "profile-file"?: string[] | undefined; "profile-home"?: string[] | undefined; agent?: string | undefined }, sandbox: boolean): ProfileExtras | undefined {
  const extras: ProfileExtras = {
    ...(values.skills?.length ? { skills: values.skills } : {}),
    ...(values.plugin?.length ? { plugins: values.plugin } : {}),
    ...(values["profile-file"]?.length ? { files: values["profile-file"] } : {}),
    ...(values["profile-home"]?.length ? { home: values["profile-home"] } : {}),
    ...(values.agent ? { agent: values.agent } : {}),
  }
  if (!Object.keys(extras).length) return undefined
  if (!sandbox) throw new Error("--skills, --plugin, --profile-file and --profile-home need the sandbox")
  checkExtras(extras)
  return extras
}

const ANSWERS = ["yes", "no", "later", "never"] as const

/** `gm improve`: list what was noticed and ask about it; answers and runs can also be given directly. */
async function improve(args: string[]): Promise<void> {
  const [sub, id, word] = args
  const findings = notice(collectTraces())
  const state = loadState()
  if (sub === "run") {
    const finding = findings.find((f) => f.id === id)
    if (!finding) throw new Error(`no current finding "${id}"; see gm improve`)
    const result = await runImprove({ finding })
    return void (typeof result === "string" ? console.log(`not proposed: ${result}`) : console.log(result.question))
  }
  if (sub === "approve") {
    const proposal = latestProposal(id ?? "")
    if (!proposal) throw new Error(`no proposal for "${id}"`)
    const done = await carryOut(proposal)
    saveState({ ...loadState(), [proposal.id]: { ...loadState()[proposal.id], status: "done", notes: [...(state[proposal.id]?.notes ?? []), `${new Date().toISOString()} approved: ${done}`] } })
    return void console.log(done)
  }
  if (sub === "answer") {
    const finding = findings.find((f) => f.id === id)
    if (!finding || !ANSWERS.includes(word as Answer)) throw new Error("usage: gm improve answer ID yes|no|later|never")
    saveState(recordAnswer(state, finding, word as Answer))
    if (word === "yes") startImprove(finding.id)
    return void console.log(word === "yes" ? `recorded; researching and testing in the background (gm improve shows progress)` : "recorded")
  }
  if (sub) throw new Error(`unknown: gm improve ${sub}`)
  const rows = findings.map((f) => ({ id: f.id, title: f.title, sessions: f.evidence.length, answer: state[f.id]?.answer ?? null, status: state[f.id]?.status ?? null, question: f.question, evidence: f.evidence.slice(0, 5) }))
  if (values.json || !process.stdin.isTTY) return print(rows)
  if (!rows.length) return void console.log("Nothing recurring noticed in the last 14 days.")
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    for (const f of findings) {
      const rec = state[f.id]
      if (rec?.status === "proposed") {
        const proposal = latestProposal(f.id)
        if (!proposal) continue
        const reply = (await rl.question(`${proposal.question} [yes/no/later] `)).trim().toLowerCase()
        if (reply.startsWith("y")) console.log(await carryOut(proposal))
        saveState({ ...loadState(), [f.id]: { ...loadState()[f.id], status: reply.startsWith("y") ? "done" : reply.startsWith("l") ? "proposed" : "declined" } })
        continue
      }
      if (!shouldAsk(f, rec)) { console.log(`${f.title}: ${rec?.answer ?? ""} ${rec?.status ?? ""}`.trim()); continue }
      console.log(`\n${f.question}\n${f.evidence.slice(0, 4).map((e) => `  - ${e.detail}`).join("\n")}`)
      const reply = (await rl.question("[yes/no/later/never] ")).trim().toLowerCase()
      const answer = ANSWERS.find((a) => a.startsWith(reply.slice(0, 1)) && reply) ?? "later"
      saveState(recordAnswer(loadState(), f, answer))
      if (answer === "yes") { startImprove(f.id); console.log("Started; this runs in the background. `gm improve` shows where it got to.") }
    }
  } finally { rl.close() }
}

async function main() {
  if (!command || values.help) return void console.log(HELP)
  if (command === "improve") return improve(rest)
  if (command === "install") return void console.log(install().join("\n"))
  if (command === "uninstall") return void console.log(uninstall().join("\n") || "nothing to remove")
  if (command === "timer") {
    const written = writeTimerUnits()
    const run = promisify(execFile)
    await run("systemctl", ["--user", "daemon-reload"])
    await run("systemctl", ["--user", "enable", "--now", "godmode-rotate.timer"])
    return void console.log(`${written.join("\n")}\ntimer enabled. Disable with: systemctl --user disable --now godmode-rotate.timer`)
  }
  if (command === "doctor") {
    const result = await doctor(values.opencode, values.model)
    console.log(result.version)
    for (const c of result.checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail ? `  (${c.detail})` : ""}`)
    process.exitCode = result.ok ? 0 : 1
    return
  }
  if (command === "update") {
    const result = await update({ apply: values.apply ?? false, log: (line) => console.error(line), ...(values.to ? { version: values.to } : {}) })
    print(result)
    process.exitCode = result.failed.length ? 1 : 0
    return
  }
  if (command === "spend") {
    if (!rest.length) throw new Error("spend needs a run folder or an agent .jsonl transcript")
    const files = rest.flatMap((path) => statSync(path).isDirectory()
      ? readdirSync(path).filter((f) => /^agent-\d+\.jsonl$/.test(f)).map((f) => join(path, f))
      : [path])
    const report = files.map((file) => ({ file, ...analyse(readFileSync(file, "utf8")) }))
    if (values.json) return void print(report)
    for (const r of report) console.log([`== ${r.file}`, ...spendTable(r), ""].join("\n"))
    return
  }
  if (command === "runs" || command === "explain" || command === "accept" || command === "reject") {
    const runs = openRunLog()
    try {
      if (command === "runs") return void print(runs.list().map((r) => ({
        id: r.id.slice(0, 8), when: new Date(r.startedAt).toISOString(), success: r.success, stopped: r.stopped,
        rounds: r.rounds.length, costUsd: Number(r.costUsd.toFixed(5)), verdict: r.verdict,
      })))
      const id = rest[0] ?? ""
      if (command === "explain") return void print(runs.get(id) ?? `No single run matches "${id}"`)
      if (!values.reason) throw new Error(`${command} needs --reason, so the record says why`)
      const updated = runs.setVerdict(id, command === "accept" ? "accepted" : "rejected", values.reason)
      return void print({ id: updated.id, verdict: updated.verdict, reason: updated.verdictReason })
    } finally {
      runs.close()
    }
  }
  if (command === "image-check") {
    const [ref, out] = rest
    if (!ref || !out) throw new Error("image-check needs two images: image-check REF OUT")
    const { compare, readImage } = await import("./god/image.ts")
    const c = compare(readImage(ref), readImage(out), values.alpha ?? false)
    const minPsnr = values["min-psnr"] === undefined ? null : Number(values["min-psnr"])
    const maxDiff = values["max-diff"] === undefined ? null : Number(values["max-diff"])
    if ((minPsnr !== null && !Number.isFinite(minPsnr)) || (maxDiff !== null && !(maxDiff >= 0))) throw new Error("--min-psnr and --max-diff take numbers")
    const misses = [
      ...(minPsnr !== null && c.psnr < minPsnr ? [`PSNR ${c.psnr.toFixed(2)} dB is under ${minPsnr}`] : []),
      ...(maxDiff !== null && c.maxDiff > maxDiff ? [`largest difference ${c.maxDiff} is over ${maxDiff}`] : []),
    ]
    print({ ...c, psnr: Number.isFinite(c.psnr) ? Number(c.psnr.toFixed(3)) : "identical", meanDiff: Number(c.meanDiff.toFixed(4)), pass: !misses.length, misses })
    process.exitCode = misses.length ? 1 : 0
    return
  }
  if (command === "stages") {
    const plan = rest[0]
    if (!plan) throw new Error("stages needs a plan file: stages PLAN.json")
    const { runStages } = await import("./god/stages.ts")
    const { realExec } = await import("./improve/pipeline.ts")
    const self = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], { stdio: ["ignore", "pipe", "inherit"] })
      let stdout = ""
      child.stdout.on("data", (d) => { stdout += d })
      child.on("close", (code) => done({ code: code ?? 1, stdout, stderr: "" }))
    })
    const result = await runStages(plan, self, realExec)
    print(result)
    process.exitCode = result.failed ? 1 : 0
    return
  }
  if (command === "verify") {
    if (!values.seed || !values.verify) throw new Error("verify needs --seed PATCH and --verify CMD")
    if (!values["no-sandbox"] && !sandboxAvailable()) throw new Error("The sandbox needs bubblewrap and pasta (apt install bubblewrap passt).")
    const repo = values.repo ?? process.cwd()
    // Starting a round also reaps killed runs, whose unmerged spending must reach the ledger.
    const ledger = openBudget({ config: loadConfig() })
    const result = await runRound({
      onLedger: (entries) => { for (const e of entries) ledger.record(e.sessionID, e.model, e.tokens, e.atMs, e.requestId) },
      repo, task: "", agents: 1, model: { providerID: "opencode", id: "none" }, verify: values.verify, verifyOnly: true, seedPatch: values.seed,
      sandbox: !values["no-sandbox"], sandboxReadOnly: values["sandbox-ro"] ?? [], verifyReadOnly: values["verify-ro"] ?? [], inputs: values.input ?? [], fixedMounts: (values.mount ?? []).map((m) => parseMount(m)), gpu: values.gpu ?? false,
      allowBinary: values["allow-binary"] ?? false, allowShell: false, timeoutMs: 30 * 60_000,
    })
    ledger.close()
    const [checked] = result.agents
    if (result.winner && values.apply) await applyPatch(repo, result.runDir, result.winner)
    if (!values.keep) await cleanup(repo, result)
    console.error(checked!.verifyOutput.split("\n").slice(-12).join("\n"))
    print({ verified: checked!.verified, applied: Boolean(result.winner && values.apply), files: checked!.files, runDir: result.runDir })
    process.exitCode = checked!.verified ? 0 : 1
    return
  }
  if (command === "check-checker") {
    if (!values.repo || !values.verify || !values.good)
      throw new Error("check-checker needs --repo DIR --verify CMD --good PATCH")
    if (!values["no-sandbox"] && !sandboxAvailable()) throw new Error("The sandbox needs bubblewrap and pasta (apt install bubblewrap passt).")
    const validation = await checkChecker({
      repo: values.repo, verify: values.verify, patches: { good: values.good, bad: values.bad ?? [] },
      timeoutMs: 30 * 60_000, sandbox: !values["no-sandbox"], sandboxReadOnly: values["sandbox-ro"] ?? [],
      verifyReadOnly: values["verify-ro"] ?? [], inputs: values.input ?? [],
      fixedMounts: (values.mount ?? []).map((m) => parseMount(m)), gpu: values.gpu ?? false,
      allowBinary: values["allow-binary"] ?? false,
    })
    for (const line of checkerTable(validation)) console.log(line)
    process.exitCode = validation.ok ? 0 : 1
    return
  }
  if (command === "route") return void print(assess(rest.join(" ")))

  const config = loadConfig()
  const rotation = openRotation({ config })
  const budget = openBudget({ config })
  try {
    if (command === "trial") {
      if (!values.tasks || !values.model) throw new Error("trial needs --tasks FILE.json and --model provider/id")
      const [providerID, ...id] = values.model.split("/")
      if (!providerID || !id.length) throw new Error("--model must be provider/id")
      const model: ModelRef = { providerID: providerID as ProviderID, id: id.join("/") }
      await rotation.refresh()
      if (!values["no-sandbox"] && !sandboxAvailable())
        throw new Error("The sandbox needs bubblewrap and pasta (apt install bubblewrap passt). Install them, or pass --no-sandbox to run verify commands with your full user access.")
      const sandbox = !values["no-sandbox"]
      const efforts = model.id.startsWith("deepseek-v4.1-flash") ? ["low", "high", "max"] : []
      if (values.effort && !efforts.includes(values.effort)) throw new Error(`--effort must be one of: ${efforts.join(", ") || "(this model has no effort variants)"}`)
      const harnessVersion = await promisify(execFile)("git", ["-C", import.meta.dirname, "rev-parse", "--short", "HEAD"]).then((r) => r.stdout.trim(), () => "uncommitted")
      const trialTeam = values.team === undefined ? 0 : integer("team", values.team, 0, 0, 5)
      const trialExtras = extrasFrom(values, sandbox)
      const runs = openRunLog()
      try {
        const result = await runTrial({
          tasksFile: values.tasks, model, paid: !rotation.isFree(model),
          repeats: integer("repeats", values.repeats, 1, 1, 100), label: values.label,
          config, budget, sandbox, harnessVersion, allowShell: values["allow-shell"] ?? false,
          efforts,
          research: values.research === "on",
          ...(trialTeam ? { team: trialTeam } : {}),
          ...(trialExtras ? { extras: trialExtras } : {}),
          ...(values.effort ? { effort: values.effort } : {}),
          recordRun: (run) => runs.save(run), log: (line) => console.error(line),
        })
        for (const line of formatTrial(result)) console.log(line)
        process.exitCode = result.rows.some((row) => row.status === "fail") ? 1 : 0
      } finally {
        runs.close()
      }
      return
    }
    if (command === "stats") return void print(budget.stats())
    if (command === "budget") return void print({ verdict: await budget.verdict(), usage: await budget.usage() })
    if (command === "models") { await rotation.refresh(); const { ranked, assignments, cooldowns, unreviewed, models } = rotation.status(); return void print({ ranked, assignments, cooldowns, unreviewed, models }) }
    if (command === "status") {
      await rotation.refresh()
      const { assignments, ranked, cooldowns, unreviewed, probeRuns, catalog } = rotation.status()
      return void print({ budget: await budget.verdict(), catalog, ranked, assignments, cooldowns, unreviewed, probeRuns })
    }
    if (command === "rotate") {
      const diff = await rotation.refresh(true)
      const available = await openCodeModels()
      const providers = (["opencode", "opencode-go"] as ProviderID[]).filter((p) => [...available].some((m) => m.startsWith(`${p}/`)))
      const probed = await rotation.probePending({ providers, limit: integer("limit", values.limit, 3, 0, 50) })
      const { ranked, unreviewed, lastProbeNotes, probeRuns } = rotation.status()
      return void print({ diff, probed, ranked, unreviewed, notes: lastProbeNotes, probeRuns })
    }
    if (command === "solve" || command === "run") {
      const task = rest.join(" ").trim()
      if (!task) throw new Error("solve needs a task description")
      if (values["checker-bad"]?.length && !values["checker-good"]) throw new Error("--checker-bad needs --checker-good")
      if (values["checker-good"] && !values.verify) throw new Error("checker validation needs --verify CMD")
      if (values["no-research"] && values.research !== undefined) throw new Error("--no-research and --research cannot be combined")
      if (values.research !== undefined && values.research !== "only") throw new Error("--research accepts only 'only'")
      const research: boolean | "only" = values["no-research"] ? false : values.research === "only" ? "only" : true
      await rotation.refresh()
      const available = await openCodeModels()
      const connected = new Set([...available].map((m) => m.split("/")[0]!))
      const [providerID, ...id] = (values.model ?? "").split("/")
      const model = values.model
        ? { providerID: providerID as ProviderID, id: id.join("/") }
        : chooseDefault(config.primary, config.primaryFallback, connected, rotation)
      if (!model || !available.has(modelKey(model))) throw new Error(`Model ${model ? modelKey(model) : "(none)"} is not available in OpenCode`)
      const free = rotation.isFree(model)
      // A qualified free coder serves research, and (with a check) the first build round too.
      const freeProviders = (["opencode", "opencode-go"] as ProviderID[]).filter((p) => connected.has(p))
      // A free model named with --model, else the free variant of the primary model, goes first when usable.
      const preferredFree: ModelRef = free ? model : config.primaryFallback
      const freeFirst: FreeFirst | undefined = values["no-free-first"] || !connected.has("opencode-go")
        ? undefined
        : {
            pick: () => {
              const preferred = preferFirst(rotation.fallbacks("worker", freeProviders), preferredFree)[0]
              return preferred && modelKey(preferred) === modelKey(preferredFree) ? preferred : rotation.pick("worker", freeProviders)
            },
            fallbacks: () => preferFirst(rotation.fallbacks("worker", freeProviders), preferredFree),
            recordFailure: (ref, kind) => rotation.recordOutcome(ref, { ok: false, kind }),
          }
      // Anything that executes model-written code is sandboxed unless the user says otherwise.
      const sandbox = !values["no-sandbox"] && Boolean(values["allow-shell"] || values.verify)
      if (sandbox && !sandboxAvailable())
        throw new Error("The sandbox needs bubblewrap and pasta (apt install bubblewrap passt). Install them, or pass --no-sandbox to run model-written commands with your full user access.")
      const taskCap = values["task-cap"] === undefined ? undefined : Number(values["task-cap"])
      if (taskCap !== undefined && !(taskCap > 0 && taskCap <= 100)) throw new Error("--task-cap is a percent of the monthly allowance, above 0")
      const team = values.team === undefined ? 0 : Number(values.team)
      if (!(Number.isInteger(team) && team >= 0 && team <= 5)) throw new Error("--team is how many helpers each agent may start, 0 to 5")
      const extras = extrasFrom(values, sandbox)
      const runs = openRunLog()
      const harnessVersion = await promisify(execFile)("git", ["-C", import.meta.dirname, "rev-parse", "--short", "HEAD"]).then((r) => r.stdout.trim(), () => "uncommitted")
      const result = await solve({
        sandbox, sandboxReadOnly: values["sandbox-ro"] ?? [], verifyReadOnly: values["verify-ro"] ?? [], ...(values.seed ? { seedPatch: values.seed } : {}),
        ...(values["checker-good"] ? { checkerGood: values["checker-good"], checkerBad: values["checker-bad"] ?? [] } : {}),
        inputs: values.input ?? [], fixedMounts: (values.mount ?? []).map((m) => parseMount(m)), gpu: values.gpu ?? false, allowBinary: values["allow-binary"] ?? false, recordRun: (run) => runs.save(run),
        storeTaskText: values["store-task"] ?? false, harnessVersion,
        ...(taskCap !== undefined ? { taskCapPercent: taskCap } : {}),
        ...(team ? { team } : {}),
        ...(extras ? { extras } : {}),
        repo: values.repo ?? process.cwd(), task, verify: values.verify ?? null, model, config, budget,
        paid: !free, ...(freeFirst ? { freeFirst } : {}), research,
        // The efforts DeepSeek V4.1 Flash lists in both live catalogs; other models get no variant.
        efforts: model.id.startsWith("deepseek-v4.1-flash") ? ["low", "high", "max"] : [],
        allowShell: values["allow-shell"] ?? false, apply: values.apply ?? false, keep: values.keep ?? false,
        ...(values.level ? { startLevel: integer("level", values.level, 1, 1, 4) as Level } : {}),
        maxRounds: integer("rounds", values.rounds, 3, 1, 4),
        log: (line) => console.error(line),
      })
      runs.close()
      print({
        id: result.id.slice(0, 8),
        success: result.success, stopped: result.stopped,
        research: result.research ? {
          ran: result.research.ran, model: result.research.model, costUsd: result.research.costUsd,
          briefChars: result.research.briefChars, reason: result.research.reason, briefPath: result.research.briefPath,
        } : null,
        runs: result.rounds.map((r) => ({ level: r.decision.level, dir: r.result.runDir, winner: r.result.winner?.actor ?? null })),
      })
      process.exitCode = result.success || !values.verify || research === "only" ? 0 : 1
      return
    }
    throw new Error(`Unknown command "${command}"\n${HELP}`)
  } finally {
    rotation.close()
    budget.close()
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
