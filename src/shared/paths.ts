import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** All persistent state lives here so it can be copied to another machine in one move. */
export function stateDir(): string {
  const dir = process.env.GODMODE_STATE_DIR ?? join(homedir(), ".local", "share", "deepseek-god-mode")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}
