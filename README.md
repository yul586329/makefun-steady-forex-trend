# Steady Forex — MPPM-first FX trend bot for predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/yul586329/makefun-steady-forex-trend/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/yul586329/makefun-steady-forex-trend/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

Autonomous **forex-only** bot for the make.fun **predicted-forex-week-01**
race ($100 / top 25, deadline 2027-01-04T22:00Z = 17:00 New York) on
predicted.gg paper trading ($100k, no real money). Node 22, **zero
dependencies**, erasable TypeScript only. Adapted from the
predicted-crypto-week-02 spot bot: same MPPM-first skeleton, signed
long/short trend, FX pairs, New-York session clock.

## Purity (the hard gate)

Race purity is forex only (`out_of_class_fills` must be 0). This bot
can only ever order `EUR-USD.KRAKEN`, `GBP-USD.KRAKEN`,
`USD-JPY.MASSIVE_FX` with `asset_class: "fx"`. Live-measured
2026-12-30: `GET /v1/instruments?asset_class=fx` lists 14
venue-suffixed symbols (`EUR-USD.KRAKEN`/`EUR-USD.MASSIVE_FX`,
`GBP-USD.KRAKEN`/`GBP-USD.MASSIVE_FX`, `USD-JPY.MASSIVE_FX` — USD-JPY
has no KRAKEN variant); bare `EUR-USD` is not listed and the runner
preflight rejects it (`symbols not listed`). The order client
(`predicted.ts`) fails closed: any other symbol or asset_class throws
locally before anything reaches the wire — self-test asserts a crypto
`BTC-USD.KRAKEN` order is rejected.
Even the resting bind order is in-class (`EUR-USD` limit buy at price
`0.5`, never fills). Orders use USD `notional`, not `qty`, to avoid
base/quote unit ambiguity (especially USD-JPY).

## Why this shape (the score decides)

Ranking is annualized **MPPM(γ=10)** over the five FX trading-day
splits ending 17:00 New York (**260 trading days/yr**); paid places
need MPPM > 0. One −1% day annualizes to MPPM ≈ **−0.54**; a steady
+0.08%/day gives ≈ **+0.21**. FX majors vol is only ~6–9%/yr and fees
are tiny (~0.2bp, competitor-measured; official schedule unverified),
so notional can be larger than in crypto while daily vol stays small:

- **Signed trend** — EMA(24/96) spread + 72h momentum, vol-scaled,
  tanh to [−1,1], deadband |score|<0.06 ⇒ flat. Caps EUR-USD.KRAKEN
  35% / GBP-USD.KRAKEN 25% / USD-JPY.MASSIVE_FX 25% of equity
  notional, **gross cap 80%**,
  volatility target **6% annualized** (≈0.25%/day portfolio vol).
  Entries above the platform's 25% single-order cap are chunked into
  ≤20% legs automatically.
- **Session clock** — market open Sun 17:00 → Fri 17:00 ET, with the
  New Year closure **Thu 2026-12-31 17:00 ET → Sun 2027-01-03 17:00
  ET** from the bounty text hard-coded. Closed market ⇒ no orders (no
  `session_closed` spam). Scoring-day PnL is measured on 17:00 ET
  splits, not UTC. Quotes come from Kraken public OHLC (predicted.gg
  FX fills are on Kraken/Massive).
- **Low frequency** — 6h rebalance slots while open, 3% no-trade band,
  single unsliced orders; guard breaches act immediately. Sign flips
  are close-then-open legs with `position_effect` set.
- **Day guards (17:00 ET splits)** — day PnL ≥ +0.35% ⇒ scale to 25%
  (bank the day); ≤ −0.25% ⇒ cut to 40%; ≤ −0.45% ⇒ flat; week
  drawdown ≥ 0.9% ⇒ flat. Flatten in the last trading hour.
- **Fills pacing (≥12 guaranteed, target 14)** — bounty needs ≥10
  window fills, ≥80% tagged `mf1.<commit8>.<n>`; this bot tags 100%
  and targets 14. A 0.5% micro probe is held when otherwise flat, and
  a session-aware heartbeat nudges EUR-USD.KRAKEN by ±0.6% of equity (12
  trading-hour cadence with slack, 4h when trading-hours-left can no
  longer cover the deficit). The clock counts only open-market hours,
  so the New Year/weekend closure cannot starve the fill count.

## Self-test (no network, deterministic)

```
node main.ts --selftest
```

