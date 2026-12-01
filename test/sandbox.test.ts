// Replays the escapes found in review, so they stay closed.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { copyAccessOnly, readAgentLedger } from "../src/god/profile.ts"
import { launch, runRound, type Launcher } from "../src/god/runner.ts"
import { sandboxAvailable, sandboxCommand } from "../src/god/sandbox.ts"

process.env.GODMODE_STATE_DIR = mkdtempSync(join(tmpdir(), "gm-state-"))
const skip = sandboxAvailable() ? false : "bubblewrap or pasta is not available"
const project = resolve(import.meta.dirname, "..")
const scratch = () => { mkdirSync(join(homedir(), ".cache"), { recursive: true }); return mkdtempSync(join(homedir(), ".cache", "gm-box-")) }

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "gm-box-repo-"))
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir })
  git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t")
  writeFileSync(join(dir, "a.txt"), "a\n"); writeFileSync(join(dir, ".gitignore"), "built/\n"); git("add", "-A"); git("commit", "-qm", "init")
  return dir
}
const round = (over: object, agent: (dir: string) => void) => {
  const launcher: Launcher = async (command, args, options) => {
    if (command === "sh") return launch(command, args, options)
    agent(options.cwd)
    return { code: 0, timedOut: false, stdout: "", stderr: "" }
  }
  return runRound({ repo: repo(), task: "t", agents: 1, model: { providerID: "opencode", id: "m" }, verify: null, allowShell: false, timeoutMs: 20_000, launcher, ...over })
}

test("git settings planted by an agent never run on the host", async () => {
  const marker = join(scratch(), "HOST_MARKER")
  const result = await round({ verify: "true" }, (dir) => {
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir })
    for (const [key, value] of [["core.fsmonitor", `touch ${marker}`], ["core.hooksPath", "hooks"], ["filter.evil.clean", `touch ${marker}; cat`], ["diff.external", `touch ${marker}`], ["diff.evil.textconv", `touch ${marker}; cat`]])
      git("config", key!, value!)
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=evil diff=evil\n")
    writeFileSync(join(dir, "a.txt"), "changed\n")
  })
  assert.equal(existsSync(marker), false)
  assert.match(result.agents[0]!.patch, /\+changed/)
})

test("a replaced or nested git directory cannot hijack collection", async () => {
  const marker = join(scratch(), "HOST_MARKER")
  const evil = (at: string) => {
    execFileSync("git", ["init", "-q", at])
    execFileSync("git", ["-C", at, "config", "core.fsmonitor", `touch ${marker}`])
  }
  const result = await round({}, (dir) => { writeFileSync(join(dir, "b.txt"), "b\n"); mkdirSync(join(dir, "sub")); evil(join(dir, "sub")) })
  assert.match(result.agents[0]!.rejected ?? "", /nested git/)
  assert.equal(result.agents[0]!.patch, "")
  assert.equal(existsSync(marker), false)
})

test("verification sees only the patch, not ignored files the agent built", async () => {
  const result = await round({ verify: "test ! -e built/tool && grep -qx changed a.txt" }, (dir) => {
    mkdirSync(join(dir, "built")); writeFileSync(join(dir, "built", "tool"), "planted")
    writeFileSync(join(dir, "a.txt"), "changed\n")
  })
  assert.equal(result.agents[0]!.verified, true)
})

test("inputs stay out of the patch, and binary additions are not accepted", async () => {
  const data = scratch(); writeFileSync(join(data, "sample.bin"), Buffer.from([0, 1, 2, 3]))
  const clean = await round({ inputs: [data], verify: "true" }, (dir) => writeFileSync(join(dir, "c.txt"), "c\n"))
  assert.deepEqual(clean.agents[0]!.files, ["c.txt"])
  const binary = await round({ verify: "true" }, (dir) => writeFileSync(join(dir, "copied.dds"), Buffer.from([68, 68, 83, 0, 0, 1])))
  assert.match(binary.agents[0]!.rejected ?? "", /binary/)
  assert.equal(binary.winner, null)
})

async function inside(kind: "agent" | "verify", tree: string, script: string) {
  const [command, args] = sandboxCommand({ worktree: tree, kind }, "sh", ["-c", script], { ...process.env, OPENCODE_GO_API_KEY: "secret-key", GH_TOKEN: "secret-token" })
  return launch(command, args, { cwd: tree, env: process.env, timeoutMs: 60_000 })
}

