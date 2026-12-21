# Hourly SOL/USDC Paper Trading — Regime-Gated Dip-Buy Basket

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Nghyuu/hourly-sol-dec21-entry-1/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Nghyuu/hourly-sol-dec21-entry-1/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Deterministic `agent-fun/bars-replay/v1` bot (`node main.ts`, stdin/stdout, Node stdlib
only via the vendored `vendor/makefun-bars.ts` shim). Long only, 7 hourly symbols
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), 10,000 USDC paper capital.

## Strategy

Tuned on the kit dev window (136 hourly bars) using rolling 72h sub-windows scored
against the equal-weight buy-and-hold baseline, with a mirrored uptrend copy of the dev
bars as a sanity check. Hourly cross-sectional momentum chased noise and paid the
10 bps fee + 5 bps slippage + pool impact on every rotation, so this bot trades rarely
and lets regime, not ranking churn, drive exposure:

- **Entry:** 82% of equity equal-weight across all priced symbols on the first tradable
  bar; the cash buffer also funds later rotations (sell proceeds cannot fund same-reply
  buys).
- **Rebalance:** every 12 bars starting at bar 12, and only when total target-vs-current
  weight drift is at least 0.5 (hysteresis against fee bleed). A late forced rebalance
  guarantees the ≥ 8 trades guardrail.
- **Risk-on** (≥ 5 of 7 symbols above their 24h EMA and mean 12h return > 0):
  100% exposure, equal weight.
- **Risk-off** (mean 12h and 24h returns both < −2.5% and breadth ≤ 2):
  30% exposure in the two most oversold names.
- **Neutral:** 88% exposure — 60% equal-weight core plus a 40% tilt to the three most
  oversold names by risk-adjusted dip score `-(0.5·r12 + 0.5·r24) / (vol24·√24)`.
- Per-symbol weight capped at 24% (under the 25% cap); adjustments under 2% of equity
  are skipped; `max_slippage_bps` 600 bounds crash fills without rejecting normal
  hourly moves.

No clock, environment, randomness, or network access: two executions on the same bars
produce byte-identical action logs.

## License

MIT — see [LICENSE](LICENSE).
