# DeepSeek God Mode: final master plan (Revision 3), as adopted

Revision 3, 2026-11-30. **An engineering proposal, not a validated performance claim.** This follows the owner's Revision 3 section by section and records, for each, what exists in this repository. Status words: **built** (code and tests), **live** (also seen working on a real run), **to build**.

Guiding quantity: **expected value = probability of verified success / total resource cost.**

## 1. Mission and non-goals
Match Claude Sonnet 5.5 on the owner's real workload and complete at least as many independently verified tasks per subscription month for a $10 cloud subscription. Opus-class results on hard tasks are a stretch goal. Target host: 100 GB DDR3, 8 GB VRAM; electricity, tax and hardware reported separately. Non-goals: dependence on permanent free promotions, training a foundation model, unauthorized security work, circumventing provider quotas or restrictions, autonomous production deployment.

**Status:** no benchmark has been run. Development is on an Intel N150 ChromeOS VM with 6 GB RAM.

## 2. Stack
OpenCode pinned to a tested release; free and Go requests only through the native client. Plugin and controller in TypeScript. DeLM-inspired coordination and Distill-inspired context handling, ported only where measured. SQLite WAL ledger, ripgrep, language tools. Rootless containers and worktrees. Apache-2.0.

| Item | Status |
| --- | --- |
| Plugin on the documented V2 plugin API; no fork; `gm doctor` and `gm update` gate upgrades | live (2.4.3) |
| Per-session model selection | live: uses the experimental `model.resolve` hook, backed by a second guard on `model.request` |
| Isolation | bubblewrap + pasta, standalone copies, throwaway profiles (built; review-found escapes replayed as tests). Rootless containers to build |
| Evidence store with full-text search, tree-sitter, embeddings | to build; add only if measured to help |
| Local LFM and decision model | to build on the server; see section 6 |

## 3. Capability registry
Refresh official metadata on start and on a schedule; record provider, model, availability, cost, context, tools, efforts, data terms, date checked. Quarantine unknown revisions to public synthetic tests. Keep per-task-family results with sample counts and confidence bounds, per model, endpoint, effort and harness version. No single intelligence score.

**Status:** live: catalog refresh, fingerprints, privacy facts with source and date, 6-ability smoke probes (every 7 days and on change), cooldowns, demotion on errors. Unknown data terms are excluded under `strict`. Rotation has already withdrawn models that left the catalog the same day. **To build:** per-family profiles with confidence bounds, public-data quarantine runs, reliability and latency history, retention of regressions.

Candidates are discovered live, not hard-coded. Promotions come and go (two Go free models vanished within a day of testing).

## 4. Router
**A. Hard filter** (eligibility, privacy, tools, context, permissions, availability, limits, budget). No classifier may change permissions, bypass a refusal or override privacy. **B. Estimate success** per candidate (deterministic, local, free, one paid agent, two peers, larger team) using lower confidence bounds. **C. Cheapest expected whole-task cost among those meeting the quality bar**; otherwise use the best approved option, ask, or abstain. Keep model and session affinity; switch at checkpoints. Reassess after two materially different failed attempts. A provider refusal ends that request and is never rerouted.

**Status:** A is built. B and C are **to build**: today's router is text rules (start level) plus one same-level retry after a real verification failure, then escalation. With `--verify` and Go connected, `gm solve` tries the best qualified free coder first and moves to the paid model at level 1 only after a real free failure; free rounds are not charged against task caps. A typed local decision interface with schema validation and fallback is built (loopback only); no model serves it yet.

## 5. Collaboration
One agent by default; a peer only for an independent hypothesis, parallel subtask or real review. Own sessions and worktrees. Board with claims, expiring leases and typed evidence (HYPOTHESIS, FACT, FAIL, DONE) with provenance and sensitivity. Peer claims are not authority; votes are not proof. Merged candidates are re-verified. Four agents stay off until ablations justify them.

**Status:** live: two peers, board, leases, FACT/FAIL/HYPOTHESIS, DONE, verify-gated selection. Free-first sequential rounds (free attempt, then paid) are built. A read-only researcher now runs once before the first build round and its sourced brief is quoted to workers as data to verify (tests only; no measured benefit yet). **To build:** provenance and sensitivity fields, verified promotion of facts, simultaneous free + paid mixed peers, merge handling.

## 6. Context and local hardware
Stable prefixes, hash-deduplicated reads, incremental diffs, exact errors preserved, full logs archived, deterministic reduction before any model summary. Measure quota saved net of cache effects. Local: a quantized 1.2B utility model and a small decision model; keep 2 GB or more of VRAM free; suggested RAM caps 24 GB inference, 32 GB builds, 16 GB indexes and OS, 28 GB spare.

**Status:** live: stable prefix, duplicate tool-output removal, one-time output capping with full text kept. To build: incremental reads, summaries, retrieval. No quota saving has been measured. On the dev VM a 1.2B model was slow (59 s) and wrong on one log test, so local models wait for the server. GPU model unknown.

## 7. Skills and tools
On-demand `SKILL.md` files, project-authored. Policy lives in code, not prompts. Specialist tools only for authorized work. Default-deny network and filesystem for untrusted work; secrets never go to prompts or sandboxes.

