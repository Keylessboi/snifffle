// Unattended agents run model-chosen commands, so assume they are hostile. Each runs under bubblewrap
// (no home folder, no sudo through no_new_privs, no service sockets) and, for agents, inside a pasta
// network namespace that reaches the internet but nothing listening on this machine.
import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

export interface Mount { source: string; target: string }

export interface SandboxSpec {
  /** The only source tree the process may write. */
  worktree: string
  /** "agent" gets internet access. "verify" runs agent-written code with no network at all. */
  kind: "agent" | "verify"
  /** Give the process the graphics devices (see gpuDevices()) and, when the host has one, a Wayland connection. */
  gpu?: boolean
  /** Mounted first, so the worktree and other mounts can sit inside these paths. */
  underlay?: Mount[]
  /** Extra read-only paths, such as acceptance checks, at their host location. */
  readOnly?: string[]
  /** Read-only mounts at fixed paths. */
  mounts?: Mount[]
  /** Read-only data shown inside the worktree, where the agent's file tools may read it. */
  inputs?: Mount[]
  /** Extra writable paths. Never pass anything the host will later execute or trust. */
  writable?: (string | Mount)[]
}

/** Parses "SOURCE:TARGET" for a read-only mount at a fixed path, such as where a program expects its data. */
export function parseMount(value: string, home = homedir()): Mount {
  const [source, target, ...rest] = value.split(":")
  if (!source || !target || rest.length || !target.startsWith("/")) throw new Error(`--mount needs SOURCE:/absolute/TARGET, got "${value}"`)
  const normal = resolve(target)
  // Never over the harness, the home folder or the system roots the isolation depends on.
  if (normal === "/" || ["/usr", "/etc", "/proc", "/dev", "/tmp", "/run", "/var", "/home", "/bin", "/lib", "/sbin", "/lib64"].includes(normal)
    || [home, projectRoot, "/proc", "/dev", "/run", "/etc", "/nix"].some((p) => normal === p || normal.startsWith(`${p}/`)))
    throw new Error(`--mount may not cover ${normal}`)
  if (!existsSync(source)) throw new Error(`Mount source does not exist: ${source}`)
  return { source: realpathSync(source), target: normal }
}

const GPU_RUNTIME = "/run/gm-gpu"

/**
 * The host's Wayland socket, or null without one. Wayland keeps clients apart: a client cannot read
 * other windows or their input. The host X display is never shared, because X11 clients can. A program
 * that needs X starts a private server inside the sandbox with scripts/nested-display.sh.
 */
export function gpuSocket(env: NodeJS.ProcessEnv = process.env): string | null {
  const name = env.WAYLAND_DISPLAY ?? "wayland-0"
  const path = name.startsWith("/") ? name : join(env.XDG_RUNTIME_DIR ?? "", name)
  return gpuDevices().length && path.startsWith("/") && existsSync(path) ? path : null
}

/**
 * The host's graphics devices: /dev/dri (Mesa drivers: AMD, Intel, and NVIDIA's open kernel module) and NVIDIA's
 * proprietary nodes (/dev/nvidia0, nvidiactl, nvidia-uvm, nvidia-modeset, nvidia-caps). A desktop PC's GPU often has
 * no display to share with the sandbox, and needs none: offscreen Vulkan, compute and frame-time benchmarks run headless.
 */
export function gpuDevices(dev = "/dev"): string[] {
  let names: string[] = []
  try { names = readdirSync(dev) } catch { return [] }
  return names.filter((n) => n === "dri" || /^nvidia(\d+|ctl|-uvm|-uvm-tools|-modeset|-caps)$/.test(n)).sort().map((n) => join(dev, n))
}

const PASTA = ["--config-net", "--no-map-gw", "-t", "none", "-u", "none", "-T", "none", "-U", "none", "--quiet", "--"]

const works = (command: string, args: string[]) => {
  try { execFileSync(command, args, { stdio: "ignore", timeout: 30_000 }); return true } catch { return false }
}

/** Shown when bubblewrap or pasta is missing; the package names are the same on most distributions. */
export const SANDBOX_MISSING = "The sandbox needs bubblewrap and pasta (packages bubblewrap and passt)."

const kind = (path: string) => {
  try { const s = lstatSync(path); return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "other" } catch { return "none" }
}

/**
 * The host's system folders, read-only, as bubblewrap arguments. Merged-/usr systems (Debian, Fedora, Arch) link
 * /bin and /lib into /usr; NixOS keeps programs in /nix/store, reached through real /bin and /usr/bin folders and
 * links under /run (current-system, and opengl-driver for graphics drivers). Each folder is mirrored as it is.
 * `run` lists the /run links, which must come after /run is replaced with an empty folder.
 */
