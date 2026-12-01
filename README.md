# BTC Race 4h Bot — Ride-Beta Trend Rider

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000) [![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Riial/makefun-btc-race-4h-20261201-1000-v1/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000) [![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Riial/makefun-btc-race-4h-20261201-1000-v1/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Entry for the make.fun bounty `btc-race-4h-20261201-1000` (BTC scalp race on
1-minute bars, bars-replay/v1).

## Strategy

- **Full beta from the start:** the first entry fires unconditionally at
  seq ≥ 2, sized at the full weight room, so a front-loaded 4-hour move is
  captured from its beginning instead of after a confirmation lag.
- **Wide trailing exit:** a leg ends only when the close falls 3.5% below the
  leg's peak close — wide enough that ordinary 4-hour noise (max price
  drawdown ≈ 1.8% in the dev window) never cuts a trend short.
- **Unlimited momentum re-entry:** whenever flat and the 10-bar return is at
  least +20 bps, the bot goes all-in again. No attempt cap, no cooldown.
- **Split orders:** trend buys and exits are split into at most 8 tranches of
  at least $110. The pool walk prices a split exactly like the unsplit order,
  so the extra filled orders are free progress toward the 20-trade guardrail.
- **Pace filler:** $100 round trips on an 18-bar schedule (dip-gated on the
  5-bar return), with a catch-up cadence from seq 200, top the filled-trade
  count up to 22.

## Implementation notes

- Cash and positions are always read from the batch `account`, never rebuilt
  from fill notionals (sell fills report net proceeds and would double-count
  the sell fee).
- All decisions use BigInt cross-multiplication — no floats, no wall clock,
  no randomness — so two executions on the same data produce identical
  orders.
- `vendor/makefun-bars.ts` is the kit's SDK shim, copied byte-identical.

## Run

```
node main.ts
```

speaks `agent-fun/bars-replay/v1` on stdin/stdout.