**Status:** all 13 Revision 3 skills exist (instructions only; none has been measured). Sandbox limits: agents keep internet access (not this machine's services) and a copy of the access token. **Network default-deny for agents is not met.** See [security](security.md). Specialist tools are not integrated.

## 8. Budget and operations
$10 Go, Extra Usage off, no automatic purchases. Quota is a shared normalized allowance. Poll sparingly, reconcile, reserve before parallel launches, stop when accounting is unavailable. 10% monthly reserve, per-task caps of 0.2 / 0.5 / 1 / 2% by level (starting guesses). Free allowance tracked separately; cooldowns honored; **no proxy, account or key rotation.**

**Status:** live: usage endpoint through OpenCode's sign-in, local ledger, 10% reserve, peak-hour pricing (2× weekdays 01:00–04:00 and 06:00–10:00 UTC), two independent stops, an optional owner's monthly cap that blocks when usage is unreadable, per-task caps. The live catalog lists a $100 monthly allowance for DeepSeek V4.1 Flash on Go (checked 2026-11-30). **To build:** transactional reservation before parallel launches (today parallel agents can overshoot by their in-flight requests), `opencode.allowance` reconciliation, free-request counting. Extra Usage cannot be read or set by this software.

## 9. Verification and benchmark gate
Compare Sonnet 5.5 in the owner's workflow, single paid Flash, single free models, optimized Flash, homogeneous and mixed pairs, and the full harness, with pinned revisions, equal time caps and held-out tasks. Smoke phase: 10–20 tasks, two repeats. Later 50–100 held-out tasks. Pre-registered noninferiority margin: 5 points, claimed only if the lower confidence bound of the paired difference is at least -5. Throughput is **verified completed tasks per subscription month**. Without a measured Claude baseline the comparison is reported as unresolved. No extra paid benchmarks without approval.

**Status:** to build. Nothing may be claimed yet.

## 10. Continuous improvement
Record model, task class, routing reason, evidence, acceptance, cost, time, retries and failures; local and redacted. Learn distributions, test any classifier or bandit offline, never on the holdout. Every policy change is versioned, reviewed, replay-tested and reversible. Agents never change permissions or live policy.

**Status:** built: a local record per `gm solve` run (routing reasons, rounds, per-agent tools, skills, tokens, cost, verification), task text only on opt-in, and `gm accept` / `gm reject`. **Nothing learns from it yet.** Interactive sessions record only token use.

## 11. Layout and commands
Revision 3 proposes `packages/*`. This repository keeps one package with the same modules as folders under `src/` (`rotation` = registry, `router`, `god` = coordinator and verifier, `context`, `budget` = quota, `runlog` = telemetry): splitting it would add build tooling without changing behaviour.

Commands (`node src/cli.ts …`): `run`/`solve`, `models`, `budget`, `status`, `explain`, `runs`, `accept`, `reject`, `doctor`, `update`, `rotate`. To build: `bench`, `resume`, selectable local-only / free-only / paid-only modes, API cancellation and resumable checkpoints.

## 12. Sequence and gates

| Gate | State |
| --- | --- |
| Preflight (release, terms, free access, hardware, licenses, Extra Usage off) | done except server GPU; Extra Usage is the owner's check |
| Baseline with reconciled accounting | partly: ledger matched one run token for token; no usage-meter reconciliation (spend too small to register) |
| Registry and router | registry live; success-estimate routing to build |
| Context optimization with paired trials | code live; trials to build |
| Two-agent collaboration gate | mechanics live; no measured advantage yet |
| Mixed-model collaboration | to build |
| Full evaluation | to build |
| Release | repository published as early work |

## 13. First long task: shrink and speed up a large free game
Requested by the owner as an end-to-end test of the harness: port a large free game to run well on this Chromebook (with Android in mind), under a deliberately tight disk budget by **streaming the download piece by piece, optimizing, and continuing**, with efficient formats and hardware-specific speedups, screenshots, and automated end-to-end testing by DeepSeek. Rules: measure the untouched game where feasible, change one thing at a time, profile before porting code to Rust, agents may not edit the acceptance checks, keep licenses and credits. Results are documented under `ports/`. One game shows capability, not a general ranking.

**Status (2026-12-01).** Done: streamed data shrink (3.4 → 2.0 GB, -9% memory, same FPS), DeepSeek-written E2E test and
FPS benchmark, engine CI builds (no FPS gain: GPU and driver bound, EXP-011), shadows-off performance mode (+22–27%).
**To do**, in order: (1) open-ended optimization run on 0 A.D.: research, then profile CPU vs GPU per frame, then change
engine code, shaders or data where the profile points; goal well over +10% FPS, with a visually similar mode and a
performance mode reported separately; guardrails are screenshot similarity, replay determinism and the E2E test.
(2) Port memory-heavy engine code to Rust only where profiling justifies it. (3) Android APK for the Chromebook (x86_64,
ARC) with a DeepSeek E2E test of it. (4) Write-up with screenshots, credits and licenses under `ports/`.

## 14. Sources and uncertainties
- https://opencode.ai/docs/go/ , https://opencode.ai/docs/zen/ , and the live catalogs
- https://github.com/yuzhenmao/DeLM , https://github.com/samuelfaj/distill
- https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct , https://www.liquid.ai/blog/d1-open

Promotions and privacy terms change. DeLM's selected-task results do not validate this implementation. Local compatibility and speed, concurrency limits, monthly throughput and energy cost are unknown.