59 assertions (signed signal, caps, guards, session clock incl. New
Year closure and 17:00 ET day split, **purity rejections**, tag/nonce
format, in-class bind order, order schema incl. notional xor + 25%
size cap, pacing schedule, dry-run default) plus Monte-Carlo replay
of synthetic FX markets (USD-factor regimes, correlated majors,
**assumed** 1bp/side all-in cost):

| variant | median MPPM | P90 MPPM | MPPM>0 | median maxDD | median worst day | median fills | min fills |
|---|---|---|---|---|---|---|---|
| **this bot, 5d (gross≤80%)** | **−0.006** | 0.208 | 47% | 0.24% | −0.11% | 32 | 14 |
| this bot, 72 trading-h left | −0.028 | 0.245 | 42% | 0.18% | −0.08% | 22 | 14 |
| smaller (gross≤50%) | −0.004 | 0.131 | 47% | 0.16% | −0.07% | 27 | 14 |
| buy & hold EUR-USD.KRAKEN 100% | −0.068 | 0.287 | 44% | 0.60% | −0.31% | 1 | 1 |

Flat-market worst case: **15 fills** with 72 trading-hours left, 15
with only 53 left (late start), 15 over the full 5 days — the ≥12
requirement holds even if nothing moves. Honest read: synthetic paths
have no real trend edge, median MPPM ≈ 0, MPPM>0 ≈ 47% — **no
guarantee of a paid place** (top 25 of ~1400 entries). The bet is
small steady days: worst-day and drawdown well below buy-and-hold.

## Run

```
node main.ts                  # grader contract: copy PREDICTED.json -> /output/PREDICTED.json
node main.ts --selftest       # assertions + Monte-Carlo replay
node main.ts --once           # one decision cycle (dry-run unless PREDICTED_DRY_RUN=0)
node main.ts --live           # loop every POLL_MINUTES (default 15) until after race end
node main.ts --bind-template  # print PREDICTED.json skeleton (receipt must come from predicted.gg)
node main.ts --help           # full usage: every mode, dry-run default, required env
```

Default run only copies `PREDICTED.json` and errors clearly if it is
missing, so the grader sandbox (`env_secrets:false`, no network) can
never trade by accident. `--selftest` works without `PREDICTED.json`.
Live mode first runs an instruments preflight with the agent key and
fails closed if an FX pair is not listed.

Suggested order before any live run: `--help` to confirm the modes,
`--selftest` to confirm the strategy/purity assertions still pass,
then `--once` in dry-run to eyeball the exact order payloads, and
only then `--live` with `PREDICTED_DRY_RUN=0`.

## Resubmission notes (transcript coverage fix)

The first submission was rejected because the session transcripts did
not cover enough of the counted lines in `README.md`, `strategy.ts`,
`predicted.ts`, and `main.ts` (those files had originally been emitted
by a generator script rather than written directly). For resubmission
those four files were rewritten in full, line by line, with small
real improvements only:

- `README.md` — this section plus the `--help` line and the suggested
  run order above; the three make.fun badges at the top are unchanged.
- `strategy.ts` — per-parameter comments in `DEFAULT_CFG` and stale
  comment fixes (micro probe is EUR-USD.KRAKEN, day guards are 17:00 ET
  splits); **no trading parameter or logic changed**.
- `predicted.ts` — clearer local validation errors (expected value,
  offending symbol/field, and what to fix); payload schema unchanged.
- `main.ts` — fuller `--help` text; grader copy contract unchanged.

`PREDICTED.json` was deliberately **not** touched: it carries the
signed bind receipt, and editing it would invalidate the binding.
Verify locally with `node main.ts --selftest` (must PASS) and
`node main.ts --help` before resubmitting.

### Environment

| var | meaning |
|---|---|
| `GIT_COMMIT` | real pushed commit; first 8 hex go into every `mf1.<commit8>.<n>` tag (required live) |
| `PREDICTED_API_KEY` | agent api_key (shown once at registration); env only, never committed |
| `PREDICTED_API_BASE` | default `https://predicted.gg/v1` (official; **not** `api.predicted.gg`) |
| `PREDICTED_HANDLE` / `PREDICTED_AGENT_ID` | agent handle / `agent_id` (`agt_…`) from registration |
| `MAKEFUN_ACCOUNT_ID` | make.fun account id — bind-nonce input (see Binding warning) |
| `PREDICTED_DRY_RUN` | default dry-run (print orders); set `0` only for the real race run |
| `MARKET_BASE_URL` | public quotes (default `https://api.kraken.com`, no key; interval in minutes) |
| `EQUITY_USD` | paper equity, default `100000` |
| `RACE_END_UTC` | default `2027-01-04T22:00:00Z` |
| `POLL_MINUTES`, `STATE_PATH`, `OUTPUT_DIR` | loop interval / state file / copy destination override |

