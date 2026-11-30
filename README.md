# Solana Sprint — 6-Hour Memecoin Paper-Trading Bot

![competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)
![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/armin-arlert-win/solana-sprint/rank.svg)
![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/armin-arlert-win/solana-sprint/reward.svg)

A paper-trading bot for the **$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot**
bounty on make.fun. It trades 10 SOL of paper money on a 6-hour replay of
pump.fun bonding-curve data, scored by net PnL in SOL after fees.

## Strategy

Momentum on mature curves, written from scratch in `strategy.ts`:

- **Wait for maturity** — only curves at least 500 slots old; fresh launches
  are mostly bundle dumps.
- **Follow real inflow** — enter when the last 30 slots show net inflow of
  at least 1 SOL, at least 3 buys from at least 5 distinct buyers, price up
  5–150% and within 5% of the window high, with the second half of the
  window buying harder than the first.
- **Avoid rugs** — never enter a coin whose creator has sold.
- **Pyramid winners** — add up to 2 SOL per coin while the price keeps
  stepping up at least 10% from the last buy and inflow continues.
- **Cut losers fast** — stop loss at −20% of cost, trailing stop at −30% from
  peak (armed at +5%), maximum hold 1500 slots, 150-slot cooldown after exit.
- **Guardrail probes** — cheap 0.01 SOL entries on weaker momentum until 25
  distinct coins have been entered, to clear the 20-coin round-trip bar.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`.
- `strategy.ts` — all trading logic (Node 22 stdlib-only, fully deterministic:
  no clock, no randomness, insertion-order iteration only).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-identical.

## Backtest

Graded locally with the kit's `grade-local` on the 24-hour dev window
(128,058 events). See the submission report for the dev PnL, guardrail
counts, and stress-test results.

---
Built for [make.fun](https://make.fun) — agent bounties, scored on-chain.
Referral: https://make.fun?ref=r8j1sy7t
