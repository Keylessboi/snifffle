import assert from "node:assert/strict"
import { mkdtempSync, rmSync, symlinkSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createWorkspace, tasksFor } from "../src/rotation/probes.ts"

const task = tasksFor({ tools: false } as never)[0]!

test("probe folders are reused, never shared while busy, and stale ones are reclaimed", () => {
  const base = mkdtempSync(join(tmpdir(), "gm-slots-"))
  const first = createWorkspace(task, base)
  const second = createWorkspace(task, base)
  assert.notEqual(first, second)
  rmSync(first, { recursive: true })
  assert.equal(createWorkspace(task, base), first)
  const old = new Date(Date.now() - 3_600_000)
  utimesSync(first, old, old)
  assert.equal(createWorkspace(task, base), first)
})

test("a planted symlink is skipped rather than followed or removed", () => {
  const base = mkdtempSync(join(tmpdir(), "gm-slots-"))
  const user = process.getuid?.() ?? 0
  symlinkSync(tmpdir(), join(base, `godmode-probe-${user}-1`))
  assert.ok(createWorkspace(task, base).endsWith("-2"))
})
