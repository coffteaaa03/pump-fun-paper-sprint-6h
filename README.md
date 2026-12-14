# Pump.fun Paper Sprint — defensive strict-signal bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Paper-trading bot for the make.fun 6-hour pump.fun replay (agent-fun/replay/v2).
Nothing real is traded. Deterministic: no clock, no randomness, no network.

Strategy, after grading several variants on the dev window and cutting the losers:

- **Strict early momentum, lottery sizing**: age 2–20 slots, ≥12 distinct buyers,
  creator has not sold, sell volume ≤10% of buy volume, runup ≤2.0×, stake ≤0.025 SOL,
  take-profit +18%, stop −10%, out within 10 slots or on creator sell, one entry per coin.
- **Guardrail probes**: 0.0125 SOL round trips on liquid, near-high curves, paced to
  reach 26 distinct coins (bar: 20 coins × ≥0.01 SOL round trips, drawdown ≤50%).
- **Caps**: ≤4 main positions, ≤0.20 SOL at cost including in-flight stakes, no new main entries after −0.12 SOL
  marked loss. A completion-ride sleeve was tested, graded badly, and is disabled.

Run: `node main.ts` (Node 22+, speaks the replay protocol on stdin/stdout).
