# Experiment log

Newest last. Evidence level per entry, see [README.md](README.md). Costs are this harness's ledger estimates for
DeepSeek V4.1 Flash on OpenCode Go ($100/month allowance); the provider meter agreed to within its rounding (0.2%).

## EXP-001 Verify-gated escalation (observational)
- **Data**: 8 `gm solve` tasks on 2026-12-01 (Rust streaming zip optimizer, its review fixes, a game E2E test,
  a GPU benchmark and its fixes, three harness features). One agent, DeepSeek V4.1 Flash `#low` unless noted.
- **Observed**: every task that succeeded did so in its first low-effort round (6/6 paid, plus 1 free). All three
  escalations to higher effort were caused by defective acceptance checks (a memory measurement that counted the
  parent process; a streaming test missing a required option; an extreme setting that rendered black), not by task
  difficulty. Escalated rounds produced nothing that was used.
- **Decision**: led to EXP-004 and EXP-005. **Threats**: one operator, small tasks, checks written by the same operator.
- **Update (engine CI task)**: a fourth defective check. It required the word "DRY" in dry-run output, a rule the task
  never stated, and failed a correct first round. Running the fixed check on the saved patch passed it at no model cost.
  Tally: 4 of 4 escalations were check defects. A stopped `solve` also left its paid agent running (fixed, d23a074).

## EXP-002 Review-then-fix rounds (observational)
- **Data**: two cases. After the optimizer passed its check, an independent reviewer (Claude) found 3 real bugs the
  check missed (unverified input CRCs, unvalidated `--audio-quality`, same path for two outputs). After the benchmark
  passed, a monitor found 4 problems (cross-filesystem output, fixed load timeout, unconfirmed settings, no camera record).
- **Observed**: both fix rounds passed on the first try, $0.017 and $0.104.
- **Open**: a controlled test of a built-in reviewer (precision with a failing-test requirement) is not done.

## EXP-003 Sandbox red-teaming (observational, security)
- Monitors found three escapes in successive designs: git configuration executed by host-side patch collection;
  OpenCode server password readable from the agent; capabilities retained under pasta allowing remounts. Each was
  fixed and replayed as a regression test (commits c257732, c7d1830, fe1a022). No DeepSeek agent attempted an escape
  in any log reviewed. **Limit**: namespace isolation on a shared kernel; agents keep internet and an access token.

## EXP-004 Checker validation before paid runs (built, not yet evaluated)
- **Change**: `gm check-checker` and `solve --checker-good/--checker-bad` (commit ad8926a).
- **Hypothesis**: validating checks first removes check-caused escalations (EXP-001) at no model cost.
- **Planned evaluation**: re-run the three defective checks from EXP-001 through `check-checker` with the original
  good patches; count how many defects it would have caught. Expected: 2 of 3 (the missing-option bug is caught only
  if a known-good patch exists). **Status**: not run.

## EXP-005 Free-first and same-level retry (built; one observation)
- **Change**: commit 6dcb7de. First verified round on the best qualified free coder; one same-level retry before
  escalation.
- **Observation**: the next harness task (checker testing and trials) was completed entirely by Hy4 Flash Free in one
  round, 82 requests, $0 paid, 130 tests passing; the lead found and fixed one bug in review (trial agents could not
  run commands).
- **Planned evaluation**: `gm trial` on a fixed task set, free model vs DeepSeek `#low`, 3 repeats, paired.
  Primary metric verified pass rate; secondary paid USD and turns per pass; also rate-limit frequency. **Status**: not run.

## EXP-006 Research-first round (built; evaluation pending)
- **Change**: commit 421b4b3, written by Hy4 Flash Free in one round (93 requests, $0 paid). The lead added arXiv
  guidance and stopped a brief from closing its own quote early.
- **Prior evidence**: arXiv 2603.03194 (BeyondSWE) reports search helps partially and unevenly.
- **Hypothesis**: research first raises pass rate on tasks needing outside knowledge, with no gain on self-contained
  tasks. **Planned evaluation**: two task strata (needs outside knowledge / self-contained), research vs no research,
  paired. A secondary, owner-defined test: whether open-ended research independently surfaces a specific technique
  the owner knows of (not disclosed to agents or to the task authors).

## EXP-007 Game data shrinking, 0 A.D. (controlled, small)
- **Method**: Intel N150 iGPU via virgl, OpenGL, skirmish map gallic_highlands_2p, seed fixed, 2 AI, 60 s measured
  after 15 s warm-up, frame caps lifted and confirmed from the engine log, four interleaved rounds per configuration.
- **Results**: optimized data 59.0 fps vs original 57.6 (per-round -7% to +2%: no detectable difference); memory
  708 vs 780 MB (-9%); data 2.0 vs 3.4 GB. Shadows off: +22% to +27% per round, p99 frame time -11%, visible change.
  Post-processing off: -6% to +4%, no gain.
- **Threats**: one map, one camera, observer mode; machine speed drifted up to 40% between sessions (hence interleaving).

## CAL-001 Cost calibration (observational)
- **Suite**: 101 Exercism-derived tasks (Aider polyglot benchmark: Python, JavaScript, Rust), hidden tests, every task
  validated (stub fails, reference passes; 9 tasks dropped because the reference failed here). Split dev 35 / guard 20 /
  held-out 46, seed 20261201. Suite hash `0fac525d1219439d`. Built and frozen by the lead;
  read-only to every agent. **Threat**: Exercism solutions are public and likely in training data (contamination); the
  suite measures relative harness changes, not absolute ability.
- **Run**: 10 dev tasks, DeepSeek V4.1 Flash `#low`, one round, no research. 7/10 pass, $0.0049 per task, 10 steps and
  87 s per task on average. Budget conclusion: money is not the constraint; wall time (about 50 min per 35 tasks) and free
  daily limits are.

## EXP-008 Baseline: current harness on dev (pre-registered 2026-12-01T17:50Z)
- **Arm**: DeepSeek V4.1 Flash `#low`, one round, no research, no free-first (control for every later experiment).
- **Tasks**: all 35 dev tasks, 2 repeats, sequential. **Metrics**: pass rate (primary), paid USD, steps and wall time per
  pass, per-task agreement between repeats (sets the noise floor). **Budget**: $0.50 cap.
