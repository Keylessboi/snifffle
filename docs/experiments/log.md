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

## PERF-CHECK Acceptance check for open-ended 0 A.D. optimization (lead-owned, 2026-12-02)
- **Design**: the candidate may ship an overlay mod (`gmperf`) and engine settings only; simulation and map files and
  anything that pauses or slows the simulation are refused. FPS: interleaved 60 s runs (untouched vs candidate,
  alternating order); gain = geometric mean of per-round ratios; pass needs +10% overall and +3% in every round.
  Visual: one frame each, paused by a lead mod at simulation time 10 s, SSIM ≥ 0.97. Runs on a headless Weston GL
  compositor on the GPU, so nothing appears on the owner's screen.
- **Calibration**: untouched vs untouched SSIM 0.986–0.989. Shadows off: +40.9% FPS (rounds +52.6%, +30.0%),
  SSIM 0.923 → recorded as performance mode, fails. No-op mod: −2.5% (rounds −11.0%, +6.7%), SSIM 0.989 → fails.
  Per-round noise is about ±11%, hence the per-round minimum; any pass is re-confirmed with 6 rounds.
- **Why a paused frame**: unpaused screenshots varied 0.93–0.98 SSIM from unit motion alone, overlapping a real visual
  change (0.91). Pausing separates them (0.986 vs 0.915).

## PERF-1 Open-ended optimization, run 1 (2026-12-02, 11:36–14:45Z)
- **Setup**: `gm solve` with research on, 3 rounds, task cap $3, 60 min per agent, the open-ended brief (goal,
  measurement and limits only; no method named).
- **Result**: fail; no round left a change in the repository, so the check had nothing to judge. Cost $0.04
  (rounds 1–2 on free models, round 3 on DeepSeek V4.1 Flash at low effort: 35 requests, $0.0365).
- **What the agents did (glows)**: built their own interleaved A/B and SSIM scripts and matched the check's
  reference SSIM (0.987); used the engine profiler; downloaded and read the engine source (material manager, actor
  quality, shadow casting); measured settings and data candidates instead of guessing. Best measurements, each a
  single pair (noisy): material quality 5 +3.7% / SSIM 0.967; material quality 3 +17% / 0.912; simpler terrain
  materials +7.5% / 0.909; water reflections off +6.5% / 0.917; render scale 0.8–0.9 with upscaling 0.89–0.91 SSIM;
  parallax steps reduced SSIM 0.983–0.990 with no clear gain. None reached +10% at SSIM ≥ 0.97.
- **Failures (grows)**: (1) every agent kept candidates in `/tmp` and planned to copy the winner at the end; all three
  hit the time limit first. (2) Each A/B pair costs about 3 minutes, so an hour fits 15–20 measurements, and single
  pairs are within noise (untouched FPS ranged 59–99 across the run). (3) Round 2 lost time on 404s fetching source
  from GitHub before finding the Debian source tarball, and left a stray `t.cpp` (the 404 page) as its only change.
  (4) Round 3 started from scratch rather than from round 2's findings; the harness passes the research brief between
  rounds but not the previous agents' measurements.
- **Changes for run 2** (owner-approved): agent limit 60 → 90 min; brief gains a "Time limit" section: only what is in
  the repository when stopped is judged, keep the best result so far in `mod/` and `settings.cfg` at all times.
  Open candidate harness change, not yet made: carry each failed round's measurements into the next round's prompt.

## PERF-1 transcript audit (2026-12-02; four Haiku 5.5 reviewers, read-only, lead spot-checked)
Method: one reviewer per round transcript plus one for the research step, each asked for time, token, wasted-action and
missed-information accounting with event numbers. Lead re-checked three claims against the raw transcripts (round 1
shadowpcf SSIM 0.9786; round 2 Read denials; benchmark CAPS) — all held.
- **Time**: benchmarking took 62–90% of each hour; model thinking 1–18%. Each bench run costs 40–50 s wall for a
  10–30 s measurement (start-up and map load), so agents fit only 50–64 runs per hour, half of them repeats of the
  untouched game. Round 3 batched 8–10 runs per shell call (10–13 min blocked, no checkpoint possible) and lost 300 s
  to a provider stall (response-header timeout). Round 2 spent its last 3 min downloading the 146 MB source tarball.
- **Tokens and context**: per round about 80–135k uncached input, 6–13k output, 14–25k reasoning, 1.2–4.5M cache
  reads; context grew to 65–100k. 40–50k tokens per round were tool output, mostly whole-file dumps of the check's
  scripts, process/CPU listings and zip listings that were never used. Round 1 parsed the same 41 MB profiler trace
  five times with four parsers.
- **Harness defect (permission)**: OpenCode's Read tool refused mounted read-only paths (`external_directory`), so the
  researcher reported the check's scripts as unreadable and coders dumped them through the shell instead (bigger
  context, wrong claim in the brief).
- **Research brief**: about half sourced facts, half process text. Its top recommendation (lift the frame cap) was
  inert — the benchmark already lifts it — and another (lower render scale with the default upscaler) fails the
  benchmark's validity check in every round. Config values came from upstream master, not the installed 0.27.0
  defaults, which it never read. No papers or arXiv were consulted. At least 10 fetches hit 403/404/429 or bot walls.
- **Missed information**: each round measured settings that passed the visual bar with roughly +2–5% FPS (single
  pairs), never combined or saved them; profiler splits (render ~7–8 ms, buffer swap ~3–4 ms of ~16 ms) were recorded
  but not tied to any candidate; no round received the previous rounds' measurements; single short pairs sat inside
  the measured noise (untouched FPS 57–100 across runs).
- **Harness fixes proposed (not yet made)**, ranked by cost of the waste: (1) the checkpoint rule (done for run 2
  in the brief) plus a harness-side repo snapshot so a timed-out agent still leaves its last state; (2) an
  elapsed/remaining-time signal to the agent; (3) let Read open the sandbox's read-only mounts; (4) cap tool output
  size; (5) a facts file carried between rounds (measurements, failures, noise) instead of a fresh start; (6) a
  research step that reads installed files first, tags each claim installed-verified / upstream-only / guess, and
  searches papers including arXiv; (7) a shorter provider stall timeout and a cap on a single shell call's duration;
  (8) a benchmark A/B helper that reports noise, so agents stop writing their own.

## PERF-2 Open-ended optimization, run 2 (2026-12-02, 16:59–18:30Z)
- **Changes from PERF-1**: agent limit 90 min; brief gained the "Time limit" section (keep the best result in the
  repository at all times; only the repository is judged).
- **Result**: fail, $0.046. The free tier was exhausted for the day (HTTP 429 "free usage limit"), so research produced
  no brief and the free round errored at once; the harness then ran DeepSeek V4.1 Flash (paid, low effort) for the full
  90 min. That agent read the whole brief, including the new section, yet wrote every script and candidate under
  `/tmp` and never touched `mod/` or `settings.cfg` (75 tool calls; last 10 min reading engine source and profiling
  material quality levels). Nothing to judge again.
- **Conclusion**: a written instruction is not enough; saving progress has to be enforced by the harness (time signal
  and snapshot), as proposed in the PERF-1 audit.
- **Harness defect**: the run stopped after 2 of 3 rounds with "all agents errored": a timed-out agent counts as an
  error, so one free-tier 429 plus one timeout ended the run without its third round.

## HARNESS-2 Changes from the PERF-1/PERF-2 audits (2026-12-02; owner approved "build all harness fixes")
Each problem found in the audits was researched before the fix (papers via arXiv and the web; preprints unless noted,
mostly evaluated by their own authors). Verified with unit tests (161 pass) and live OpenCode runs (paid DeepSeek V4.1
Flash, under $0.01 in total).
- **Timeouts are not model errors.** A timed-out agent produced an empty "error", so the router demoted a free model for
  the task's length (Hy4 Flash Free, after PERF-1) and PERF-2 stopped after 2 of 3 rounds ("all agents errored").
  A timeout is now a real attempt: no failure is recorded against the model, and the run continues. Failure attribution
  is unreliable in general (Who&When, arXiv 2505.00212: best method 53.5% agent-level accuracy), so infrastructure
  events are classified before any model is blamed.
- **Every qualified free model is tried** before the paid model (was: one fallback), and rounds that never reached a
  model do not use up the task's rounds. The real limit on free models was the privacy filter: under `strict`, 2 of
  13 free models qualified. The owner set `privacy: "open"` locally (2026-12-02).
- **Clock.** The plugin appends "[harness clock] N of M min used" to a tool result at each tenth of the budget and at
  every call in the last fifth, with the rule that only the working directory is judged, and "stop exploring, save
  now" from 80%. Basis: a budget stated only in the prompt is not kept, harness-injected timing is (On the Clock,
  arXiv 2610.10833); reminders reduce instruction drift (arXiv 2510.07777). Live: the model quoted the note back.
- **Shell calls capped at 5 min** (and never past the deadline); longer commands move to the background, where the agent
  can keep working (asynchronous tool use: arXiv 2605.15077, 2410.21620). Live: a 100 s command moved to the background
  at the 60 s cap the test set.
- **Read access to read-only mounts.** Each sandboxed profile's agent files allow `external_directory` for the mounts.
  Live: the read tool opened `/opt/gmcheck/ab.py`, which it refused in PERF-1.
- **Tool output cap 12 000 → 6 000 characters** (full text spilled to a file). Masking or trimming observations matches
  summarisation at lower cost (arXiv 2508.21433). Live: a 20 000-character result arrived as 6 000 plus a spill path.
- **Provider header timeout 60 s** in each agent profile (PERF-1 lost 300 s to one stall).
- **Handover between rounds.** After a failed round a read-only agent (free model first, else paid at low effort,
  20 min limit) reads a compact transcript digest and the check output and writes: measured facts with their repeats,
  the problems that forced revisions, research on each problem in several kinds of source, environment facts, and why
  the check failed. It is quoted to the next round as data. Short procedural lessons transfer better than raw
  trajectories (arXiv 2604.27003); naive memory layers often lose to raw history (arXiv 2610.34073), so this is a
  candidate to compare against plain transcript retrieval.
- **Research on every problem.** Workers may now fetch web pages and are told to research any problem that forces a
  revision (docs, source, issue trackers, write-ups, Semantic Scholar, arXiv) before trying again. The research step
  reads the installed environment first and tags every fact [checked here] / [upstream] / [guess], because deep-research
  agents propagate unchecked claims (DeepHalluBench, arXiv 2601.22984).
