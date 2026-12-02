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
- **Result (suite v1, hidden tests)**: 44/70 runs pass (62.9%), each repeat 22/35. Per task: 18 pass both, 8 split,
  9 fail both. Agreement between repeats 27/35 (77%), so a single 35-task pass has a noise floor of roughly ±4 tasks.
  Paid $0.383 in total ($0.0055 per run), 693 steps, 84 min of wall time.
- **Failure audit (lead)**: every failing verify log was read. Most failures did not reflect ability: the hidden tests
  required details that TASK.md never stated. Examples: exact error-message strings (JS phone-number, forth, bowling,
  queen-attack, state-of-tic-tac-toe), output formats (`(223)-456-7890`, trailing newlines in grep), and in
  resistor-color-trio the stub declares `label()` as a method while the tests read `.label` as a property, which
  cannot be solved without seeing the tests. **Check defect 6** (lead-owned): the suite measured guessing of unstated
  test details. Aider's polyglot benchmark, the source of these exercises, shows the model the test files.
- **Check defect 5** (logged late): the engine-CI static check passed on an unmodified repository, so it could not
  tell a fix from no change. Found by `check-checker`-style reasoning, after the run.
- **Decision**: EXP-008 v1 is kept as recorded but is **not used as a control**. Suite v2 (below) replaces it before
  any comparison was made, so no candidate was judged against v1.

## SUITE-v2 Visible tests (lead change to the frozen evaluator, 2026-12-01)
- **Change**: each task repository now contains its test files, and TASK.md says that grading runs a frozen copy of
  the same tests (edits to test files are discarded, because the grader copies the hidden copy over them). Splits,
  tasks, reference patches and the grader are unchanged. v1 is archived next to v2 for reproducibility.
- **Validation**: every task re-checked (stub fails, reference passes). The same 9 tasks are excluded as in v1; the 101
  kept tasks are valid. Suite v2 hash `05bc94f8a57d288b`.
- **Validator defect (lead tooling)**: the first v2 validation reported 18 extra Rust tasks whose stub "passed". The
  host validator shares one cargo build directory and copies files with their old timestamps, so cargo reused a
  reference build. Clearing the directory per run fixed it. Real grading was not affected: each verify runs in the
  sandbox with a private, empty `/tmp`.
- **Why now**: no generation-1 candidate had been run, so the change cannot favour any arm. EXP-008 is re-run on v2
  as EXP-008b with the same pre-registered design.

## EXP-008b Baseline on suite v2 (pre-registered 2026-12-01T20:10Z)
- Same design as EXP-008 (DeepSeek V4.1 Flash `#low`, one round, no research, 35 dev tasks × 2, $0.50 cap), on suite v2.
  This is the control for generation 1.

## Generation 1 arms (pre-registered 2026-12-01T20:10Z; each run after EXP-008b, one at a time)
- **EXP-009 Research first**: as EXP-008b plus a read-only research round before the build round (`--research on`).
  Hypothesis: briefs help on tasks with unfamiliar rules. Prediction: small or no gain on Exercism tasks (likely in
  training data), at roughly 2× cost. Budget $1.50.
- **EXP-010 High effort**: as EXP-008b with `--effort high`. Hypothesis: more reasoning per step fixes edge-case
  failures. Budget $1.50.
- **Analysis (all arms)**: per-task pass counts (0–2) paired with EXP-008b; exact sign test on tasks that differ,
  Holm-corrected across arms in the generation; cost and wall time per pass reported next to it. A candidate goes to the
  guard split (20 tasks) only if it gains at least 3 net tasks without raising cost per pass by more than 3×.
  Promotion to default needs the owner's verdict (docs/rsi.md, gate 3).

## EXP-011 Compiler builds of the 0 A.D. engine (controlled, small)
- **Change**: the engine built from verified source on GitHub Actions in three variants: `baseline` (upstream flags,
  debug info), `native` (minimal flags, tuned for the build machine's x86-64 level), `lto` (plus link-time
  optimisation). Compared with Debian's packaged engine, same optimized data, same map, GPU (virgl), 60 s per run,
  interleaved over 3 rounds.
- **Result**: mean FPS Debian 80.9, baseline 77.0, native 77.1, lto 77.1. Per-round change against Debian: baseline
  -10% to +1%, native -15% to +9%, lto -17% to +8%. Memory 712–719 MB everywhere. Machine speed fell from 94 to 64 FPS
  across the rounds, larger than any build effect. **Conclusion**: no measurable gain from compiler flags; frame time
  is bound by the GPU and the virtualised driver, not by engine CPU code. The FPS goal needs rendering or data changes.
  Side result: the LTO binary is 6.5 MB against 375 MB for the debug build.
- **Lead error**: the first attempt timed out on every CI build (2.25 h, no model cost). The CI builds look for game
  data beside the binary (`../data`), not in `/usr/share/games/0ad`, and the lead skipped a short start-up test before
  the long run. A 10-second smoke run now comes first.

## EXP-008b result and generation 1 (2026-12-02)
- **Result (suite v2, visible tests)**: 70/70 runs pass (100%), both repeats 35/35. $0.257 in total ($0.0037 per run),
  median 8 steps and 38 s per run (longest 108 s). Against v1 on the same tasks and model: 63% → 100%, and cost per run
  -33%. Showing the agent the tests, so it can run them, was worth more than any harness change measured so far.
- **Ceiling**: the dev split is saturated, so it cannot show a pass-rate gain. Research-first and high effort can only
  add cost on it. **Decision**: EXP-009 and EXP-010 are not run on this suite (no model spend); they move to a harder
  suite (to build: multi-file tasks with stated specifications, where the baseline passes 30–70%).
- **Harness lesson for real tasks**: when a task has tests or can have them, put them where the agent can run them;
  when it has none, have the agent write them first. Grading still uses a copy the agent cannot change.
- **Lead error**: the overnight queue never started EXP-009: its wait loop looked for the baseline by a name that also
  appeared in the loop's own command line, so it waited on itself. No cost; noticed in the morning.
