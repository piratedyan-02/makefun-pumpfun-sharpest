[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/piratedyan-02/makefun-pumpfun-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/piratedyan-02/makefun-pumpfun-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

# Deep Dip — Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins

Entry for the make.fun bounty
["Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins"](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
($2, 8 paid places, 1st $0.64, free entry), closes 2026-12-14 11:30 WIB,
by @piratedyan-02.

A mean-reversion bot for the pump.fun bonding-curve replay
(`pumpfun-replay/v2`, 10 SOL paper portfolio): it buys curves that fell
45–70% from their 2,500-slot high while buyers are still stepping in
(at least 3 of the last 6 trades buys, the latest a buy, net flow
non-negative), in 0.1 SOL tranches up to 0.25 SOL per position, and
sells on a +8% rebound, a −6% stop, or after 600 slots, in 2 splits.
A weak tier takes single 0.01 SOL positions on 20–60% dips with a
faster exit (+5% / −4% / 60 slots), at most 3 open at once.

Two confirmations keep it from catching falling knives, both tuned on
the kit's dev window: the curve must still hold at least half (weak
tier: 30%) of the real SOL it held at its high — a dip whose liquidity
has drained rarely bounces — and price must already be at least 10%
above its lookback trough. Tranche adds need price within 5% of entry
and are spaced at least 150 slots apart. If the distinct-coin pace
projects below the 20-coin guardrail over a 6-hour window, the weak
tier widens to shallower dips until the pace recovers. Buy orders stay
just under the per-batch size cap, and sells on a drained curve are
capped at what its real reserve can actually pay.

The strategy lives in `strategy.ts`; `main.ts` is the entrypoint the
grader runs (`node /bot/main.ts`); `vendor/makefun-bot.ts` is this
bounty kit's SDK shim, vendored byte for byte
(sha256 `4e243d4a0adce99b66b6124dd5a9c06867a92f7a0dd03dc6d65195f2f9ebbf08`).

Deterministic by construction: no clock, no randomness, no I/O, no
network, no environment. Every decision is a pure function of the
batches the harness sends, so the two graded executions produce
byte-identical action logs (verified locally: identical stdout on
repeated synthetic runs, and identical backtest results across runs).

## Backtest (dev window, this bounty's kit)

Local engine port of the kit's replay model (no Docker available for
`grade-local`), on the kit's 24 h dev dataset (128,058 universe events):

```
net -0.366 SOL  fills 1489  coins 206  trips 496  wins 115
max drawdown 0.0366  rejected 41 (all max_slippage)  failed 33
without failed txs -0.364 SOL   at 2x fees -0.672 SOL
```

Guardrails are met with margin on the dev window (206 coins with
round trips vs the 20 required; 3.7% max drawdown vs 50% allowed),
but the dev result is negative: this tuning loses less than the
untuned Deep Dip parameters on the same window (about −2.3 SOL) and
far less than naive momentum/reversion baselines, yet it does not
show a positive edge on dev data. The final window is new data
recorded after entries close, so the dev number is a sanity check,
not a promise — and a prize requires finishing above 0 SOL.

## License

MIT, see `LICENSE`.
