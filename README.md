# btc-race-4h-20261201-1000

[![btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/iamsettt1/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/iamsettt1/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

**Tidewalker** — a BTC scalp-race bot for make.fun. It trades CBBTC/USDC on
1-minute bars, long only, one position at a time, in two gears: a deep-dip
gear that buys when the close has fallen 130 bps below the 120-bar high with
30-bar momentum turned positive, scales in on a further 25 bps dip, and
rides the recovery with a wide trailing stop plus cyclic 15% profit trims;
and a $100 scalp gear that buys small dips below the 8-bar EMA (and
pullbacks in an uptrend) while waiting for a deep dip. A deep signal always
pre-empts an open scalp. Grade-local on the dev window: **+$35.60 net PnL,
81 trades, 0.85% max drawdown**.

## Run it

Grade it locally with the kit (no Docker needed):

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The bot is a single Node 22 `main.ts` (erasable TypeScript, stdlib only plus
the vendored `vendor/makefun-bars.ts` SDK shim) speaking
agent-fun/bars-replay/v1 over stdin/stdout.

<sub>Entered on [make.fun](https://make.fun/?ref=9j3w1sg2&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
