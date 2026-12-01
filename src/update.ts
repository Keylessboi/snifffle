// Upgrade OpenCode only after the new release passes the doctor. The project never patches or forks it.
import { execFile } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { doctor, type Check } from "./doctor.ts"

const run = promisify(execFile)
const PACKAGE = "@opencode/cli"

export async function update(options: { apply: boolean; version?: string; log: (line: string) => void }): Promise<{ current: string; candidate: string; upgraded: boolean; failed: Check[] }> {
  const current = (await run("opencode", ["--version"])).stdout.trim().replace(/^.*\bv/, "")
  const candidate = options.version ?? (await run("npm", ["view", PACKAGE, "version"])).stdout.trim()
  if (!/^\d+\.\d+\.\d+$/.test(candidate)) throw new Error(`Not a release version: "${candidate}"`)
  if (candidate === current) return { current, candidate, upgraded: false, failed: [] }
  const dir = mkdtempSync(join(tmpdir(), "gm-update-"))
  try {
    options.log(`installing ${PACKAGE}@${candidate} into a temporary folder`)
    await run("npm", ["install", "--prefix", dir, `--allow-scripts=${PACKAGE}`, `${PACKAGE}@${candidate}`], { timeout: 600_000 })
    options.log("running the doctor against the candidate")
    const result = await doctor(join(dir, "node_modules", ".bin", "opencode"))
    const failed = result.checks.filter((c) => !c.ok)
    if (!result.ok || !options.apply) return { current, candidate, upgraded: false, failed }
    await run("npm", ["install", "-g", `--allow-scripts=${PACKAGE}`, `${PACKAGE}@${candidate}`], { timeout: 600_000 })
    options.log("upgraded. Restart the background server with: opencode service restart")
    return { current, candidate, upgraded: true, failed }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
