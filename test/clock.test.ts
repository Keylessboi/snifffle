import assert from "node:assert/strict"
import { test } from "node:test"
import { clampShellTimeout, clockFromEnv, clockNote } from "../src/plugin/clock.ts"

const MIN = 60_000
const clock = { startedMs: 0, deadlineMs: 90 * MIN }

test("the clock is read only from a complete, sane pair of variables", () => {
  assert.deepEqual(clockFromEnv({ GODMODE_STARTED_MS: "10", GODMODE_DEADLINE_MS: "20" }), { startedMs: 10, deadlineMs: 20 })
  assert.equal(clockFromEnv({ GODMODE_STARTED_MS: "10" }), null)
  assert.equal(clockFromEnv({ GODMODE_STARTED_MS: "20", GODMODE_DEADLINE_MS: "10" }), null)
})

test("notes come once per tenth of the budget, then at every call in the last fifth", () => {
  assert.equal(clockNote(clock, 5 * MIN, 0), null, "nothing in the first tenth")
  const first = clockNote(clock, 10 * MIN, 0)!
  assert.equal(first.bucket, 10)
  assert.match(first.text, /10 of 90 min used, about 80 min left/)
  assert.match(first.text, /Only what is in your working directory/)
  assert.equal(clockNote(clock, 12 * MIN, first.bucket), null, "no repeat inside the same tenth")
  const late = clockNote(clock, 75 * MIN, 70)!
  assert.match(late.text, /Stop exploring/)
  const later = clockNote(clock, 76 * MIN, late.bucket)
  assert.ok(later && later.bucket > late.bucket, "each later percent gets a new note")
})

test("long shell timeouts are capped, and never run past the deadline", () => {
  assert.deepEqual(clampShellTimeout({ command: "x", timeout: 1_800_000 }, 5 * MIN, null, 0), { command: "x", timeout: 5 * MIN })
  assert.deepEqual(clampShellTimeout({ command: "x", timeout: 60_000 }, 5 * MIN, null, 0), { command: "x", timeout: 60_000 })
  assert.deepEqual(clampShellTimeout({ command: "x" }, 5 * MIN, null, 0), { command: "x" }, "the tool's default is left alone")
  assert.deepEqual(clampShellTimeout({ command: "x", timeout: 4 * MIN }, 5 * MIN, clock, 87 * MIN), { command: "x", timeout: 2 * MIN })
  assert.equal(clampShellTimeout(null, 5 * MIN, null, 0), null)
})
