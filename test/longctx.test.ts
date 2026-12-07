import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const bench = join(import.meta.dirname, "..", "bench", "longctx")

function score(repo: string, answers: string): number {
  try {
    return JSON.parse(execFileSync("python3", [join(answers, "check.py")], { cwd: repo, encoding: "utf8" })).score
  } catch (e) {
    return JSON.parse((e as { stdout: string }).stdout).score
  }
}

for (const level of [1, 2, 3]) {
  test(`LONGCTX level ${level}: untouched scores low, the reference solution scores 100%`, () => {
    const dir = mkdtempSync(join(tmpdir(), "longctx-"))
    try {
      execFileSync("python3", [join(bench, "make.py"), "--suite", dir, "--count", "1", "--level", String(level)])
      const repo = join(dir, "task-1"), answers = join(dir, "answers", "task-1")
      assert.ok(score(repo, answers) < 0.1)
      if (level === 3) assert.throws(() => execFileSync("python3", ["unlock.py"], { cwd: repo, stdio: "pipe" }))
      execFileSync("python3", [join(bench, "reference.py"), repo, join(answers, "answers.json")])
      assert.equal(score(repo, answers), 1)
      if (level === 3) {
        // Issues open one at a time; with every fix in place the whole chain opens.
        let opened = 0
        while (!execFileSync("python3", ["unlock.py"], { cwd: repo, encoding: "utf8" }).startsWith("Every")) opened++
        assert.equal(opened, 23)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
