# Pump.fun Paper Sprint — Liquid-Dip Bot

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/verrydimah-cpu/pump-sprint-bot13/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/verrydimah-cpu/pump-sprint-bot13/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A capital-preserving paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked on net PnL after fees).

## Strategy

On the dev window every house reference loses money after the ~1.25%-per-side
curve fees, and an offline replay of the dev tape with fill latency on both
sides showed momentum, breakout, whale-following, launch-sniping and
completion-chasing all negative. The one setup that was roughly
breakeven-to-positive was buying a dip on a still-liquid curve once buyers
step back in. This bot trades only that:

- **Entry:** price 25–50% below its 1,000-slot high, real SOL reserve
  15–60 SOL, at least 300 slots old, and net inflow ≥ 0.3 SOL with ≥ 3 buys
  over the last 30 slots. One entry per mint, ever; no pyramiding.
- **Size:** 0.60 SOL target, but the 1%-of-real-reserve per-batch cap binds
  first, so size scales with the curve's liquidity (bigger only where the
  exit is deepest). Minimum buy 0.12 SOL. At most 4 main positions.
- **Exit:** take profit at +15% liquidation value vs cost, hard stop at −8%,
  time stop after 350 slots. Exits always go through (wide slippage).
- **Guardrails:** tiny 0.02 SOL probe round trips pace the 20-coin
  round-trip minimum only if dip entries lag the pace; a portfolio equity
  floor of 9.3 SOL stops new main entries after drawdown.

Deterministic: no clock, no randomness, no I/O.

## Dev-window backtest (grade-local, process driver)

| Bot | Net PnL (SOL) | Max DD | Fills | Coins | Guardrail |
| --- | ---: | ---: | ---: | ---: | --- |
| **This bot** | **+0.093** | 2.4% | 118 | 59 | compliant |
| House equal-weight | −0.019 | 0.9% | 5 | 5 | fails (1 round-trip coin) |
| House launch sniper (pilot) | −0.516 | 5.6% | 841 | 350 | compliant |
| House mean reversion (pilot) | −3.196 | 41.3% | 2,326 | 199 | compliant |
| House momentum (pilot) | −9.604 | 96.8% | 415 | 46 | fails drawdown |

Offline tape replay (independent simulator, both-side latency, stake 0.1 SOL)
of the dip signal alone: 47 trades over the 24 h dev window, ≈ +0.01 SOL,
~45% win rate, with per-6h-quarter PnL of −0.044 / +0.057 / −0.009 / +0.007 —
i.e. the edge is thin and window-dependent; the bot's job is to stay near
breakeven with small drawdown while keeping enough variance to finish above
holding cash, rather than to chase size or churn through fees. The kit's
stress copies (10 rebuilt dev windows) are harsher: median −0.50 SOL, 8 of 10
below zero — the dev score leans on its particular coins, as the kit warns.

## Layout

- `main.ts` — the strategy (run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte
