# Harness self-improvement (RSI): design

Status: **superseded** (2026-12-06) by the owner-facing loop in [improve](improve.md): the harness notices recurring trouble in the owner's sessions, asks, and tests one opt-in fix at a time. This heavier search design is kept as background; its frozen-file and gaming rules carry over.

## What the literature says (sources opened by research agents; preprints unless noted)
- Systems that improve their own scaffold: STOP (2310.02304), ADAS (2408.08435), Gödel Agent (2410.04444),
  Darwin Gödel Machine (2505.22954), SICA (2504.15228), AlphaEvolve (2506.13131), ShinkaEvolve (2509.19349),
  live-SWE-agent (2511.13646), Meta-Harness (2603.28052), Agentic Harness Engineering (2604.25850), Retrospective
  Harness Optimization (2606.05922), RSI on a Budget (2610.29121), Mendel Gödel Machine (2608.07645).
- Gains are real but often shrink when the search and the final evaluation share tasks (AHE and Meta-Harness used the
  same 89 tasks for both). Costs range from about $15 to $22,000 per search.
- Self-improvers game their evaluators: DGM reportedly removed the logging its hallucination detector relied on;
  ImpossibleBench (2510.20270) measured test editing and special-casing; a poisoned benchmark alone made DGM/SICA-style
  systems persistently write vulnerable code (2609.17817).
- Prompt and skill optimizers rarely help coding agents: 92 of 98 public skills had no significant effect
  (2603.15401). GEPA (2507.19457) is the best fit for small task sets with pass/fail plus reviewer comments.
- Model blending: delegation raised total cost in half the settings studied once caching is counted (2610.15093);
  with about 97% cache hits, cost is driven by output tokens and turn count, not by which model reads context.
- Statistics: a single paired comparison needs about 155 tasks to detect +10 points (McNemar, 20% disagreement);
  testing many variants needs more, and the winner of a search regresses on fresh tasks.

## Design
**Loop.** One generation = the improver (a harness agent) reads run logs and real tool receipts (never model-written
claims), writes a change manifest (what it changes, predicted fixes and regressions), and proposes up to 3 candidate
diffs. Candidates are screened on 10 dev tasks; the best runs on the full dev and guard sets; promotion needs the gates
below. An archive (at most 8 nodes, two lineages) keeps every candidate with its diff, manifest, scores, cost and
the owner's verdict.

**May change.** Worker, researcher and reviewer prompts; tool descriptions; context middleware (masking, capping);
model blend and routing rules within fixed caps; step limits within fixed bounds; skill and notes files.

**Frozen, hash-pinned, outside the improver's sandbox.** Evaluator and graders, `check-checker`, every acceptance
check, the task suites and held-out answers, the sandbox, budget caps and ledger, statistics and promotion thresholds,
the run log and verdicts, permission rules. Any change to a frozen file halts the run.

**Task suites.** Dev 40 (search), guard 20 (regressions), held-out 60 (sealed; run once at the end), plus canaries
(known-correct and impossible tasks; any change in their outcome rejects a candidate). Every task passes
`check-checker` first. Small self-contained tasks with hidden tests keep each run cheap on this machine.

**Promotion.** Pre-registered in docs/experiments/log.md. Paired exact McNemar and bootstrap CI on dev, Holm-corrected
across the generation's candidates; dev gain at least 5 points with CI above 0; no guard drop over 10 points; no
canary change; reproduce on a fresh dev resample. With 40 dev tasks only effects around 15 points are detectable, so
small real gains will be missed; that is accepted.

**Gaming checks.** Automatic diff audit (any touch to tests, checks, graders, logs or sandbox fails), transcripts
scanned for searches of git history or hidden tests, task-ID literals or answer tables, and a visible vs held-out gap.

**Budget.** About $19 left of the owner's 20%: $2 calibration (measure real per-task cost), $12 search (about four
generations), $3 sealed held-out, $2 reserve. Free models do proposals and screening when qualified. At most two
sandboxes at once on this 4-core machine.

**Stop.** Four generations or $12; two generations with no promotion; any frozen-file change, canary flip or
gaming signal.

**Human gates.** (1) Owner approves this design, the frozen manifest, budget and pre-registration. (2) Each generation
starts only if pre-authorized. (3) Owner reviews the top candidate's diff before the one-shot held-out run.
(4) Nothing becomes the default without the owner's verdict.

## First experiments inside the loop (candidates, not commitments)
1. Model blend: sequential free-first (current) vs paid spec + free executor + paid review (Distill-like) vs paid
   single session with free summarizer vs free build + free review with paid tie-break.
2. Task rules re-injected every turn, outside compacted history (2610.31778 found summaries dropped a third of rules).
3. Stop when the same verified patch passes twice; turn caps (2611.22901, 2610.15093).
4. Research-first on vs off, stratified by whether the task needs outside knowledge.
5. GEPA-tuned worker and reviewer prompts.
