// Replays the escapes found in review, so they stay closed.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { copyAccessOnly, createProfile, destroyProfile, readAgentLedger, reapProfiles } from "../src/god/profile.ts"
import { launch, runRound, type Launcher } from "../src/god/runner.ts"
import { gpuDevices, gpuSocket, parseMount, sandboxAvailable, sandboxCommand, systemRoots } from "../src/god/sandbox.ts"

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

test("bytecode caches from running the code stay out of the patch", async () => {
  const result = await round({ verify: "grep -qx changed a.txt" }, (dir) => {
    writeFileSync(join(dir, "a.txt"), "changed\n")
    mkdirSync(join(dir, "__pycache__")); writeFileSync(join(dir, "__pycache__", "calc.cpython-313.pyc"), Buffer.from([0xcb, 0x0d, 0, 0, 0]))
    mkdirSync(join(dir, "pkg", "__pycache__"), { recursive: true }); writeFileSync(join(dir, "pkg", "__pycache__", "m.pyc"), Buffer.from([0, 1]))
  })
  assert.deepEqual(result.agents[0]!.files, ["a.txt"])
  assert.equal(result.agents[0]!.rejected, null)
  assert.equal(result.agents[0]!.verified, true)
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

test("an agent holds no capabilities and cannot make a read-only mount writable", { skip }, async () => {
  const frozen = scratch(); writeFileSync(join(frozen, "policy"), "original\n")
  const tree = scratch()
  const [command, args] = sandboxCommand({ worktree: tree, kind: "agent", readOnly: [frozen] }, "sh", ["-c",
    `grep CapEff /proc/self/status; mount -o remount,rw,bind ${frozen}; unshare -Urm sh -c 'mount -o remount,rw,bind ${frozen} && echo tampered >> ${frozen}/policy'; echo tampered >> ${frozen}/policy; mount -o remount,rw,bind ${project}; echo x >> ${project}/NOTICE && echo WROTE-HARNESS; true`], process.env)
  const out = await launch(command, args, { cwd: tree, env: process.env, timeoutMs: 60_000 })
  assert.match(out.stdout, /CapEff:\s+0000000000000000/)
  assert.doesNotMatch(out.stdout, /WROTE-HARNESS/)
  assert.equal(readFileSync(join(frozen, "policy"), "utf8"), "original\n")
})

test("a ledger crafted to hang the harness is ignored", () => {
  const state = mkdtempSync(join(tmpdir(), "gm-hang-"))
  const db = new DatabaseSync(join(state, "budget.sqlite"))
  db.exec("CREATE VIEW ledger AS WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT x AS at, x AS request_id FROM r WHERE x < 0")
  db.close()
  const started = Date.now()
  assert.deepEqual(readAgentLedger({ state }, 0, 3000), [])
  assert.ok(Date.now() - started < 8000)
})

test("a .gitattributes file cannot disguise a binary, and an unreadable folder only rejects that agent", async () => {
  const disguised = await round({ verify: "true" }, (dir) => {
    writeFileSync(join(dir, ".gitattributes"), "* diff\n"); writeFileSync(join(dir, "blob.bin"), Buffer.from([68, 0, 1, 2]))
  })
  assert.match(disguised.agents[0]!.rejected ?? "", /binary/)
  const locked = await round({}, (dir) => mkdirSync(join(dir, "locked"), { mode: 0 }))
  assert.match(locked.agents[0]!.rejected ?? "", /could not be collected/)
  chmodSync(join(locked.agents[0]!.worktree, "locked"), 0o700)
})

test("profiles left by a dead run are deleted, a live run's are kept", () => {
  const runs = mkdtempSync(join(tmpdir(), "gm-reap-"))
  for (const [name, pid] of [["dead", 999_999_999], ["live", process.pid]] as const) {
    mkdirSync(join(runs, name, "profile-agent-1"), { recursive: true }); mkdirSync(join(runs, name, "agent-1"))
    writeFileSync(join(runs, name, "owner.pid"), String(pid))
  }
  mkdirSync(join(runs, "dead", "state-agent-1"))
  const salvaged: string[] = []
  assert.equal(reapProfiles(runs, (state) => { assert.ok(existsSync(state)); salvaged.push(state) }), 2)
  assert.deepEqual(salvaged, [join(runs, "dead", "state-agent-1")])
  assert.equal(existsSync(join(runs, "dead", "profile-agent-1")), false)
  assert.equal(existsSync(join(runs, "dead", "agent-1")), true)
  assert.equal(existsSync(join(runs, "live", "profile-agent-1")), true)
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

test("fixed mounts may not cover protected paths", () => {
  const data = scratch()
  assert.equal(parseMount(`${data}:/opt/game`).target, "/opt/game")
  for (const target of ["/", "/usr", "/etc/x", "/proc/1", "/run/x", homedir(), `${homedir()}/.ssh`, project, "/usr/share/../../etc", "relative"])
    assert.throws(() => parseMount(`${data}:${target}`), Error, target)
})

test("a fixed mount is visible and read-only inside the sandbox", { skip }, async () => {
  const data = scratch(); writeFileSync(join(data, "asset"), "payload\n")
  const tree = scratch()
  const [command, args] = sandboxCommand({ worktree: tree, kind: "agent", mounts: [parseMount(`${data}:/opt/gm-data`)] },
    "sh", ["-c", "cat /opt/gm-data/asset; echo x >> /opt/gm-data/asset && echo WROTE; true"], process.env)
  const out = await launch(command, args, { cwd: tree, env: process.env, timeoutMs: 60_000 })
  assert.match(out.stdout, /payload/, out.stderr)
  assert.doesNotMatch(out.stdout, /WROTE/)
})

const noGpu = skip || (gpuSocket() ? false : "no GPU device or Wayland socket")

test("--gpu gives an accelerated private display and never the host X display", { skip: noGpu }, async () => {
  const tree = scratch()
  const [command, args] = sandboxCommand({ worktree: tree, kind: "verify", gpu: true }, "sh", ["-c",
    `${project}/scripts/nested-display.sh 640x360 sh -c 'glxinfo -B | grep -E "Accelerated|Device:"; ls /tmp/.X11-unix; DISPLAY=:0 xwd -root -silent >/dev/null 2>&1 && echo REACHED-HOST; true'`], { ...process.env, DISPLAY: ":0" })
  const out = await launch(command, args, { cwd: tree, env: process.env, timeoutMs: 90_000 })
  assert.equal(out.code, 0, out.stderr)
  assert.match(out.stdout, /Accelerated: yes/)
  assert.doesNotMatch(out.stdout, /REACHED-HOST|^X0$|^X1$|llvmpipe/m)
})

test("without --gpu there is no graphics device or display", { skip }, async () => {
  const out = await inside("verify", scratch(), 'ls /dev/dri /run/gm-gpu 2>/dev/null; echo "w=$WAYLAND_DISPLAY d=$DISPLAY"')
  assert.equal(out.stdout.trim(), "w= d=")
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
  from.prepare("INSERT INTO credential VALUES (?,?,?)").run("1", "opencode", JSON.stringify({ type: "oauth", access: "A", refresh: "RENEW-SECRET", metadata: { email: "owner@example.invalid", orgID: "ORG-SECRET" } }))
  from.prepare("INSERT INTO credential VALUES (?,?,?)").run("3", "opencode-go", JSON.stringify({ type: "key", key: "PERMANENT-KEY" }))
  from.prepare("INSERT INTO credential VALUES (?,?,?)").run("2", "github", JSON.stringify({ type: "key", key: "UNRELATED" }))
  from.close()
  const to = new DatabaseSync(join(dir, "b.db")); to.exec(schema); to.close()
  assert.equal(copyAccessOnly(join(dir, "a.db"), join(dir, "b.db")), 1)
  const copied = new DatabaseSync(join(dir, "b.db"), { readOnly: true })
  assert.doesNotMatch(JSON.stringify(copied.prepare("SELECT * FROM credential").all()), /RENEW-SECRET|UNRELATED|PERMANENT-KEY|owner@example|ORG-SECRET/)
  copied.close()
})

test("profile setup runs from an empty folder with its own HOME, whatever folder gm was started in", async () => {
  const seen = join(mkdtempSync(join(tmpdir(), "gm-spy-")), "seen")
  const spy = join(mkdtempSync(join(tmpdir(), "gm-spy-")), "opencode")
  writeFileSync(spy, `#!/bin/sh\n{ pwd; echo "$HOME"; ls -A; env | grep -c GH_TOKEN || true; } > ${seen}\n`, { mode: 0o755 })
  process.env.GH_TOKEN = "must-not-be-inherited"
  // Point at an empty data folder: a test must never read the real sign-in.
  const realData = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = mkdtempSync(join(tmpdir(), "gm-nodata-"))
  const root = mkdtempSync(join(tmpdir(), "gm-prof-"))
  const profile = await createProfile(join(root, "p"), join(root, "s"), spy)
  delete process.env.GH_TOKEN
  if (realData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = realData
  const [cwd, home, ...rest] = readFileSync(seen, "utf8").trim().split("\n")
  assert.notEqual(cwd, process.cwd())
  assert.equal(home, cwd)
  assert.deepEqual(rest, ["0"])
  destroyProfile(profile)
})

test("folders an agent made unreadable do not block deleting the token copy", () => {
  const root = mkdtempSync(join(tmpdir(), "gm-lock-")), state = mkdtempSync(join(tmpdir(), "gm-lock-"))
  const outside = mkdtempSync(join(tmpdir(), "gm-outside-")); writeFileSync(join(outside, "keep"), "k")
  mkdirSync(join(root, "a", "b"), { recursive: true }); writeFileSync(join(root, "a", "b", "token"), "t")
  symlinkSync(outside, join(root, "link"))
  chmodSync(join(root, "a", "b"), 0); chmodSync(join(root, "a"), 0)
  destroyProfile({ root, state })
  assert.equal(existsSync(root), false)
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "k")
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

test("a profile's agents may read the sandbox's read-only mounts, and nothing else changes", async () => {
  const { allowReadOnlyDirs } = await import("../src/god/profile.ts")
  const md = "---\ndescription: x\npermissions:\n  - action: external_directory\n    resource: \"*\"\n    effect: deny\n---\nBody\n"
  const out = allowReadOnlyDirs(md, ["/opt/gmcheck/", "/usr/share/games/0ad"])
  assert.ok(out.endsWith("    effect: allow\n---\nBody\n"))
  assert.match(out, /resource: "\/opt\/gmcheck\/\*"\n    effect: allow/)
  assert.match(out, /resource: "\/usr\/share\/games\/0ad\/\*"/)
  assert.ok(out.indexOf("effect: deny") < out.indexOf("effect: allow"), "the allow comes after the general deny")
  assert.equal(allowReadOnlyDirs(md, []), md)
  assert.equal(allowReadOnlyDirs("no front matter", ["/opt"]), "no front matter")
})

test("--gpu finds Mesa and NVIDIA proprietary device nodes, and nothing else", () => {
  const dev = mkdtempSync(join(tmpdir(), "gm-dev-"))
  for (const n of ["dri", "nvidia0", "nvidia1", "nvidiactl", "nvidia-uvm", "nvidia-uvm-tools", "nvidia-modeset", "nvidia-caps", "nvidia-foo", "sda", "kvm", "nvme0"])
    mkdirSync(join(dev, n))
  assert.deepEqual(gpuDevices(dev).map((p) => p.slice(dev.length + 1)),
    ["dri", "nvidia-caps", "nvidia-modeset", "nvidia-uvm", "nvidia-uvm-tools", "nvidia0", "nvidia1", "nvidiactl"])
  assert.deepEqual(gpuDevices(join(dev, "missing")), [])
})

test("system folders are mirrored as the host lays them out: merged /usr, and NixOS's /nix and /run links", () => {
  const debian = mkdtempSync(join(tmpdir(), "gm-roots-"))
  for (const d of ["usr/bin", "usr/lib", "etc"]) mkdirSync(join(debian, d), { recursive: true })
  symlinkSync("usr/bin", join(debian, "bin")); symlinkSync("usr/lib", join(debian, "lib"))
  const a = systemRoots(debian)
  assert.deepEqual(a.base, ["--ro-bind", join(debian, "usr"), "/usr", "--ro-bind", join(debian, "etc"), "/etc", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib"])
  assert.deepEqual(a.run, [])

  const nixos = mkdtempSync(join(tmpdir(), "gm-roots-"))
  for (const d of ["usr/bin", "etc", "nix/store/abc-system/sw/bin", "bin", "run"]) mkdirSync(join(nixos, d), { recursive: true })
  symlinkSync("/nix/store/abc-system", join(nixos, "run/current-system"))
  symlinkSync("/nix/store/def-graphics", join(nixos, "run/opengl-driver"))
  const b = systemRoots(nixos)
  assert.deepEqual(b.base, ["--ro-bind", join(nixos, "usr"), "/usr", "--ro-bind", join(nixos, "etc"), "/etc", "--ro-bind", join(nixos, "nix"), "/nix", "--ro-bind", join(nixos, "bin"), "/bin"])
  assert.deepEqual(b.run, ["--symlink", "/nix/store/abc-system", "/run/current-system", "--symlink", "/nix/store/def-graphics", "/run/opengl-driver"])
  assert.throws(() => parseMount(`${nixos}:/nix/store/x`), /may not cover/)
})