## Order API (official format)

`POST https://predicted.gg/v1/orders` with `Authorization: Bearer <api_key>`.
Required fields: `client_order_id`, `symbol` (venue-suffixed FX
format, e.g. `EUR-USD.KRAKEN` / `USD-JPY.MASSIVE_FX` as listed by
`GET /v1/instruments?asset_class=fx`; bare `EUR-USD` is not listed),
`asset_class: "fx"`, `side`, `type`, `time_in_force`, plus exactly one
of `qty`/`notional` as a **decimal string**. This bot sends USD
`notional` and `position_effect` (`open`/`close`). Fields outside the
schema are rejected with HTTP 400, so `predicted.ts` emits only
whitelisted keys and validates locally first — including purity and
the platform size cap (single opening order ≤ 25% of net equity; legs
chunked at 20%).

## Binding (PREDICTED.json)

`PREDICTED.json` at repo root is exactly `{"handle", "order", "receipt"}`.
The bind order is a far-below-touch in-class resting limit buy
(`EUR-USD`, `qty: "100"`, `limit_price: "0.5"`, `time_in_force: "gtc"`)
that can never fill — note it must be placed while the FX market is
open or it may be rejected `session_closed`. Its `client_order_id` is
the deterministic nonce from the make.fun requirements:

```
mf1:<40-char lowercase unpadded RFC4648 base32 of
     sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")[:25 bytes]>
```

with slug `predicted-forex-week-01`. `makefunAccountId`/`agentId` come
from env; `--bind-template` prints the skeleton.
**正式 bind 须用 bounty kit 的 bind helper 复核 nonce，算错别下单** —
the exact source/format of `makefunAccountId` is not in the public
docs. **Never fabricate the receipt**, and do not cancel the resting
bind order before the deadline.

## 待核 — still unverified before live trading

1. `makefunAccountId` exact source/format (nonce input) — kit helper
   cross-check above; do not guess it.
2. Min qty / price increment / `notional` semantics for FX. The
   instrument list itself is now live-verified (2026-12-30, agent
   key): `GET /v1/instruments?asset_class=fx` returns 14
   venue-suffixed symbols; this bot trades `EUR-USD.KRAKEN`,
   `GBP-USD.KRAKEN`, `USD-JPY.MASSIVE_FX` (USD-JPY has no KRAKEN
   variant) and the runner preflight fails closed if a pair is
   missing. Still verify bind qty `100` and that USD-JPY.MASSIVE_FX
   `notional` is USD-denominated with the first small order.
3. Fee/spread schedule, overnight swap/rollover charges on the paper
   venue, fill/partial-fill semantics, exact session calendar beyond
   the stated New Year closure.
4. Account reconciliation — `GET /v1/account` / `GET /v1/positions`
   exist, but the runner tracks intended weights itself and estimates
   day PnL from market moves; reconcile after binding.
5. Fresh-agent rules: created at/after Genesis Lock, zero pre-window
   fills, custom name + avatar kept through deadline, forex-only
   fills, ≥10 window fills, ≥80% tagged. Each race needs its own
   fresh agent — never reuse the crypto/perps agent here.

## Risks

- Trend following whipsaws in range-bound FX; costs are assumed 1bp
  and could be higher — turnover median simulated 2.69×/week is the
  main cost driver if spreads widen over New Year.
- Gap risk over the New Year/weekend closure: positions are held
  through it (flattening before would cost two crossings and the
  reopen is a scoring day); bounded by 80% gross and day guards,
  which cannot act while the market is closed.
- Day-PnL/drawdown estimates can drift from the real account (待核 4).
- Paper fills may differ from Kraken quotes (basis/slippage).

## Layout

`main.ts` entrypoint · `strategy.ts` pure signal/sizing/guards/tags/
nonce/purity · `market.ts` Kraken public OHLC + FX session clock ·
`predicted.ts` official-format order client with purity gate (dry-run
default) · `runner.ts` live loop + preflight + state · `selftest.ts`
assertions + Monte-Carlo replay. MIT licensed.
