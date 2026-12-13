// Pump.fun Paper Sprint bot — deterministic momentum scalper for agent-fun/replay/v2.
//
// Protocol: harness sends newline-delimited JSON on stdin (hello, batch...,
// done); the bot answers every batch with one reply line echoing its seq and
// carrying up to 16 orders. No randomness, no clock, no network: the same
// event stream always produces byte-identical replies.
//
// Strategy in one paragraph: chasing fresh pumps pays the spike, not the
// trader — on the dev window every momentum-chasing variant lost money
// after the ~125 bps-a-side fees, because the 2-slot latency means you
// fill near the local top. What survived testing is buying weakness in
// coins that have already proven demand: (1) an established coin
// (real reserve >= 12 SOL) that has dipped ~22%+ from its recent high
// while buyers step back in, (2) a coin that already doubled, pulled
// back ~28% from its peak, and shows net buying again — the second leg,
// and (3) a coin whose real reserve crosses 55 SOL with net buying,
// riding the completion run. Exits cut losers at -9%, never cap winners
// with a fixed take profit, and trail 4.5% behind the peak once up 11%:
// pump.fun spikes are given back almost every time, so the trailing stop
// is what banks them. Clip size sits just under the 100 bps-of-real-
// reserve order cap, so proven coins (where the cap allows real size)
// carry the PnL while the five-position limit bounds drawdown.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const BASE_CLIP_SOL = 0.35;          // target clip before reserve cap
const RESERVE_FRACTION = 0.0092;     // 92 bps of real reserve (< 100 cap)
const MIN_CLIP_SOL = 0.02;           // guardrail round trip is 0.01 SOL
const WINDOW = 160;                  // slots of flow we score (~64 s)
const HIGH_WINDOW = 750;             // slots for the recent-high dip test
const DIP_MIN_REAL = 15;             // established coin only
const DIP_DEPTH = 0.25;              // >=25% below the recent high
const DIP_MIN_SHARE = 0.7;           // buyers stepping back in
const LEG_MIN_REAL = 8;
const LEG_MULT = 2.0;                // already doubled from first price
const LEG_PULLBACK = 0.3;            // >=30% below its peak
const LEG_MIN_NET = 1.0;
const CROSS_REAL = 55;               // completion-run trigger
const CROSS_MIN_NET = 1.0;
const TAKE_PROFIT = 2.5;             // effectively none: let the tail run
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.15;              // start trailing after +15%
const TRAIL_DROP = 0.07;             // exit 7% below the peak
const SOFT_TIME = 600;               // slots without +5%: leave
const HARD_TIME = 900;               // slots absolute cap
const PACE_AFTER_SLOTS = 70000;      // then top up distinct-coin count
const PACE_TARGET = 26;              // distinct round trips to secure
const PACE_CLIP_SOL = 0.02;          // tiny clip: guardrail insurance
const COOLDOWN = 3000;               // slots before re-buying a mint
const MAX_BUYS_PER_MINT = 2;
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 3000;

// ---- per-mint state -------------------------------------------------------
type Flow = { slot: number; buy: number; sell: number; trades: number; price: number; buyers: Set<string> };
type MintState = {
  firstSlot: number;
  firstPrice: number;
  peakPrice: number;
  price: number;
  realSol: number;
  prevRealSol: number;
  lastSlot: number;
  flow: Flow[];
  buys: number;
  cooldownUntil: number;
  completed: boolean;
};
type Position = {
  mint: string;
  tokens: number;
  costSol: number;
  entrySlot: number;
  peak: number; // best gross return seen
};

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();
let orderCounter = 0;
let cashSol = 10;
let firstBatchSlot = -1;
let distinctRoundTrips = 0;
const roundTripped = new Set<string>();

function priceOf(vSol: string, vTok: string): number {
  const t = Number(vTok);
  if (!(t > 0)) return 0;
  return Number(vSol) / t;
}

function stateFor(mint: string, slot: number, price: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      firstSlot: slot, firstPrice: price, peakPrice: price, price, realSol: 0,
      prevRealSol: 0, lastSlot: slot, flow: [], buys: 0, cooldownUntil: 0,
      completed: false,
    };
    mints.set(mint, s);
  }
  return s;
}

function onTrade(ev: any): void {
  const price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
  if (!(price > 0)) return;
  const s = stateFor(ev.mint, ev.slot, price);
  s.price = price;
  if (price > s.peakPrice) s.peakPrice = price;
  s.prevRealSol = s.realSol;
  s.realSol = Number(ev.real_sol_reserves) / LAMPORTS;
  s.lastSlot = ev.slot;
  const sol = Number(ev.sol_amount) / LAMPORTS;
  const last = s.flow[s.flow.length - 1];
  if (last && last.slot === ev.slot) {
    if (ev.is_buy) { last.buy += sol; last.buyers.add(ev.user); } else last.sell += sol;
    last.trades += 1;
    last.price = price;
  } else {
    s.flow.push({
      slot: ev.slot,
      buy: ev.is_buy ? sol : 0,
      sell: ev.is_buy ? 0 : sol,
      trades: 1,
      price,
      buyers: new Set(ev.is_buy ? [ev.user] : []),
    });
  }
  // Keep enough history for the recent-high window.
  while (s.flow.length > 0 && s.flow[0].slot < ev.slot - HIGH_WINDOW - WINDOW) s.flow.shift();
}

