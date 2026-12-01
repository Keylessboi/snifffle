// Unattended agents run model-chosen commands. A worktree is not a boundary, so they run under
// bubblewrap: no home folder, no sudo (no_new_privs), no desktop keyring or service sockets.
import { execFileSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { stateDir } from "../shared/paths.ts"

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

export interface SandboxSpec {
  /** The only part of the source tree the process may write. */
  worktree: string
  /**
   * "agent" has network and OpenCode's data folder, which it needs to reach the model.
   * "verify" runs agent-written code with neither.
   */
  kind: "agent" | "verify"
  /** Extra read-only paths, such as a toolchain or input data. */
  readOnly?: string[]
  /** Extra writable paths. */
  writable?: string[]
}

export function sandboxAvailable(): boolean {
  try {
    execFileSync("bwrap", ["--unshare-user", "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/lib", "/lib", "/usr/bin/true"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/** Git keeps a worktree's index outside it, in the main repository's .git folder. */
function gitDirs(worktree: string): { common: string; own: string } | null {
  try {
    const ask = (flag: string) => resolve(worktree, execFileSync("git", ["rev-parse", flag], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim())
    return { common: ask("--git-common-dir"), own: ask("--git-dir") }
  } catch {
    return null
  }
}

const SAFE_ENV = /^(PATH|LANG|LC_\w+|TERM|GODMODE_(BOARD|ACTOR|PROFILE|STATE_DIR|TASK_CAP_USD|TASK_SINCE)|OPENCODE_DISABLE_AUTOUPDATE)$/

export function sandboxCommand(spec: SandboxSpec, command: string, args: string[], env: NodeJS.ProcessEnv, home = homedir()): [string, string[]] {
  const bwrap: string[] = [
    "--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--new-session",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run", "--tmpfs", "/var", "--tmpfs", "/home", "--dir", home,
  ]
  if (spec.kind === "verify") bwrap.push("--unshare-net")
  else if (existsSync("/etc/resolv.conf")) {
    const target = realpathSync("/etc/resolv.conf")
    if (!target.startsWith("/etc/")) bwrap.push("--ro-bind", target, target)
  }
  const ro = (path: string) => { if (existsSync(path)) bwrap.push("--ro-bind", path, path) }
  const rw = (path: string) => { if (existsSync(path)) bwrap.push("--bind", path, path) }

  for (const path of [join(home, ".local", "node"), join(home, ".local", "bin"), join(home, ".local", "lib")]) ro(path)
  if (spec.kind === "agent") {
    for (const path of [join(home, ".local", "share", "opencode"), join(home, ".local", "state", "opencode"), join(home, ".cache", "opencode")]) rw(path)
    ro(join(home, ".config", "opencode"))
    // The plugin writes its ledger and the shared board here.
    rw(stateDir())
  }
  // Read-only, so an agent cannot edit the harness, its policy or the spending cap.
  ro(projectRoot)
  for (const path of spec.readOnly ?? []) ro(path)
  for (const path of spec.writable ?? []) rw(path)
  const git = gitDirs(spec.worktree)
  if (git) ro(git.common)
  rw(spec.worktree)
  if (git && git.own !== git.common) rw(git.own)

  bwrap.push("--chdir", spec.worktree, "--clearenv", "--setenv", "HOME", home)
  for (const [key, value] of Object.entries(env)) if (value !== undefined && SAFE_ENV.test(key)) bwrap.push("--setenv", key, value)
  return ["bwrap", [...bwrap, "--", command, ...args]]
}