export function systemRoots(root = "/"): { base: string[]; run: string[] } {
  const host = (path: string) => join(root, path)
  const base: string[] = []
  for (const path of ["/usr", "/etc", "/nix"]) if (kind(host(path)) === "dir") base.push("--ro-bind", host(path), path)
  for (const path of ["/bin", "/sbin", "/lib", "/lib64"]) {
    const k = kind(host(path))
    if (k === "link") base.push("--symlink", readlinkSync(host(path)), path)
    else if (k === "dir") base.push("--ro-bind", host(path), path)
  }
  const run: string[] = []
  for (const path of ["/run/current-system", "/run/opengl-driver", "/run/opengl-driver-32"])
    if (kind(host(path)) === "link") run.push("--symlink", readlinkSync(host(path)), path)
  return { base, run }
}

export const sandboxAvailable = () => {
  const { base, run } = systemRoots()
  return works("bwrap", ["--unshare-user", ...base, "--tmpfs", "/run", ...run, "/bin/sh", "-c", ":"])
    && works("pasta", [...PASTA, "/bin/sh", "-c", ":"])
}

const SAFE_ENV = /^(PATH|LANG|LC_\w+|TERM|GODMODE_(BOARD|ACTOR|PROFILE|TASK_CAP_USD|TASK_SINCE)|XDG_(CONFIG|DATA|STATE|CACHE)_HOME|OPENCODE_DISABLE_AUTOUPDATE)$/

export function sandboxCommand(spec: SandboxSpec, command: string, args: string[], env: NodeJS.ProcessEnv, home = homedir()): [string, string[]] {
  const roots = systemRoots()
  const bwrap: string[] = [
    "--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--new-session",
    // Under pasta, bwrap starts as namespace root. With capabilities kept, the process could simply
    // remount any read-only bind as writable, so drop them all and forbid regaining them in a nested namespace.
    "--uid", "1000", "--gid", "1000", "--cap-drop", "ALL", "--disable-userns",
    ...roots.base,
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run", ...roots.run,
    "--tmpfs", "/var", "--tmpfs", "/home", "--dir", home,
  ]
  if (spec.kind === "verify") bwrap.push("--unshare-net")
  else if (existsSync("/etc/resolv.conf")) {
    const target = realpathSync("/etc/resolv.conf")
    if (!target.startsWith("/etc/")) bwrap.push("--ro-bind", target, target)
  }
  const ro = (path: string) => { if (existsSync(path)) bwrap.push("--ro-bind", path, path) }
  for (const path of [join(home, ".local", "node"), join(home, ".local", "bin"), join(home, ".local", "lib")]) ro(path)
  for (const mount of spec.underlay ?? []) bwrap.push("--bind", mount.source, mount.target)
  const socket = spec.gpu ? gpuSocket() : null
  if (spec.gpu) {
    const devices = gpuDevices()
    if (!devices.length) throw new Error("--gpu needs a graphics device (/dev/dri or /dev/nvidia*)")
    for (const device of devices) bwrap.push("--dev-bind", device, device)
    bwrap.push("--ro-bind", "/sys", "/sys", "--dir", GPU_RUNTIME)
    if (socket) bwrap.push("--ro-bind", socket, `${GPU_RUNTIME}/wayland-0`)
  }
  // Read-only, so an agent cannot edit the harness, its policy or the spending cap.
  ro(projectRoot)
  for (const path of spec.readOnly ?? []) {
    if (!existsSync(path)) throw new Error(`Sandbox path does not exist: ${path}`)
    ro(path)
  }
  // Under /usr the target folder must already exist on the host, since /usr is mounted read-only.
  for (const mount of spec.mounts ?? []) bwrap.push("--ro-bind", mount.source, mount.target)
  bwrap.push("--bind", spec.worktree, spec.worktree)
  // After the writable tree, so these stay read-only inside it.
  for (const input of spec.inputs ?? []) bwrap.push("--ro-bind", input.source, input.target)
  for (const entry of spec.writable ?? []) {
    const mount = typeof entry === "string" ? { source: entry, target: entry } : entry
    bwrap.push("--bind", mount.source, mount.target)
  }

  bwrap.push("--chdir", spec.worktree, "--clearenv", "--setenv", "HOME", home)
  // Third-party plugins may phone home; these are the opt-outs they document (DO_NOT_TRACK is the common one).
  for (const [key, value] of [["DO_NOT_TRACK", "1"], ["OMO_DISABLE_TELEMETRY", "1"], ["OMO_SEND_ANONYMOUS_TELEMETRY", "0"]]) bwrap.push("--setenv", key!, value!)
  for (const [key, value] of Object.entries(env)) if (value !== undefined && SAFE_ENV.test(key)) bwrap.push("--setenv", key, value)
  // After --clearenv, so these are the only display settings the process sees.
  if (spec.gpu) bwrap.push("--setenv", "XDG_RUNTIME_DIR", GPU_RUNTIME)
  if (socket) bwrap.push("--setenv", "WAYLAND_DISPLAY", "wayland-0")
  const boxed = [...bwrap, "--", command, ...args]
  return spec.kind === "agent" ? ["pasta", [...PASTA, "bwrap", ...boxed]] : ["bwrap", boxed]
}
