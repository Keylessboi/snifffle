import assert from "node:assert/strict"
import { test } from "node:test"
import { activityOf, analyse, shellParts } from "../src/god/spend.ts"

const shell = (command: string) => activityOf("shell", { command })

test("shell commands are classified by what they run, not by names they mention", () => {
  assert.equal(shell("sed -n '1,200p' /opt/gmcheck/bench.py"), "read files")
  assert.equal(shell("python3 /opt/gmcheck/bench.py --out x"), "benchmark")
  assert.equal(shell("cd /tmp && grep -n scale Foo.cpp"), "search files")
  assert.equal(shell("cat > /tmp/ab.sh <<'EOF'\npython3 /opt/gmcheck/bench.py\nEOF\nbash /tmp/ab.sh"), "benchmark", "a script written then run counts as running it")
  assert.equal(shell("cat > /tmp/notes.txt <<'EOF'\nzipfile curl bench.py\nEOF"), "write & edit", "file content is not a command")
  assert.equal(shell("python3 - <<'EOF'\nimport zipfile\nEOF"), "inspect game data", "a here-document program is judged by its code")
  assert.equal(shell("curl -sL https://example.org -o x"), "web & downloads")
  assert.equal(shell("ps aux | grep pyrogenesis"), "other shell")
  assert.equal(shell("sleep 240; cat /tmp/ab_combo.log"), "waiting on a job", "idling until a background job ends is not reading")
  assert.equal(shell("for i in $(seq 1 90); do grep -q done /tmp/x.log && break; sleep 2; done"), "waiting on a job")
  assert.equal(shell("sleep 2; cat /tmp/x.log"), "read files", "a short pause is not waiting")
  assert.equal(shell("for i in 1 2 3; do python3 /opt/gmcheck/bench.py --out r$i; sleep 5; done"), "benchmark")
  assert.equal(activityOf("read", {}), "read files")
  assert.equal(activityOf("webfetch", {}), "web & downloads")
  assert.deepEqual(shellParts("cd /a && ls; cat b"), ["ls", "cat b"])
})

const at = (s: number) => 1_000_000 + s * 1000
const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n")
const tool = (command: string, start: number, end: number, output: string) =>
  ({ type: "tool_use", timestamp: at(end), part: { type: "tool", tool: "shell", state: { input: { command }, output, time: { start: at(start), end: at(end) } } } })
const finish = (s: number, input: number, cached: number, output: number) =>
  ({ type: "step_finish", timestamp: at(s), part: { type: "step-finish", tokens: { input, output, reasoning: 0, cache: { read: cached, write: 0 } } } })

test("wall time goes to tools by duration and the rest to the model; tokens follow results", () => {
  const spend = analyse(lines(
    { type: "step_start", timestamp: at(0), part: { type: "step-start" } },
    tool("python3 /opt/gmcheck/bench.py", 10, 70, "FPS 60"),
    finish(71, 1000, 0, 50),
    tool("cat big.txt", 80, 81, "x".repeat(9000)),
    finish(82, 100, 1000, 20),
    finish(120, 3000, 2000, 30),
  ))
  const by = Object.fromEntries(spend.activities.map((a) => [a.activity, a]))
  assert.equal(spend.wallSeconds, 120)
  assert.equal(by.benchmark.seconds, 60)
  assert.equal(by["read files"].seconds, 1)
  assert.equal(by.model.seconds, 59)
  assert.deepEqual(spend.totals, { input: 4100, cacheRead: 3000, output: 100, reasoning: 0 })
  assert.equal(by.benchmark.tokens.output, 50, "a step's output belongs to the tool it called")
  assert.equal(by["read files"].tokens.input, 3000, "the next step's new input is the big result")
  assert.equal(spend.heaviest[0]!.what, "cat big.txt")
  const sum = (key: "input" | "cacheRead" | "output") => spend.activities.reduce((n, a) => n + a.tokens[key], 0)
  for (const key of ["input", "cacheRead", "output"] as const) assert.ok(Math.abs(sum(key) - spend.totals[key]) < 1e-6, `${key} shares add up`)
  assert.equal(spend.timeline.length, 2)
  assert.equal(spend.timeline[0]!.benchmark, 50)
})
