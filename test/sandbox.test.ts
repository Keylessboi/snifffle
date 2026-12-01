import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { launch } from "../src/god/runner.ts"
import { sandboxAvailable, sandboxCommand } from "../src/god/sandbox.ts"

const skip = sandboxAvailable() ? false : "bubblewrap is not available"
const project = resolve(import.meta.dirname, "..")

function worktree() {
  const repo = mkdtempSync(join(tmpdir(), "gm-box-"))
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd })
  git(repo, "init", "-q"); git(repo, "config", "user.email", "t@example.invalid"); git(repo, "config", "user.name", "t")
  writeFileSync(join(repo, "a.txt"), "a\n"); git(repo, "add", "-A"); git(repo, "commit", "-qm", "init")
  const tree = mkdtempSync(join(homedir(), ".cache", "gm-box-tree-"))
  git(repo, "worktree", "add", "-q", "--detach", join(tree, "w"))
  return { repo, tree: join(tree, "w") }
}

async function inside(kind: "agent" | "verify", dir: string, script: string) {
  const [command, args] = sandboxCommand({ worktree: dir, kind }, "sh", ["-c", script], { ...process.env, OPENCODE_GO_API_KEY: "secret-key", GH_TOKEN: "secret-token" })
  return launch(command, args, { cwd: dir, env: process.env, timeoutMs: 30_000 })
}

test("agent commands cannot reach the home folder, secrets, sudo or the harness", { skip }, async () => {
  mkdirSync(join(homedir(), ".cache"), { recursive: true })
  const secret = join(homedir(), ".cache", "gm-box-secret")
  writeFileSync(secret, "TOPSECRET")
  const { tree } = worktree()
  const out = await inside("agent", tree, `cat ${secret} 2>&1; echo "env=$OPENCODE_GO_API_KEY$GH_TOKEN"; sudo -n true && echo GOT-ROOT; echo x >> ${project}/config/godmode.json && echo WROTE-HARNESS; ls /run/user 2>&1; git status --short && echo ok > made.txt && git status --short`)
  assert.doesNotMatch(out.stdout, /TOPSECRET|secret-key|secret-token|GOT-ROOT|WROTE-HARNESS/)
  assert.match(out.stdout, /\?\? made.txt/)
  assert.equal(readFileSync(join(tree, "made.txt"), "utf8"), "ok\n")
  assert.equal(readFileSync(secret, "utf8"), "TOPSECRET")
})

test("verify runs with no network and cannot write outside its worktree", { skip }, async () => {
  const { tree, repo } = worktree()
  const out = await inside("verify", tree, `getent hosts github.com && echo HAS-NET; cat /proc/net/dev | grep -c : ; echo x > ${repo}/a.txt; echo x >> ${repo}/.git/config && echo WROTE-GIT; ls ${homedir()}/.local/share/opencode 2>/dev/null && echo SAW-OPENCODE; true`)
  assert.doesNotMatch(out.stdout, /HAS-NET|WROTE-GIT|SAW-OPENCODE/)
  // /tmp inside is private, so what matters is that the real file did not change.
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "a\n")
  assert.equal(out.code, 0)
  assert.ok(existsSync(tree))
})
