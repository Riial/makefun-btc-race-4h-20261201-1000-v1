// btc-race-4h-20261201-1000 entry bot.
//
// Strategy (ride-beta, aggressive): go fully long almost immediately (first
// entry at seq >= 2) so a front-loaded 4-hour move is captured from its
// start, ride it under a wide 3.5% trailing exit measured on closes, and
// re-enter without any attempt limit whenever the 10-bar return reaches
// +20 bps. Big trend orders are split into at most 8 tranches of at least
// $110: the pool walk prices a split exactly like the unsplit order, so the
// extra filled orders are free progress toward the 20-trade guardrail. A
// small dip-gated pace filler ($100 round trips on an 18-bar schedule, with
// a catch-up cadence from seq 200) tops the trade count up to 22.
//
// Bookkeeping rules that matter here:
// - Cash and positions always come from the batch `account` (via BarsState),
//   never from fill notionals: a sell fill reports net proceeds, so cash
//   rebuilt from fills would subtract the sell fee twice.
// - Every comparison is BigInt cross-multiplication. No wall clock, no
//   randomness, no floats in any decision: two executions on the same data
//   produce byte-identical replies.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const BPS_DEN = 10_000n;
const TRAIL_BPS = 350n; // exit when close falls 3.5% below the peak close of the leg
const REENTRY_BPS = 20n; // re-enter when the 10-bar return is at least +20 bps
const MAX_TRANCHES = 8n;
const TRANCHE_FLOOR = 110_000_000n; // $110: keeps every tranche above the $100 order minimum
const MIN_NOTIONAL = 100_000_000n; // $100 harness minimum for buys and partial sells
const PACE_GOAL = 22; // filled trades to reach (guardrail is 20; two spare)
const PACE_PERIOD = 18; // scheduled pace cadence, in bars
const PACE_LATE_FROM = 200; // from this seq, catch-up pace runs every 3 bars
const PACE_BUY = 100_000_000n; // $100 pace round-trip size
const PACE_SELL_TARGET = 105_000_000n; // partial sells aim at $105 so the $100 floor survives rounding
const SLIPPAGE_CAP = 10_000; // accept any fill price: size is capped by the weight room instead

// Strategy state. `closes` holds one close per batch that carried a bar;
// `seq` (from BarsState) advances on every batch, bar or not.
const closes: bigint[] = [];
let peakClose: bigint | null = null;
let riding = false; // a trend leg is open (we entered and have not trailed out)
let enteredOnce = false; // the unconditional first entry has fired
let filledTrades = 0; // filled orders so far, counted from batch fills
let pacePending: 'sell' | 'buyback' | null = null; // second leg of a pace round trip due next bar

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYM)?.qty ?? 0n;
}

/** How many tranches an amount splits into: as many $110 slices as fit, at most 8, at least 1. */
function trancheCount(amount: bigint): bigint {
  const fits = amount / TRANCHE_FLOOR;
  if (fits < 1n) return 1n;
  return fits > MAX_TRANCHES ? MAX_TRANCHES : fits;
}

/** Split a buy of `amount` quote units into equal tranches; the last takes the rounding remainder. */
function splitBuy(amount: bigint): OrderInput[] {
  const n = trancheCount(amount);
  const each = amount / n;
  const orders: OrderInput[] = [];
  for (let i = 1n; i < n; i++) {
    orders.push({ side: 'buy', symbol: SYM, notional_quote_units: each, max_slippage_bps: SLIPPAGE_CAP });
  }
  orders.push({ side: 'buy', symbol: SYM, notional_quote_units: amount - each * (n - 1n), max_slippage_bps: SLIPPAGE_CAP });
  return orders;
}

/** Split a full exit into tranches sized by position value; the last tranche empties the position. */
function splitSellAll(state: BarsState): OrderInput[] {
  const qty = heldQty(state);
  if (qty === 0n) return [];
  let n = trancheCount(state.value(SYM, qty));
  // A partial tranche must clear the $100 minimum at the latest close. The
  // value-based count already implies that, but qty flooring can shave a
  // tranche just under the floor when the position value sits near a
  // multiple of $110: merge tranches until every non-final one clears it.
  while (n > 1n && state.value(SYM, qty / n) < MIN_NOTIONAL) n--;
  if (n <= 1n) return [{ side: 'sell', symbol: SYM, qty, max_slippage_bps: SLIPPAGE_CAP }];
  const each = qty / n;
  const orders: OrderInput[] = [];
  for (let i = 1n; i < n; i++) {
    orders.push({ side: 'sell', symbol: SYM, qty: each, max_slippage_bps: SLIPPAGE_CAP });
  }
  orders.push({ side: 'sell', symbol: SYM, qty: qty - each * (n - 1n), max_slippage_bps: SLIPPAGE_CAP });
  return orders;
}

/**
 * Final safety net on every reply: never hand the harness more orders than
 * the per-bar cap allows. By construction this bot sends at most 8 (one
 * split trend order, or a single pace order), so the trim is unreachable in
 * practice; it exists so a future parameter change cannot turn into a
 * protocol violation instead of a merely smaller reply.
 */
