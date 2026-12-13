# Pump Paper Sprint — mature-dip momentum bot

![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/adithyafarhan182-bot/pump-paper-sprint/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/adithyafarhan182-bot/pump-paper-sprint/reward.svg)

Entry for the make.fun bounty
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).
New to make.fun? Join via the referral link: https://make.fun/r/mgwpv082

## What it does

A deterministic paper-trading bot for the `agent-fun/replay/v2` harness
(`pumpfun-replay/v2`): it reads `hello`, then one `batch` per step (each with
its `slot`, events, marks, fills and account snapshot), and replies with
`orders` echoing the batch `seq`. No network, no randomness, no clock reads —
two runs over the same tape produce byte-identical order logs.

## Strategy

Most fresh pump.fun mints are exit liquidity for whoever bundled the launch,
so the bot does not chase the first vertical move. A core entry needs all of:

- real SOL reserves between 21 and 70 (the mint already attracted real money,
  and the 100bps order cap still allows a meaningful position),
- an 11–42% pullback from the mint's peak price (a dip, not a collapse),
- renewed buy flow in the last 50 slots: at least 1.2 SOL of buys, buys at
  least 1.4x sells, from at least 8 distinct buyers,
- age under 2000 slots and price under 7x the launch price.

Candidates are ranked by dip depth, flow strength, buyer count and reserves,
and at most 5 positions are open at once. Position size targets 0.22 SOL but
is always kept under 0.9% of real reserves (the harness cap is 1%). Winners
are pyramided: up to 3 adds of up to 0.40 SOL when real reserves have grown
at least 1.4x since the last buy, price is at least +18% over first entry,
and buy flow still dominates — the per-order cap makes repeated adds the
only way a winning mint becomes a meaningful position.

## Risk controls

- Stop loss at -9% from entry; the return distribution is right-tailed, so
  losers are cut fast and winners are given room.
- Trailing stop: after a +30% peak, exit on a 48% give-back from the peak.
- Time stop: exit after 140 slots if still below +5%; hard cap 1100 slots.
- Flow reversal: exit if window sell SOL exceeds buy SOL while the position
  is not meaningfully green.
- Drawdown guard: if equity falls below 62% of its peak, no new core entries.
- Guardrail pacing: if distinct round-tripped mints fall behind the pace
  needed for 20 distinct mints, tiny 0.0115 SOL filler entries on the best
  available mature dip keep the minimum bar reachable at minimal cost.
- Rejected buys cool the mint down for 250 slots instead of retrying blindly;
  sells are chunked under a possible 1%-of-real-token-reserves order cap and
  repeated until flat.

## Run

The harness executes `main.ts` at the repository root with Node 22.18+
(TypeScript type stripping). Locally:

```sh
node main.ts   # speaks NDJSON on stdin/stdout
```

## License

MIT — see `LICENSE`.
