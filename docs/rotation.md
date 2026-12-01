# Free-model rotation

OpenCode's free models are temporary, change often and differ in ability. `src/rotation/` follows the live catalogs, probes what each model can do, and picks one per role (`utility`, `explore`, `reviewer`, `worker`). The paid primary coder is not rotated.

## Use

```ts
import { openRotation } from "./src/rotation/index.ts"

const rotation = openRotation()               // state: <stateDir>/rotation.db
await rotation.refresh()                      // no-op within the catalog TTL
await rotation.probePending({ providers: ["opencode"], limit: 1 })
const model = rotation.pick("worker", ["opencode"])   // synchronous; may be null
rotation.recordOutcome(model!, { ok: false, kind: "rate-limit", retryAfterMs: 60_000 })
rotation.close()
```

The caller must:

- Call `refresh()` regularly (for example at session start). `pick()` never uses the network, so a model that turns paid is only noticed at the next refresh.
- Pass only connected providers. `probePending()` defaults to `["opencode"]`.
- Report real results through `recordOutcome()`. `classifyError()` (also exported) maps an OpenCode structured error to a kind; report both `rate-limit` and `free-limit` as `"rate-limit"`.
- Treat `null` from `pick()` as "no safe free model". Do not substitute a hard-coded free ID.

## What counts as free

`cost.text.input.price` and `cost.text.output.price` must exist, and every number under `cost` (cache, context tiers, other modalities) must be 0. `when`, `factor` and `unit` are not prices. Unknown shapes, such as a string price, count as paid. Only free models are cached.

| Situation | Behaviour |
| --- | --- |
| Catalog younger than `catalogTtlMinutes` (6 h) | used without refetching |
| Fetch fails, or the response has no readable entries | old cache kept, error shown in `status()` |
| Cache older than **24 h** (`MAX_CATALOG_AGE_MS`), or dated over 5 min in the future | `pick()` returns null, `isFree()` false, no probes |
| Model removed or no longer free | dropped at that refresh; its profile is reused only if it returns with the same fingerprint |

The diff from `refresh()` covers the free set: `added` includes paid models that became free, `removed` includes models that became paid.

## Privacy

`strict` allows only `trainsOnData === false`. `open` allows any free model. Facts come from the Go catalog's `go` object and `config/model-overrides.json` (each entry has a source and date). A "trains" statement from any source wins, even one about the other provider's copy of the same ID. A new Zen model has no data, so it is excluded in strict mode and listed in `status().unreviewed`. To admit it, read https://opencode.ai/docs/zen/ and add an entry. The file is applied on read; reopen the rotation after editing it.

`hy4-flash-free` is marked non-training because the Zen page states a general zero-retention, no-training policy and does not list it as an exception. That general statement is deliberately not applied to models nobody has reviewed. MiMo is recorded as unknown.

## Probes

Each model gets two `opencode run` sessions (one if it has no tool support), with randomized values and deterministic graders:

| Run | Capabilities |
| --- | --- |
| text | reasoning (loop trace, order puzzle), summarize, structured, instruction |
| agentic | tools (two-step file lookup), edit (one line changed, decoys and all other text intact; trailing whitespace at end of file is ignored) |

Free models are only reachable through OpenCode, so nothing calls the inference API directly.

### Sandbox

Each run uses an empty temp directory, reusing a few fixed paths so OpenCode does not list a new project per test, with a generated `.opencode/agents/probe.md`: deny `*`, then allow `read`, `edit`, `glob`, `grep`, with explicit denies for shell, web, subagents and external directories. `--auto` is not used. The child gets `GODMODE_DISABLE=1` (the harness plugin must no-op) and `OPENCODE_DISABLE_AUTOUPDATE=1`; `OPENCODE_CONFIG*`, `OPENCODE_PERMISSION*` and `OPENCODE_SERVER*` are removed. If any other tool completes, the run is killed and the model is blocked for 7 days. That check is a backstop that acts after the tool has run; the permission rules are the actual barrier.

Checked on OpenCode 2.4.3 (2026-11-30):

- With a live free model, shell and web fetch were not offered as tools; reading and writing outside the directory failed with `Permission denied: external_directory`.
- `opencode debug agents` showed that a global config allowing shell and external directories is ordered before the agent rules, so the agent's denies win. This was checked in the resolved rules, not with a live run.

Re-check after upgrading OpenCode. This is OpenCode's permission system, not an OS sandbox.

### Observed output

`--format json` prints `step_start`, `text`, `tool_use`, `step_finish` (observed). An invalid model ID exits 1 with `{"type":"error","error":{"type":"provider.no-route",...}}` (observed). The `retry` event and the types `provider.free-limit`, `provider.rate-limit` and `provider.quota`, with optional `retryAfterMs`, come from reading the installed binary. No real limit has been observed.

## Limits and cooldowns

There is no limit evasion: no proxies and no IP or account rotation.

- Model limit: 5 min, doubling to 24 h. A longer stated retry-after is honored (up to 7 days). Repeat reports during a cooldown do not escalate it.
- Provider exhaustion: 3 different models limited within 15 min (2 if they were explicit free-limit errors in probes) cools the whole provider, from 30 min, doubling.
- OpenCode retries limits itself; the probe runner kills the run at the first such retry. A free-limit also ends probing of that provider for the current call.
- Demotion: 3 failures in a row, or 5 of the last 10 outcomes. The model cools down, cannot be `worker`, and ranks last until it passes a re-probe.
- Other probe errors: unavailable cools the model for 6 h or more; timeouts back off from 1 h; transport and missing-binary errors stop that provider's pass without blaming the model.
- `maxProbeRunsPerDay` (UTC day) and per-model leases are shared through SQLite.

## Selection

| Role | Minimum scores | Weights | Unprobed allowed |
| --- | --- | --- | --- |
| utility | instruction .5, summarize .75, structured .5 | equal | yes, ranked below proven |
| explore | tools 1, instruction .5 | .6 / .4 | yes |
| reviewer | reasoning .5, tools 1 | .7 / .3 | yes |
| worker | edit 1, tools 1, reasoning .5 | edit .3, tools .2, reasoning .5 | **never** |

Roles other than `utility` also need catalog tool support and at least 32k context (if stated). Ties go to the newer release. The current model is replaced only by one in a better tier, one scoring at least .08 higher, or a newer release scoring at least as high.

A re-probe happens on a new fingerprint (release date, name, context, output, efforts, tool support), after `profileTtlDays`, or after demotion. With a changed fingerprint the old scores are discarded at once. An expired profile with the same fingerprint still counts for up to three TTLs.

## Known gaps

- The suite is small. Both models in the first live run scored 1.0 everywhere, so it screens out weak models but does not rank strong ones. One sample per check also means a single unlucky answer can disqualify a model until the next re-probe.
- A silent model swap that changes no catalog field is only caught by expiry or real-world failures.
- `limitedRegions` is only a tie-breaker.
- Go free models have not been probed live.

## Tests

`node --test "test/rotation*.test.ts"` uses fixtures and a fake runner, with no network or quota. The same files pass with the Bun 1.4.4 runtime bundled in OpenCode.

## What testing costs

Reading the catalogs uses no model requests. The daily timer calls a model only when it is new, changed, demoted, or its profile is older than `profileTtlDays` (7). Only free models are tested. Measured over 19 test sessions on 2026-11-30: about 2,100 fresh input, 3,000 cached and 540 output or reasoning tokens per session on average, with two sessions per tool-capable model. They cost $0 but count against the unpublished free daily request limit.
