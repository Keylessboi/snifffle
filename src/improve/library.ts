// Self-improvement, memory across attempts: every fix the pipeline built and tested, adopted or not, with what it
// changed, why, and the numbers. Later attempts read it, so the loop does not retry an idea the tests already rejected.
// The idea follows the improvement library of Harness^2 (arXiv 2610.14224): keep only lessons backed by a test.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { improveDir } from "./state.ts"

export interface Experience {
  finding: string
  at: string
  /** "proposed" (passed its test), "rejected" (built and tested, not better), or "failed" (never reached a test). */
  outcome: "proposed" | "rejected" | "failed"
  summary?: string
  evidence?: string
  result: string
}

const indexPath = (dir: string) => join(dir, "library", "index.json")

export function loadLibrary(dir = improveDir()): Experience[] {
  try { return JSON.parse(readFileSync(indexPath(dir), "utf8")) as Experience[] } catch { return [] }
}

/** Adds an attempt. Attempts that stopped before any test teach little, so only their reason is kept. */
export function recordExperience(e: Experience, dir = improveDir()): void {
  const all = [...loadLibrary(dir), e].slice(-200)
  mkdirSync(join(dir, "library"), { recursive: true, mode: 0o700 })
  writeFileSync(`${indexPath(dir)}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 })
  renameSync(`${indexPath(dir)}.tmp`, indexPath(dir))
}

/** The library as a brief for the building agent: tested attempts first, newest first. */
export function libraryBrief(dir = improveDir()): string {
  const tested = loadLibrary(dir).filter((e) => e.outcome !== "failed").reverse().slice(0, 20)
  if (!tested.length) return "No earlier attempts have been tested yet."
  return [
    "Earlier attempts at improving this harness, with their test results. Do not repeat a rejected approach unless you",
    "say in IMPROVE.json why yours differs.",
    "",
    ...tested.map((e) => `- ${e.at.slice(0, 10)} ${e.finding}, ${e.outcome}: ${e.summary ?? "(no summary)"} Result: ${e.result}`),
  ].join("\n")
}
