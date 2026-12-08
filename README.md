# Second-Wave Breadth — Pump.fun 6H Paper Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Auuuaa/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/rank.svg?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Auuuaa/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/reward.svg?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the `agent-fun/replay/v2` protocol
(Node stdlib only, no network, no clock, no randomness — decisions are a pure
function of the event stream).

## Strategy

Chasing the first vertical candle mostly provides exit liquidity for
snipers, and ~2.5% round-trip fees punish momentum entries. This bot buys
the **pullback of a coin that has already proven breadth**:

- Real reserves ≥ 10 SOL, ≥ 25 distinct buyers seen, some selling already
  absorbed, creator has not sold.
- Price 15–45% below its observed peak, recent tape no longer falling,
  recent buy flow clearly ahead of sell flow from ≥ 9 distinct buyers.
- Positions sized (≤ 0.5% of real reserves, ≤ 0.11 SOL) so the whole exit
  fits in one sell order under the 1% order cap.
- Exits: take-profit +8%, trailing stop, hard stop −4%, flow-reversal and
  time stops, so the five position slots keep rotating across many coins.
- If distinct round-tripped coins lag late in the window, filters relax in
  steps to meet the ≥ 20-coin guardrail. Rejected sells back off and
  shrink; dust positions are abandoned instead of retried in a storm.

Referral: j8zsssgk
