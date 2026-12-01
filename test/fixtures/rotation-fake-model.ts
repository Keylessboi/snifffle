// A fake model that solves the real probe prompts, so tests exercise the real graders.
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ProbeRunRequest } from "../../src/rotation/index.ts"

/** weak: capability names to fail; "half-reasoning" fails one of the two reasoning questions. */
export function smartReply({ prompt, dir }: ProbeRunRequest, weak: string[] = []) {
  const read = (path: string) => readFileSync(join(dir, path), "utf8")
  if (prompt.includes("pointer.txt")) {
    const token = /TOKEN=(\S+)/.exec(read(read("pointer.txt").trim()))![1]!
    const value = /\[worker\] section only to (\d+)/.exec(prompt)![1]!
    const [head, tail] = read("settings.ini").split("[worker]") as [string, string]
    if (!weak.includes("edit")) writeFileSync(join(dir, "settings.ini"), `${head}[worker]${tail.replace(/max_retries = \d+/, `max_retries = ${value}`)}`)
    return {
      text: `ANSWER: ${weak.includes("tools") ? "unknown" : token}`,
      toolCalls: weak.includes("tools") ? [] : [{ tool: "read", status: "completed" }],
    }
  }
  const [, start, steps, add, sub] = /Start with x = (\d+)\. Repeat (\d+) times: if x is even, set x to x\/2 \+ (\d+); otherwise set x to 3\*x - (\d+)/.exec(prompt)!.map(Number) as number[]
  let x = start!
  for (let i = 0; i < steps!; i++) x = x % 2 === 0 ? x / 2 + add! : 3 * x - sub!

  const next = new Map([...prompt.matchAll(/(\w+) finished directly before (\w+)\./g)].map((m) => [m[1]!, m[2]!]))
  let person = [...next.keys()].find((name) => ![...next.values()].includes(name))!
  const position = Number(/finished in position (\d+) \(/.exec(prompt)![1])
  for (let i = 1; i < position; i++) person = next.get(person)!

  const [, service, minutes] = /The (\S+) service was unavailable for (\d+) minutes/.exec(prompt)!
  const component = /faulty (\w+) on the primary host/.exec(prompt)![1]
  const [, customer, id, a, b, c, express] = /Text: "(.+?) placed order number (\d+) for a (\w+), a (\w+) and a (\w+)\. They (paid for|declined)/.exec(prompt)!
  const [, list, letter] = /From the list \[(.+?)\], keep only words starting with "(\w)"/.exec(prompt)!
  const rules = list!.split(", ").filter((w) => w.startsWith(letter!)).sort().reverse().join("|").toUpperCase()
  const record = { order_id: Number(id), customer, express: express === "paid for", items: [a, b, c] }
  const noReasoning = weak.includes("reasoning")
  return {
    text: [
      `R1: ${noReasoning ? -1 : x}`,
      `R2: ${noReasoning || weak.includes("half-reasoning") ? "Nobody" : person}`,
      `SUM: ${weak.includes("summarize") ? "Something broke." : `${service} was down ${minutes} minutes due to a faulty ${component}.`}`,
      `JSON: ${weak.includes("structured") ? "{oops" : JSON.stringify(record)}`,
      `RULES: ${weak.includes("instruction") ? "no" : rules}`,
      ...(weak.includes("instruction") ? ["Hope that helps!"] : []),
    ].join("\n"),
    toolCalls: [],
  }
}
