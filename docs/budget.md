# Budget manager and telemetry

## Keep Extra Usage off

OpenCode's console has an **Extra Usage** setting that spends real money once a Go limit is reached. This software cannot read it or change it. Keep it off. Nothing here can guarantee that no money is spent: the verdict is advice the harness follows, based on data that can be stale or incomplete.

## Plan facts

Read from opencode.ai/docs/go on 2026-11-30: Go costs $10 a month. DeepSeek V4.1 Flash has a $100 monthly usage allowance. The 5-hour limit is 20% of monthly and the weekly limit 50%. The week resets Monday 00:00 UTC, the 5-hour window starts at first use, and the month resets with the billing period.

The public catalog lists V4.1 Flash at $0.15/M input, $0.003/M cached read and $0.60/M output, doubled on UTC weekdays 01:00-04:00 and 06:00-10:00. The allowance differs by model and is read from `go.monthly_usage.go`; Go Plus and Teams allowances are not used.

## Key

`OPENCODE_GO_API_KEY`, otherwise `~/.config/deepseek-god-mode/go.key` (`chmod 600`; a file accessible to group or others is refused). The key is sent only to `https://opencode.ai/inference/go/v1/usage`, with redirects disabled and `User-Agent: deepseek-god-mode/0.1`. It is not logged or stored, and transport error text is discarded. OpenCode's credential store is never read.

## Cost calculation

- `input` is taken to exclude cached tokens. `cacheRead` uses the cache-read price; `cacheWrite` the cache-write price (the dearest TTL if several). A missing cache price falls back to the input price.
- **Reasoning tokens are billed at the output price and assumed not to be included in `output`.** This has not been verified against OpenCode 2.4.3 events or a Go bill. If `output` already includes them, costs are overestimated.
- Context-size overrides apply when input + cacheRead + cacheWrite exceeds the threshold.
- Multipliers support `utc_days.in`, `utc_hours` (`gte`, `gt`, `lt`, `lte`), `any` and `all`. An unrecognised condition or override takes the higher price. A multiplier without a usable factor is treated as 2x. Matching multipliers compound.
- The time passed to `record` picks the multiplier. Whether Go bills by request start or end is unknown.
- Provider `opencode` ids ending `-free` cost 0. Other Zen models are unpriced (`null`).
- Without `goCatalog`, only a built-in V4.1 Flash price snapshot is available.

## Data sources

Live usage is cached for 60 seconds (failures too) and shared between processes through the database. A reset within that period forces a new request. A reading stays authoritative for 10 minutes, plus this machine's spend recorded since it. `verdictSync()` never uses the network.

Without a recent reading, the three windows are estimated from the ledger: trailing 5 hours, since Monday 00:00 UTC, and trailing 31 days (the billing date is unknown). The trailing spans can only overcount local use. **The ledger cannot see other machines or tools, so real usage may be much higher.** An older live reading also acts as a lower bound for each window until that window resets.

When several models are used, each one's cost is divided by its own limit and the fractions are added. How Go combines models in its percentages has not been verified.

| Situation | `source` | Result |
|---|---|---|
| Recent reading | `usage-endpoint` | graded |
| Only ledger or an older reading | `ledger` | graded, at most level 3; at most 2 if some requests are unpriced |
| No data | `unknown` | `allowPaid: true`, at most level 2 |
| Endpoint returns 403 (no Go subscription) | `usage-endpoint` | `allowPaid: false`, level 0 |
| 401, network or format error | falls back to the rows above | reason states the failure |

"Unknown" permits paid use so that someone with a connected subscription but no key file is not locked out.

## Levels

With `limit = 100 - reservePercent`, paid use stops when **any** window is at or above the limit or is rate-limited. Otherwise the tightest window's headroom, `(limit - percent) / limit`, sets the level: above 50% gives 4, above 35% gives 3, above 20% gives 2, else 1. These thresholds are a policy choice and have not been tuned against real runs.

## Escalation estimate

`fitsEscalation(agents)` requires enough level (2 agents need 3; 3 or more need 4), `agents <= config.god.maxAgents`, and estimated spend within the headroom of every window. Cost per agent is the caller's figure, else the 75th percentile of the last 50 recorded tasks (once there are 5), else **$0.50, an unmeasured assumption**. With unknown usage only one agent fits.

## Telemetry

`recordTask` replaces any earlier record with the same id, so `accepted` can be filled in later. `testsPassed` and `accepted` accept `null` for "not run" and "not said". `stats()` returns totals and a per-level breakdown. The ledger and tasks live in `budget.sqlite` under the state directory. `record` takes an optional `requestId`; pass it if a hook can fire twice.
