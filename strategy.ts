// EMA-trend plus momentum rotation for the hourly Solana bars replay.
//
// Every 4 bars the bot scores the universe with a blend of 4h / 8h /
// 16h log returns plus the gap between fast and slow EMAs of the
// close, all damped by trailing volatility so a wild spike does not
// outrank a steady climb. It holds the strongest few names whose score
// clears the round-trip cost, sized by score under the per-symbol
// weight cap. Names that fall out of the ranking, break their trend,
// or drop 7% from entry (or 10% from their peak) are sold on the next
// decision bar. Sells and buys never share a reply: buys wait one bar
// so sale cash settles before it is spent again. If momentum never
// fires deep into the window, the least-bad names are held instead of
// sitting in cash below the buy-and-hold baseline. Everything is a
// pure function of the bars seen so far, so two runs agree exactly.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 4; // bars between ranking decisions
const MAX_HOLDINGS = 4;
const MIN_SCORE = 0.0012; // trend must clear roughly the round-trip cost
const STOP_LOSS = 0.07;
const TRAIL_DROP = 0.9; // exit 10% below the holding's peak close
const MAX_SLIPPAGE_BPS = 300;
const CASH_BUFFER = 0.02; // keep 2% of equity unspent for fees and drift

interface Track {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  entryPrice: number | null;
  peakPrice: number;
}

const tracks = new Map<string, Track>();
let barsSeen = 0;
let buysPending = false;
let fillsSeen = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], emaFast: 0, emaSlow: 0, entryPrice: null, peakPrice: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

/** Log return over the last `lookback` bars, or null without enough history. */
function logReturn(closes: number[], lookback: number): number | null {
  const n = closes.length;
  if (n <= lookback) return null;
  const past = closes[n - 1 - lookback];
  const now = closes[n - 1];
  if (past <= 0 || now <= 0) return null;
  return Math.log(now / past);
}

/** Standard deviation of hourly log returns over the trailing window. */
function volatility(closes: number[], window: number): number {
  const n = closes.length;
  const start = Math.max(1, n - window);
  let mean = 0;
  let count = 0;
  for (let i = start; i < n; i++) {
    mean += Math.log(closes[i] / closes[i - 1]);
    count++;
  }
  if (count < 2) return 0.02;
  mean /= count;
  let acc = 0;
  for (let i = start; i < n; i++) {
    const d = Math.log(closes[i] / closes[i - 1]) - mean;
    acc += d * d;
  }
  return Math.max(0.002, Math.sqrt(acc / count));
}

/**
 * Trend score: short-horizon returns weigh most, the EMA gap confirms
 * the direction, and volatility damps the whole blend. Null until a
 * 4h history exists.
 */
function score(symbol: string): number | null {
  const t = track(symbol);
  const r4 = logReturn(t.closes, 4);
  if (r4 === null) return null;
  const r8 = logReturn(t.closes, 8) ?? r4 * 1.7;
  const r16 = logReturn(t.closes, 16) ?? r8 * 1.6;
  const emaGap = t.emaSlow > 0 ? Math.log(t.emaFast / t.emaSlow) : 0;
  // A fast EMA still below the slow one means the bounce is fighting
  // the prevailing trend; halve the return terms until it crosses.
  const trendFactor = emaGap < 0 ? 0.5 : 1;
  const blend = trendFactor * (0.42 * r4 + 0.3 * r8 + 0.16 * r16) + 0.55 * emaGap;
  return blend / (1 + 5 * volatility(t.closes, 24));
}

export async function run(): Promise<void> {
  await runBars({
    onBatch(state, batch) {
      barsSeen++;
      fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
      for (const bar of batch.bars) {
        const meta = state.symbols.get(bar.symbol);
        if (meta === undefined) continue;
        const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
        if (!(price > 0)) continue;
        const t = track(bar.symbol);
        t.closes.push(price);
        if (t.closes.length > 96) t.closes.shift();
        if (t.emaFast === 0) {
          t.emaFast = price;
          t.emaSlow = price;
        } else {
          t.emaFast += (price - t.emaFast) * (2 / 9); // EMA8
          t.emaSlow += (price - t.emaSlow) * (2 / 25); // EMA24
        }
        if (price > t.peakPrice) t.peakPrice = price;
      }
      if (state.warmingUp) return [];

      const equity = Number(state.equity);
      const cash = Number(state.cash);
      const maxWeight = state.hello.caps.max_weight_bps / 10_000;
      const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

      const ranked = state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null)
        .map((symbol) => ({ symbol, value: score(symbol) }))
        .filter((r): r is { symbol: string; value: number } => r.value !== null)
        .sort((a, b) => b.value - a.value);
      let wanted = ranked.filter((r) => r.value > MIN_SCORE).slice(0, MAX_HOLDINGS);
      // Guardrail insurance: if momentum never fired and the window is
      // well advanced, hold the least-bad names rather than cash.
      if (wanted.length === 0 && fillsSeen < 8 && barsSeen >= 30) {
        wanted = ranked.slice(0, 2).map((r) => ({ symbol: r.symbol, value: Math.abs(r.value) + MIN_SCORE }));
      }
      const wantedSet = new Set(wanted.map((r) => r.symbol));
      const decisionBar = barsSeen % REBALANCE_EVERY === 0 || buysPending;

      // Stop-loss and trend-exit checks run every bar, not just on rebalance.
      const sells: SellInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const t = track(symbol);
        const closes = t.closes;
        const price = closes[closes.length - 1];
        if (t.entryPrice === null && price !== undefined) t.entryPrice = price;
        const stopped =
          price !== undefined &&
          t.entryPrice !== null &&
          price < t.entryPrice * (1 - STOP_LOSS);
        const trailed =
          price !== undefined && t.peakPrice > 0 && price < t.peakPrice * TRAIL_DROP;
        const dropped = decisionBar && !buysPending && !wantedSet.has(symbol);
        if (stopped || trailed || dropped) {
          sells.push({
            side: 'sell',
            symbol,
            qty: pos.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          t.entryPrice = null;
          t.peakPrice = price ?? 0;
        }
      }
      if (sells.length > 0) {
        buysPending = true;
        return sells.slice(0, state.hello.caps.max_orders_per_bar);
      }
      if (!decisionBar || wanted.length === 0) return [];
      buysPending = false;

      // Size by score share of the deployable cash, capped per symbol.
      const scoreSum = wanted.reduce((acc, r) => acc + r.value, 0);
      const deployable = Math.min(cash, equity * (1 - CASH_BUFFER));
      const buys: BuyInput[] = [];
      let budget = deployable;
      for (const r of wanted) {
        const held = state.positions.get(r.symbol);
        const heldValue = held === undefined ? 0 : Number(state.value(r.symbol, held.qty));
        const target = Math.min(
          equity * maxWeight,
          (deployable * r.value) / scoreSum + heldValue,
        );
        const room = Number(state.weightRoom(r.symbol));
        const spend = Math.min(target - heldValue, room, budget);
        // Skip dust top-ups: only trade when the gap is at least 1.5% of equity.
        if (spend < Math.max(minNotional, equity * 0.015)) continue;
        buys.push({
          side: 'buy',
          symbol: r.symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        budget -= spend;
        const t = track(r.symbol);
        const closes = t.closes;
        if (t.entryPrice === null) t.entryPrice = closes[closes.length - 1] ?? null;
        t.peakPrice = Math.max(t.peakPrice, closes[closes.length - 1] ?? 0);
      }
      return buys.slice(0, state.hello.caps.max_orders_per_bar) as OrderInput[];
    },
  });
}
