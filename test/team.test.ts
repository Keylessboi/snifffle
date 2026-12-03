import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { TEAM_AGENT, workerPrompt } from "../src/god/runner.ts"

test("a solo worker gets no team note; a lead gets one naming the helper agent and its limit", () => {
  assert.doesNotMatch(workerPrompt("Do X.", "agent-1", 1), /task tool/)
  const lead = workerPrompt("Do X.", "agent-1", 1, undefined, [], false, undefined, undefined, 3)
  assert.match(lead, /up to 3 helpers/)
  assert.match(lead, new RegExp(`subagent type ${TEAM_AGENT}`))
  assert.match(lead, /You alone run benchmarks/)
})

test("the helper agent cannot run timing jobs, use git, or start helpers", () => {
  const text = readFileSync(join(import.meta.dirname, "..", ".opencode", "agents", `${TEAM_AGENT}.md`), "utf8")
  const head = text.slice(0, text.indexOf("\n---", 4))
  assert.match(head, /mode: subagent/)
  for (const pattern of ["*bench*", "*perfcheck*", "*pyrogenesis*", "git *"])
    assert.match(head, new RegExp(`resource: "${pattern.replace(/[*]/g, "\\*")}"\\n    effect: deny`))
  assert.match(head, /action: subagent\n    resource: "\*"\n    effect: deny/)
})
