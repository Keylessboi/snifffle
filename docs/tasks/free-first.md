# Task: free models first, smarter retries (harness self-improvement)

You are improving this harness (read README.md, docs/plan.md, src/god/solve.ts, src/router/index.ts,
src/rotation/index.ts, src/plugin/policy.ts first). Dependencies are read-only in `.gm-input/node_modules`:
run `ln -sfn .gm-input/node_modules node_modules` once (it is gitignored), then `npm run -s typecheck` and
`node --test "test/**/*.test.ts"`. Never commit node_modules.

Evidence from the last 8 real runs: every successful task passed in the first low-effort round; every escalation to
higher effort was caused by a broken acceptance check, not by task difficulty; free models were never used.

1. Free-first. In `gm solve`, when a `--verify` command is given and Go is connected, the first round uses the best
   qualified free coder (`rotation.pick("worker", ...)` over connected providers) instead of the paid model.
   If verification fails for real, the next round uses the paid model at level 1, continuing from the free attempt's
   patch (the existing seed mechanism). If the free model hits a rate limit or errors without a patch, move sideways to
   the next free fallback once, then to the paid model; never count that as a difficulty signal.
   Without `--verify`, or with `--no-free-first`, behave as today. Free rounds are never charged against task caps.
   Record in the run log which rounds used a free model.
2. Retry before escalating. After a real verification failure, the next round first stays at the same level with the
   failure output and the previous patch (one same-level retry). Only a second consecutive real failure raises the
   level. Keep the existing rule that a crashed acceptance check stops the run.
3. Tests for all of the above with the existing fake launcher style (no network, no model calls), and update
   README.md and docs/plan.md (section 4/5 status) briefly and accurately.

Keep changes focused. All existing tests must still pass.
