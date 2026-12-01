import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"

/** Gives the owner access to every real directory first, so one made unreadable cannot block removal. */
function unlock(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isDirectory()) return // symlinks are never followed
  try { chmodSync(path, 0o700) } catch { return }
  for (const name of readdirSync(path)) unlock(join(path, name))
}

/** Removes a tree an untrusted process wrote. Returns false instead of throwing if something remains. */
export function forceRemove(path: string): boolean {
  try {
    unlock(path)
    rmSync(path, { recursive: true, force: true })
    return true
  } catch (error) {
    console.error(`[godmode] could not remove ${path}: ${(error as Error).message}`)
    return false
  }
}