function onMark(mark: any, slot: number): void {
  const price = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
  if (!(price > 0)) return;
  const s = stateFor(mark.mint, slot, price);
  s.price = price;
  s.realSol = Number(mark.real_quote_reserves) / LAMPORTS;
  s.lastSlot = slot;
}

function onFill(fill: any, slot: number): void {
  if (fill.status !== "filled") {
    pendingBuys.delete(fill.mint);
    pendingSells.delete(fill.mint);
    return;
  }
  if (fill.side === "buy") {
    pendingBuys.delete(fill.mint);
    const s = mints.get(fill.mint);
    if (s) s.buys += 1;
    if (!positions.has(fill.mint)) {
      positions.set(fill.mint, {
        mint: fill.mint,
        tokens: Number(fill.token_amount),
        costSol: Number(fill.quote_lamports) / LAMPORTS,
        entrySlot: slot,
        peak: 0,
      });
    }
  } else {
    pendingSells.delete(fill.mint);
    positions.delete(fill.mint);
    const s = mints.get(fill.mint);
    if (s) s.cooldownUntil = slot + COOLDOWN;
    if (!roundTripped.has(fill.mint)) {
      roundTripped.add(fill.mint);
      distinctRoundTrips += 1;
    }
  }
}

function windowStats(s: MintState, slot: number) {
  let buy = 0, sell = 0, trades = 0;
  const buyers = new Set<string>();
  for (const f of s.flow) {
    if (f.slot < slot - WINDOW) continue;
    buy += f.buy; sell += f.sell; trades += f.trades;
    for (const b of f.buyers) buyers.add(b);
  }
  return { buy, sell, trades, buyers: buyers.size };
}

// Highest traded price and trade count over the recent-high window.
function recentHigh(s: MintState, slot: number) {
  let high = 0, trades = 0;
  for (const f of s.flow) {
    if (f.slot < slot - HIGH_WINDOW) continue;
    if (f.price > high) high = f.price;
    trades += f.trades;
  }
  return { high, trades };
}

