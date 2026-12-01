# Experiment protocol

Every change to the harness's behaviour gets an entry in [log.md](log.md), written so the work could support a paper:
enough to reproduce it, judge it, and see what failed.

## Before running (pre-registration)
Write the entry first, then commit it before any evaluation run:
- **Hypothesis**: the change and the effect expected, in one sentence.
- **Change**: commit of the harness before and after; config differences.
- **Arms**: what is compared. Always include the current harness as the control.
- **Tasks**: the task set (file and hash). Tuning tasks and held-out tasks are listed separately and never mixed.
  A held-out task is never used to design or tune the change.
- **Checks**: every acceptance check must pass `gm check-checker` (fails on no change, passes a known-good patch,
  fails known-bad patches) before any paid run.
- **Primary metric** (one) and secondary metrics. Defaults: verified pass rate (primary), paid USD per verified
  pass, model turns per verified pass, wall time, cache-hit rate, review findings per pass.
- **Repeats and order**: repeats per task per arm; arms alternate (ABAB) because machine speed drifts.
- **Analysis**: paired by task. Pass/fail by exact McNemar test; continuous metrics by paired bootstrap 95% CI.
  State the smallest effect that would matter, and accept a change only if the CI excludes harm larger than it.
- **Stopping rule** and **budget** (USD cap) for the experiment.

## After running
Append, never rewrite: raw results location (run ids in the run log), the analysis output, deviations from the plan,
the decision (keep / revert / inconclusive), and threats to validity. Negative and inconclusive results stay in the log.

## Evidence levels
- **Controlled**: pre-registered, paired, repeated, analysed as above.
- **Observational**: real runs without a control arm. Useful for hypotheses, never for claims of improvement.
- **Anecdote**: a single run. Report it as such.

## Recording
Each run records harness commit, model and effort per round, free/paid, tokens, cost, turns, wall time, verify result,
and the owner's verdict (`gm accept/reject`). Use `gm trial --label EXP-NNN-arm` so runs group by experiment.
