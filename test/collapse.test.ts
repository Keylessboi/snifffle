import assert from "node:assert/strict"
import { test } from "node:test"
import { applyCollapses, collapse, DEFAULT_COLLAPSE, newCollapseState, recall, usageNote } from "../src/context/collapse.ts"

class Msg { role: string; content: unknown; constructor(role: string, content: unknown) { this.role = role; this.content = content } }
const user = (text: string) => new Msg("user", [{ type: "text", text }])
const call = (id: string) => new Msg("assistant", [{ type: "tool-call", id, name: "read", input: { path: id } }])
const result = (id: string, value: string) => new Msg("tool", [{ type: "tool-result", id, name: "read", result: { type: "text", value } }])

// task, then five read steps, then the newest step
function history(size = 400): Msg[] {
  const out: Msg[] = [user("TASK: fix the bug; never edit legacy/")]
  for (let k = 0; k < 6; k++) out.push(call(`f${k}`), result(`f${k}`, `content ${k} `.repeat(size)))
  return out
}
const texts = (m: unknown[]) => JSON.stringify(m)
const settings = { ...DEFAULT_COLLAPSE, budgetTokens: 1_000_000 }

test("tags user and assistant messages by history index; tool results are untouched", () => {
  const h = history(1)
  const out = applyCollapses(h, newCollapseState(), settings)
  assert.equal(out.length, h.length)
  assert.deepEqual((out[0] as any).content[0], { type: "text", text: "[#0]" })
  assert.deepEqual((out[1] as any).content[0], { type: "text", text: "[#1]" })
  assert.equal(out[2], h[2])
  assert.ok(out[1] instanceof Msg, "keeps the message class")
  assert.equal((h[1] as any).content.length, 1, "does not mutate the original")
})

test("the request is byte-identical across calls, so the cached prefix holds", () => {
  const state = newCollapseState()
  const h = history(1)
  const a = texts(applyCollapses(h, state, settings))
  assert.equal(collapse(state, 1, 3, "read f0 and f1: nothing relevant").ok, true)
  const b = texts(applyCollapses(h, state, settings))
  const c = texts(applyCollapses([...h, call("f9")], state, settings))
  assert.notEqual(a, b)
  assert.ok(c.startsWith(b.slice(0, -1)), "a new message only appends")
})

test("collapse replaces a range plus its trailing tool results with the summary", () => {
  const state = newCollapseState()
  const h = history(1)
  applyCollapses(h, state, settings)
  const r = collapse(state, 3, 5, "f1 and f2 read; bug is in f2 line 4")
  assert.equal(r.ok, true, r.message)
  const out = applyCollapses(h, state, settings)
  assert.equal(out.length, h.length - 3)
  assert.match((out[3] as any).content[0].text, /^\[#3\.\.6 collapsed by you/)
  assert.match((out[3] as any).content[0].text, /bug is in f2 line 4/)
  assert.deepEqual((out[4] as any).content[0], { type: "text", text: "[#7]" })
})

test("collapse refuses the task message, the newest step, partial overlaps and empty summaries", () => {
  const state = newCollapseState()
  applyCollapses(history(1), state, settings)
  assert.equal(collapse(state, 0, 3, "x").ok, false)
  assert.equal(collapse(state, 1, 11, "x").ok, false)
  assert.equal(collapse(state, 2, 3, "x").ok, false, "tool results are not tags")
  assert.equal(collapse(state, 1, 3, " ").ok, false)
  assert.equal(collapse(state, 3, 5, "a").ok, true)
  assert.equal(collapse(state, 5, 7, "b").ok, false)
  assert.equal(collapse(state, 3, 5, "b").ok, false)
  const wide = collapse(state, 1, 7, "c")
  assert.equal(wide.ok, true, wide.message)
  assert.equal(state.collapses.length, 1)
  assert.equal(state.collapses[0]!.summary, "a\nc")
})

test("recall returns the originals behind a collapse", () => {
  const state = newCollapseState()
  applyCollapses(history(1), state, settings)
  collapse(state, 3, 5, "s")
  const text = recall(state, "3", settings)
  assert.match(text, /\[#3\] --- assistant/)
  assert.match(text, /\[#6\] --- tool\ntool result read: content 2/)
  assert.doesNotMatch(text, /content 3/)
  assert.match(recall(state, "nope", settings), /give a tag/)
  assert.match(recall({ ...state }, "1..1", { ...settings, maxRecallChars: 10 }), /cut at 10 characters/)
})

test("over budget, the oldest stretch after the task is dropped and stays recallable", () => {
  const state = newCollapseState()
  const h = history(400)
  const tight = { ...DEFAULT_COLLAPSE, budgetTokens: 7_000 }
  const out = applyCollapses(h, state, tight)
  assert.ok(state.lastTokens <= tight.budgetTokens, `${state.lastTokens}`)
  assert.match((out[1] as any).content[0].text, /dropped automatically/)
  assert.match((out[0] as any).content[1].text, /TASK/)
  assert.match(recall(state, String(state.collapses[0]!.from), tight), /content 0/)
  // Stable on the next request.
  assert.equal(texts(applyCollapses(h, state, tight)), texts(out))
})

test("usage note appears from the indicator share and nudges near the limit", () => {
  const state = newCollapseState()
  state.lastTokens = 10_000
  assert.equal(usageNote(state, { ...DEFAULT_COLLAPSE, budgetTokens: 65_536 }), null)
  state.lastTokens = 40_000
  assert.match(usageNote(state, DEFAULT_COLLAPSE)!, /^\[context: about 61% of the 64K budget in use\]$/)
  state.lastTokens = 60_000
  assert.match(usageNote(state, DEFAULT_COLLAPSE)!, /context_collapse/)
})

test("the budget counts the system prompt and tool definitions too", () => {
  const h = history(400)
  const plain = newCollapseState()
  applyCollapses(h, plain, { ...DEFAULT_COLLAPSE, budgetTokens: 1_000_000 })
  const withFixed = newCollapseState()
  applyCollapses(h, withFixed, { ...DEFAULT_COLLAPSE, budgetTokens: plain.lastTokens + 500 }, 3 * 2000)
  assert.ok(withFixed.collapses.some((c) => c.automatic), "2000 fixed tokens push it over the budget")
  assert.ok(withFixed.lastTokens <= plain.lastTokens + 500)
})
