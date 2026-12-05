# Paper outline (draft, 2026-12-04)

Working title: **Ten dollars a month: what a budget coding-agent harness needs for open-ended optimisation work**

Alternative: *Checks, clocks and checkpoints: lessons from running a small-model coding agent on an open-ended
game-optimisation task.*

Status: outline only. Every claim below points to an entry in [the experiment log](../experiments/log.md); entries
marked *pending* are not yet run, and the paper is not written until they are.

## Thesis

On a fixed, small budget (one $10/month plan, a cheap model, a 4-core laptop), the limiting factors of a coding agent
on open-ended work were not model ability but the harness around it: defective acceptance checks, measurement noise,
lost work at time-outs, and time spent waiting. Cheap harness changes fixed most of these; written instructions alone
did not.

## Contributions (candidate)

1. **An open-source harness** (Apache-2.0) around OpenCode V2 and DeepSeek V4.1 Flash: budget stops, free-model
   rotation with a free/paid relay, sandboxed rounds, verify-gated patches, research-first briefs, handovers between
   rounds, harness-injected clock and idle-wait notes, and a transcript profiler (`gm spend`).
2. **A field study of check defects**: in the first eight real tasks, 4 of 4 escalations to more effort were caused by
   defective acceptance checks, not task difficulty (EXP-001). Seven check defects in total so far, including one found
   by the agent itself (TEAM-1, defect 7). Checks need tests of their own (EXP-004, CHECK-2).
3. **Instructions vs harness enforcement**: an instruction in the task text ("keep your best result in the
   repository") was read and ignored (PERF-2); a harness-injected clock note made every later agent save its work
   (PERF-3). The same pattern for waiting: a prompt rule failed, an injected note was quoted back (HARNESS-3).
4. **Measurement noise as the bottleneck for open-ended optimisation**: one check's FPS spread was about ±5 points and
   its similarity score crossed the threshold between runs of an identical patch (PERF-4), so single checks passed
   noise. A redesigned check (more, shorter, interleaved runs; several reference frames) separated a real +8% patch
   from the +10% bar (CHECK-2).
5. **Where the time and tokens go**: benchmarks 43-70% of wall time, waiting on them up to 83% of a round, model
   thinking about 15%; reading the check's own scripts caused 36-44% of re-sent context (PERF-1 audit, PERF-3,
   `gm spend`).
6. **A harder, original evaluation suite** (24 multi-file Python tasks with stated specifications and hidden tests),
   built because the earlier one saturated once tests were visible (EXP-008b: 63% → 100%) (SUITE-3).

## Sections

1. **Introduction.** Budget agents; why open-ended optimisation is a harder test than bug fixing (no fixed answer,
   noisy measurement, a visual-similarity constraint); the question: what does the harness have to do?
2. **Setting.** Hardware (Intel N150, 6 GB, virtualised GPU), plan and prices, model, OpenCode V2. Cost accounting
   (ledger vs provider meter, EXP log header). Owner-in-the-loop roles: lead (Claude) writes checks and audits; the
   owner sets goals and approves harness changes.
3. **Harness design.** Rounds and escalation; sandbox (EXP-003 escapes and fixes); free-first and relay (EXP-005,
   HARNESS-3); research brief with tagged facts (EXP-006, HARNESS-2); handover; clock; output caps; benchmark queue;
   team mode (SKILLS-0); third-party skill sets.
4. **Evaluation method.** Pre-registration and its limits (one operator); suites v1/v2/3; the open-ended 0 A.D. task
   and its check (PERF-CHECK, CHECK-2, check v3/v4); paired, interleaved measurement; transcript audits by independent
   reviewers with lead spot-checks.
5. **Results.**
   - 5.1 Check defects and the check-checker (EXP-001, EXP-004, CHECK-2, defects 7-8, CHECK-3, CHECK-4).
   - 5.2 Suite results: v1 vs v2 (visible tests), suite 3 baseline (92-96%, near ceiling), Superpowers skill set vs
     none (EXP-012: no measurable effect; skills loaded in 18 of 48 runs), research first and high effort (EXP-009/010,
     *pending on a harder suite*).
   - 5.3 Open-ended optimisation: PERF-1 to PERF-4 as a sequence of harness fixes (table: run, change, outcome, cost,
     wall-time split); TEAM-1 solo vs lead with helpers (*pending*); PERF-5 with frame rate, memory and data size
     (*pending*).
   - 5.4 Cost: dollars per run and per pass; free-tier share; where tokens go.
   - 5.5 Owner-defined discovery test: whether open-ended research finds a specific technique the owner knows of,
     without being told (EXP-006; *pending*; the technique stays undisclosed until the test ends).
6. **Negative results and things that did not work.** Compiler flags gave no gain (EXP-011); shader-level savings
   inside noise (PERF-3); prompt-only rules (PERF-2, HARNESS-3); a third-party agent framework that loaded but
   registered no agents (SKILLS-0).
7. **Threats to validity.** One operator and one machine; checks written by the same lead that runs the experiments;
   small samples (single runs per arm in the PERF series); model and provider drift; Exercism contamination (suite
   v1/v2); tasks drafted by one model family (suite 3); machine-speed drift during GPU runs.
8. **Related work.** Agent harnesses and skills (SkillsBench arXiv 2602.12670, SWE-Skills-Bench arXiv 2603.15401);
   time awareness (arXiv 2610.10833); asynchronous tool use (arXiv 2412.07017, 2605.15077); context management
   (arXiv 2508.21433, 2611.05306); benchmarking methodology (Duet benchmarking arXiv 2001.05811, TUNA arXiv
   2503.01801); failure attribution (arXiv 2505.00212); research agents (BeyondSWE arXiv 2603.03194, DeepHalluBench
   arXiv 2601.22984).
9. **Conclusion and next steps.** Engine-source optimisation stage; Android build; local decision model.

## Figures and tables (planned)

- Fig. 1: harness architecture (rounds, sandbox, research, handover, relay).
- Fig. 2: wall-time split per session (from the spend dashboard data), PERF-1 to TEAM-1.
- Fig. 3: check noise before and after CHECK-2 (per-round FPS ratios for no-op and real patches).
- Table 1: check defects (id, how found, effect, fix).
- Table 2: PERF series (run, harness change, best result, pass, cost).
- Table 3: suite 3 baseline and arms with paired sign tests (*pending*).

## Data and artefacts to release

Harness source and tests; the experiment log; per-run `gm spend` summaries with home paths removed; the suite-3
builder and validator (the tasks themselves after the experiments end, since agents can browse the web); the check
scripts.

## Open before writing

- TEAM-1 done (no reliable pass; single checks flip near the bar). CHECK-3 now requires two passing checks.
- Suite 3 done: calibration 92% after the audit (near ceiling); EXP-012 shows no effect of Superpowers on passes,
  cost, steps or time. A harder suite is needed for pass-rate effects.
- PERF-5: run 1 lost to a harness defect (HARNESS-4, fixed) and exposed check defect 8 (CHECK-4, fixed). Run 2 failed
  at FPS +8.3%, SSIM 0.973; settings plateau near +8% at the visual bar, and the research brief rested on an
  unchecked premise about the installed data (a research-prompt candidate).
- Decide on venue and length (workshop paper vs arXiv report).
