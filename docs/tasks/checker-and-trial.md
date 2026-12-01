# Task: test checkers before paying, and a free-model coding trial

Read README.md, docs/plan.md, src/cli.ts, src/god/runner.ts (runRound, verifyOnly, seedPatch), src/god/solve.ts and
src/runlog.ts first. Dependencies are read-only in `.gm-input/node_modules`: `ln -sfn .gm-input/node_modules node_modules`
once (gitignored), then `npm run -s typecheck` and `node --test "test/**/*.test.ts"`.

Evidence: in eight real runs, broken acceptance checks caused every pointless paid escalation (two rejected correct
work, one missed a real bug).

1. `gm check-checker --repo DIR --verify CMD --good PATCH [--bad PATCH]... [same sandbox/mount/input/gpu options as
   verify]`: runs the check on the good patch and on each bad patch with `verifyOnly` (no model calls). Passes only if
   the good patch verifies and every bad patch fails; prints a table and exits non-zero otherwise. Also always checks
   that the unmodified repository fails (a check that passes on no change is useless).
2. `gm solve ... --checker-good PATCH [--checker-bad PATCH]...`: runs that validation first and refuses to start any
   model round if it fails.
3. `gm trial --tasks FILE.json --model provider/id [--repeats N] [--label TEXT]`: FILE.json lists tasks, each with repo,
   prompt, verify, and optional seed/inputs/verifyRo/mounts/gpu. For each task and repeat it runs one round with that
   exact model (no escalation, no free-first, at most one agent), records the result in the run log with the label, and
   prints per-task pass/fail, cost (0 for free models), steps and wall time, plus totals. A free model's rate limit is
   recorded as "limited", not as a failure. Never apply patches during a trial.
4. Tests with the fake launcher style (no network, no model calls) for all three, and short README updates.

Keep changes focused; all existing tests must pass.
