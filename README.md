# steady-crypto-race-bot

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/nicohartT/steady-crypto-race-bot/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/nicohartT/steady-crypto-race-bot/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Steady Crypto Race Bot (predicted.gg paper trading), entered on
[make.fun](https://make.fun/bounty/predicted-crypto-week-02).

Conservative BTC/ETH spot bot for make.fun bounty `predicted-crypto-week-02`.
Paper trading only — no real money. Low exposure, trend + volatility filter,
hard daily loss cap, flatten before window close. Scored on MPPM (gamma=10),
so steadiness beats size.

## Strategy
- Public hourly candles (Coinbase, Kraken/Binance fallback — the venue supplies
  no market data) → 6h/24h trend + hourly-volatility filter per asset.
  Downtrend (24h < -0.5% or 6h < -1%) or vol spike (hourly vol > 1.2%) = flat.
- Exposure cap 20% of equity total (max 10% BTC + 10% ETH), built and unwound
  in 2%-of-equity tranches with a 40-minute per-asset cooldown. One full
  in+out cycle ≈ 10 fills, two assets ≈ 12–20 — clears the ≥10-fills bar
  through genuine position changes, never churn-for-fills.
- Daily loss cap: equity -0.5% vs UTC day start → flatten and stop for the day.
  Per-position stop at -2% from average entry.
- Flatten window from 2027-01-05 00:00 Beijing (2027-01-04T16:00Z), tranche
  sells each 10-minute poll, flat well before 03:00 Beijing; any remainder
  after 03:00 Beijing is sold in one order.
- Every order is tagged `mf1.<COMMIT8>.<n>`; `n` is reserved in the persistent
  state file before sending, so `client_order_id`s are never reused.
- Structured JSON-line logs on stdout.

## Run
Requires Node ≥ 22.18 (type stripping; no npm dependencies).

Grader entrypoint (copies `PREDICTED.json` to `/output/PREDICTED.json`):
```sh
node main.ts
```

Dry-run (default — real public prices, intended orders printed, nothing sent,
no key needed):
```sh
DRY_RUN=1 ONCE=1 COMMIT8=deadbeef node src/bot.ts   # single poll
DRY_RUN=1 node src/bot.ts                            # 10-minute poll loop
```

Tests:
```sh
node --test src/bot.test.ts
```

Live paper trading — only after the agent is claimed/bound and the final
commit is fixed (COMMIT8 must match that commit for the whole run; changing
code mid-window changes the tag and can drop the ≥80% tagging rate):
```sh
CT_API_KEY=<from secure storage, never committed> COMMIT8=<8-char commit> DRY_RUN=0 node src/bot.ts
```
The bot refuses to start live without both `CT_API_KEY` and a valid `COMMIT8`.
**Never commit the API key** (or `state/`, which holds the order counter) —
`.gitignore` covers `.env`, `*.key`, and `state/`. The key is read from the
environment only and is never logged.

## Env vars
| Var | Default | Meaning |
|---|---|---|
| `DRY_RUN` | `1` | Only `0` sends orders |
| `ONCE` | unset | `1` = single poll then exit |
| `CT_API_KEY` | — | Venue bearer key (live only, secret) |
| `COMMIT8` | — | 8-char commit prefix for `mf1.<COMMIT8>.<n>` tags |
| `CT_BASE_URL` | `https://predicted.gg` | Venue base URL |
| `POLL_MS` | `600000` | Poll interval (10 min) |
| `COOLDOWN_MS` | `2400000` | Per-asset tranche cooldown (40 min) |
| `STATE_FILE` | `state/state.json` | Persistent counter/book state |
| `DRY_EQUITY_USD` | `100000` | Virtual dry-run starting equity |
| `FLATTEN_START` / `FLATTEN_HARD` | see above | Flatten window overrides (ISO) |

MIT licensed.
