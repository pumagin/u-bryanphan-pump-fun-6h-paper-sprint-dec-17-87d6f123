# Pump.fun 6H Paper Sprint bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/pumagin/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/pumagin/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`). It scalps very young pump.fun bonding-curve coins
only while the flow is broad and buy-led: six to fourteen distinct
non-creator buyers making small organic buys, a small sell share, the creator
has not sold, and the price has not already run far from birth. Position size
scales with conviction, and late in the window the gates widen at probe size
so the 20-coin round-trip guardrail is met. Exits are mechanical — take
profit near +8% net
(banking most of the position and trailing a runner), stop near −10% net, a
roughly 70-second time stop for stalled scalps, and an immediate exit when
the creator sells or
recent flow flips to net selling. One try per mint, at most five positions.

`main.ts` is self-contained (Node 22, no dependencies) and reads the replay
protocol on stdin, replying with one order batch per input batch.

Join make.fun with referral code `z9221bm1`: https://make.fun/?ref=z9221bm1
