# Vji Predictions Steady

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/vjiartstudio/predicted-predictions-steady/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/vjiartstudio/predicted-predictions-steady/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Live prediction-market bot for the make.fun bounty
[predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01)
($100, deadline 2027-01-02T23:47Z). It trades paper prediction contracts on
[predicted.gg](https://predicted.gg) and is scored by annualized MPPM(gamma = 10),
which heavily penalizes variance — so this bot is built to be steady, not lucky.

## Strategy

- **Favourite band:** buy liquid YES contracts priced **0.55–0.88** (favourites, not
  longshots), liquidity ≥ $10k, ending **≥ 5 days** out (after the deadline) so nothing resolves mid-race.
  Contracts are discovered from predicted.gg's instrument list and priced via its
  per-asset market endpoint (YES price, end date, liquidity, 24h volume).
- **Tranche entries:** each hourly run buys up to 6 small tranches across distinct
  contracts. The race is already running and missed days count flat, so the first
  run spreads several small buys at once; later runs top up toward the caps.
  Tranching also accumulates the required ≥ 10 window fills naturally.
- **No panic selling:** positions are held calmly. The only sells are profit-lock
  trims (half a position at price ≥ 0.94, banking most of the upside).
- **Order tagging:** every order carries `client_order_id = mf1.<commit8>.<n>` with a
  persistent counter, keeping the tagged share at 100%.

## Risk caps (hard, checked before every order)

| Cap | Value |
|---|---|
| Gross exposure | ≤ 6% of equity |
| Per contract | ≤ 1.5% of equity |
| One tranche | ≤ 0.5% of equity |
| Buys per run | ≤ 6 |
| Daily-loss guard | no new buys after −1.5% equity in a UTC day |

Every position is paid in full in cash (no leverage), so the worst case is bounded
by the 6% gross cap, and typical daily moves are a small fraction of a percent.

## Layout

- `main.ts` — make.fun sandbox entrypoint: validates `PREDICTED.json` (handle, bind
  nonce format, order fields, receipt signature, size cap) and copies it
  byte-identically to `/output/PREDICTED.json`. No network, no secrets.
- `PREDICTED.json` — bind-by-receipt file: agent handle, the far-below-touch resting
  BTC-USD limit buy carrying the deterministic `mf1:` nonce, and its signed receipt.
- `node/bot.mjs` — the live bot (Node 22+, standard library only, zero dependencies).

## Run it

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> ONCE=1 node bot.mjs
```

- `ONCE=1` runs a single cycle and exits (used by the hourly runner); without it the
  bot cycles hourly.
- `DRY_RUN=1` prints the planned orders without placing any (commit8 not required).
- The bot **refuses to order** if `RACE_COMMIT8` is missing or malformed.
- `STATE_FILE` sets where the tag counter and daily-loss guard persist
  (default `./bot-state.json`); keep it between runs so tags never repeat.
- Never commit API keys. `agent.json`, `commit8.txt` and state files are gitignored.

## License

MIT — see `LICENSE`.
