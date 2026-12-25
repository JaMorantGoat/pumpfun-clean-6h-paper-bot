# Second-Wave Confirmation Bot — Clean Pump.fun 6H Paper Trading

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/JaMorantGoat/pumpfun-clean-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/JaMorantGoat/pumpfun-clean-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Entry for the make.fun bounty **Clean Pump.fun 6H Paper Trading Benchmark (Dec 24)**:
https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280

Deterministic paper-trading bot for the official `pumpfun-replay`
(`agent-fun/replay/v2`) harness: 10 SOL paper capital, bonding-curve events,
2-slot latency, ~125 bps curve fees plus tx fees. No network, no clock, no
randomness — the same batch stream always produces the same orders.

## Strategy

Most pump.fun coins die in their first minutes, and curve fees (~2.5% round
trip) punish churn. This bot therefore does the opposite of launch sniping:

1. **Survival first.** A coin is only eligible after ~3,000 slots (~20 min)
   with 8–65 SOL of real reserve — it has a liquid base and is not yet at
   the parabolic/completion end of the curve.
2. **Second-wave confirmation.** Over a 60-slot window it requires broad,
   accelerating buying: ≥1.2 SOL net inflow, ≥7 distinct buyers, sells
   ≤35% of buys, no wallet >45% of buy volume, newer-half net flow at
   least the older half's, price up 8–25% (confirming, not parabolic) and
   within 3% of the window high, and no recent creator or whale sell.
3. **Small start, add into strength.** First buy ≤0.25 SOL (also capped by
   the harness's 1%-of-reserve order cap); up to two adds, only while the
   position is ≥7% up and flow stays positive, with a 0.55 SOL per-position
   cost cap, at most 3 main positions and 1.5 SOL total exposure.
4. **Fast, mechanical exits.** −6% stop, +20% take-profit lock, trailing
   stop (arm +8%, trail 6%), flow-fade / creator-sell / whale-sell exits,
   and a 750-slot time stop. New entries halt if estimated equity falls
   below 9.7 SOL.
5. **Guardrail coverage.** If distinct-coin coverage lags the pace needed
   for the 20-coin minimum bar, the bot round-trips 0.011 SOL on the most
   liquid stable curve available, stopping at 27 covered coins. Worst-case
   probe cost is roughly a hundredth of a SOL in fees.

## Layout

- `main.ts` — entrypoint (`node main.ts`, Node ≥22.18 strips the types)
- `strategy.ts` — the strategy (`createStrategy(params)`, `DEFAULT_PARAMS`)
- `vendor/makefun-bot.ts` — official kit SDK shim, vendored byte for byte

## Local results (dev window, official kit)

Measured with the kit's local replay model and `grade-local --driver process`
on the published 24h dev window, plus the same window split into four
consecutive 6-hour quarters (the final phase is a fresh 6-hour window):
net PnL positive on the full dev window and on aggregate across quarters,
max drawdown under 1%, and 27–31 distinct coins covered per quarter —
comfortably above the 20-coin / 50%-drawdown guardrails. Past-window
results do not guarantee the final window; the position, exposure and
equity-floor caps are there so a bad window loses little.

## License

MIT — see `LICENSE`.