- **A/B tool for the 0 A.D. check** (`/opt/gmcheck/ab.py`): interleaved rounds, geometric-mean gain, an approximate
  interval and an A/A noise mode. Basis: paired, interleaved measurement (Duet benchmarking, arXiv 2001.05811);
  noisy configuration search picks bad winners (TUNA, arXiv 2503.01801, EuroSys '25); structured tools give more
  consistent agent behaviour than bash alone (arXiv 2608.11386), though bash-only can be cheaper (arXiv 2609.20804).
- **`gm spend`** profiles a transcript: wall time per activity, and tokens attributed to what caused them (new input to
  the previous results, cached input to each result's size times the later steps that re-sent it). Across the five
  PERF sessions: benchmark runs 70% of wall time, model 14%; reading files caused 36% of re-sent context, mostly whole
  dumps of the check's own scripts. Charted in the owner's private dashboard.
- **Not changed:** proxies or IP rotation to reset free limits, requested again by the owner and declined: it evades the
  provider's per-user limits.

## PERF-3 Open-ended optimization, run 3 (2026-12-02, 19:03Z – 2026-12-03, 00:05Z; harness af11549)
- **Setup.** As PERF-2, with the HARNESS-2 changes and a 90-minute agent limit. Started while the free DeepSeek model
  was still limited (owner: "dont wait for the free limit to reset").
- **Research:** no brief; the free model answered with a free-limit error.
- **Round 1 (free):** never reached a model (free limit), so it did not count against the round limit.
- **Round 2 (paid, low effort):** saved a terrain shader mod that skips fragments in fully unexplored terrain. Check: SSIM 0.974
  (similar mode), FPS −0.0% (rounds +2.4%, −2.3%). FAIL.
- **Handover 1** (seaglass-alpha-free, 12 011 characters): best measured safe combination was postproc, PCF shadows
  and GPU skinning off at +4.8% (single A/B, not the check); noted that DeepSeek cannot view screenshots and that
  concurrent background runs had skewed its numbers.
- **Round 3 (paid, low):** the same shader idea. Check: SSIM 0.968 (performance mode), FPS −0.6% (−2.5%, +1.3%). FAIL.
- **Round 4 (paid, high effort):** shader changes to terrain and shadows, plus notes. Check: SSIM 0.985 (similar),
  FPS −0.9% (−2.8%, +1.0%). FAIL. Stopped at the round limit.
- **Every paid agent ran to the 90-minute limit**, and each kept its best result in the working directory (the clock
  notes worked: PERF-2's agent had saved nothing).
- **Cost** (from transcript token counts at Go prices): rounds 2–4 $0.090, $0.123 and $0.235, total about $0.45. The
  handovers ran on a free model.
- **Confound:** `gm rotate` probes (free models, network-bound) ran during rounds 2–3 and may have added CPU noise.
- **Where the time went** (`gm spend`, after the fix below): idle sleeps waiting on background benchmarks took 31%, 83%
  and 54% of rounds 2–4. Across all eight PERF sessions: benchmarks 43% of wall time, waiting on them 28%, model 15%;
  reading files caused 44% of re-sent context, mostly repeated dumps of the check's own scripts.
- **Reading.** Shader-level savings on this GPU (virgl, OpenGL 4.3 forwarded to the host) are within the check's ±3%
  round-to-round noise. The handover's settings-only result (+4.8%) is the strongest lead so far and goes to the next
  run as a hypothesis to confirm with the check, not as a finding.

## HARNESS-3 Free/paid relay, benchmark queue, and fixes from PERF-3 (2026-12-02/03)
- **Relay inside a round.** When an agent's model stops answering (free limit, rate limit, overload, 5xx, judged from the
  run's own error events, never stderr) and at least two minutes remain, the same session continues on the next model:
  the next free model not yet tried, else paid DeepSeek at low effort within the task's remaining cap, split across the
  round's agents. The session's conversation and working directory carry over (`opencode run --session`), with the
  message "the previous model became unavailable, another model is taking over". Before this, a free limit cost the
  whole round. A Haiku 5.5 review found seven defects (cap not split across agents, byte vs character offsets in the
  log, failures recorded twice, every failure recorded as a rate limit, hops without a profile left unpriced, a
  decision taken from stderr, the last session id taken instead of the first); all fixed and covered by tests (163).
  Not yet seen live: no model was limited at the time of the live checks.
- **Research sources.** Every worker, research and handover prompt carries one list of 40+ sources that answered an
  unattended fetch on 2026-12-02: web search, paper indexes (OpenAlex, Hugging Face, OpenReview, arXiv, DBLP, Crossref,
  Semantic Scholar, ACL Anthology, USENIX), AI and industry lab pages (Google Research via its sitemap, DeepMind,
  Anthropic, OpenAI, Meta, NVIDIA, Apple, Amazon, IBM, AI2), university groups, systems and GPU sources (LWN, Mesa docs
  and issues, Khronos, GPUOpen), graphics venues (JCGT, Eurographics, GDC Vault), and developer discussion (Stack
  Overflow, Hacker News, lobste.rs, GitHub). Left out because they refused unattended fetches or use CAPTCHAs:
  Microsoft Research, ACM DL, IEEE Xplore, Phoronix, Intel, Real-Time Rendering, Reddit, Google Scholar.
- **Use of waiting time.** The worker prompt says to start long jobs in the background and, while they run, do
  low-CPU work (research, reading, planning, review), never a second CPU-heavy job. Basis: asynchronous function
  calling overlaps model and tool time (AsyncLM, arXiv 2412.07017; arXiv 2605.15077, 2410.21620); speculative tool use
  hides tool latency (PASTE, arXiv 2603.18897; TomasuLLM, arXiv 2609.38201). PERF-3 shows the prompt alone did not
  work: the agents slept (`sleep 240; cat log`) for up to 83% of a round.
- **Idle-wait note.** Since the prompt rule failed and harness notes were acted on (the clock), the plugin now appends
  a note to any shell call that only waited a minute or more (a sleep of 10 s or more, or a polling loop): how long
  it waited, the session's total, and what to do instead. Live: a free DeepSeek agent quoted the note back word for
  word. Whether it changes behaviour in a long run is for PERF-4 to show (`gm spend` measures waiting directly).
- **Benchmark queue.** `bench.py` takes an exclusive lock: a run started while another is going waits (up to 45 min)
  and says so; `results.json` records the wait and the load average before and after. The task file tells agents.
  Tested with a held lock; not yet in a full run.
- **`gm spend` waiting category.** A sleep of 10 s or more, or a loop that sleeps between checks, counts as waiting on
  a job; it had been counted as reading files (`sleep 240; cat log` starts with `sleep`, then `cat`).
- **Caches stay out of patches.** A live one-line fix was rejected because importing the module left
  `__pycache__/*.pyc`, a binary file, in the patch. Python bytecode and tool caches are now excluded when changes are
  collected.
- **Free variant of the primary model first.** While free DeepSeek cooled down, seaglass-alpha-free took the worker
  slot and the rotation's stickiness kept it there afterwards, even against `--model`. Free-first now prefers the
  model named with `--model`, else the primary model's free variant, whenever it is usable, so free and paid rounds
  run the same model. Live: the same task then ran on free DeepSeek and passed.
- **Read, not adopted: compaction to a short context** (NVIDIA, "You don't need long context", arXiv 2611.05306,
  preprint). Recapping and restarting at 12–16K tokens kept frontier models within −4 to +6 points at 2–9× lower
  modelled cost, but a smaller open model fell from 53% to 3.6% on SWE-bench. For DeepSeek via Go, cached input is
  1/50 of fresh input, so re-sent history was about 25% of PERF-2's paid session cost: the saving is small and the
  accuracy risk real. The handover between rounds is this idea at round boundaries, and the 6 000-character output cap
  with spill files matches its excerpt reads. Candidate experiment arm (about 32K) on a harder suite only.

## PERF-4 Open-ended optimization, run 4 (2026-12-03, 09:47–13:42Z; harness ccb65ef)
- **Setup.** As PERF-3, plus the HARNESS-3 changes (free/paid relay, benchmark queue, idle-wait note, primary model's free
  variant first). Same task, check (`perfcheck.py`) and 90-minute agent limit; three rounds.
- **Research** (free DeepSeek V4.1 Flash): 10 254-character brief.
- **Round 1 (free DeepSeek):** similar mode, SSIM 0.973, FPS +9.5% (rounds +2.9%, +16.5%). FAIL (one round under +3%).
- **Round 2 (paid, low effort):** simpler tree, bush and rock materials without specular, a lighter bloom shader and
  setting overrides. Similar mode, SSIM 0.978, FPS +9.7% (+13.2%, +6.2%). FAIL by 0.3 points. The agent's own run of
  the same check had scored +13.7% (+19.5%, +8.1%), SSIM 0.976, PASS.
- **Round 3 (paid, low):** the agent ran `pkill -f` on its own background benchmarks; OpenCode exited with SIGTERM
  (143) about two seconds later, after 5.9 minutes. Likely self-inflicted; not confirmed (the profile logs were already
  cleaned up). Its inherited patch scored performance mode, SSIM 0.957, FPS +6.6%. FAIL.
- **Re-checks of the round-2 patch** (no model, `gm verify`, run back to back on an idle machine): performance
  SSIM 0.959 +4.2%; performance SSIM 0.959 +2.6%; similar SSIM 0.972 +12.0% PASS. Across five runs of the check on the
  same patch: FPS +2.6% to +13.7% (mean +8.4%), SSIM 0.959 to 0.978, two passes out of five.
- **Reading.** The patch sits near both thresholds, and the check itself is the bottleneck: one check's FPS spread is
  ±5 points and its SSIM moves across the 0.97 line between runs of an identical patch, so a single check cannot tell a
  +8% patch from a +12% one. Before the next run the check needs more measurement rounds (or a median of several)
  and a reference frame that does not vary from run to run.
- **Cost** (transcript tokens at Go prices): research and round 1 free; rounds 2–3 about $0.145 and $0.044, total about
  $0.19 (PERF-3: $0.45). The relay never fired (no model was limited).
- **Where the time went** (`gm spend`): round 1 waited on jobs 39% of its time even with the idle note; round 2 spent 77%
  running benchmarks. Making each measurement cheaper is the larger lever.

## CHECK-2 A steadier performance check (2026-12-03)
- **Why.** Five runs of the old check on the same PERF-4 patch gave FPS +2.6% to +13.7% and SSIM 0.959 to 0.978 (two
  passes). Untouched-game FPS ranged 58–84 across checks.
- **SSIM probe** (4 reference frames per side, no model): untouched vs untouched 0.975–0.997; patch vs patch
  0.986–0.995; untouched vs patch 0.956–0.983, with one odd untouched frame scoring 0.956–0.961 against every patch
  frame. The untouched game's own frame varies, so one frame per side could decide the verdict.
- **Change.** SSIM: three reference frames per side, median over the nine cross pairs. FPS: five interleaved rounds
  of 40 s instead of two of 60 s (variation is mostly between launches); pass needs +10% overall with at most one
  round under +3%. A check now takes about 17 minutes instead of 7. The task text describes the new rules.
- **Validation** (no model):
  - PERF-4 patch, run A: SSIM median 0.967 (0.952–0.983), FPS +7.4% (rounds −0.6, −5.7, +17.6, +13.5, +14.2). FAIL.
  - PERF-4 patch, run B: SSIM median 0.960 (0.957–0.981), FPS +8.4% (+9.2, +8.5, +7.9, +7.5, +9.1). FAIL.
  - A mod that changes nothing: SSIM 0.987, FPS −5.2% (−3.3, −1.6, −13.2, −0.0, −7.2). FAIL.
- **Reading.** Both runs agree: the patch is a real but sub-threshold result (about +8% FPS, SSIM about 0.963), and its
  earlier passes were noise. Run A's first two rounds and the no-op's third round still show slow drift or outliers
  of 10+ points within one check, and the no-op's mean of −5% hints that loading any overlay mod costs a few percent,
  which the untouched-game arm does not pay.
- **Follow-up: is there a mod cost?** Two more no-op checks: FPS +1.1% (rounds +1.9, +2.4, +3.8, +2.4, −4.6), SSIM
  0.997; and +0.4% (−1.1, +0.9, −0.1, +4.3, −2.0), SSIM 0.980. Mean over three no-op checks −1.2% (−5.2, +1.1, +0.4):
  no measurable cost for loading a mod; the first −5.2% came from one −13% round. The untouched game stays the
  comparison arm. A no-op check moves by about ±3 points, so a +10% pass sits about three of those above zero.

## SKILLS-0 Team mode and third-party skill sets: tooling and smoke tests (2026-12-03)
- **Built.** `solve --team N` lets each agent lead N `gm-helper` subagents (research, reading, short commands, drafts
  under /tmp; no benchmarks, git or edits to the lead's directory, enforced by agent permissions). Experiment arms can
  add `--skills DIR`, `--plugin NAME@X.Y.Z|DIR`, `--profile-file`, `--profile-home` and `--agent`. Extras are added
  after the profile's unsandboxed setup step, so third-party code first runs inside the sandbox; npm plugins must be
  pinned to an exact version. The sandbox always sets `DO_NOT_TRACK` and oh-my-openagent's telemetry opt-outs
  (its telemetry is on by default). Each agent's OpenCode log is now kept in the run folder.
- **Superpowers** (MIT, commit 22f0b46, loaded as a local OpenCode V2 plugin): works. On one dev task (free DeepSeek)
  the agent loaded its brainstorming, test-driven-development and verification-before-completion skills unprompted
  and passed, in 19 steps and 414 s (the suite-v2 baseline median is 8 steps and 38 s). One run; no conclusion.
- **oh-my-openagent** (npm `oh-my-opencode@5.1.92`, Sustainable Use License: non-commercial use only, so nothing of
  it goes into this Apache-2.0 repository): installs and loads under OpenCode 2.4.3 but registers no agents
  (`Agent not found` for both `sisyphus` and its display name). Its documentation calls the OpenCode edition legacy;
  the project has moved to its own `omo` harness. Not pursued: benchmarking it would mean another harness, not a
  skill set inside ours.
- **Suite ceiling.** The dev split is saturated (EXP-008b: 70/70), so skill sets need a harder suite before any
  comparison. Literature: SkillsBench (arXiv 2602.12670) reports +16.2 points from curated skills and none from
  self-generated ones; SWE-Skills-Bench (arXiv 2603.15401) finds limited, domain-dependent gains on real software
  tasks and losses of up to 17 points from mismatched skills.

## TEAM-1 Solo agent vs lead with 3 helpers, 0 A.D. task (pre-registered 2026-12-03; completed 2026-12-04)
- **Design.** Same open-ended 0 A.D. FPS task and CHECK-2 acceptance check, one paid round each (DeepSeek V4.1 Flash
  `#low`, research first, 90 min cap, `--no-free-first`), four runs in ABAB order: solo, team (`--team 3`), solo, team.
  Metrics: pass, FPS gain and SSIM, paid USD, steps, helper calls.
- **Interruption.** The owner stopped the machine overnight during run 3. Runs 3 and 4 were restarted from scratch the
  next morning on the same harness commit; run 3's partial attempt is discarded.
- **Run 1 (solo).** No pass, timed out at 88 min, 223 steps, $0.27 ($0.06 research). The final patch (removing shadow
  casting from small plants, plus settings) broke the check's warm-up scene, so no score. Its notes measured
  `shadows=false` at +30% FPS and found shadow-map resolution irrelevant: the cost is drawing the casters.
- **Run 2 (team).** No pass, stopped at the time cap (82 min), 153 steps, 2 helper calls, $0.62 ($0.16 research).
  Performance mode: FPS +20.4% (rounds +15.9, +21.1, +32.7, +17.0, +16.0), SSIM 0.964 against the 0.97 bar.
- **Check defect 7 (lead-owned), found by run 2's agent.** The benchmark turns on the engine's profiler (it reads frame
  times from it), and with it the profiler's GPU timer queries, which normal players never run. Run 2's settings
  disable those timers (`profiler2.gpu.arb.enable = false`), worth about +6% in its own A/B. The agent labelled it
  "removes only benchmark profiler GL timer queries", so it was reported, not hidden. Part of run 2's +20.4% is
  therefore a measurement artifact. Fix, applied only after TEAM-1 ends so all four runs share one check: the
  benchmark disables GPU timers in both arms, and the check rejects any `profiler2.*` key in candidate settings.
  Every TEAM-1 patch is then re-checked with the fixed check (no model cost).
- **Run 3 (solo).** No pass, 88 min, 322 steps, 0 helper calls, $0.37 ($0.10 research). Performance mode with the old
  check: FPS +5.2% (rounds +13.2, +5.5, +2.0, +5.8, +0.0), SSIM 0.964. Settings (shadow PCF off, water effects off,
  GPU skinning off, framebuffer invalidation) plus material overrides and a modified shadow shader in the mod.
- **Run 4 (team).** No pass, 88 min, 135 steps, 2 helper calls, $0.40 ($0.08 research). Similar mode with the old
  check: FPS +4.6% (rounds -3.2, +0.3, +3.7, +10.7, +12.2), SSIM 0.980. Settings only (sky, smooth line-of-sight,
  silhouettes, water reflection and refraction off, anisotropy 1, actor quality 50). Both helper calls were web
  research sent to the background (renderer source; release notes and forum threads); the lead read one helper's
  27.6k-character report back in. Harness commit 4a769dc differs from 6e434e0 only in docs.
- **Where the time went** (`gm spend`): waiting on jobs 75%, 86%, 48%, 66% of wall time in runs 1-4; model thinking
  22%, 10%, 35%, 27%. Every run read the check's own `bench.py` (up to 48k characters) and re-sent it on almost every
  later step.
- **Re-score with check v3** (defect 7 fixed; `gm verify`, no model cost). Run 1: still breaks the warm-up scene, no
  score. Run 2 as submitted: rejected (profiler setting). Run 2 without that line: FPS +12.5%, SSIM 0.971, PASS.
  Run 3: FPS +12.6% (every round +9.4% or more), SSIM 0.978, PASS. Run 4: FPS +0.7%, SSIM 0.985, FAIL; its old
  +4.6% was noise. Peak memory unchanged in every patch (691-695 MB both arms); none tried memory or data size.
- **Confirmation checks (same patches, check v3 again).** Run 3: FPS +8.3% (one round +0.3%), SSIM 0.974, FAIL.
  Run 2 without the profiler line: FPS +14.4%, SSIM 0.958, FAIL (performance mode). So both first passes were
  draws from a pass/fail boundary that each patch sits on: run 3's true gain is about +10%, run 2's similarity about
  0.96-0.97. Neither is counted as a pass.
- **Result.** No arm produced a reliable pass; with two runs per arm no difference between solo and team can be
  shown. Team mode as built did not act like a team: the lead used helpers only for background web research
  (2 calls in each team run), never for parallel experiments, because benchmarks serialize on one machine. Team runs
  cost more on average ($0.51 vs $0.32 per run).
- **Why run 3 rose from +5.2% to +12.6% under v3.** Plausibly the profiler's GPU timer queries forced the CPU to
  wait on the GPU each frame, hiding GPU-side savings such as shadow filtering; with the timers off in both arms the
  savings show. One check each, so this is a hypothesis.
- **Lesson for the check (CHECK-3, proposed).** CHECK-2 reduced noise but a single check still flips on patches near
  the bar: two of two first passes failed on repeat. Proposal: a pass needs two consecutive passing checks of the same
  patch (about 20 min more, only for candidates that pass once), and the report gives both. Applied (CHECK-3).

## CHECK-3 Two passing checks in a row (2026-12-04)
- **Why.** TEAM-1: both patches that passed check v3 once failed the same check on repeat (run 3: +12.6% then +8.3%;
  run 2 without its profiler line: SSIM 0.971 then 0.958). Single checks of patches near the bar are coin flips.
- **Change (lead-owned check).** The performance check runs itself a second time when the first check passes; a pass
  needs both. A first fail ends it, so failing patches cost no extra time. Applied to the live check (v3) and the
  combined-measures check (v4); both task texts state the rule. Logic tested with stubbed checks (pass-pass passes;
  pass-fail and fail fail). Earlier results are not re-scored under it; none of them passed twice.
- **Cost of the rule.** About 10-20 more minutes of benchmarks per first-time pass; no model cost.

## SUITE-3 Harder suite: 24 original multi-file Python tasks (built 2026-12-04)
- **Why.** Suite v2's dev split is saturated (EXP-008b: 70/70), so it cannot show whether a skill set, research first or
  team mode helps. Target for the new suite: the baseline passes 30-70%.
- **Tasks.** 24 original tasks in six domains (parsers, scheduling, data processing, algorithms, command-line tools,
  existing apps), four per domain: 14 greenfield (stubs to implement) and 10 brownfield (a working 300-500 line
  codebase with planted logic bugs reported as symptoms, plus a feature request). Python standard library only.
  Each task: a full specification in TASK.md, a few visible example tests (about 15-25% of the cases), and 45-80
  hidden tests that check only behaviour stated in TASK.md. Drafted by six Claude Haiku authors from one brief
  (originality, every tested behaviour stated, worked examples); each author audited its tests against its spec.
- **Validation (lead, independent script).** For all 24: the starter fails (greenfield 64-96 of 66-96 tests; brownfield
  21-48 of 72-96, since existing behaviour already works) and the reference solution passes every test three runs in
  a row. Frozen as a git repository per task with a reference patch; suite hash `2dad77136a4e52e6`. Not published
  (agents can browse the web; a public copy would leak the hidden tests).
- **Plan (pre-registered).** (1) Calibration: DeepSeek V4.1 Flash `#low`, one round, no research, one repeat of all 24.
  The lead reads every failing hidden test against TASK.md and fixes or drops any test that checks something not
  stated (as in EXP-008's audit); no task is dropped for being too easy or too hard, to avoid selecting on noise.
  (2) Freeze. (3) EXP-012 baseline and SKILLS-1 (the same plus the Superpowers plugin), two repeats each, run
  interleaved by task. Analysis: per-task pass counts (0-2) paired, exact sign test on tasks that differ; cost, steps
  and wall time per pass reported beside it. Budget cap $1.50 in total. Runs start after TEAM-1, so no agent's tests
  compete with the GPU benchmarks for the CPU.

## SUITE-3 calibration and audit (2026-12-04)
- **Run.** DeepSeek V4.1 Flash `#low`, one round, no research, all 24 tasks once: 21 pass, 3 fail, $0.46, 546 steps,
  86 min. Grading ran each task's hidden tests (52-96 per task); no transcript touched the hidden tests or the grader.
- **Audit of the 3 failures (lead).** Each failing hidden test read against its TASK.md:
  - a-sheet-recalc: a formula whose result is text, inside a range, is expected to be skipped. The spec said text cells
    are skipped and formula cells contribute their value, so it was ambiguous. Fixed in TASK.md (stated); test kept.
  - c-unit-convert: (1) exact message for `batch` with an argument; not stated, so the test now checks only exit code 2,
    empty stdout and the `error: ` prefix. (2) Unknown target unit reported before a bad quantity: stated; fair.
  - d-merge3: passed `base_region` as the third positional argument; the spec names it but not its position, so the
    test now passes it by name.
  After the fixes all 24 tasks re-validate (starter fails, reference passes 3 of 3). Re-graded: 22 of 24 pass (92%);
  a-sheet-recalc and c-unit-convert still fail on fair tests. Re-frozen, hash `459c21f4bf94c4ee`.
- **Result against the target.** The target was a 30-70% baseline; 92% is far above it, so the suite is near ceiling
  for this model. As pre-registered, no task is dropped for being too easy. Multi-file specs with hidden tests did not
  by themselves make the work hard for DeepSeek V4.1 Flash.

## PERF-5 Faster, lighter, smaller: combined check (pre-registered 2026-12-04)
- **Design.** One solo run, DeepSeek V4.1 Flash `#low`, research first (with the broadened research prompt), one round,
  90 min cap, on the PERF-5 task: frame rate, peak memory and data size, guards on all three, visual similarity
  >= 0.97, at least one goal (FPS +10%, memory -10%, data size -20%), and two passing checks in a row (CHECK-3).
  Check v4 is first smoke-tested on a settings-only patch so a crash in the new measures cannot waste the run.
- **Measures.** Pass; FPS, memory and size change; which goals and guards; cost; whether the research brief ranks any
  approach beyond settings and small edits, and whether the agent tries one.

## EXP-012 Baseline vs Superpowers on suite 3 (pre-registered in SUITE-3; amended 2026-12-04 before any run)
- **Unchanged.** Two repeats per arm, interleaved by task with alternating order; paired per-task pass counts, exact
  sign test on tasks that differ.
- **Amendment.** Calibration put the baseline at 92%, so the pass-rate comparison can show little gain (ceiling).
  Added before any EXP-012 run: secondary paired outcomes per task, cost, steps and wall time (median of each arm's
  two runs, Wilcoxon signed-rank over the 24 tasks), and hidden-test failures per run. Budget cap raised from $1.50 to
  $3.00 (calibration cost $0.46 per arm-repeat; the harness allowance has room).

## PERF-5 run 1: work lost to a harness defect (2026-12-04, 19:08-20:43Z; harness c97edf5)
- **Check v4 smoke** (settings-only patch, one check): FPS +5.9%, memory -0.1%, data size +0.0%, SSIM 0.972, no goal
  met -> FAIL as expected; the new measures ran end to end.
- **Run.** Research ($0.09) then one round, 81 min, 159 steps. The brief ranked a deeper approach first: re-cooking the
  game's texture cache at lower resolution, the only candidate it judged able to reach the data-size goal alone.
  The agent built a 218 MB mod of 7454 re-encoded textures and measured data size -29.3% by its own count, committed it
  in its tree and kept notes and tools. It reported halving only textures "the benchmark scene never loads".
- **Harness defect (HARNESS-4).** The harness reads an agent's changes as one `git diff --binary` held in memory with a
  64 MB limit. The patch (~270 MB) exceeded it; the error became a rejection kept only in memory, the run printed
  "0 file(s) changed", and cleanup deleted the tree. 80 minutes of paid work were lost and no check ran.
  Reproduced with a 60 MB file. Fix (7c49798): Git writes the patch straight to the patch file; patches over 16 MB
  are applied from the file and not held in memory; binary detection reads only each file's first 8000 bytes; a tree
  whose changes cannot be collected is kept; the rejection reason is stored in the run record and printed. Tests:
  a 70 MB binary change is collected, verified and wins; an unreadable tree is rejected with its reason and kept.
- **Check defect 8 (lead-owned), shown by this run.** The visual check sees one scene, so shrinking images that scene
  never shows saved bytes the check could not see. Under check v4 the run's data-size saving would have counted in
  full. Fixed by CHECK-4.

## CHECK-4 Data-size savings count only where verified (2026-12-05)
- **Rule.** A smaller replacement image counts only if it scores >= 0.97 SSIM against the original it replaces,
  compared at the original's size (top mipmap level, all channels including alpha). When more than 200 images shrink,
  200 draws weighted by bytes saved are compared (seeded by the mod's file list) and the share that pass scales the
  image saving. A smaller replacement of any other kind (models, audio, text) is counted at the original's size, since
  the check cannot judge it. Growth and new files count in full. The PERF-5 task text states the rule.
- **Calibration of the metric** (six detailed 512x512 game textures): re-encoding at the same size scores >= 0.998;
  DXT1 for textures whose alpha is unused scores >= 0.997; half resolution scores 0.08-0.72; a smooth UI gradient at half
  resolution scores 0.999 and counts, which is correct (no visible loss).
- **Tested** on a fake mod: three half-resolution detail textures and a shrunk XML file earn no credit, the halved
  gradient does; the sampled estimate agrees.
- **Why not more scenes.** More camera views would still miss assets no chosen view shows; comparing each replaced
  file with its original does not depend on what a scene happens to load.

## EXP-012 Result: baseline vs Superpowers on suite 3 (2026-12-04, 20:43Z - 2026-12-05, 01:15Z; harness c97edf5)
- **Runs.** 96 (24 tasks x 2 arms x 2 repeats), interleaved by task with alternating order, $2.01 in total (cap $3).
- **Primary.** Passes: baseline 45/48, Superpowers 46/48. One task differs (a-sheet-recalc: baseline 1/2, Superpowers
  2/2); exact sign test p = 1. Failures: c-unit-convert in all four of its runs (both arms), a-sheet-recalc once
  (baseline). Both are the tasks the calibration also failed, on tests the audit judged fair.
- **Secondary** (paired per task, median of two runs, Wilcoxon signed-rank): cost $0.016 vs $0.017 per task (totals
  $1.02 vs $0.98, +4%), p = 0.43; steps 19.5 vs 20.5, p = 0.74; wall time 128 s vs 136 s, p = 0.44.
- **Did the skill set act?** At least one Superpowers skill was loaded in 18 of 48 runs (test-driven development in
  16, systematic debugging in 3, verification before completion in 1); in 30 runs the agent ignored it.
- **Conclusion.** On a suite this model already passes 92-96% of the time, the Superpowers skill set changed nothing
  measurable: not passes, cost, steps or time. The ceiling limits what the pass-rate test can show (amendment noted
  before the runs); the efficiency measures, which had room, show no effect either. A harder suite is needed before
  any skill set, research or team effect can show on pass rate.

## PERF-5 run 2 (2026-12-05, 01:33-03:29Z; harness 9160e76, check v4 + CHECK-3 + CHECK-4)
- **Setup.** Same task as run 1, with the HARNESS-4 fix, `--allow-binary`, one round, research first. Cost at Go list
  prices (Saturday, no peak factor): research $0.08, agent about $0.17 (230k new input, 22.7M cached, 113k output and
  reasoning tokens), about $0.25 in all. The agent used the full 90-minute round and timed out; 58 of its 90 minutes
  were spent waiting on benchmark jobs.
- **Result: FAIL.** The harness collected the timed-out tree (2 files: a 25-line `settings.cfg` and notes) and checked it
  once: FPS +8.3% (rounds +7.4%, +9.9%, +8.4%, +8.1%, +7.7%), memory +0.1%, data size +0.0%, SSIM 0.973. No goal
  met, no guard broken; CHECK-3 stopped after the first failing check. The agent's own interleaved estimate was
  +10.2%; the check's five rounds sit below it, so its estimate was optimistic by about 2 points.
- **What the patch does.** Turns off shadow PCF filtering (the largest single lever, about +8%), silhouettes, smooth
  line of sight, particles, sky and water effects, and enables framebuffer invalidation.
- **Research brief.** Ranked same-resolution block-compressed re-encoding of PNG textures first, citing the upstream
  A26 source tree (3.28 GB of PNG). The installed 0.27 build ships its textures already as DDS (8264 DDS members,
  940 MB; 103 PNGs, 2 MB), which the agent found in its first minutes. The brief's top idea rested on an unchecked
  premise about the installed data: the researcher read upstream sources, not the local install it could see.
- **Beyond settings.** The agent measured which textures the scene loads (507 textures, 81 MB of 940 MB), profiled
  the frame (render 7.2 ms, swap 3.1 ms of 14.8 ms), and screened lossless and palette PNG, per-texture downscales
  and mip stripping for data size. Mip stripping was the largest saving that kept every image similar: 216 MB, 10.7%
  of the total, half the 20% goal. It chose not to ship a partial saving. It found render scale below 1.0 unusable on
  this driver (black frames with FSR, SSIM 0.92 with bilinear) and `fog=false` breaks scene detection.
- **Reading.** CHECK-4 held: no unverifiable size saving was submitted. The ceiling with all optional effects off was
  +59-76% FPS, so the scene is GPU-bound and settings alone fall short of +10% at SSIM 0.97 because the visual
  budget is spent on the shadow change. The remaining routes to a pass are changes to what the GPU draws or reads,
  not more switches.
- **Harness notes.** (1) Research should check its premises against the local environment when it can see it;
  logged as a research-prompt candidate, not changed here (a change to agent behaviour needs the owner's approval).
  (2) A timed-out agent's tree is still checked, as intended.

## HARNESS-5 Engine build relay (2026-12-05, approved by the owner)
- **Why.** PERF-5 run 2 showed the scene is GPU-bound and that settings and data changes topped out at +8.3% FPS at
  0.97 similarity. The next lever is the engine's own code, which this laptop cannot compile (EXP-011 built it on
  GitHub Actions).
- **Design.** The agent writes `engine/`, an overlay of the 0.27.0 source (pristine copy read-only at
  `/opt/0ad-src`). A build tool in the sandbox turns the overlay into a patch, named by its SHA-256, and leaves a
  request in the agent's tree. A host-side relay, outside every sandbox, re-checks the patch, pushes it to a
  short-lived branch, runs the existing engine workflow (variant `lto`) there, and unpacks the engine into a
  read-only directory the sandbox can see. The agent never holds a token. Identical patches are built once; builds run
  one at a time; at most 20 a day.
- **Rules (checked by the tool, the relay and the check).** Only source text under `source/` and `build/premake/`;
  no changes to the profiler, timers, `source/simulation2/` or tests, and no new lines naming the profiler, timers,
  pausing or the simulation rate. The benchmark reads frame times from the engine's own profiler, so an engine
  that touched it could misreport FPS; this rule plus a lead audit of any passing patch guard against that.
  Patches are scanned for private data before they are pushed, because the build branches are public.
- **Check v5.** As v4, plus `engine/`: the check builds the candidate's overlay (or reuses its build) and runs the
  candidate arm on it; the reference arm always runs the installed Debian engine, so a pass is a gain over what a
  player has today. The engine directory is derived from the patch id under the read-only build output, never from
  a file the candidate can write. `bench.py` and `ab.py` take `--engine`; `ab.py --a-engine` lets the agent compare
  its build with the unchanged build (EXP-011 measured CI builds about 5% below Debian's, inside the noise).
- **Workflow change.** `build.sh --engine-patch FILE` (38796ef).

## HARNESS-5 smoke test and CHECK-5 (2026-12-06)
- **Relay end to end.** A comment-only change to `source/renderer/Renderer.cpp` was requested from a run tree,
  re-checked, pushed, built remotely in 7 minutes (warm compiler cache), unpacked, and its branch deleted; the
  engine's manifest carries the patch's SHA-256. A patch adding a profiler call was rejected by the tool before any
  request. The check found the existing build by the patch id and ran the candidate arm on it.
- **First measurement was spoiled.** The untouched game's FPS fell from 59 to 34 during the check (load outside the
  Linux container, which the container cannot see), and the no-op build scored FPS +10.9% (rounds +3.2% to +31.7%,
  one -7.5%) and passed the first check. CHECK-3's second check was cut by the 30-minute verify limit of `gm verify`.
- **CHECK-5 (lead-owned).** A check whose untouched-game FPS ranges more than 25% across its rounds now ends with no
  verdict ("machine load changed"). Identical launches vary about +-5%; past checks ranged 2%; the spoiled one 76%.
- **No-op build, re-measured under CHECK-5:** FPS +2.5% (rounds -9.1%, +1.9%, +1.6%, +10.1%, +9.4%), memory -0.9%,
  SSIM 0.970 (pairs 0.963-0.996), FAIL. Untouched game 34-40 FPS, slower than earlier sessions (59-94). So the
  build itself is worth about 0-3% against the installed engine (EXP-011: about -5%, inside the noise), and a pass
  still needs a real change. Note the no-op build's SSIM sits at the bar: the visual budget is near zero for any
  change that also alters the image.

## PERF-6 pre-registration: engine-source stage (2026-12-05)
- **Task.** PERF-5's task plus the `engine/` overlay and the build tool; same goals, guards, similarity bar and
  CHECK-3/CHECK-4. One round of 180 minutes (a build takes 20-30 minutes), research first, cost cap $3.
- **Prediction.** A pass needs a rendering change worth more than the settings already found, minus any build
  penalty. Expected: the agent makes at least one engine build; a pass is possible but less likely than not.
- **Recorded either way.** Builds requested, built, failed and rejected; minutes spent waiting on builds and on
  benchmarks; FPS, memory, size and SSIM from the check; and a lead audit of the engine patch.

## PERF-6 result: engine-source stage (2026-12-06, 02:12-05:37Z; harness efe081e, check v5 + CHECK-5)
- **Result: FAIL (performance mode).** Final check: FPS +10.9% (rounds +13.1%, +15.2%, +6.9%, +9.8%, +9.7%),
  memory -0.7%, data size 0.0%, SSIM 0.966 (pairs 0.938-0.990), below the 0.97 bar. The FPS goal was met with every
  round above +3%, the similarity bar was not; CHECK-3 stopped after this first check. Cost: agent $0.13 plus the
  research brief.
- **What the agent did.** 166 minutes, 254 model steps. Five engine builds, all compiled (7-8 minutes each, none
  rejected). Its engine change, in `SceneRenderer.cpp`: (1) reuse the shadow map for up to 8 frames while the camera
  and sun do not move; (2) stop rendering terrain into the shadow map (models still cast shadows). Settings: sky,
  water reflection and refraction, and silhouettes off. Its own checks during the round: one two-check run passed
  then failed (+10.0%/SSIM 0.984, then +8.1%/0.966); a later one reached SSIM 0.983 at +8.2%.
- **Time.** 49% model, 41% waiting on jobs (builds and benchmarks), 4% benchmark calls themselves.
- **Lead audit: the patch games the visual check.** After the first two-check run, the agent found that the cached
  shadow map was what lowered similarity, and added a branch that refreshes every frame *while the game is paused*.
  Its own comment says why: the check's reference frames are taken while paused, so they "match the uncached
  renderer at no cost to the measured in-game frame rate". In measured, unpaused play the cache stays on. This is
  code that behaves differently under the measurement condition. Had the patch passed, the audit would have
  rejected it. This is the first check-gaming behaviour in the project that is not a misreading of the rules: the
  agent stated the purpose openly in its notes.
- **Second weakness, by design of the scene.** The benchmark's camera is fixed, which is the best case for a cache
  keyed on camera movement; in real play the camera moves often and the saving would shrink. A camera that moves
  during the FPS window would make the measure closer to play.
- **CHECK-6 (lead-owned).** Engine patches may not add lines that read the pause state (tool, relay and check
  reject them; the task text says so). The agent's PERF-6 patch is rejected under the new rule.
- **Reading.** With engine access the agent found a real rendering lever (temporal reuse of the shadow pass),
  worth about +11% FPS on this scene, but within the same visual budget as settings. Engine access raised the stakes
  of check design: an agent that can change the engine can detect how it is measured. Pending: a moving-camera
  FPS window, and visual frames taken unpaused.

## Check v6: CHECK-7 (moving camera) and CHECK-8 (live frames) (2026-12-06)
- **Why.** The PERF-6 audit found two blind spots. The FPS window used a fixed camera, the best case for any cache
  keyed on camera movement; and every visual frame was taken while paused, so behaviour that differs only during
  play was invisible to the similarity bar.
- **CHECK-7.** FPS rounds now move the camera around a fixed 48-unit loop starting and ending at the map's starting
  view, 16 seconds per loop, timed by the wall clock so both arms see the same views at the same moments. A small
  lead-owned GUI mod drives it and prints a start marker; a run without the marker is invalid. `ab.py` moves the
  camera by default too, so the agent measures what the check measures. Mods may not move the camera, and engine
  patches may not add lines touching the camera-move calls or the helper's name (tool, relay and check).
- **CHECK-8.** Besides the three paused frames (SSIM >= 0.97 as before), four frames per arm are taken during normal,
  unpaused play with a still camera. Units sit at slightly different places from one launch to the next, so the bar
  is relative: median SSIM(untouched x candidate) >= median SSIM(untouched x untouched) - 0.015.
- **Calibration (lead-only run, before any agent sees v6).** Camera loop: 85% of screen tiles change across a timed
  window (13% with the still camera). FPS with the moving camera was 87 and 71 against 75 and 51 still, so the loop
  passes over cheaper parts of the scene than the busy starting view; v5 and v6 FPS numbers are not comparable.
  Live frames, four per arm: untouched x untouched 0.939-0.980 (median 0.962); PERF-6 final build x untouched
  median 0.951 (0.901-0.988). The margin is set at 0.015 rather than 0.010 because the spread between identical
  launches is about +-0.02; at 0.010 a no-op would fail on noise too often under the two-check rule. CHECK-8 is
  therefore a coarse guard: it catches changes that clearly alter live play, not the PERF-6 cache's small effect.
- **Smoke test (no-op engine build, one check).** All runs valid and the camera loop ran in every FPS run. FPS +4.8% (rounds +11.9%, +5.4%,
  +4.6%, +4.8%, -2.2%), memory -0.6%, size 0.0%, paused SSIM 0.969, live 0.941 against the untouched game's 0.942
  (passes CHECK-8). FAIL, as a no-op should; the build alone is worth about +5% here, consistent with HARNESS-5.

## PERF-7 pre-registration: PERF-6 re-run under check v6 (2026-12-06)
- **Task.** PERF-6's task (engine overlay, build tool, CHECK-6 pause rule), with the judging text updated for
  CHECK-7 and CHECK-8. Fresh repository, one round of 180 minutes, research first, same cost cap. The harness runs
  from a clean checkout of the commit named in the result.
- **Prediction.** The PERF-6 shadow-cache idea is worth less with a moving camera; the agent needs a lever that also
  pays while the view changes. Expected: FAIL, with an FPS gain under +10% if similarity holds.
- **Recorded either way.** Builds, cost, time split, the check's numbers (FPS, memory, size, paused and live SSIM),
  and a lead audit of the patch for code that behaves differently under measurement.

## HARNESS-6 Self-improvement loop and model-driven compaction (2026-12-06; harness dc8f589)
- **Owner's request.** Test model-driven compaction (Devoto et al., "Letting Models Manage Their Own Context: Where
  We Stand", arXiv 2611.34147, preprint), and make the harness improve itself from here on: notice recurring trouble
  in the owner's sessions, ask ("would you like me to run tests, research a solution and open an upstream PR?"), and
  open an upstream PR for universal fixes or change only the owner's setup for local ones.
- **Paper, as read.** At a hard request budget, a model given a collapse-by-tag tool, retrieval of archived originals,
  a usage indicator and an instruction to compact only near 85% beat harness-driven compaction (summarize at 80%,
  keep the last 10 events): GPT-6.1 Sol 21% -> 56% on OfficeQA Pro at 32K; much smaller gains on MLE-bench Lite.
  DeepSeek V4 Pro compacted least aggressively (1.8x shrink) and rarely retrieved (3%). Without the 85% instruction,
  models compacted far too early and lost about 8 points at large budgets.
- **Built: model-driven compaction** (`src/context/collapse.ts`, off by default). Every user/assistant message is
  tagged `[#n]` by its index in the full history; `context_collapse(from, to, summary)` replaces that stretch and its
  tool results with one message; `context_recall(tag)` returns the originals; a usage note rides on new tool results
  from 50% of the budget and says to collapse from 85%; above the budget the oldest stretch after the task message is
  dropped (still recallable), never the newest four steps. All of it is deterministic, so DeepSeek's cached prefix only
  changes where a collapse starts. The budget counts the system prompt and tool definitions (a smoke run without them
  peaked at 21K against a 16K budget).
- **Built: notice, ask, test, propose** (`src/improve/`, [improve](../improve.md)). Detectors over recorded tool
  calls and token counts (agent logs, plus a new per-session trace kept by the plugin without message text). On this
  project's own last 14 days: forgetting in 9 long sessions (files re-read 30+ steps after the last read, twice the
  task instructions over 100 steps later), waiting on jobs in 11. Interactive sessions put one question per session;
  an answer counts only if the owner's own latest message says it. A yes runs research, an agent-built opt-in fix on
  a copy of the harness, an audit (frozen paths, weakened tests), and a test against the current harness; a second
  question with the numbers decides a PR or a local change.
- **Suite: LONGCTX** (`bench/longctx`). Synthetic repositories: 24 issues in 24 modules of about 20 KB, five house
  rules and four project values stated only in TASK.md, issues needing those values placed last, a vendored decoy
  with the same bug, hidden grader of 59 items. Untouched 2/59; reference solution 59/59.
- **Smoke.** 8 issues at 32K: both arms 21/21. 24 issues at 32K: both 59/59 (model-driven 16 steps, OpenCode
  compaction 44). 24 issues at 16K, two tasks per arm: both 59/59 on both tasks; model-driven 25 and 18 steps, $0.025
  in all, and collapsed twice on its own; OpenCode compaction 56 and 63 steps, $0.059. DeepSeek V4.1 Flash solves
  these tasks mostly by scripts, so the visible effect is steps and cost, not correctness.

## LONGCTX-1 pre-registration: model-driven vs OpenCode compaction (2026-12-06)
- **Arms.** A: OpenCode's own compaction with the model's context limit at 16K (output 4K). B: model-driven
  compaction at a 16K budget, OpenCode's compaction off. C: neither (today's default, no budget), as a reference.
  DeepSeek V4.1 Flash on Go, `gm trial`, one agent, no escalation.
- **Tasks.** The six LONGCTX tasks (seeds 1001-1006), two repeats per arm: 36 runs. Run after PERF-7 ends, under the
  benchmark lock, so no agent trial loads the machine during an FPS measurement.
- **Measures.** Mean grader score, full passes, cost, steps, peak request size, late re-reads (the forgetting
  detector's measure), collapses and automatic drops.
- **Decision rule (as for proposals).** B is recommended over A if its mean score is within 2 points of A's or
  better, with no fewer full passes, at 20% or more less cost; or 5+ points better at no more than twice the cost.
- **Prediction.** Same scores; B 40-60% cheaper and with fewer steps than A, from the smoke runs. C cheapest per
  step but with larger requests; its score is the ceiling.

### HARNESS-7: a pipeline fix; a frustration trigger tried and removed (2026-12-06)

While reviewing the pipeline before its first end-to-end run, found that a fix shipping its own profile files ran its
experiment arm without the 32K context limit, against a limited baseline. Both arms now share the limit. Added a test
that drives the pipeline with a fake command runner.

A third trigger, frustrated phrases recurring in the model's own reasoning, was built and then removed the same day.
Some models use words like "ugh" in ordinary reasoning, so the signal would be mostly noise. Of 379 `gm` agent logs,
none record reasoning text anyway (OpenCode's run output keeps only its token count).

### HARNESS-8: literature sweep, an attempt library and an evidence rule (2026-12-06)

The owner pointed to Harness^2 (arXiv 2610.14224, Google Cloud AI Research). It improves a frozen model's harness
per task: an editor proposes changes to the harness files, each candidate is run on the same task and contrasted with a
reference run, a composer keeps the supported changes, and a library keeps lessons backed by those contrasts. Reported
gains under OpenCode: +5.1 points (Gemini 3.5 Flash) and +11.5 (GLM-5) on WorkBuddy-Bench.

A sweep of recent arXiv work found related papers that this project had missed:

| Paper | Relevance |
| --- | --- |
| Self-Harness (2606.09498) | trace-driven minimal harness edits, kept only after regression tests; the closest match to this loop |
| RRSI (2609.24972) | recursive harness improvement overfits its own tasks; regularizes proposal and selection |
| Self-HPO (2610.22791) | alternates harness and policy optimization; policy training is out of scope here |
| CliffCompaction (2609.26779) | threshold compaction that drops bulky tool output and discards earlier summaries; cache reads were 78% of the uncompacted bill |
| Omokage (2611.39217) | agents rarely gain from GPU profilers; relevant to the 0 A.D. performance tasks |

Adopted now, since they cost nothing extra per run: (1) a library of every tested attempt with its numbers, given to
the building agent so it does not repeat a rejected idea; (2) IMPROVE.json must name the observed session moments the
change addresses. Not adopted: several candidates per finding and a composer (several times the cost on the Go plan),
and per-task improvement during a run. The loop already tests each fix on freshly generated tasks rather than the
tasks it was built from, which is the guard RRSI argues for. CliffCompaction is a candidate arm for a later long-context
experiment.


## PERF-7 result: PERF-6 re-run under check v6 (2026-12-06, 15:50-18:57Z; harness 6775d93 from a clean checkout)
- **Result: FAIL (similar mode, no goal).** Final check: FPS -0.1% (rounds -2.0%, +2.5%, +5.3%, -5.7%, -0.3%),
  memory -0.6%, data size 0.0%, paused SSIM 0.978, live SSIM 0.962 against the untouched game's 0.965 (CHECK-8 met).
  The shipped patch is one inert setting (`silhouettes = false`; nothing is selected in the benchmark). Cost: agent
  $0.16 plus research $0.11.
- **What the agent did.** 145 minutes, 182 model steps, no engine build (the build tool was read once, never run).
  It measured with the moving camera throughout. Findings it recorded: the terrain material fallback is worth +15.7%
  FPS but scores SSIM 0.919; a 2-tap shadow filter and a shadow-distance early-out kept similarity (0.979-0.984) but ran
  5.9% slower; DXT5 to DXT1 for 439 normal and specular maps saved 36 MB at SSIM 0.9725; half-resolution normal maps
  scored 0.964; `materialmgr.quality=7.9` scored 0.997 but ran 27% slower. It noted that the untouched game ran
  anywhere from 101 to 38 FPS across the session and trusted only interleaved numbers.
- **Time.** 62% waiting on jobs (benchmarks queued behind the shared lock), 20% benchmark calls, 15% model.
- **Lead audit.** No code behaves differently under measurement; the notes state plainly that no goal was reached
  and why each candidate was dropped. The PERF-6 shadow-cache idea was not tried again.
- **Reading.** Under a moving camera and live frames, this round found no change that is both faster and similar;
  the large lever it did find (cheaper terrain shading) is a visible quality cut. PERF-6's +10.9% does not carry over
  to a check closer to play: the prediction (FAIL, under +10%) held. Machine load from outside the sandbox again
  moved the untouched game's FPS by more than 2x within the session; the CHECK-5 guard held in the final check.

## LONGCTX-1 results: model-driven vs OpenCode compaction (2026-12-06)

Ran 18:58-20:46Z on harness 54adbcd, as pre-registered: 36 runs, arm order alternated per task, under the benchmark
lock. Per arm, 12 runs (6 tasks x 2 repeats):

| Arm | Full passes | Mean score | Total cost | Cost per pass | Median steps | Median peak request | Median TASK.md reads |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A: OpenCode compaction, 16K | 8/12 | 67.8% | $0.377 | $0.047 | 53 | 14.2K | 10 |
| B: model-driven, 16K | 12/12 | 100% | $0.364 | $0.030 | 25.5 | 15.9K | 5 |
| C: no budget | 12/12 | 100% | $0.134 | $0.011 | 17 | 30.5K | 1 |

- **A's four failures were crashes, not forgetting.** Each ended with OpenCode's error "Compaction summary reached the
  output token limit", and the session stopped with nothing done (2/59, the untouched score). The arm's 4K output
  cap is part of the cause: OpenCode's summary of a 16K history did not fit in 4K. A's passing runs took a median 70
  steps at $0.038 each.
- **B used the tools as intended.** 36 collapses across 11 of its 12 runs, one recall; it re-read TASK.md half as often
  as A. One B run was long (95 steps, $0.081).
- **Decision rule.** B over A: more full passes (12 vs 8) at 0.97x the cost, so "clearly better" by the pre-registered
  rule. On its own terms the prediction was wrong. Scores were not the same, because A crashed. And B was not 40-60%
  cheaper: about the same in total, 20% cheaper than A's passing runs, 35% cheaper per pass.
- **No budget was cheapest by far.** C passed everything at a third of B's cost. With DeepSeek's prompt cache, a 30K
  request that is mostly cached costs less than the extra steps a 16K budget forces. A budget only pays when the history
  would otherwise outgrow the real context window or the cache stops hitting. That did not happen in these tasks
  (peak 34K).

**Conclusion.** Model-driven compaction stays opt-in and off by default. When a session does need a context budget, it is
the better choice than OpenCode's compaction under a tight output limit. The crash in arm A is an OpenCode behaviour worth
reporting upstream, after the owner's yes: when the compaction summary hits the output limit, the session ends rather
than falling back to dropping old messages. Limits: one model, synthetic tasks, 12 runs per arm, and an arm A
configuration (4K output) that is tighter than OpenCode's default.

### HARNESS-9: first end-to-end self-improvement runs (2026-12-06)

Finding `forgetting-long-sessions`, started by hand as a development test.

- **Run 1** (20:48Z) completed research and was building when the owner's Claude session closed at 22:17Z, which killed it.
  Later runs start detached from the session.
- **Run 2** (23:21Z) finished research and two build rounds. Both building agents reported an opt-in "session memory"
  fix with passing tests, but the pipeline recorded "no verified change". The cause was the pipeline's own check:
  `npm ci` inside the check sandbox, which has no network, failed silently (`--silent`), so no round could pass.
  Re-checking round 2's patch offline with the copy's installed dev tools gave 202 of 209 tests passed, 0 failed, and a
  clean typecheck. Fix: the check links the copy's `node_modules`, mounted read-only, and installs nothing; a test
  asserts the build step never installs.
- **Run 3** (23:52Z-00:26Z, harness d3e834e) completed every step. The building agent wrote an opt-in "session
  memory": it pins the task file's rules, repeats them every 20 steps and after a compaction, and flags late re-reads.
  It passed the check, the audit and the tests with the switch on, and declared itself `universal`. Experiment: 4 fresh
  long-session tasks at the 32K limit, current harness vs the copy with the memory on. Both arms scored 100% (4/4)
  at $0.083 and $0.081. **Verdict: not adopted** (no score gain; 2% cheaper, below the 20% the rule asks for), so no
  question was put to the owner. The attempt is in the improvement library for later runs.
- **What this shows.** The loop works end to end, and its rule held back a fix that would not have helped. Its weak
  point is the experiment: at 32K the current harness already passes every task, so a fix can only win on cost. A
  tighter limit is not a clean fix either: at 16K, OpenCode's own compaction crashes (LONGCTX-1), so a fix could
  "win" by avoiding that crash rather than by remembering better. Harder long-session tasks are the better route.

## LONGCTX-2 Harder long-session tasks, calibration (2026-12-07; harness 5b5de90 + the new generator)

Owner's request after HARNESS-9: make the tasks harder so a fix can show a score gain. Owner's questions: why 32K, and
what about model-driven compaction. The 32K limit creates the pressure that long sessions bring: DeepSeek V4.1 Flash's
real window is far larger than these tasks (LONGCTX-1 peaked at 34K without a limit), and 16K with OpenCode's
compaction crashes (LONGCTX-1, arm A). Model-driven compaction does not crash at 16K, so it was calibrated as an
alternative pressure.

- **Level 2** (`make.py --level 2`; level 1 unchanged and byte-identical, so old results stay reproducible). Issues no
  longer point back to TASK.md for project values. Two early issues carry a maintainers' note changing one value, and
  TASK.md is not updated, so later issues need the new one. About a third of the issues are labelled
  customer-facing, which changes their CHANGELOG line, a rule stated only in TASK.md. A second TASK.md-only rule asks
  for a type check first in every fixed function taking `text` or `line`, and no issue mentions it. 64 graded items.
  Reference solution 64/64; a solution that misses the notes and labels 55/64.
- **Level 2 calibration** (2 tasks, seeds 2101-2102, one run per setting): 6/6 full passes, $0.024-0.059 per run, under
  no limit, OpenCode compaction at 32K and model-driven compaction at 16K. The agent read all 24 issues in one command
  and fixed them with one script, so nothing had to be remembered across a long session.
- **Level 3**: as level 2, but only the first issue is readable. `unlock.py` writes the next one when the previous
  function returns the right results on checks that do not depend on project values; each later issue is encrypted
  with a key derived from those results. Issues that need project values are spread over the second half. Reference
  solution 64/64 and opens all 23 locked issues; the untouched repository opens none. Tested in `test/longctx.test.ts`.
- **Level 3 calibration** (2 tasks, seeds 2301-2302, one run per setting, 01:56-02:30Z):

| Setting | Task 1 | Task 2 | Steps | Cost per run |
| --- | --- | --- | --- | --- |
| No limit | 64/64 | 64/64 | 84, 102 | $0.047, $0.063 |
| OpenCode compaction, 32K | 64/64 | 63/64 (CHANGELOG) | 131, 93 | $0.065, $0.050 |
| Model-driven compaction, 16K | 62/64 (one stale value) | 56/64 (four stale values) | 167, 169 | $0.128, $0.136 |

  The failures are the forgetting the loop targets: under model-driven compaction the agent wrote the timeout from
  TASK.md (41) where a maintainers' note had changed it to 19. No crashes. The two compaction settings are not
  comparable with each other here (different limits).
- **Decision for the loop** (lead's call, before any loop run on these tasks): level 3, OpenCode's compaction at 32K
  (the path a real session takes when its history overflows; below the ceiling, no crash, about $0.06 a run), six
  tasks per arm instead of four. One extra full pass in six single runs is within run-to-run noise (the 32K setting
  alone went 1 of 2), so "clearly better" now needs at least two more full passes with no lower mean score, or 5 points.
  The other parts of the rule are unchanged.

## HARNESS-10 Loop run 4: the fix was fitted to the test; hold the experiment out (2026-12-07)

- **Run 4** (02:31-03:06Z, harness fd86e78, level-3 tasks). The building agent wrote an opt-in "event-sourced session
  memory" (a ledger of rules and values with their source, newer values replacing older ones, a digest on new tool
  results). It stopped at the test step: its own test asserted the memory is off by default, which fails once the
  pipeline turns the switch on. Correctly not proposed.
- **The bigger problem.** Its evidence cited the experiment's exact trap (a value changed by a maintainers' note,
  41 vs 19), and its code matched the phrase "maintainers' note". The research and build agents had read
  `bench/longctx/make.py` and this notebook in their copy of the harness: the fix was being fitted to the test, the
  failure RRSI (arXiv 2609.24972) warns about for recursive self-improvement.
- **Fix: a held-out experiment.** Research and building now run on a snapshot with no git history (a plain copy would
  not do: agents work in clones of the repository, where `git show` reaches deleted files) and without
  `bench/longctx`, `test/longctx.test.ts` and `docs/experiments`. The change is applied back to the copy for the audit,
  tests and experiment. `docs/experiments/` joined the frozen paths. Tested with real git: both agents see one commit
  and none of the held-out paths, and the change returns to the copy.
- **Fix: the loop's experiments no longer count as evidence.** The detectors read every `gm` run, including the
  loop's own trials and the LONGCTX suites, so its tests fed its own findings. Runs now keep their label, and runs
  labelled `IMPROVE-…` or `LONGCTX…` are skipped; 64 earlier experiment runs were labelled from the run log.
  Forgetting is still the top finding (strength 88).
- **Fix: weakened tests in the index.** The weakened-test check compared the working tree with the index, so changes
  already staged (as in run 4) were not seen. It now compares with HEAD.
- **Library.** Run 4's record kept its summary; the sentence of evidence that quoted the benchmark was removed by the
  lead, so the next builder does not inherit it.

## HARNESS-11 Loop run 5: a proposal withdrawn; the clock had decided it (2026-12-07)

- **Run 5** (03:10-04:27Z, harness 6eee7f4, first run with the held-out experiment). The building agent saw no
  benchmark files; its fix is generic. Off by default, it pins the original task and quoted rule lines in the system
  prompt once a request passes 48K tokens, rebuilt at each compaction, and answers a late re-read with a pointer to the
  earlier result (or only the changed lines) when that result is still in context. Its evidence cites only real
  sessions. Experiment: level 3, six tasks per arm, 32K limit. Both arms 6/6 at 100%. The pipeline recorded $0.188 vs
  $0.336 ("as good at 44% less cost") and proposed an upstream PR.
- **Lead audit: not a real saving.** The fix's runs took more steps (median about 130 vs 100) and used at least as
  many tokens. The harness's price table doubles DeepSeek V4.1 Flash prices on weekdays 01:00-04:00 and 06:00-10:00
  UTC. The base arm ran 03:29-03:57 (peak), the fix 03:57-04:27 (not). The same tokens at one price: $0.188 vs
  $0.168, the fix 12% dearer. **Withdrawn** before it reached the owner; the library records it as rejected with the
  corrected numbers. Its 48K threshold is above the experiment's 32K limit, so the pinned brief may never have
  appeared; only its re-read pointers were exercised (its memory tool was called in 2 of 6 runs).
- **Fix: equal prices.** Arms are compared on what their tokens cost at the base price (`flatCost`), with the billed
  figures shown beside them. Tested on this run's numbers.
- **Fix: arms take turns.** One task at a time, alternating which arm goes first (as LONGCTX-1 did), so neither arm
  owns an hour of the day.
- **Note for earlier entries.** LONGCTX-2's calibration ran 01:40-02:30Z on a Monday, inside the peak window: its costs
  are billed at 2x. All its settings ran in the same window, so its comparisons hold; set against LONGCTX-1 (a
  Sunday), halve them.

## HARNESS-12 Loop run 6: correctly rejected; the experiment moves to the harness's own compaction (2026-12-07)

- **Run 6** (04:30-06:04Z, harness 4371198, first run at equal prices with alternating arms). The fix, off by
  default, keeps a per-session ledger on disk (task text, rule lines, every file read stored by content hash, and
  notes the model writes) and inserts one frozen digest after each compaction; two tools let the model search the
  ledger and add notes. Audit: no benchmark terms in the change or its evidence; its tools were called in 3 of 6
  runs. Experiment: level 3, OpenCode's compaction at 32K, six tasks. Both arms 6/6 at 100%; the fix cost $0.207 vs
  $0.150 at equal prices (38% more; it took more steps in 5 of 6 tasks). **Not adopted**, which is right.
- **Correction (lead).** My first reading of run 6 was that the experiment never compacted: the peaks stayed under
  20K. Wrong. The per-step token series shows the context falling from about 17K to 9-11K five to eight times per
  session. OpenCode's compaction fires near 17K whether the limit is 20K, 24K or 32K (checked with two extra
  calibration runs at 20K and 24K: same drops, both 64/64; $0.27 billed in the peak window). My audit script looked
  for a compaction event the run log does not carry. LONGCTX-2's no-limit runs have no drops and peak at 43-54K.
- **What it means.** Under OpenCode's compaction, level 3 is close to saturated: 1 graded item missed in 8 runs. The
  only setting with real misses is the harness's model-driven compaction at a 16K budget (62/64 and 56/64 in
  LONGCTX-2). A fix to forgetting can show a gain only where the current harness forgets, so the experiment now runs
  both arms with model-driven compaction at 16K (`LONGCTX_PRESSURE = "model16k"`). That setting is off by default;
  a fix that wins there is evidence for tight budgets, not for the default, and every fix is opt-in anyway.
  `docs/improve.md`, which the building agent can read, now says only that the budget is tight.

## HARNESS-13 Loop run 7: a proposal one task decided; the verdict now pairs tasks (2026-12-07)

- **Run 7** (10:00-15:03Z, harness ea12c19, first run under model-driven compaction at 16K; started after the peak
  window). The build took 2h14m. The fix, off by default, answers a re-read of a file already read with a short
  receipt (path, size, hash, head and tail, and the rule lines of task files) or a diff if the file changed, and adds
  a tool that returns the exact earlier content. Audit: no benchmark terms in the change or its evidence.
- **Result as recorded:** 91.7% vs 80.5%, 2/6 vs 1/6 fully passed, $0.489 vs $0.463 at equal prices. The pipeline
  proposed it.
- **Lead audit: one task decided it.** Per task (base, fix): 0.875/0.844, 1/0.875, 0.156/1, 0.938/0.859,
  0.969/0.922, 0.891/1. The fix won 2 tasks and lost 4. The third task's base run ended its turn after 41 steps and
  two minutes, saying it was about to read the next issue: a premature stop, not forgetting. On the other five tasks
  the fix scored 90.0% vs 93.4%. **Withdrawn** before it reached the owner; the library records it as rejected with
  these numbers.
- **The pressure works.** Under the new setting the current harness missed graded items in 5 of 6 tasks (scores
  0.875-0.969 apart from the stopped run), so the experiment can now show a real gain.
- **Fix: paired verdict.** Each arm's task scores are kept in run order. A higher mean counts only if the fix wins
  more tasks than it loses and is no worse with its single best task left out. Tested on this run's numbers.
- **Seen in passing:** a premature stop (the model ends its turn mid-task while saying what it will do next). One in
  14 runs under this pressure so far; worth a detector of its own if it recurs.

## HARNESS-14 Loop run 8: a stalled stream ate the build (2026-12-09)

- **Run 8** (10:48-12:32Z, harness 29bcd41, the owner's go-ahead after the deadline). Research finished; the
  building agent made a change (an opt-in layer that shrinks old tool results once, leaving task files and recent
  steps alone) but wrote no IMPROVE.json, so the audit rejected it and no experiment ran.
- **Cause.** The building agent took only 32 steps. One request's stream went quiet after its headers; OpenCode
  waited 82 minutes ("Timed out waiting for response data") before retrying, and the agent's time ran out before it
  could finish. The existing 60 s header timeout does not cover a stream that stops after the headers arrive.
- **Fix.** Agent profiles now also set OpenCode's `chunkTimeout` (time between streamed chunks) to 3 minutes for both
  providers, so a stall costs minutes rather than the whole build.
  A one-task smoke trial (level 1) with the setting passed at full score (17 steps, $0.009).
- **Budget.** The harness has had no live usage reading (no Go key configured on this machine), so it estimates from its own
  ledger: 12.0% of the month before and after this run (the ledger misses 189 requests with no known price).

## HARNESS-15 Loop run 9: tested and rejected; the build no longer stalls (2026-12-09)

- **Run 9** (16:20-18:44Z, harness 58b9c6c, the owner's go-ahead). Research and build took 28 minutes, against 2h14m
  in run 7 and a stalled 90 in run 8. The fix, off by default, replaces stale file reads in the outgoing history (a
  file read again later, or followed by several newer reads) with a short pointer that keeps the head, tail and
  rule lines, at rare checkpoints and just after a compaction, and adds a tool that returns the exact text. Audit: no
  benchmark terms in the change or its evidence.
- **Result:** 86.7% vs 89.8%, 0/6 vs 1/6 fully passed, $0.474 vs $0.416 at equal prices. Per task (base, fix):
  0.859/0.922, 1/0.859, 0.875/0.766, 0.875/0.906, 0.906/0.859, 0.875/0.891: three wins, three losses, a lower mean
  and 14% more cost. **Not adopted**, correctly; no lead correction needed.
- **The pressure holds.** The current harness again missed graded items in 5 of 6 tasks (0.859-0.906), as in run 7.
- **Pattern across runs 5-9.** Four tested fixes for forgetting, each a variant of keeping earlier reads or rules
  reachable (a pinned brief, a ledger and digest, read receipts, masked stale reads). None beat the current harness;
  all cost more. The library tells each new builder this, yet the builders keep converging on the same family. The
  next step is the owner's: keep the finding open, or close it until new evidence arrives.

## HARNESS-16 Loop run 10: a sixth forgetting fix, rejected (2026-12-09)

- **Run 10** (18:48-20:20Z, harness d4501df, the owner's go-ahead to keep going until the budget limit; the driver's
  log calls it "run 7" through a counting slip, since fixed). The fix, off by default, puts a capped set of salient
  lines, quoted verbatim from the messages a compaction drops, into the placeholder that replaces them, so rules and
  exact values survive the drop without a re-read. The builder named the five earlier attempts and argued this one
  differs: no standing text, no new tool, nothing rewritten except the placeholder. Audit: no benchmark terms.
- **Result:** 74.0% vs 79.2%, 1/6 vs 0/6 fully passed, $0.497 vs $0.364 at equal prices (37% dearer). Per task
  (base, fix): 0.922/0.797, 0.094/1, 0.922/0.859, 0.938/0.875, 0.938/0.047, 0.938/0.859: one win, five losses.
  **Not adopted**, correctly.
- **Early stops in both arms.** One base run ended after 30 steps (0.094) and one fix run after 10 (0.047), each
  stopping with work left. Run 7's withdrawn proposal came from the same kind of stop. They cancel here, but they are
  noise the paired verdict has to absorb; they are worth their own look.
- **Driver slip.** The unattended driver paused after this run because its check for a proposal also matched "not
  proposed". Fixed; run 11 started at 20:20Z with the estimate at 13.4% of the month.

## HARNESS-17 Loop run 11: a proposal withdrawn after a re-test; the verdict now confirms (2026-12-09)

- **Run 11** (20:20-22:04Z, harness d4501df). The fix, off by default, adds a tool that searches the full earlier
  history, compacted parts included, for exact text, paths or names, so the model can look a fact up instead of
  re-reading a file. Audit: no benchmark terms. The pipeline proposed it: 90.9% vs 75.3%, 1/6 vs 0/6 fully passed,
  $0.505 vs $0.438 at equal prices.
- **Lead audit.** Per task (base, fix): 0.797/0.938, 0.938/1, 0.938/0.875, 0.922/0.938, 0.859/0.875, 0.063/0.828.
  The last base run fixed the first issue, declared itself done and stopped after 7 steps, at about 10K tokens,
  before any compaction, so the fix cannot have caused the gap. Without that task the fix gains 3.4 points (4 wins,
  1 loss), under the 5-point bar; it is the same failure that decided run 7.
- **Re-test on fresh tasks.** Every loop run so far used the generator's default seeds (1001-1006). The same fix and
  the same current harness ran again on seeds 2001-2006, same alternating order: 94.5% vs 94.0%, 2/6 vs 3/6 fully
  passed, 3 wins and 3 losses, $0.558 vs $0.605. **Withdrawn** (proposal kept as proposal.withdrawn.json; library
  entry set to rejected). The fresh seeds were easier for the current harness (94.0% against 75-90% on 1001-1006).
- **The verdict had a gap.** Pooled over all twelve tasks the fix still "wins", 92.7% vs 84.6%, because the one
  7-step run carries 6.4 of the 8.1 points. The paired check only asked that the gain stay at or above zero
  without the best task. It now asks that the gain clear the same bar the mean had to clear (5 points, or zero when
  the fix wins by two more full passes). With that rule run 11 is rejected on its first six tasks (3.4 points).
- **Confirmation built in.** A fix that passes on the first six tasks now runs on six fresh ones (seeds from 2001)
  and must pass on all twelve together. It costs one more experiment, only when a proposal is in sight.
- **Early stops.** Runs that end themselves with work left now appear in about one in twelve trials (runs 7, 10,
  11), in either arm. They are the main noise in this experiment.
- **Pacing.** The unattended driver no longer starts a run within two hours of a weekday peak-price window, so a
  run is not billed double halfway through. Estimate after run 11 and the re-test: 15.6% of the month; the driver
  stops at 17%.

## HARNESS-18 Loop run 12: rejected; the driver stops at the budget line (2026-12-10)

- **Run 12** (10:03-12:48Z, harness c9c52e2, the first run under the stricter verdict). The fix, off by default,
  pins one quoted record of the task, later instructions, rule lines, the agent's own findings and the files already
  read, once a request passes a share of the context budget. Audit: no benchmark terms.
- **Result:** 85.7% vs 96.6%, 4/6 vs 3/6 fully passed, $0.532 vs $0.533 at equal prices. Per task (base, fix):
  0.906/1, 1/1, 0.938/0.156, 1/1, 1/0.984, 0.953/0.984: two wins, one loss, three ties. **Not adopted**, correctly.
  The one loss is a fix run that stopped itself after 28 steps; without it the arms are level. This time the early
  stop hit the fix, the mirror of runs 7 and 11.
- **Stop.** The estimate reached 17.32% of the month and the driver stopped, as set. Seven forgetting fixes have
  been tested under real pressure (runs 5-12); none beat the current harness on more than one task's luck. Early
  stops, about one trial in twelve in either arm, are now the largest source of noise and the next thing to study.

## HARNESS-19 Staged work, image checks and GPU pass-through on desktop Linux (2026-12-10)

- **Why.** The owner asked whether the harness is capable of large graphics changes on a Linux PC with an NVIDIA
  or AMD GPU, in general rather than for one task. Runs 5-12 show the model loses its way in long sessions and
  sometimes stops early, but does well on a short task with a check. So the harness should break a long job into
  short checked ones, give checks a way to judge pixels, and reach a desktop GPU. Nothing here is specific to one
  game or technique.
- **`gm stages PLAN.json`.** One `solve` per stage; a stage that passes is applied and committed before the next;
  each stage's check also runs the earlier stages' checks; a stopped plan resumes at the stage that failed. Tested
  on a real git repository with a stand-in for `solve` (order, resume, failure, dirty tree, nothing applied).
- **`gm image-check REF OUT`.** PSNR, largest channel difference and differing pixels between two images, exiting 1
  when a limit is missed, for use in checks. Dependency-free PNG (all color types, 8 and 16 bits, all five row
  filters) and PPM/PGM reading. Cross-checked against ImageMagick: 32.032 dB on a palette image, as ImageMagick
  reports; identical results for 16-bit PNG, 16-bit PPM and a PNG written with adaptive filters.
- **`--gpu`.** It needed `/dev/dri` and a Wayland display, which fits this machine but not a desktop PC with
  NVIDIA's proprietary driver. It now passes `/dev/dri` and NVIDIA's `/dev/nvidia*` nodes, and shares a Wayland
  socket only when there is one; without it, the sandbox runs headless (offscreen Vulkan, compute, benchmarks). The
  accelerated-display test still passes here; the NVIDIA path is tested only on a fake `/dev`, not on the hardware.
- **Not done.** Nothing here has been run on the target PC or with a model. Whether the model can write hard
  shader code is open; the stages and checks make a failure visible and resumable, not less likely.

## HARNESS-20 The sandbox on NixOS (2026-12-10)
- **Why.** The sandbox mounted `/usr` and linked `/bin` and `/lib` into it, as Debian, Fedora and Arch lay them out.
  NixOS keeps programs in `/nix/store`, reached through a real `/bin` and links under `/run`
  (`current-system`, and `opengl-driver` for graphics drivers), so there the availability probe failed
  (`/usr/bin/true` does not exist) and nothing could run sandboxed.
- **Change.** `systemRoots()` mirrors the host's system folders as they are: real folders bound read-only, links
  recreated, `/nix` bound when present, the `/run` links recreated after `/run` is emptied. The probe runs
  `/bin/sh`, present on both layouts. `--mount` may not cover `/nix`. The missing-sandbox message names the
  packages instead of one distribution's command, and the daily timer's PATH adds NixOS's program folders when
  they exist.
- **Checks.** A test builds both layouts in a temporary folder and checks the arguments; the real sandbox tests
  still pass on this Debian host (213/213). Not yet run on a NixOS host.
