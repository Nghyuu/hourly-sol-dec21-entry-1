// Regime-gated dip-buy basket for agent-fun/bars-replay/v1 (hourly, 7 symbols, long only).
//
// Idea, tuned on the kit dev window (136 hourly bars) with rolling 72h sub-windows scored
// against the equal-weight buy-and-hold baseline, plus a mirrored (uptrend) copy of the dev
// bars as a sanity check: hourly cross-sectional momentum chased noise and paid the
// 10bps fee + 5bps slippage + pool impact on every rotation, while a low-turnover basket
// that (a) starts diversified but not fully invested, (b) only rebalances every 12 bars and
// only when target weights have drifted far from current weights, and (c) scales exposure
// by market regime, kept most of the upside and cut a large part of the downside.
//
// Regimes, evaluated at each rebalance from closes seen so far:
//   risk-on  (breadth >= 5 of 7 above their 24h EMA and mean 12h return > 0):
//            100% exposure, equal weight across the universe.
//   risk-off (mean 12h and 24h returns both < -2.5% and breadth <= 2):
//            30% exposure in the two most oversold names (risk-adjusted dip score).
//   neutral  (otherwise): 88% exposure; 60% of it equal-weight core, 40% tilted to the
//            three most oversold names by dip score = -(0.5*r12 + 0.5*r24) / (vol24*sqrt(24)).
// Initial entry (first tradable bar): 82% equal weight, keeping a cash buffer that also
// funds later rotations (a sell's proceeds cannot fund a buy in the same reply).
// Per-symbol weights are capped at 24% (under the 25% cap). A late forced rebalance
// guarantees the >= 8 trades guardrail even if drift never triggers a rotation.
// Deterministic: no clock, no environment, no randomness, no network, Node stdlib only
// (via the vendored bars shim). Orders decided on bar k fill at bar k+1's open.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.82;
const BASE_EXPOSURE = 0.88;
const DEF_EXPOSURE = 0.3;
const AGG_EXPOSURE = 1.0;
const TILT = 0.4;
const TOP_N = 3;
const FIRST_REBAL = 12;
const REBAL_EVERY = 12;
const DRIFT_MIN = 0.5;
const MAX_WEIGHT = 0.24;
const MIN_TRADE_FRAC = 0.02; // skip per-symbol adjustments under 2% of equity
const MAX_SLIPPAGE_BPS = 600;

const closes = new Map<string, number[]>();
let filledTrades = 0;

function ret(sym: string, h: number): number {
  const c = closes.get(sym) ?? [];
  if (c.length < 2) return 0;
  const back = c.length > h ? c[c.length - 1 - h]! : c[0]!;
  return back > 0 ? c[c.length - 1]! / back - 1 : 0;
}

function vol24(sym: string): number {
  const c = (closes.get(sym) ?? []).slice(-25);
  if (c.length < 3) return 0.01;
  const r: number[] = [];
  for (let j = 1; j < c.length; j++) r.push(Math.log(c[j]! / c[j - 1]!));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const v = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length);
  return v > 0 ? v : 0.001;
}

function ema(sym: string, h: number): number {
  const c = closes.get(sym) ?? [];
  if (c.length === 0) return 0;
  const a = 2 / (h + 1);
  let e = c[0]!;
  for (const x of c) e = a * x + (1 - a) * e;
  return e;
}

await runBars({
  onBatch(state, batch) {
    for (const b of batch.bars) {
      const info = state.symbols.get(b.symbol);
      if (!info) continue;
      const px = Number(BigInt(b.c)) / 10 ** info.price_scale;
      const arr = closes.get(b.symbol) ?? [];
      arr.push(px);
      if (arr.length > 96) arr.shift();
      closes.set(b.symbol, arr);
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    if (symbols.length === 0) return [];
    const i = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

    // Target weights (fraction of equity) for this bar, or null to hold.
    let target: Map<string, number> | null = null;
    let forced = false;
    if (i === 0) {
      target = new Map(symbols.map((s) => [s, INIT_EXPOSURE / symbols.length]));
    } else if (i >= FIRST_REBAL && (i - FIRST_REBAL) % REBAL_EVERY === 0) {
      const breadth = symbols.filter((s) => {
        const c = closes.get(s) ?? [];
        return c.length > 0 && c[c.length - 1]! > ema(s, 24);
      }).length;
      const mean = (h: number) => symbols.reduce((a, s) => a + ret(s, h), 0) / symbols.length;
      const mkt12 = mean(12);
      const mkt24 = mean(24);
      const dipRanked = [...symbols].sort((a, b) => {
        const score = (s: string) =>
          -(0.5 * ret(s, 12) + 0.5 * ret(s, 24)) / (vol24(s) * Math.sqrt(24) + 0.005);
        return score(b) - score(a) || (a < b ? -1 : 1);
      });
      target = new Map(symbols.map((s) => [s, 0]));
      if (breadth >= 5 && mkt12 > 0) {
        for (const s of symbols) target.set(s, AGG_EXPOSURE / symbols.length);
      } else if (mkt12 < -0.025 && mkt24 < -0.025 && breadth <= 2) {
        for (const s of dipRanked.slice(0, 2)) target.set(s, DEF_EXPOSURE / 2);
      } else {
        for (const s of symbols) target.set(s, (BASE_EXPOSURE * (1 - TILT)) / symbols.length);
        for (const s of dipRanked.slice(0, TOP_N)) {
          target.set(s, (target.get(s) ?? 0) + (BASE_EXPOSURE * TILT) / TOP_N);
        }
      }
      for (const s of symbols) target.set(s, Math.min(MAX_WEIGHT, target.get(s) ?? 0));

      // Hysteresis: rotate only on meaningful drift, except a late forced pass that
      // guarantees the minimum-trades guardrail.
      let drift = 0;
      for (const s of symbols) {
        const cur = Number(state.value(s, state.positions.get(s)?.qty ?? 0n)) / equity;
        drift += Math.abs((target.get(s) ?? 0) - cur);
      }
      forced = i >= 48 && filledTrades < 10;
      if (drift < (forced ? 0.12 : DRIFT_MIN)) return [];
    } else {
      return [];
    }
    if (!target) return [];

    // Translate targets into orders: sells first, buys funded only from current cash
    // (sell proceeds land next bar), scaled pro-rata if cash is short.
    const minTrade = Math.max(minNotional, equity * (forced ? 0.005 : MIN_TRADE_FRAC));
    const orders: OrderInput[] = [];
    const buys: { symbol: string; want: number }[] = [];
    for (const s of symbols) {
      const pos = state.positions.get(s);
      const curVal = Number(state.value(s, pos?.qty ?? 0n));
      const wantVal = (target.get(s) ?? 0) * equity;
      const diff = wantVal - curVal;
      if (diff < -minTrade && pos && pos.qty > 0n && curVal > 0) {
        const frac = Math.min(1, -diff / curVal);
        const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (diff > minTrade) {
        buys.push({ symbol: s, want: diff });
      }
    }
    const cash = Number(state.cash);
    const totalWant = buys.reduce((a, b) => a + b.want, 0);
    const scale = totalWant > cash && totalWant > 0 ? cash / totalWant : 1;
    for (const b of buys) {
      let spend = Math.floor(b.want * scale);
      const room = Number(state.weightRoom(b.symbol));
      if (spend > room) spend = room;
      if (spend >= minNotional) {
        orders.push({
          side: 'buy',
          symbol: b.symbol,
          notional_quote_units: BigInt(spend),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
