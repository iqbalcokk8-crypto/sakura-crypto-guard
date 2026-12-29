# sakura-crypto-guard

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/iqbalcokk8-crypto/sakura-crypto-guard/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/iqbalcokk8-crypto/sakura-crypto-guard/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Sakura Crypto Guard is a paper-trading crypto bot for the make.fun
**predicted-crypto-week-02** race on predicted.gg: a seven-day window scored
by MPPM(gamma = 10) over UTC calendar-day splits, so variance is punished
hard and steady small gains beat lottery leverage.

## Strategy

- **Assets**: BTC, ETH and SOL perpetuals as the core book; HYPE, XRP and
  DOGE perpetuals only join on a strong signal. The tradable list,
  `min_qty` and `qty_increment` are read fresh from
  `GET /v1/instruments?asset_class=crypto` every tick, and only crypto
  instruments are ever ordered.
- **Signal**: multi-horizon momentum (3h / 9h / 27h) from Kraken public
  hourly candles, each horizon normalised by realised volatility. Horizons
  that agree in sign get a small bonus; disagreement is discounted.
- **Anti-whipsaw**: a 0.42 deadband before opening, a stronger 1.05
  threshold plus a 4-hour cooldown before reversing a position, close-first
  flips, and a 3.5%-of-equity rebalance band.
- **Sizing**: per-asset caps (BTC 0.65x, ETH 0.55x, SOL 0.45x, satellites
  0.30x), a 1.6x gross cap, and a 1.05x net directional cap, because six
  correlated crypto longs are mostly one beta bet. Every order is chunked
  to at most 20% of equity, with partial fills topped up on later ticks
  and sub-$750 dust top-ups skipped (final closes always go through).
  State (sequence, split anchor, halt, flip times) persists in
  `BOT_STATE_PATH` so cron ticks never reuse a tag or forget a halt.
- **Guards per UTC split**: flatten and halt for the rest of the split at
  -1.00% split P&L, or when a split peak of +1.20% or more gives back
  0.45% (profit lock). The book also flattens shortly before the race
  deadline instead of carrying variance into the final split.
- **Exact closes**: closing quantities are floored to the venue
  `qty_increment` with BigInt decimal arithmetic, so float dust never
  leaves a residual position.
- **Tagging**: every race order carries `client_order_id = mf1.<commit8>.<n>`
  with a persistent sequence that is never reused, even after a refusal.

## Run it

```sh
cd node
node test.mjs   # offline unit tests, no keys needed

# one live tick (paper trading on predicted.gg)
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> ONCE=1 node bot.mjs

# dry run: plan orders against live prices without posting any
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> ONCE=1 DRY_RUN=1 node bot.mjs
```

`main.ts` is the offline sandbox entrypoint: it copies `PREDICTED.json`
(the bind-by-receipt file produced by `node/bind.mjs`) to
`/output/PREDICTED.json` byte for byte. No secrets are committed; the bot
reads its key from the environment only.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