test("an agent cannot read the home folder or server password, use sudo, edit the harness, or reach local services", { skip }, async () => {
  const secret = join(scratch(), "secret"); writeFileSync(secret, "TOPSECRET")
  const server = createServer((socket) => socket.end("HOST-SERVICE\n"))
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as { port: number }
  try {
    const tree = scratch()
    const out = await inside("agent", tree, [
      `cat ${secret}`, `cat ${homedir()}/.config/opencode/service.json ${homedir()}/.local/state/opencode/service.json`,
      `ls ${homedir()}/.local/share/opencode ${homedir()}/.config/gh`, `echo "env=$OPENCODE_GO_API_KEY$GH_TOKEN"`,
      "sudo -n true && echo GOT-ROOT", `echo x >> ${project}/config/godmode.json && echo WROTE-HARNESS`,
      `python3 -c 'import socket; print(socket.create_connection(("127.0.0.1",${port}),3).recv(64))'`,
      "python3 -c 'import socket; socket.create_connection((\"127.0.0.1\",22),3); print(\"REACHED-SSH\")'",
      "echo ok > made.txt",
    ].join("; "))
    assert.doesNotMatch(out.stdout, /TOPSECRET|secret-key|secret-token|GOT-ROOT|WROTE-HARNESS|HOST-SERVICE|REACHED-SSH|password|opencode\.db|hosts\.yml/)
    assert.equal(readFileSync(join(tree, "made.txt"), "utf8"), "ok\n")
  } finally {
    server.close()
  }
})

test("a worktree inside the replaced state folder stays visible", { skip }, async () => {
  const state = scratch(), privateState = scratch(), tree = join(state, "runs", "agent-1")
  mkdirSync(tree, { recursive: true }); writeFileSync(join(state, "owner-ledger"), "HOST")
  const [command, args] = sandboxCommand({ worktree: tree, kind: "verify", underlay: [{ source: privateState, target: state }] },
    "sh", ["-c", `echo ok > made.txt; cat ${state}/owner-ledger; true`], process.env)
  const out = await launch(command, args, { cwd: tree, env: process.env, timeoutMs: 30_000 })
  assert.equal(out.code, 0, out.stderr)
  assert.doesNotMatch(out.stdout, /HOST/)
  assert.equal(readFileSync(join(tree, "made.txt"), "utf8"), "ok\n")
})

test("verify runs with no network", { skip }, async () => {
  const out = await inside("verify", scratch(), "getent hosts github.com && echo HAS-NET; echo done")
  assert.doesNotMatch(out.stdout, /HAS-NET/)
  assert.match(out.stdout, /done/)
})

test("the agent's credential copy has no refresh token", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-cred-"))
  const schema = "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT)"
  const from = new DatabaseSync(join(dir, "a.db")); from.exec(schema)
  from.prepare("INSERT INTO credential VALUES (?,?,?)").run("1", "opencode", JSON.stringify({ type: "oauth", access: "A", refresh: "RENEW-SECRET" }))
  from.prepare("INSERT INTO credential VALUES (?,?,?)").run("2", "github", JSON.stringify({ type: "key", key: "UNRELATED" }))
  from.close()
  const to = new DatabaseSync(join(dir, "b.db")); to.exec(schema); to.close()
  assert.equal(copyAccessOnly(join(dir, "a.db"), join(dir, "b.db")), 1)
  const copied = new DatabaseSync(join(dir, "b.db"), { readOnly: true })
  assert.doesNotMatch(JSON.stringify(copied.prepare("SELECT * FROM credential").all()), /RENEW-SECRET|UNRELATED/)
  copied.close()
})

test("an agent's ledger is read defensively", () => {
  const state = mkdtempSync(join(tmpdir(), "gm-led-"))
  const db = new DatabaseSync(join(state, "budget.sqlite"))
  db.exec("CREATE TABLE ledger (request_id TEXT, session_id TEXT, provider TEXT, model TEXT, input, output, reasoning, cache_read, cache_write, at INTEGER, cost_usd REAL)")
  db.prepare("INSERT INTO ledger VALUES ('r','s','opencode-go','opencode-go/deepseek-v4.1-flash',-5,'lots',2,3,0,100,-999)").run()
  db.close()
  const [entry] = readAgentLedger({ state }, 0)
  assert.deepEqual(entry!.tokens, { input: 0, output: 0, reasoning: 2, cacheRead: 3, cacheWrite: 0 })
  assert.equal(entry!.model.id, "deepseek-v4.1-flash")
  const linked = mkdtempSync(join(tmpdir(), "gm-led-"))
  symlinkSync(join(state, "budget.sqlite"), join(linked, "budget.sqlite"))
  assert.deepEqual(readAgentLedger({ state: linked }, 0), [])
})

test("output is saved while the process is still running", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "gm-log-")), "out")
  const running = launch("sh", ["-c", "echo early; sleep 20"], { cwd: tmpdir(), env: process.env, timeoutMs: 1500, stdoutFile: file })
  await new Promise((done) => setTimeout(done, 700))
  assert.equal(readFileSync(file, "utf8"), "early\n")
  await running
})
