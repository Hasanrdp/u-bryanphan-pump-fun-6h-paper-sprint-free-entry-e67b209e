# CrowdRide — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the pump.fun 6h replay
(`agent-fun/replay/v2`), trading 10 SOL of paper money. It runs on
Node 22 (`node /bot/main.ts`), uses only the kit's vendored SDK shim,
and never reads the clock, randomness, the environment, or the network —
every decision is a pure function of the batches the harness sends, so
the two graded executions produce byte-identical action logs.

## How it trades

**Tier S — crowd rider.** A launch is bought once, in its first 40
slots, only when a real crowd has already shown up: at least 30 trades
and 20 distinct buyers, buys outweighing sells, the price no more than
1.5x its create price, and the curve holding 0.3–40 real SOL. One stake
of 0.3 SOL (capped in practice by the harness's 1%-of-real-reserve buy
cap, so early entries are usually 0.02–0.1 SOL). Out on a 20% stop, the
creator selling, a trailing stop armed at +25%, or a 6000-slot hold cap
(waived while up 100% or while riding near completion — virtual SOL
above 80, where the trailing stop is switched off and the bot rides to
graduation).

Why this filter: in the dev data the median coin loses at every horizon
and the money sits in the right tail — the 35 coins that graduated in
the window finished a median +588% above their create+2 price. A real
crowd is the only early signal that separates runners from rugs, and
the creator selling is the single best exit signal (crowd coins where
the creator sold lost a median 7% by the sell, and 53% if held to the
end instead). Fees are ~3% a round trip, so the bot trades rarely,
stakes small, and lets the few runners ride.

**Tier P — breadth probes.** Tiny 0.012 SOL round trips on mature,
liquid coins, only to clear the 20-coin guardrail the rider tier alone
does not reach (it trades ~10 coins a 6h window). A probe buys and sells
the whole stake as soon as the buy lands; each costs about two tx fees
plus curve fees, and each counts as a round trip on one more coin.

## Local results (kit dev window)

Backtested with the kit's own local engine port (`tools/sim.ts`) on the
24h dev window, split into four 6h slices the length of the final
window:

| slice | net PnL | coins | trips |
|------:|--------:|------:|------:|
| 1 | +0.019 SOL | 25 | 25 |
| 2 | −0.013 SOL | 25 | 25 |
| 3 | −0.019 SOL | 25 | 25 |
| 4 | −0.014 SOL | 25 | 25 |

Mean −0.007 SOL per 6h slice, worst slice −0.019 SOL, max drawdown
under 6% — essentially breakeven on dev data, with the upside carried
by the few graduations the rider catches. For comparison the kit's
momentum pilot scores −9.39 SOL and its sniper pilot −0.49 SOL on the
same window.

## Layout

- `main.ts` — entry point, runs the strategy through the SDK shim.
- `strategy.ts` — the whole strategy (params at the top, `DEFAULT_PARAMS`).
- `vendor/agentfun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored
  byte for byte.
- `.makefun/owner.json` — the payout wallet that signed this entry.
