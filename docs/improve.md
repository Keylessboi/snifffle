# Self-improvement: notice, ask, test, propose

The harness watches for trouble that keeps coming back in your sessions. When it finds some, it asks you before
doing anything about it. For example:

> I noticed that in 9 of our recent long sessions I lost track of things I had already read, and went back to re-read
> them (sometimes the task's own instructions). Would you like me to run tests, research a solution and open an
> upstream PR?

Nothing is researched, built, published or changed in your setup without a yes from you. A yes to the first question
pays only for research and testing. A second question comes with the test results; your answer to it decides whether
anything leaves your machine or changes your setup.

## 1. Notice

Detectors read what the tools recorded: token counts, tool calls and timings, never a model's own account of itself
(`src/improve/notice.ts`). Sources:

- the event logs of agents in `gm solve` and `gm trial` runs;
- a small trace the plugin keeps for each of your own OpenCode sessions (`<state>/sessions/<id>.jsonl`): request
  sizes, which files were read, long waits, compactions. No message text is stored.

Only the last 14 days count. Current detectors:

| Finding | Pattern |
| --- | --- |
| Forgetting in long sessions | two or more sessions over 100K tokens (or compacted) that re-read files 30 or more steps after their last read, or re-read the task's own instructions |
| Waiting on long jobs | two or more sessions of 30+ minutes that spent a third or more of their time blocked on builds or benchmarks |

## 2. Ask

There are two ways it asks:

- **In an OpenCode session.** It adds a note asking the model to put the question to you once, at a natural pause. The
  model records your answer with `gm_improve_answer`. The answer only counts if your own latest message says it, so a
  model cannot answer for you. At most one question per session. Another session asks again only after three days
  without an answer. Agents in `gm` runs never ask.
- **From the command line.** `gm improve` lists findings and asks about each, or `gm improve answer ID yes|no|later|never`.

| Answer | Effect |
| --- | --- |
| yes | starts step 3 in the background |
| later | asks again after three days |
| no | asks again only if the pattern has doubled |
| never | never asks about this finding again |

## 3. Research, build, test

The yes starts `gm improve run ID`. Its log is `<state>/improve/ID/run.log`, and `gm improve` shows its status.

1. Copies the harness into a work folder (your untracked `config/local.json` included, so it runs the same way).
   Research and building happen on a snapshot of that copy with no git history and without the experiment's tasks,
   grader, tests and recorded results (`bench/longctx`, `test/longctx.test.ts`, `docs/experiments`), so a fix
   cannot be fitted to the test. The change is then applied to the copy, where everything is back in place for the
   audit, the tests and the experiment.
2. Runs a read-only research round on the problem (`solve --research only`).
3. Has an agent build a fix on the copy, checked by `npm test && npm run typecheck`. Rules:
   - The fix must sit behind a switch that is **off by default**, with its own tests.
   - It must state in `IMPROVE.json` whether it suits everyone (`universal`) or only your setup (`local`), which
     config turns it on, and which observed moments in your sessions it addresses (`evidence`).
   - It is given every earlier tested attempt and its numbers (`<state>/improve/library/index.json`), and may not
     repeat a rejected approach without saying why it differs. Each attempt, adopted or not, is added to this library,
     an idea taken from Harness^2 (arXiv 2610.14224).
   - An audit rejects any change to `bench/`, `.github/`, `src/improve/`, `config/godmode.json`, `AGENTS.md`,
     `test/improve.test.ts` and `test/longctx.test.ts`, or to existing tests where lines are removed. The tests are
     then run again with the switch on.
4. Where the finding has an experiment, it runs the current harness and the fix on the same freshly generated tasks.
   Forgetting uses `bench/longctx` (level 3): long sessions in which facts given early are needed much later. The
   details are in the held-out notebook (LONGCTX-2). Both arms run under the same tight context budget (the
   setting is in the notebook), six tasks each, graded by hidden checks. The arms take turns task by task (which goes first alternates),
   and costs are compared at one price level, since the provider's prices double in peak hours. The fix is proposed only if its score is at least 5 points higher
   (or at least two more tasks fully pass, with no lower score), it wins more tasks than it loses and still clears
   that bar without its best task, at no more than twice the cost, or if it scores the
   same (within 2 points, no fewer full passes) at 20% or more less cost. A fix that passes on the first six tasks
   is run again on six fresh ones and must pass on all twelve together.

## 4. Propose

With the results in hand it asks again, in the next session or in `gm improve`:

- **universal:** "… Shall I open an upstream PR with it?" A yes commits on a new branch, pushes it to your `origin`,
  and opens a pull request against the upstream repository (`improve.upstream` in `config/local.json`, otherwise the
  GitHub repository `origin` points to). The branch's commit uses your git identity.
- **local:** "… Shall I turn it on for you?" A yes applies the change to your checkout and merges its switch into
  `config/local.json`.

`gm improve approve ID` does the same from the command line.

## Limits

- Detectors are simple rules; they will miss problems and sometimes flag a session that was fine. Runs labelled
  `IMPROVE-…` or `LONGCTX…` (the loop's experiments and the long-session suite) are not counted as your sessions.
- The experiments are small (six tasks per arm by default), so only large differences show. A proposal states its
  numbers so you can judge them.
- The improvement agent edits a copy, but its tests and the experiment run on this machine and cost real tokens
  (within your task caps).