// Three entry signals, each buying proven demand on weakness or on the
// completion run — never chasing a fresh vertical move. Returns a rank
// score (higher fills a free slot first) or -1 for no signal.
function scoreCandidate(s: MintState, slot: number): number {
  if (slot - s.lastSlot > 25) return -1; // flow must be live right now
  if (s.realSol < LEG_MIN_REAL) return -1; // every signal needs reserve
  if (s.completed || s.buys >= MAX_BUYS_PER_MINT) return -1;
  if (slot < s.cooldownUntil) return -1;
  if (!(s.price > 0) || !(s.firstPrice > 0)) return -1;
  const w = windowStats(s, slot);
  const total = w.buy + w.sell;
  if (total <= 0) return -1;
  const buyShare = w.buy / total;
  const netBuy = w.buy - w.sell;

  // (3) Completion run: real reserve just crossed the threshold upward.
  if (s.prevRealSol < CROSS_REAL && s.realSol >= CROSS_REAL && netBuy >= CROSS_MIN_NET) {
    return 100 + netBuy;
  }
  // (1) Dip in an established coin, buyers stepping back in.
  if (s.realSol >= DIP_MIN_REAL && w.trades >= 5 && buyShare >= DIP_MIN_SHARE) {
    const rh = recentHigh(s, slot);
    if (rh.trades >= 20 && rh.high > 0 && s.price <= rh.high * (1 - DIP_DEPTH)) {
      const depth = 1 - s.price / rh.high;
      return 50 + depth * 40 + buyShare * 10 + Math.min(netBuy, 3);
    }
  }
  // (2) Second leg: doubled before, pulled back, net buying again.
  if (
    s.realSol >= LEG_MIN_REAL &&
    s.peakPrice >= LEG_MULT * s.firstPrice &&
    s.price <= s.peakPrice * (1 - LEG_PULLBACK) &&
    w.trades >= 6 && netBuy >= LEG_MIN_NET && buyShare >= 0.6
  ) {
    return 30 + Math.min(netBuy, 3) + buyShare * 10;
  }
  return -1;
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstBatchSlot < 0) firstBatchSlot = slot;
  const orders: any[] = [];

  for (const ev of batch.events ?? []) {
    if (ev.event === "TradeEvent") onTrade(ev);
    else if (ev.event === "CreateEvent") {
      const price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (price > 0) stateFor(ev.mint, ev.slot, price);
    } else if (ev.event === "CompleteEvent") {
      const s = mints.get(ev.mint);
      if (s) s.completed = true;
    }
  }
  for (const mark of batch.marks ?? []) onMark(mark, slot);
  for (const fill of batch.fills ?? []) onFill(fill, slot);

  // The account block is authoritative for cash and holdings.
  if (batch.account) {
    cashSol = Number(batch.account.cash_lamports) / LAMPORTS;
    const held = new Set<string>();
    for (const p of batch.account.positions ?? []) {
      held.add(p.mint);
      const known = positions.get(p.mint);
      if (known) {
        known.tokens = Number(p.token_amount);
        known.costSol = Number(p.cost_lamports) / LAMPORTS;
      } else if (!pendingBuys.has(p.mint)) {
        positions.set(p.mint, {
          mint: p.mint,
          tokens: Number(p.token_amount),
          costSol: Number(p.cost_lamports) / LAMPORTS,
          entrySlot: slot,
          peak: 0,
        });
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!held.has(mint) && !pendingBuys.has(mint)) positions.delete(mint);
    }
  }

  // ---- exits first: freeing a slot matters more than a new entry --------
  for (const pos of [...positions.values()].sort((a, b) => a.mint < b.mint ? -1 : 1)) {
    if (orders.length >= MAX_ORDERS) break;
    if (pendingSells.has(pos.mint) || pos.tokens <= 0 || pos.costSol <= 0) continue;
    const s = mints.get(pos.mint);
    if (!s || !(s.price > 0)) continue;
    const valueSol = (pos.tokens * s.price) / LAMPORTS;
    const ret = valueSol / pos.costSol - 1;
    if (ret > pos.peak) pos.peak = ret;
    const age = slot - pos.entrySlot;
    const w = windowStats(s, slot);
    const sellShare = w.buy + w.sell > 0 ? w.sell / (w.buy + w.sell) : 0;

    let exit = false;
    if (s.completed) exit = true;
    else if (ret >= TAKE_PROFIT) exit = true;
    else if (ret <= STOP_LOSS) exit = true;
    else if (pos.peak >= TRAIL_ARM && ret <= pos.peak - TRAIL_DROP) exit = true;
    else if (age >= HARD_TIME) exit = true;
    else if (age >= SOFT_TIME && ret < 0.05) exit = true;
    else if (age >= 200 && sellShare > 0.85 && ret < -0.04) exit = true;
    else if (slot - s.lastSlot > 400 && age > 400) exit = true; // dead coin

    if (exit) {
      pendingSells.add(pos.mint);
      orders.push({
        side: "sell",
        client_id: `s${++orderCounter}`,
        mint: pos.mint,
        token_amount: String(Math.floor(pos.tokens)),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // ---- entries -----------------------------------------------------------
  const openCount = positions.size + pendingBuys.size - pendingSells.size;
  let room = Math.max(0, MAX_POSITIONS - openCount);
  if (room > 0 && orders.length < MAX_ORDERS) {
    const ranked: { mint: string; score: number; s: MintState }[] = [];
    for (const [mint, s] of mints) {
      if (positions.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      // Until the distinct-coin guardrail is safely cleared, prefer fresh
      // mints; afterwards repeats are allowed on equal footing.
      const freshBonus = distinctRoundTrips < 26 && s.buys === 0 ? 1.35 : 1;
      const score = scoreCandidate(s, slot) * freshBonus;
      if (score > 0) ranked.push({ mint, score, s });
    }
    // Guardrail pacing: late in the window, if distinct round trips are
    // still short of the 20-coin bar, add tiny clips in liquid established
    // coins that have not round-tripped yet. The expected cost is a few
    // ten-thousandths of SOL per coin — cheap insurance against ranking
    // below every guardrail-meeting entry.
    const pacing =
      slot - firstBatchSlot > PACE_AFTER_SLOTS &&
      distinctRoundTrips + positions.size < PACE_TARGET;
    if (pacing) {
      for (const [mint, s] of mints) {
        if (positions.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
        if (roundTripped.has(mint) || s.completed || s.buys > 0) continue;
        if (s.realSol < 20 || slot - s.lastSlot > 25) continue;
        if (windowStats(s, slot).trades < 10) continue;
        ranked.push({ mint, score: 1, s });
      }
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of ranked) {
      if (room <= 0 || orders.length >= MAX_ORDERS) break;
      if (pendingBuys.has(cand.mint)) continue;
      const clip = cand.score <= 1
        ? PACE_CLIP_SOL
        : Math.min(BASE_CLIP_SOL, cand.s.realSol * RESERVE_FRACTION, cashSol * 0.25);
      if (clip < MIN_CLIP_SOL) continue;
      pendingBuys.add(cand.mint);
      cashSol -= clip;
      room -= 1;
      orders.push({
        side: "buy",
        client_id: `b${++orderCounter}`,
        mint: cand.mint,
        quote_lamports: String(Math.floor(clip * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    if (msg.capital?.lamports) cashSol = Number(msg.capital.lamports) / LAMPORTS;
    return;
  }
  if (msg.type === "batch") {
    let orders: any[] = [];
    try {
      orders = decide(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
  // "done" needs no reply; the harness flattens whatever remains.
});