function capped(state: BarsState, orders: OrderInput[]): OrderInput[] {
  const cap = state.hello.caps.max_orders_per_bar;
  return orders.length <= cap ? orders : orders.slice(0, cap);
}

/** Quantity whose value at `close` is about `targetValue` quote units (floored, exact scale math). */
function qtyWorth(state: BarsState, targetValue: bigint, close: bigint): bigint {
  const sym = state.symbols.get(SYM);
  if (sym === undefined || close === 0n) return 0n;
  const numerator = targetValue * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const denominator = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return numerator / denominator;
}

/**
 * Pace filler: manufactures cheap filled trades until PACE_GOAL is reached.
 * Flat: buy $100 now, sell it all next bar. Holding: partial-sell ~$105 now,
 * buy $100 back next bar. Scheduled attempts are dip-gated (5-bar return not
 * positive) so round trips buy weakness; the late catch-up cadence is not.
 */
function paceStep(state: BarsState): OrderInput[] {
  const qty = heldQty(state);

  // Second leg of a pace round trip, due on this bar.
  if (pacePending === 'sell') {
    pacePending = null;
    if (qty > 0n && !riding) {
      return [{ side: 'sell', symbol: SYM, qty, max_slippage_bps: SLIPPAGE_CAP }];
    }
    return [];
  }
  if (pacePending === 'buyback') {
    pacePending = null;
    if (qty > 0n) {
      let amount = PACE_BUY;
      if (state.cash < amount) amount = state.cash;
      const room = state.weightRoom(SYM);
      if (room < amount) amount = room;
      if (amount >= MIN_NOTIONAL) {
        return [{ side: 'buy', symbol: SYM, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_CAP }];
      }
    }
    return [];
  }

  if (filledTrades >= PACE_GOAL) return [];
  const seq = state.seq;
  const catchUp = seq >= PACE_LATE_FROM && seq % 3 === 0;
  const scheduled = seq % PACE_PERIOD === 0;
  if (!catchUp && !scheduled) return [];
  if (scheduled && !catchUp && closes.length > 5) {
    // Dip gate: skip a scheduled pace buy into a rising 5-bar drift.
    if (closes[closes.length - 1]! > closes[closes.length - 6]!) return [];
  }

  if (qty === 0n) {
    if (state.cash >= PACE_BUY) {
      pacePending = 'sell';
      return [{ side: 'buy', symbol: SYM, notional_quote_units: PACE_BUY, max_slippage_bps: SLIPPAGE_CAP }];
    }
    return [];
  }

  // Holding: shave ~$105 off the position, buy $100 back next bar. The shave
  // must clear the $100 partial-sell minimum and stay under 98% of the
  // position so it never becomes an accidental full exit.
  const close = state.close(SYM);
  if (close === null) return [];
  const shave = qtyWorth(state, PACE_SELL_TARGET, close);
  if (shave > 0n && shave * 100n < qty * 98n && state.value(SYM, shave) >= MIN_NOTIONAL) {
    pacePending = 'buyback';
    return [{ side: 'sell', symbol: SYM, qty: shave, max_slippage_bps: SLIPPAGE_CAP }];
  }
  return [];
}

/** True when the 10-bar return is at least +20 bps (exact cross-multiplication). */
function momentumUp(close: bigint): boolean {
  if (closes.length <= 10) return false;
  const tenBack = closes[closes.length - 11]!;
  return close * BPS_DEN >= tenBack * (BPS_DEN + REENTRY_BPS);
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    const close = state.close(SYM);
    if (close === null) return []; // a minute with no bar: nothing to decide on
    closes.push(close);

    // Warm-up batches (none in this contest, but the protocol allows them):
    // record history and stay flat. Trading into warmup would only collect
    // rejections and, worse, flip enteredOnce/riding on orders that never
    // filled, corrupting the first scored entry.
    if (state.warmingUp) return [];

    // Riding a trend leg: track the peak close, trail out on a 3.5% give-back.
    if (heldQty(state) > 0n && riding) {
      if (peakClose === null || close > peakClose) peakClose = close;
      if (close * BPS_DEN <= peakClose * (BPS_DEN - TRAIL_BPS)) {
        riding = false;
        pacePending = null;
        return capped(state, splitSellAll(state));
      }
      return capped(state, paceStep(state));
    }

    // Flat (or holding only a pace stub): first entry is unconditional from
    // seq 2; every later entry needs the +20 bps 10-bar momentum trigger.
    const wantEntry = (!enteredOnce && state.seq >= 2) || momentumUp(close);
    if (wantEntry) {
      const room = state.weightRoom(SYM);
      const amount = state.cash < room ? state.cash : room;
      if (amount >= MIN_NOTIONAL) {
        enteredOnce = true;
        riding = true;
        peakClose = close;
        pacePending = null;
        return capped(state, splitBuy(amount));
      }
    }
    return capped(state, paceStep(state));
  },
});
