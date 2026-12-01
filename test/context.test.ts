import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { capToolOutput, createSavingsStats, dedupeToolResults, writeSpill } from "../src/context/index.ts"

const root = mkdtempSync(join(tmpdir(), "gm-context-"))
after(() => rmSync(root, { recursive: true, force: true }))
const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

const log = (() => {
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i} ok`)
  lines[0] = "HEAD-MARK"
  lines[700] = "TypeError: cannot read properties of undefined"
  lines[1300] = "  FAILED tests/x.py::test_y - AssertionError"
  lines[1999] = "TAIL-MARK"
  return lines.join("\n")
})()

test("short output is untouched, including at the exact limit", () => {
  assert.deepEqual(capToolOutput("abc", { maxChars: 3 }), { text: "abc", truncated: false, originalChars: 3, savedChars: 0 })
  assert.equal(capToolOutput("", { maxChars: 1 }).text, "")
})

test("cap keeps head, tail and middle errors, says what was cut, and spills privately", () => {
  const spillDir = join(root, "spill")
  const r = capToolOutput(log, { maxChars: 3000, spillDir })
  assert.ok(r.truncated && r.text.length <= 3000)
  for (const want of ["HEAD-MARK", "TAIL-MARK", "L701: TypeError", "L1301:   FAILED", "chars cut"]) assert.ok(r.text.includes(want), want)
  assert.equal(r.savedChars, log.length - r.text.length)
  assert.equal(dirname(r.spillPath!), spillDir)
  assert.ok(r.text.includes(r.spillPath!))
  assert.equal(readFileSync(r.spillPath!, "utf8"), log)
  assert.equal(statSync(r.spillPath!).mode & 0o777, 0o600)
  assert.equal(statSync(spillDir).mode & 0o777, 0o700)
  assert.deepEqual(capToolOutput(log, { maxChars: 3000, spillDir }), r)
  assert.equal(readdirSync(spillDir).length, 1)
  assert.equal(capToolOutput(r.text, { maxChars: 3000, spillDir }).truncated, false)
})

test("cap respects maxChars at every size and never splits a surrogate pair", () => {
  const inputs = [log, "x".repeat(50_000), "\u{1F600}".repeat(5000), "a" + "\u{1F600}".repeat(5000), ("error " + "\u{1F600}".repeat(400) + "\n").repeat(40)]
  for (const input of inputs) {
    for (const maxChars of [1, 2, 13, 14, 40, 99, 100, 101, 200, 333, 1000, 1001, 4096]) {
      const r = capToolOutput(input, { maxChars })
      assert.ok(r.text.length <= maxChars, `${r.text.length} > ${maxChars}`)
      assert.ok(!loneSurrogate.test(r.text), `surrogate split at ${maxChars}`)
    }
  }
})

test("many error lines keep both the first and the last of the cut region", () => {
  const input = ["a".repeat(900), ...Array.from({ length: 500 }, (_, i) => `error number ${i};`), "b".repeat(900)].join("\n")
  const r = capToolOutput(input, { maxChars: 2000 })
  assert.ok(r.text.length <= 2000)
  assert.ok(r.text.includes("error number 0;") && r.text.includes("error number 499;"))
  assert.ok(r.text.includes("not saved"))
})

test("invalid maxChars is a programming error", () => {
  for (const maxChars of [0, -1, 1.5, Number.NaN]) assert.throws(() => capToolOutput("abc", { maxChars }), RangeError)
})

test("spill refuses a planted symlink and a failed spill is reported honestly", () => {
  const dir = join(root, "planted")
  const path = writeSpill(dir, "secret-content")!
  unlinkSync(path)
  const victim = join(root, "victim")
  writeFileSync(victim, "untouched")
  symlinkSync(victim, path)
  assert.equal(writeSpill(dir, "secret-content"), undefined)
  assert.equal(readFileSync(victim, "utf8"), "untouched")
  const r = capToolOutput(log, { maxChars: 500, spillDir: join(victim, "not-a-dir") })
  assert.ok(r.spillPath === undefined && r.text.includes("not saved"))
  const odd = "\ud800" + "q".repeat(100)
  assert.equal(writeSpill(dir, odd), writeSpill(dir, odd))
  assert.ok(writeSpill(dir, odd))
})

const big = "same output ".repeat(100)
const other = "other output ".repeat(100)
const result = (id: string, value: string, extra: object = {}) =>
  ({ type: "tool-result", id, name: "read", result: { type: "text", value }, providerExecuted: false, ...extra })
const tool = (...content: object[]) => ({ role: "tool", content })
const values = (r: { messages: unknown[] }) =>
  (r.messages as ReturnType<typeof tool>[]).filter((m) => m.role === "tool")
    .flatMap((m) => m.content as ReturnType<typeof result>[]).map((p) => p.result.value)

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value) }
  return value
}

test("later duplicates become pointers; the first and the input stay intact", () => {
  const history = deepFreeze([
    { role: "user", content: [{ type: "text", text: big }] },
    tool(result("c1", big)),
    { role: "assistant", content: [{ type: "text", text: big }] },
    tool(result("c2", big), result("c3", other)),
    tool(result("c4", big), result("c5", other)),
  ])
  const r = dedupeToolResults(history, { minChars: 800 })
  const v = values(r)
  assert.equal(v[0], big)
  assert.ok(v[1]!.includes('"c1"') && v[3]!.includes('"c1"') && v[4]!.includes('"c3"'))
  assert.equal(v[2], other)
  assert.equal(r.messages[0], history[0])
  assert.equal(r.messages[1], history[1])
  assert.equal(r.messages[2], history[2])
  assert.equal(r.savedChars, JSON.stringify(history).length - JSON.stringify(r.messages).length +
    [v[1]!, v[3]!, v[4]!].reduce((n, p) => n + JSON.stringify(p).length - 2 - p.length, 0))
})

test("transform(history[:n]) is a byte-exact prefix of transform(history)", () => {
  // Deterministic pseudo-random histories with reused ids, odd shapes and repeated values.
  let seed = 7
  const rand = (k: number) => (seed = (seed * 48271) % 2147483647) % k
  const pool = [big, other, big + "!", "tiny", "tiny"]
  for (let run = 0; run < 200; run++) {
    const history = Array.from({ length: 12 }, () => tool(...Array.from({ length: 1 + rand(3) }, () =>
      result(`c${rand(8)}`, pool[rand(pool.length)]!, rand(6) === 0 ? { providerExecuted: true } : {}))))
    const full = dedupeToolResults(history, { minChars: 800 }).messages
    assert.deepEqual(dedupeToolResults(history, { minChars: 800 }).messages, full)
    for (let n = 0; n <= history.length; n++) {
      assert.equal(JSON.stringify(dedupeToolResults(history.slice(0, n), { minChars: 800 }).messages), JSON.stringify(full.slice(0, n)))
    }
  }
})

test("other result shapes, short values, provider-executed and ambiguous ids are left alone", () => {
  const odd = [
    result("a", "x", { result: { type: "error", value: big } }),
    result("b", "x", { result: { type: "json", value: { big } } }),
    result("c", "x", { result: big }),
    result("d", "x", { result: null }),
  ]
  const history = [tool(...odd), tool(...odd), tool(result("p", big, { providerExecuted: true })), tool(result("q", big, { providerExecuted: true })),
    null, "junk", { role: "tool", content: "not an array" }]
  const r = dedupeToolResults(history, { minChars: 1 })
  assert.equal(r.savedChars, 0)
  r.messages.forEach((m, i) => assert.equal(m, history[i]))

  assert.equal(dedupeToolResults([tool(result("1", "abc")), tool(result("2", "abc"))], { minChars: 800 }).savedChars, 0)
  assert.equal(dedupeToolResults([tool(result("1", "abc")), tool(result("2", "abc"))], { minChars: 1 }).savedChars, 0, "pointer longer than value")
  // "dup" already names another result, so it cannot be pointed at.
  const reused = dedupeToolResults([tool(result("dup", other)), tool(result("dup", big)), tool(result("z", big))], { minChars: 800 })
  assert.equal(values(reused)[2], big)
  assert.equal(dedupeToolResults([tool(result("s", big)), tool(result("s", big))], { minChars: 800 }).savedChars, 0)
})

test("savings stats count capped results once and keep per-request figures separate", () => {
  const stats = createSavingsStats()
  stats.addCap(capToolOutput("short", { maxChars: 100 }))
  const cap = capToolOutput(log, { maxChars: 1000 })
  stats.addCap(cap)
  stats.addDedupe({ savedChars: 50 })
  stats.addDedupe({ savedChars: 70 })
  assert.deepEqual(stats.snapshot(), {
    outputsCapped: 1, capSavedChars: cap.savedChars, dedupeRequests: 2, lastDedupeSavedChars: 70, dedupeCharsNotSentTotal: 120,
  })
})
