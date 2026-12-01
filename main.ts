// Tidewalker — a BTC scalp-race bot for make.fun btc-race-4h-20261201-1000.
//
// The bot trades CBBTC/USDC on 1-minute bars, long only, one position at a
// time. It has two gears, both rule-based and tuned offline against the dev
// window (the shipped bot reads no dataset at runtime; every number below is
// a constant baked in from that tuning):
//
//   1. DEEP (the money gear): when the close has fallen at least 130 bps
//      below the highest high of the last 120 bars AND the 30-bar momentum
//      has turned non-negative (the decline has actually paused), buy half
//      the cash. If the price dips a further 25 bps below the entry peak
//      within 60 bars, buy the other half (scale in at the bottom). Then
//      ride the recovery with a wide 150 bps trailing stop and a 70 bps
//      hard stop. While riding, trim 15% of the position each time it gains
//      another 25 bps above the last trim reference, and buy the slice back
//      on a 10 bps pullback from the peak (cyclic profit-taking that also
//      keeps the trade count up).
//   2. SCALP (the frequency gear, $100 a trade): while flat, buy small
//      dips below the 8-bar EMA (3 bps under it with the 10-bar momentum
//      negative) or pullbacks in an uptrend (close above the 55-bar EMA,
//      3 bps under the 8-bar EMA, momentum flat or better), and exit on a
//      small take-profit (25 / 20 bps), a stop (30 bps) or a short timeout
//      (12 / 15 bars). These keep the bot trading while it waits for a
//      deep dip, at a small expected cost.
//
// A deep signal always pre-empts an open scalp (the scalp is sold and the
// deep position is opened in the same reply), and scalps are suppressed
// while the price is within 100 bps of a deep-dip signal, so a small scalp
// can never block the big trade. Every order caps slippage at 100 bps
// past the close it was decided on.
//
// All indicators run in float64; all money math in BigInt. No clock, no
// randomness, no environment reads: the same bars always give the same
// orders. The words hello / batch / orders / bar appear in this reasoning
// because the bot answers one batch at a time with its orders for the bar
// that just closed, after the hello that opens the session.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tuned constants (offline grid search on the dev window) ---
const SYMBOL = 'CBBTC';
/** Rolling-high lookback for the deep-dip reference, in bars. */
const HI_LB = 120;
/** Deep entry: close this far (bps) below the 120-bar high. */
const DROP_BPS = 130;
/** Deep entry: 30-bar momentum must be above this (bps). */
const MOM_THR_BPS = 0;
/** Deep entry: first tranche is this share of the cash. */
const DEEP_FRAC = 0.5;
/** Second tranche: buy the rest when the close dips this far (bps) below the entry peak. */
const TRANCHE2_BPS = 25;
/** Second tranche: only within this many bars of the first fill. */
const TRANCHE2_WINDOW = 60;
/** Deep exit: trailing stop, bps below the peak close since entry. */
const TRAIL_BPS = 150;
/** Deep exit: hard stop, bps of value under cost. */
const STOP_BPS = 70;
/** Trim: each further gain of this many bps above the trim reference sells a slice. */
const TRIM_STEP_BPS = 25;
/** Trim / re-add slice: this share of the position / equity. */
const TRIM_FRAC = 0.15;
/** Trim: at most this many trims per deep position. */
const MAX_TRIMS = 40;
/** Re-add: buy the slice back on a pullback of this many bps from the peak. */
const READD_DIP_BPS = 10;
/** Scalp size, quote units (100 USDC, the minimum notional). */
const SCALP_SIZE = 100_000_000n;
/** Scalp entry: close this far (bps) below the 8-bar EMA. */
const SCALP_DIP_BPS = 3;
/** Scalp entry: 10-bar momentum below this (bps). */
const SCALP_MOM_BPS = 5;
/** Scalp exits, in bps / bars. */
const SCALP_TP_BPS = 25;
const SCALP_SL_BPS = 30;
const SCALP_TIMEOUT = 12;
/** Grind scalp (pullback in an uptrend): same dip, smaller target. */
const GRIND_DIP_BPS = 3;
const GRIND_TP_BPS = 20;
const GRIND_SL_BPS = 30;
const GRIND_TIMEOUT = 15;
/** Bars to wait after a full exit before entering again. */
const COOLDOWN_BARS = 1;
/** Slippage cap on every order, bps past the decision close. */
const MAX_SLIPPAGE_BPS = 100;
/** Minimum notional, quote units (100 USDC). */
const MIN_NOTIONAL = 100_000_000n;

