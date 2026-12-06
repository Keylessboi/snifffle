import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addExtras, checkExtras } from "../src/god/profile.ts"

function configDir() {
  const dir = mkdtempSync(join(tmpdir(), "gm-extras-"))
  mkdirSync(join(dir, "opencode", "skills", "ours"), { recursive: true })
  writeFileSync(join(dir, "opencode", "opencode.jsonc"), JSON.stringify({ websearch: false }))
  return dir
}
function skillSet(...names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "gm-skillset-"))
  for (const name of names) { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\n---\n`) }
  mkdirSync(join(dir, "not-a-skill"))
  return dir
}

test("plugins must be pinned to an exact version", () => {
  assert.throws(() => checkExtras({ plugins: ["oh-my-opencode"] }), /exact version/)
  assert.throws(() => checkExtras({ plugins: [mkdtempSync(join(tmpdir(), "gm-noindex-"))] }), /index\.js/)
  assert.throws(() => checkExtras({ plugins: ["oh-my-opencode@latest"] }), /exact version/)
  assert.throws(() => checkExtras({ plugins: ["oh-my-opencode@^5.1.0"] }), /exact version/)
  checkExtras({ plugins: ["oh-my-opencode@5.1.92", "@scope/pkg@1.0.0"] })
})

test("extra skills are copied in, plugins land in the config, settings files are copied by name", () => {
  const dir = configDir()
  const settings = join(mkdtempSync(join(tmpdir(), "gm-file-")), "plugin-settings.json")
  writeFileSync(settings, "{}")
  const local = mkdtempSync(join(tmpdir(), "gm-localplugin-"))
  writeFileSync(join(local, "index.js"), "export default {}")
  mkdirSync(join(local, ".git"))
  addExtras(dir, { skills: [skillSet("plan", "tdd")], plugins: ["x-plugin@1.2.3", local], files: [settings] })
  assert.ok(existsSync(join(dir, "opencode", "skills", "plan", "SKILL.md")))
  assert.ok(existsSync(join(dir, "opencode", "skills", "tdd", "SKILL.md")))
  assert.ok(!existsSync(join(dir, "opencode", "skills", "not-a-skill")))
  assert.ok(existsSync(join(dir, "opencode", "plugin-settings.json")))
  const config = JSON.parse(readFileSync(join(dir, "opencode", "opencode.jsonc"), "utf8"))
  const copied = join(dir, "opencode", "extra-plugins", local.split("/").pop()!)
  assert.deepEqual(config, { websearch: false, plugins: ["x-plugin@1.2.3", copied] })
  assert.ok(existsSync(join(copied, "index.js")))
  assert.ok(!existsSync(join(copied, ".git")))
})

test("an extra skill may not replace one of ours, and a folder without skills is refused", () => {
  assert.throws(() => addExtras(configDir(), { skills: [skillSet("ours")] }), /clashes/)
  assert.throws(() => checkExtras({ skills: [mkdtempSync(join(tmpdir(), "gm-empty-"))] }), /no skill folders/)
})

test("home extras are copied into the profile's home folder", () => {
  const dir = configDir()
  const home = mkdtempSync(join(tmpdir(), "gm-home-"))
  const src = mkdtempSync(join(tmpdir(), "gm-homesrc-"))
  mkdirSync(join(src, ".omo")); writeFileSync(join(src, ".omo", "omo.jsonc"), "{}")
  addExtras(dir, { home: [src] }, home)
  assert.ok(existsSync(join(home, ".omo", "omo.jsonc")))
})

test("a *.merge.json profile file is merged into opencode.jsonc instead of replacing it", () => {
  const dir = configDir()
  const arm = join(mkdtempSync(join(tmpdir(), "gm-arm-")), "limit.merge.json")
  writeFileSync(arm, JSON.stringify({ compaction: { auto: true }, provider: { "opencode-go": { models: { m: { limit: { context: 65536 } } } } } }))
  addExtras(dir, { files: [arm] })
  const config = JSON.parse(readFileSync(join(dir, "opencode", "opencode.jsonc"), "utf8"))
  assert.deepEqual(config, { websearch: false, compaction: { auto: true }, provider: { "opencode-go": { models: { m: { limit: { context: 65536 } } } } } })
  assert.ok(!existsSync(join(dir, "opencode", "limit.merge.json")))
})
