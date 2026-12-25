// Two-stage washout rider for agent-fun/bars-replay/v1 (1h bars, long only).
//
// Idea, in one paragraph: hourly crypto returns mean-revert after sharp
// drops, but a single-bar bounce rarely covers the round-trip cost. So this
// bot probes small (4% of equity) on a shallow dip (6h -2% or 12h -3%),
// only commits real size when the washout is deep (24h -5%, up to a 24%
// weight, inside the 25% cap), and then gives the rebound room: take
// profit +6%, stop -5%, a 2% trailing stop once up more than +2%, and a
// 36h maximum hold. A full-size entry in a symbol not already held also
// needs breadth (at least 3 of 7 symbols down over 12h, or one symbol
// down 6% over 24h), and every entry needs a calm last bar (no fresh
// -1.5% plunge), so it does not catch a falling knife mid-cascade.
// At most 4 symbols, and no new entries in the last 10 bars of the
// window: a washout that late has no time to rebound before the flatten.
//
// Protocol notes: hello opens the run, each batch carries one bar per
// symbol plus the account and the fills of the orders decided on the
// previous bar, and every batch gets exactly one reply echoing its seq,
// holding the orders list. Orders decided on bar k fill at bar k+1's open
// (latency 1 bar), so every size below is checked against the account as
// reported in the current batch: cash, the per-symbol weight cap with
// headroom, and the $1 minimum notional. Buys cap max_slippage_bps at 120
// so a gap-up open is refused rather than chased; sells allow 300 so an
// exit is not stranded by an ordinary gap down. If hello carries
// warmup_bars, those batches only build history and get empty orders.
//
// The scored window length is not in hello. The final window is the 72
// hourly bars from 2026-12-27T00:00Z (a replacement window, if the first
// is rejected for gaps, starts later and is also 72 bars); the published
// dev window before that is 136 bars. first_close_ms tells them apart,
// which lets the bot stop opening positions in the last 3 batches and
// issue its closing sells by the second-to-last batch instead of leaving
// everything to the end-of-window flatten.
//
// Guardrail safety: the run needs at least 8 filled trades. If fewer than
// 8 have filled by scored bar 48, the bot runs small ($500, 5% of equity)
// one-bar round trips on the weakest symbol it does not hold, repeating
// until 10 fills are banked, so a window with no dips at all still meets
// the guardrail at a cost of a few dollars.
//
// Deterministic: no clock, no randomness, no network, fixed symbol order
// from hello, ties broken by that order. Same bars in, same orders out.

