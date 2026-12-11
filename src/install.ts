// Links the harness into OpenCode's global config so it applies in any repository.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const MARK = "// installed by deepseek-god-mode"

export const defaultTarget = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode")

function links(target: string): [string, string][] {
  return ["agents", "skills"].flatMap((kind) =>
    readdirSync(join(root, ".opencode", kind)).map((name): [string, string] => [join(root, ".opencode", kind, name), join(target, kind, name)]))
}

/** Where an earlier install of this project lived, so a moved checkout can re-install over itself. */
function previousRoot(plugin: string): string | null {
  if (!existsSync(plugin)) return null
  const match = /^\/\/ installed by deepseek-god-mode\n.*from "(file:[^"]+)\/src\/plugin\/index\.ts"/.exec(readFileSync(plugin, "utf8"))
  return match ? fileURLToPath(match[1]!) : null
}

const present = (path: string) => { try { lstatSync(path); return true } catch { return false } }
const ourLink = (path: string, source: string) => { try { return readlinkSync(path) === source } catch { return false } }

/** All conflicts are found before anything is written, so a refusal leaves the config untouched. */
export function install(target = defaultTarget()): string[] {
  const plugin = join(target, "plugins", "godmode.ts")
  const old = previousRoot(plugin)
  if (old && old !== root) for (const [source, path] of links(target))
    if (ourLink(path, join(old, source.slice(root.length + 1)))) rmSync(path)
  const conflicts = links(target).filter(([source, path]) => present(path) && !ourLink(path, source)).map(([, path]) => path)
  if (existsSync(plugin) && !readFileSync(plugin, "utf8").startsWith(MARK)) conflicts.push(plugin)
  if (conflicts.length) throw new Error(`Not overwriting files this project did not create:\n  ${conflicts.join("\n  ")}`)
  // Drop our own links to agents or skills that have since been renamed or removed.
  for (const kind of ["agents", "skills"]) {
    const dir = join(target, kind)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      try { if (readlinkSync(path).startsWith(join(root, ".opencode", kind) + "/") && !existsSync(path)) rmSync(path) } catch { /* not a link */ }
    }
  }
  mkdirSync(dirname(plugin), { recursive: true })
  writeFileSync(plugin, `${MARK}\nexport { default } from ${JSON.stringify(pathToFileURL(join(root, "src", "plugin", "index.ts")).href)}\n`)
  for (const [source, path] of links(target)) {
    mkdirSync(dirname(path), { recursive: true })
    if (!present(path)) symlinkSync(source, path)
  }
  return [plugin, ...links(target).map(([, path]) => path)]
}

export function uninstall(target = defaultTarget()): string[] {
  const removed: string[] = []
  const plugin = join(target, "plugins", "godmode.ts")
  if (existsSync(plugin) && readFileSync(plugin, "utf8").startsWith(MARK)) { rmSync(plugin); removed.push(plugin) }
  for (const [source, path] of links(target)) if (ourLink(path, source)) { rmSync(path); removed.push(path) }
  return removed
}

const UNITS = ["godmode-rotate.service", "godmode-rotate.timer"]
const unitDir = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user")
/** systemd treats % as a specifier and needs quotes around paths with spaces. */
const unitQuote = (value: string) => `"${value.replaceAll("%", "%%").replaceAll('"', '\\"')}"`

/** Daily probing of new or changed free models. Without it, new releases are listed but never qualified. */
export function writeTimerUnits(dir = unitDir(), limit = 3): string[] {
  // NixOS keeps system programs under /run; the folders that do not exist are left out.
  const system = ["/usr/local/bin", "/usr/bin", "/bin", "/run/wrappers/bin", "/run/current-system/sw/bin"].filter((p) => p.startsWith("/usr") || p === "/bin" || existsSync(p))
  const path = [join(homedir(), ".local", "bin"), dirname(process.execPath), ...system].join(":")
  const files: Record<string, string> = {
    "godmode-rotate.service": `# installed by deepseek-god-mode
[Unit]
Description=God Mode: probe new or changed free models

[Service]
Type=oneshot
Environment=${unitQuote(`PATH=${path}`)}
ExecStart=${unitQuote(process.execPath)} ${unitQuote(join(root, "src", "cli.ts"))} rotate --limit ${limit}
TimeoutStartSec=30min
`,
    "godmode-rotate.timer": `# installed by deepseek-god-mode
[Unit]
Description=Daily free-model rotation

[Timer]
OnStartupSec=10min
OnUnitActiveSec=24h
RandomizedDelaySec=15min

[Install]
WantedBy=timers.target
`,
  }
  mkdirSync(dir, { recursive: true })
  return UNITS.map((name) => { writeFileSync(join(dir, name), files[name]!); return join(dir, name) })
}
