[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/aurorabelle788/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/aurorabelle788/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
# u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-v1


Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
protocol (`main.ts`, Node 22, no dependencies).

## Strategy

A pump.fun bonding curve cannot trade below its launch price, so a coin
still within ~25% of launch has bounded downside and multi-x upside.
The bot buys only such coins when fresh flow confirms life: at least 6
distinct buyers in 30 seconds, buys dominating volume, the creator in
for at least 0.5 SOL and not sold, coin under 150 seconds old. Winners
are pyramided with up to 3 add-on buys while flow stays strong. Exits:
take-profit +30%, stop-loss -30% (market order), a 15% trailing stop
once up 20%, and a 240s time stop. Take-profit style exits are
zero-slippage limit sells — they fill only if the price holds through
the latency window and are otherwise rejected for free and retried.
A second tiny-stake sleeve trades only when the round-trip pace would
otherwise miss the 20-coin guardrail.

No clock, no randomness, no network: time comes from the replay's own
event timestamps, so two executions produce identical action logs.
