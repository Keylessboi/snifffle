# DeepSeek God Mode (snifffle)

*Running OpenCode with upgrades.*

A budget-aware coding-agent harness: an [OpenCode](https://opencode.ai) V2 plugin plus a small `gm` command line.
DeepSeek V4.1 Flash does the main coding through OpenCode Go. Free models take on helper work and are rotated as they change.

**Status: early. No benchmark has been run, so there is no evidence yet that it matches Claude Sonnet or any other model.**

## What works

| Piece | How it was checked (OpenCode 2.4.3, 2026-11-30) |
| --- | --- |
| Free-model rotation: live catalogs, capability probes, privacy filter, cooldowns | tests, live probes on both providers, one real rate limit cooled down |
| Hard budget stop on two independent hooks | `gm doctor`: each hook alone blocks the request |
| Live Go usage through OpenCode's own sign-in | live: usage endpoint read by the plugin |
| Long-output capping with the full text saved | live |
| Duplicate tool-output removal that keeps the prompt cache prefix stable | live: second copy replaced in the outgoing request |
| Helper agents on rotated free models | live |
| Two-agent God Mode: separate worktrees, shared board, verify-gated patch | one live run on a three-test toy bug, using the free DeepSeek model |
| Paid DeepSeek, two agents, high effort | one live run on the same toy bug (off-peak): both passed; the ledger matched the run's token counts exactly, $0.0081 estimated. Usage endpoint still showed 0% (whole percents), so the price estimate is not confirmed against billing |
| Free-first verified rounds and retry before escalation | tests: first round on the best qualified free coder, one same-level retry after a real failure, free rounds outside task caps |
| Adaptive escalation, 13 on-demand skills, safe OpenCode updates | tests (escalation); `gm update` has not yet had a newer release to upgrade to |
| Checker preflight and fixed-model trials | tests with a fake launcher: a bad check stops `solve` before any model call; a trial never escalates or applies patches |
| Read-only research before building | tests with a fake launcher: sourced brief saved and quoted to workers, free helper or low-effort paid model; limit never blocks the build |
| Self-improvement: notices recurring trouble in your sessions, asks you, then researches, builds and tests an opt-in fix and asks again before a PR or a local change ([improve](docs/improve.md)) | tests; detectors run on this project's own logs (forgetting in 9 long sessions, waiting in 11). The full loop has not yet carried a fix through to a PR |
| Model-driven compaction (off by default): the model collapses finished stretches of history into its own summary and can read the originals back | tests; live smoke runs at 32K and 16K budgets (LONGCTX in the [notebook](docs/experiments/log.md)) |

## Not done or not verified

- Paid DeepSeek has had one live test only (below). DeepSeek V4.1 Flash is hosted outside the US and Europe, so Go requires *Global* under Settings → Privacy → Regions.
- The router is built-in text rules. No decision model (Distill's Jev or another) is connected.
- Four-agent runs, benchmarks (DeepSWE, Terminal-Bench, SWE-bench), and any measured quota saving.
- Local models. `config/profile.server.json` points the router at `http://127.0.0.1:8091/decide` (`POST {task}` → `{level: 0|1|2}`), but **no service providing that exists yet**. Laya or d1 would need a small adapter. Until then it falls back to the built-in rules.
- Rootless containers, success-estimate routing, learned routing, and the formal-verification and reverse-engineering tool integrations.
- The level thresholds and the $0.50 per-agent cost estimate are untuned guesses.

## Setup

Requires Node 24+, git and OpenCode V2 (`npm install -g @opencode/cli`).

```bash
npm test
```
```bash
node src/cli.ts install
```
```bash
node src/cli.ts timer
```

`install` links the plugin, agents and skills into `~/.config/opencode`. `timer` probes new free models daily.
Both record this folder's path, so run both again after moving it.

### OpenCode Go

1. In [the OpenCode console](https://opencode.ai/console): keep **Extra Usage off** (it spends real money past the limits, and this software cannot see or change that setting). Decide whether to allow Global regions.
2. `opencode auth login` (`opencode` and `opencode2` are the same program).
3. `opencode service restart`

## Use

Plain `opencode` now has the harness. For verified, escalating runs on a clean git repository:

```bash
node src/cli.ts solve "describe the task" --repo ../my-project --verify "npm test"
```

With `--verify` and OpenCode Go connected, the first round uses the best probed free coder; it moves to the paid model at level 1 only after a real free failure, and `--no-free-first` restores paid-first. After any real verification failure the next round retries once at the same level before escalating. Free rounds are not charged against the task cap.

`solve` begins with one read-only research round: the free helper when one is qualified, otherwise the round's model at low effort. Its brief is saved as `research.md` in the run folder and quoted to every build agent as advice to verify, not as instructions. A failed or limited research round is logged and ignored; `--no-research` skips it, `--research only` stops after it. Research is charged like any round (free models cost nothing).

`--apply` applies a patch only if it passes `--verify`. `--allow-shell` lets agents run commands without asking. Those commands and the verify command run sandboxed (packages `bubblewrap` and `passt`; merged-`/usr` distributions and NixOS both work); it has limits, so read [security](docs/security.md). Give the sandbox extra read-only tools or data with `--sandbox-ro PATH`. Put acceptance checks outside the repository and mount them with `--verify-ro PATH`, which agents cannot see. Mount data read-only at a fixed path with `--mount SRC:/path`. `--gpu` shares the graphics devices (`/dev/dri`, and NVIDIA's `/dev/nvidia*` nodes on the proprietary driver) and, when the host has one, a Wayland connection; without a display it runs headless, which is enough for offscreen Vulkan, compute and frame-time benchmarks; for programs that need X, `scripts/nested-display.sh` starts a private accelerated display inside the sandbox (`apt install xwayland mesa-utils x11-apps`). Give agents data to work with using `--input DIR` (read-only at `.gm-input/` and kept out of patches).

If an acceptance check crashes, the run stops without escalating. Fix the check, then re-test the saved patch for free with `verify --repo … --seed <patch> --verify …`.

A check that accepts broken work makes every paid round pointless. Test it before spending:

```bash
node src/cli.ts check-checker --repo ../my-project --verify "npm test" --good good.patch --bad bad.patch
```

It uses `verifyOnly` (no model calls) and passes only if the good patch verifies, the unmodified repository fails, and every bad patch fails. It takes the same `--verify-ro`, `--input`, `--mount` and `--gpu` options as `verify`. Add `--checker-good PATCH [--checker-bad PATCH]...` to `solve` to run that preflight first; if it fails, no model round starts.

For a large change, `stages PLAN.json` runs one `solve` per stage, applies and commits each that passes, and checks every earlier stage again with each later one; `image-check REF OUT --min-psnr DB` compares two images for rendering checks. See [stages](docs/stages.md).

For repeatable single-model measurements, put tasks in a JSON file (`[{ "repo": "…", "prompt": "…", "verify": "…", "seed": "…", "inputs": [...], "verifyRo": [...], "mounts": ["SRC:/path"], "gpu": true }]`) and run `node src/cli.ts trial --tasks tasks.json --model provider/id --repeats 3 --label smoke`. Each task/repeat is one round with that exact model and one agent: no escalation, no free-first, no patch application. Results go to the run log with the label; the printed summary shows pass/fail (a free model's limit is "limited", not a failure), cost, steps and wall time, plus totals.

Every run is recorded locally. Review it with `runs` and `explain <id>`, then give your verdict with `accept <id> --reason …` or `reject`. Passing verification is not the same as acceptance.

To cap spending, set `{"budget": {"monthlyCapPercent": 19}}` in `config/local.json` (not committed).
Agents start from a fresh worktree, so `--verify` must install anything untracked that it needs.

`gm improve` shows what the harness noticed in your sessions and asks whether to work on it ([details](docs/improve.md)).

Model-driven compaction is off by default. To try it, set `{"context": {"modelCompaction": {"budgetTokens": 65536}}}` in
`config/local.json`: requests are kept under that budget, the model gets `context_collapse` and `context_recall`, and a
usage note appears on tool results from half the budget. Turn off OpenCode's own compaction alongside it
(`"compaction": {"auto": false}` in OpenCode's config).

Other commands: `status`, `budget`, `models`, `rotate`, `route`, `stats`, `check-checker`, `trial`, `improve`, `doctor`, `update`. Run `node src/cli.ts --help`.

## Staying current

OpenCode is neither forked nor patched, so there is nothing to rebase.

- `node src/cli.ts doctor` tests every OpenCode behaviour the harness needs, in a throwaway profile on a free model.
- `node src/cli.ts update --apply` installs a newer release to a temporary folder, runs the doctor, and upgrades only if all checks pass. It cannot protect you if you upgrade some other way: run the doctor afterwards.
- Models, prices (including DeepSeek's 2× weekday peak hours, UTC) and free-tier changes come from OpenCode's live catalogs.
- Privacy facts for new free models are the one manual step: unknown models stay excluded until someone adds a sourced entry to `config/model-overrides.json`. `gm status` lists them under `unreviewed`.

## Rate limits

When a free model is limited it cools down and another offered model takes over. If the whole allowance looks spent, probing stops. The project deliberately does not use proxies or account rotation to get around limits.

## Corrections to the original plan

- Free Go and Zen models are limited-time and have a daily request limit; they are not unlimited.
- The plan's per-task cost figures and capacity estimate were not confirmed for DeepSeek; the DeLM paper reports no DeepSeek per-task cost.
- DeLM's public benchmark scores each worker's solution separately. Picking the best patch by your verify command is this project's own rule.

More: [master plan](docs/plan.md) · [phone access](docs/remote.md) · [security](docs/security.md) · [moving to the server](docs/porting.md) · [rotation](docs/rotation.md) · [board](docs/board.md) · [budget](docs/budget.md)
