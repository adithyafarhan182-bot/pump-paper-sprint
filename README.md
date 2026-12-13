# Pump.fun Paper Sprint — Dip & Second-Leg Trader

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/adithyafarhan182-bot/pump-paper-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/adithyafarhan182-bot/pump-paper-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the make.fun bounty
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).
New to make.fun? Join with my referral: https://make.fun/r/mgwpv082

## What it does

A deterministic paper-trading bot for the `agent-fun/replay/v2` harness:
10 SOL of paper capital, at most 5 open positions, orders capped under
100 bps of a coin's real reserve, 2-slot latency, ~125 bps fees a side.
It reads `hello` / `batch` / `done` newline-delimited JSON on stdin and
answers every batch with one `reply` line echoing the batch `seq`.
No randomness, no clock, no network — two executions of the same stream
produce byte-identical replies.

## Strategy

Chasing fresh pumps pays the spike, not the trader: with 2-slot latency
you fill near the local top, and on the dev window every momentum-chasing
variant lost money after fees. This bot instead buys proven demand on
weakness, through three signals:

1. **Established-coin dip** — real reserve ≥ 15 SOL, price ≥ 25% below
   its recent (750-slot) high, and buyers stepping back in (≥ 70% of the
   last 160 slots' volume is buys).
2. **Second leg** — the coin already doubled from its first price,
   pulled back ≥ 30% from its peak, and shows net buying again.
3. **Completion run** — real reserve crosses 55 SOL upward with net
   buying, riding toward bonding-curve completion.

Exits: stop loss at −12%, no fixed take profit (the tail pays for the
losers), a 7% trailing stop armed at +15% to bank spikes before they are
given back, and time stops so stale coins never tie up a position slot.
Clip size sits just under the 100 bps-of-real-reserve order cap (max
0.35 SOL), so established coins — where the cap allows real size —
carry the PnL. Late in the window, if distinct round trips are still
short of the 20-coin guardrail, tiny 0.02 SOL clips in liquid coins top
the count up as cheap insurance.

## Run it

Requires Node 22.18+ (TypeScript runs as-is). The bot is a stdin/stdout
program; the harness drives it:

```sh
node main.ts
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

## Notes

- Paper trading only: no wallet, no keys, no network, no real orders.
- Deterministic by construction: candidate ranking ties break on the
  mint address, and nothing reads the clock or a random source.
- Guardrails by design: diversified small clips across many distinct
  coins (20+ round trips of ≥ 0.01 SOL) and a five-position cap keep
  maximum drawdown far below the 50% limit.

## License

MIT — see [LICENSE](LICENSE).