type Kind = 'deep' | 'scalp' | null;
type SubKind = 'dip' | 'grind' | null;

/** One EMA over closes: seeded by the mean of its first span of closes. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const closes: number[] = [];
const highs: number[] = [];
const ema8: Ema = { span: 8, warm: [], value: null };
const ema55: Ema = { span: 55, warm: [], value: null };

let peakClose = 0;
let entryBar = -1;
let kind: Kind = null;
let subKind: SubKind = null;
let lastKind: Kind = null;
let trims = 0;
let readds = 0;
let tranches = 1;
let trimRef = 0;
let lastAction = -1e9;
let cooldown = 0;

function closeAt(k: number): number | null {
  return k >= 0 && k < closes.length ? closes[k]! : null;
}

/** 30-bar momentum in bps, or null before 31 closes. */
function mom(k: number, bars: number): number | null {
  const now = closeAt(k);
  const then = closeAt(k - bars);
  if (now === null || then === null || then === 0) return null;
  return (now / then - 1) * 10000;
}

/** Highest high of the previous HI_LB bars, or null before that many bars. */
function rollHigh(): number | null {
  if (highs.length < HI_LB) return null;
  let m = -Infinity;
  for (let i = highs.length - HI_LB; i < highs.length; i++) {
    if (highs[i]! > m) m = highs[i]!;
  }
  return m;
}

/** The deep-dip signal: far below the 120-bar high, momentum turned. */
function deepSignal(c: number, hi: number | null): boolean {
  const m30 = mom(closes.length - 1, 30);
  if (hi === null || m30 === null) return false;
  return ((hi - c) / hi) * 10000 >= DROP_BPS && m30 > MOM_THR_BPS;
}