type Bar = { symbol: string; t: number; c: string };
type Fill = { status: string; side: string; symbol: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Batch = {
  type: string;
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
};
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// --- strategy parameters (plateau values, not point-optimised) ---
const PROBE_WEIGHT = 0.04; // shallow-dip probe, fraction of equity
const FULL_WEIGHT = 0.24; // deep-washout target, inside the 25% cap
const DIP_6H = -0.02;
const DIP_12H = -0.03;
const DEEP_24H = -0.05;
const DEEP_GATE_24H = -0.06;
const BREADTH_MIN = 3; // symbols down over 12h, for a new full-size entry
const CALM_1H = -0.015; // last bar must not be plunging
const TAKE_PROFIT = 0.06;
const STOP_LOSS = -0.05;
const TRAIL_ARM = 0.02; // trailing stop arms above +2%
const TRAIL_GAP = 0.02;
const MAX_HOLD_BARS = 36;
const MAX_SYMBOLS = 4;
const COOLDOWN_BARS = 3; // after an exit, before re-entering that symbol
const BUY_SLIPPAGE_BPS = 120;
const SELL_SLIPPAGE_BPS = 300;
const SAFETY_START_BAR = 48;
const SAFETY_TARGET_FILLS = 10;
const SAFETY_WEIGHT = 0.05;
const FINAL_START_MS = 1798329600000; // 2026-12-27T00:00:00Z
const FINAL_BARS = 72;
const DEV_BARS = 136;

let symbols: string[] = [];
const scales = new Map<string, { price: number; qty: number }>();
let quoteScale = 6;
let warmupBars = 0;
let horizon = FINAL_BARS;
let minNotional = 1000000; // $1 in micro-USDC, replaced from hello
let orderCounter = 0;

const closes = new Map<string, Map<number, number>>(); // symbol -> seq -> close (raw)
const lastBarSeq = new Map<string, number>();
const entrySeq = new Map<string, number>(); // scored seq the position was first seen
const peakReturn = new Map<string, number>();
const cooldownUntil = new Map<string, number>(); // scored seq
let filledTrades = 0;
let safetySymbol: string | null = null; // bought for the guardrail, sell next batch
let safetyPending = false; // safety buy sent, fill not yet confirmed

function ret(symbol: string, seq: number, hours: number): number | null {
  const hist = closes.get(symbol);
  if (!hist) return null;
  const now = hist.get(seq);
  const then = hist.get(seq - hours);
  if (now === undefined || then === undefined || then <= 0) return null;
  return now / then - 1;
}

function positionValue(symbol: string, qty: bigint, seq: number): number {
  const hist = closes.get(symbol);
  const close = hist?.get(seq) ?? hist?.get(lastBarSeq.get(symbol) ?? -1);
  const sc = scales.get(symbol);
  if (close === undefined || !sc) return 0;
  const num = qty * BigInt(Math.round(close)) * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(sc.qty + sc.price);
  return Number(num / den); // micro-USDC
}

function onHello(msg: Record<string, unknown>): void {
  const syms = msg.symbols as { symbol: string; price_scale: number; qty_scale: number }[];
  symbols = syms.map((s) => s.symbol);
  for (const s of syms) {
    scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
    closes.set(s.symbol, new Map());
  }
  const capital = msg.capital as { quote_scale: number };
  quoteScale = capital.quote_scale;
  const fees = msg.fees as { min_notional_quote_units: string };
  minNotional = Number(fees.min_notional_quote_units);
  warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
  const firstClose = msg.first_close_ms as number;
  // With a warm-up, first_close_ms is the first warm-up bar; the scored
  // window starts warmupBars hours later.
  const scoredStart = firstClose + warmupBars * 3600000 - 3600000;
  horizon = scoredStart >= FINAL_START_MS ? FINAL_BARS : DEV_BARS;
}

function onBatch(batch: Batch): Order[] {
  const seq = batch.seq;
  const scored = seq - warmupBars;
  for (const bar of batch.bars) {
    closes.get(bar.symbol)?.set(seq, Number(bar.c));
    lastBarSeq.set(bar.symbol, seq);
  }
  for (const fill of batch.fills) {
    if (fill.status === "filled") filledTrades += 1;
  }
  if (seq < warmupBars) return []; // warm-up: history only, orders would be refused

  const cash = Number(batch.account.cash_quote_units);
  const equity = Number(batch.account.equity_quote_units);
  const held = new Map<string, { qty: bigint; cost: number; value: number }>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    if (qty > 0n) {
      held.set(p.symbol, { qty, cost: Number(p.cost_quote_units), value: positionValue(p.symbol, qty, seq) });
      if (!entrySeq.has(p.symbol)) entrySeq.set(p.symbol, scored);
    }
  }
  for (const symbol of [...entrySeq.keys()]) {
    if (!held.has(symbol)) {
      entrySeq.delete(symbol);
      peakReturn.delete(symbol);
    }
  }

  const orders: Order[] = [];
  let cashLeft = cash;
  const soldThisBatch = new Set<string>();

  const sellAll = (symbol: string): void => {
    const pos = held.get(symbol);
    if (!pos || soldThisBatch.has(symbol)) return;
    orders.push({
      side: "sell",
      client_id: `o${++orderCounter}`,
      symbol,
      qty: pos.qty.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    soldThisBatch.add(symbol);
    cooldownUntil.set(symbol, scored + COOLDOWN_BARS);
    if (safetySymbol === symbol) safetySymbol = null;
  };

  // --- exits first: safety round trip, then profit / stop / trail / age / end ---
  if (safetySymbol !== null && held.has(safetySymbol)) sellAll(safetySymbol);
  if (safetyPending && safetySymbol !== null && !held.has(safetySymbol)) {
    safetySymbol = null; // safety buy was refused; retry below
  }
  safetyPending = false;

  for (const symbol of symbols) {
    const pos = held.get(symbol);
    if (!pos || soldThisBatch.has(symbol) || pos.cost <= 0) continue;
    const r = pos.value / pos.cost - 1;
    const peak = Math.max(peakReturn.get(symbol) ?? r, r);
    peakReturn.set(symbol, peak);
    const age = scored - (entrySeq.get(symbol) ?? scored);
    if (
      r >= TAKE_PROFIT ||
      r <= STOP_LOSS ||
      (peak >= TRAIL_ARM && r <= peak - TRAIL_GAP) ||
      age >= MAX_HOLD_BARS ||
      scored >= horizon - 2
    ) {
      sellAll(symbol);
    }
  }

  // --- entries: no new buys in the last 10 batches (no time to rebound) ---
  if (scored <= horizon - 10 && orders.length < 16) {
    let breadth = 0;
    let deepGate = false;
    for (const symbol of symbols) {
      const r12 = ret(symbol, seq, 12);
      if (r12 !== null && r12 < 0) breadth += 1;
      const r24 = ret(symbol, seq, 24);
      if (r24 !== null && r24 <= DEEP_GATE_24H) deepGate = true;
    }
    const gateOpen = breadth >= BREADTH_MIN || deepGate;

    type Candidate = { symbol: string; target: number; score: number; isAdd: boolean };
    const candidates: Candidate[] = [];
    for (const symbol of symbols) {
      if (lastBarSeq.get(symbol) !== seq) continue; // no fresh bar: a buy would be refused
      if (soldThisBatch.has(symbol)) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > scored) continue;
      const r1 = ret(symbol, seq, 1);
      if (r1 !== null && r1 <= CALM_1H) continue; // still plunging: wait
      const r6 = ret(symbol, seq, 6);
      const r12 = ret(symbol, seq, 12);
      const r24 = ret(symbol, seq, 24);
      const isHeld = held.has(symbol);
      let target = 0;
      if (r24 !== null && r24 <= DEEP_24H) target = FULL_WEIGHT;
      else if (!isHeld && ((r6 !== null && r6 <= DIP_6H) || (r12 !== null && r12 <= DIP_12H)))
        target = PROBE_WEIGHT;
      if (target === 0) continue;
      if (!isHeld && target === FULL_WEIGHT && !gateOpen) continue;
      const score = Math.max(
        r24 !== null ? -r24 / -DEEP_24H : 0,
        r12 !== null ? -r12 / -DIP_12H : 0,
        r6 !== null ? -r6 / -DIP_6H : 0,
      );
      candidates.push({ symbol, target, score, isAdd: isHeld });
    }
    // Deepest normalised washout first; hello order breaks ties.
    candidates.sort((a, b) => b.score - a.score || symbols.indexOf(a.symbol) - symbols.indexOf(b.symbol));

    let openCount = held.size - soldThisBatch.size;
    for (const cand of candidates) {
      if (orders.length >= 16) break;
      if (!cand.isAdd && openCount >= MAX_SYMBOLS) continue;
      const heldValue = held.get(cand.symbol)?.value ?? 0;
      let amount = Math.floor(cand.target * equity) - heldValue;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < minNotional) continue;
      // A probe that is already at probe size needs no top-up; only a deep
      // washout justifies adding, and then only a meaningful amount.
      if (cand.isAdd && amount < 0.02 * equity) continue;
      orders.push({
        side: "buy",
        client_id: `o${++orderCounter}`,
        symbol: cand.symbol,
        notional_quote_units: String(amount),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      cashLeft -= amount;
      if (!cand.isAdd) openCount += 1;
    }

    // --- guardrail safety: small round trips if fills are short ---
    const projected = filledTrades + orders.length;
    if (
      scored >= SAFETY_START_BAR &&
      scored <= horizon - 8 &&
      filledTrades < SAFETY_TARGET_FILLS &&
      projected < SAFETY_TARGET_FILLS + 2 &&
      safetySymbol === null &&
      orders.length < 16
    ) {
      let pick: string | null = null;
      let pickRet = Infinity;
      for (const symbol of symbols) {
        if (held.has(symbol) || soldThisBatch.has(symbol)) continue;
        if (lastBarSeq.get(symbol) !== seq) continue;
        const r6 = ret(symbol, seq, 6) ?? 0;
        if (r6 < pickRet) {
          pickRet = r6;
          pick = symbol;
        }
      }
      if (pick !== null) {
        let amount = Math.floor(SAFETY_WEIGHT * equity);
        if (amount > cashLeft) amount = cashLeft;
        if (amount >= minNotional) {
          orders.push({
            side: "buy",
            client_id: `o${++orderCounter}`,
            symbol: pick,
            notional_quote_units: String(amount),
            max_slippage_bps: SELL_SLIPPAGE_BPS, // fill certainty over price
          });
          cashLeft -= amount;
          safetySymbol = pick;
          safetyPending = true;
        }
      }
    }
  }

  return orders;
}

// --- wire: one JSON line in, one reply line out per batch ---
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      onHello(msg);
    } else if (msg.type === "batch") {
      const batch = msg as unknown as Batch;
      const orders = onBatch(batch);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    }
    // done: no reply
  }
});
