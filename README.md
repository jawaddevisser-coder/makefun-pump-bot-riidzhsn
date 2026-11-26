# Pump.fun Bot Sprint: Make Bot And Win

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/jawaddevisser-coder/makefun-pump-bot-riidzhsn/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/jawaddevisser-coder/makefun-pump-bot-riidzhsn/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A paper-trading bot for the [make.fun bounty](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed): it trades SOL on a replay of pump.fun bonding-curve data and is ranked on net PnL.

## Strategy

Buy young coins that are already breaking out on real buy pressure, then exit on a plan instead of hope:

- **Entry** — a coin must be young (created within ~13 minutes of slots), have at least 15 trades and 1 SOL of real buy inflow, buys at least 70% of its SOL volume, price up at least 15% from its first price but not yet up more than 120%, and real SOL reserves between 5 and 80 SOL. One fixed stake of 0.25 SOL per coin, at most 5 open positions.
- **Exit** — take profit at 1.20x cost, stop loss at 0.90x cost, trailing stop once a position peaked at 1.15x (sell at 93% of the peak), and a time stop after ~21 minutes so the five position slots keep rotating across fresh coins.

Everything is deterministic: no clock, no environment reads, no randomness — the two grading executions of the same replay produce identical orders.

## Layout

- `main.ts` — entrypoint; wires the harness `hello` / `batch` / `done` loop to the strategy.
- `strategy.ts` — the strategy: per-coin tape, entry filters, exit rules.
- `vendor/makefun-bot.ts` — the kit's protocol shim (vendored, kept out of authorship counts).

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