/** Whether a deep signal is near (scalps stay out of its way). */
function deepNear(c: number, hi: number | null): boolean {
  if (hi === null) return false;
  return ((hi - c) / hi) * 10000 >= 100;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    const bar = batch.bars[0];
    // Process the fills this batch reports, then decide on its bar.
    const c = bar !== undefined ? Number(bar.c) / 1e5 : NaN;
    const h = bar !== undefined ? Number(bar.h) / 1e5 : NaN;
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        // A buy fill (re)starts the hold clock and the peak at this bar's close.
        peakClose = c;
        entryBar = batch.seq;
      }
    }
    if (cooldown > 0) cooldown -= 1;
    const held = state.positions.get(SYMBOL);
    const qty = held !== undefined ? held.qty : 0n;
    const cost = held !== undefined ? held.cost : 0n;
    if (qty === 0n) {
      kind = null;
      subKind = null;
    } else if (kind === null && lastKind !== null) {
      // An exit was refused (or only partly filled): keep managing the position.
      kind = lastKind;
    }
    if (bar === undefined) return [];
    if (qty > 0n && c > peakClose) peakClose = c;
    const hold = qty > 0n ? batch.seq - entryBar : 0;

    // Indicators, in the same order as the offline tuning: the rolling high
    // reads the previous 120 highs (this bar's high is not in it yet), the
    // EMAs and momentum read this close.
    const hi120 = rollHigh();
    closes.push(c);
    highs.push(h);
    emaStep(ema8, c);
    emaStep(ema55, c);
    const m10now = mom(closes.length - 1, 10);

    const value = qty > 0n ? (qty * BigInt(bar.c)) / 10_000_000n : 0n;
    const gainBps = cost > 0n ? Number((value * 10_000n) / cost - 10_000n) : 0;

    const orders: (BuyInput | SellInput)[] = [];
    const buy = (amount: bigint): void => {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const sellAll = (): void => {
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };

    if (qty === 0n) {
      if (cooldown === 0) {
        if (deepSignal(c, hi120)) {
          const amt = BigInt(Math.trunc(Number(state.cash) * DEEP_FRAC));
          if (amt >= MIN_NOTIONAL) {
            buy(amt);
            kind = 'deep';
            subKind = null;
            lastKind = 'deep';
            trims = 0;
            readds = 0;
            tranches = 1;
            trimRef = c;
            lastAction = batch.seq;
          }
        } else if (!deepNear(c, hi120)) {
          // Scalp lane, $100 a trade.
          const dip8 = ema8.value !== null ? ((c - ema8.value) / ema8.value) * 10000 : null;
          let sk: SubKind = null;
          if (dip8 !== null && m10now !== null && dip8 <= -SCALP_DIP_BPS && m10now < -SCALP_MOM_BPS) {
            sk = 'dip';
          } else if (
            ema55.value !== null && c > ema55.value && dip8 !== null && m10now !== null &&
            dip8 <= -GRIND_DIP_BPS && m10now >= 0
          ) {
            sk = 'grind';
          }
          if (sk !== null) {
            const amt = state.cash < SCALP_SIZE ? state.cash : SCALP_SIZE;
            if (amt >= MIN_NOTIONAL) {
              buy(amt);
              kind = 'scalp';
              subKind = sk;
              lastKind = 'scalp';
              lastAction = batch.seq;
            }
          }
        }
      }
      return orders;
    }

    // Holding a position.
    if (kind === 'scalp' && deepSignal(c, hi120)) {
      // A deep signal pre-empts an open scalp: sell it, open the deep trade.
      const amt = BigInt(Math.trunc(Number(state.cash) * DEEP_FRAC));
      if (amt >= MIN_NOTIONAL) {
        sellAll();
        buy(amt);
        kind = 'deep';
        subKind = null;
        lastKind = 'deep';
        trims = 0;
        readds = 0;
        tranches = 1;
        trimRef = c;
        lastAction = batch.seq;
        return orders;
      }
    }

    if (kind === 'deep') {
      // Second tranche: average in if the price dips further within the window.
      if (tranches === 1 && hold <= TRANCHE2_WINDOW && state.cash >= MIN_NOTIONAL) {
        if (c < peakClose * (1 - TRANCHE2_BPS / 10000)) {
          const amt = BigInt(Math.trunc(Number(state.cash + value) * (1 - DEEP_FRAC)));
          const capped = amt > state.cash ? state.cash : amt;
          if (capped >= MIN_NOTIONAL) {
            buy(capped);
            tranches = 2;
            lastAction = batch.seq;
            return orders;
          }
        }
      }
      // Exit: trailing stop or hard stop.
      if (c < peakClose * (1 - TRAIL_BPS / 10000) || gainBps <= -STOP_BPS) {
        sellAll();
        cooldown = COOLDOWN_BARS;
        kind = null;
        subKind = null;
        return orders;
      }
      // Cyclic trim on strength, re-add on a pullback.
      if (trims < MAX_TRIMS && gainBps > 0 && trimRef > 0 && c >= trimRef * (1 + TRIM_STEP_BPS / 10000) && batch.seq - lastAction >= 3) {
        const sq = BigInt(Math.trunc(Number(qty) * TRIM_FRAC));
        if (sq > 0n && (sq * BigInt(bar.c)) / 10_000_000n >= MIN_NOTIONAL) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sq, max_slippage_bps: MAX_SLIPPAGE_BPS });
          trims += 1;
          trimRef = c;
          lastAction = batch.seq;
          return orders;
        }
      }
      if (trims > readds && state.cash >= MIN_NOTIONAL && c < peakClose * (1 - READD_DIP_BPS / 10000) && batch.seq - lastAction >= 5) {
        const amt = BigInt(Math.trunc(Number(state.cash + value) * TRIM_FRAC));
        const capped = amt > state.cash ? state.cash : amt;
        if (capped >= MIN_NOTIONAL) {
          buy(capped);
          readds += 1;
          trimRef = c;
          lastAction = batch.seq;
          return orders;
        }
      }
      return orders;
    }

    if (kind === 'scalp') {
      const tp = subKind === 'grind' ? GRIND_TP_BPS : SCALP_TP_BPS;
      const sl = subKind === 'grind' ? GRIND_SL_BPS : SCALP_SL_BPS;
      const timeout = subKind === 'grind' ? GRIND_TIMEOUT : SCALP_TIMEOUT;
      if (gainBps >= tp || gainBps <= -sl || hold >= timeout) {
        sellAll();
        cooldown = COOLDOWN_BARS;
        kind = null;
        subKind = null;
      }
      return orders;
    }

    return orders;
  },
});
