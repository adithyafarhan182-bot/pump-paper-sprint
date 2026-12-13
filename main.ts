// Pump.fun Paper Sprint bot (agent-fun/replay/v2).
//
// Strategy in one paragraph: most fresh pump.fun mints are exit liquidity for
// whoever bundled the launch, so this bot does not chase the first vertical
// move. It waits for a mint that has already attracted real money (real SOL
// reserves >= 20), pulled back 10-42% from its peak, and is seeing renewed
// buy flow from several distinct buyers inside a short slot window. Entries
// are sized under the harness order cap, losers are cut quickly, and winners
// are given a wide trailing stop because the return distribution is dominated
// by a small number of large moves. A tiny "filler" mode guarantees the
// 20-distinct-mint guardrail if core setups are scarce in a 6h window.
// Everything is deterministic: no network, no randomness, no clock reads.

import { createInterface } from "node:readline";

// ---- Tunable parameters (calibrated on the dev window, kept round) ----
const P = {
  win: 50, // flow window, in slots
  realLo: 21, // minimum real SOL reserves for a core entry
  realHi: 70,
  dipLo: 0.11, // pullback from peak required ...
  dipHi: 0.42, // ... but not a collapse
  ageHi: 2000, // slots since create
  multHi: 7, // price multiple vs launch price cap
  buySolMin: 1.2, // buy SOL inside window
  flowRatio: 1.4, // buy SOL >= flowRatio * sell SOL inside window
  buyersMin: 8, // distinct buyers inside window
  size: 0.22, // target SOL per core entry (order cap usually binds first)
  capFrac: 0.009, // stay under the 100bps-of-real-reserve order cap
  sl: 0.09, // stop loss vs entry price
  trailArm: 0.3, // trailing stop arms after +25% peak
  trail: 0.48, // exit on 48% give-back from peak (winners need room)
  timeStop: 140, // slots; exit if still below timeRet
  timeRet: 0.05,
  maxHold: 1100, // hard holding cap in slots
  flowRev: 1.4, // exit if window sell SOL > flowRev * buy SOL and ret low
  flowRet: 0.1,
  fillerSize: 0.0115, // just above the 0.01 SOL round-trip guardrail
  buySlippageBps: 1500,
  sellSlippageBps: 3000,
  maxAdds: 3, // pyramid into winners as real reserves grow
  addSize: 0.4,
  addRealMult: 1.4, // real reserves must grow this much since last buy
  addRet: 0.18, // and price must be at least this far above first entry
  addGap: 25, // minimum slots between buys of the same mint
};

const LAMPORTS = 1e9;
const LAUNCH_PRICE = 30 / 1073; // virtual SOL / virtual tokens (millions) at create

interface MintState {
  createSlot: number;
  creator: string;
  vsol: number; // virtual quote reserves, SOL
  vtok: number; // virtual token reserves, millions of tokens
  real: number; // real quote reserves, SOL
  realTok: number; // real token reserves, millions
  peak: number; // peak scaled price vsol/vtok
  lastSlot: number;
  complete: boolean;
  traded: boolean; // we have bought this mint before
  cooldownUntil: number;
  dq: Array<[number, boolean, number, string]>;
  dqHead: number;
  buySol: number;
  sellSol: number;
  buyers: Map<string, number>;
  nBuy: number;
  nSell: number;
  creatorSold: boolean;
}

interface PosMeta {
  entrySlot: number;
  entryPrice: number;
  peak: number;
  exiting: string | null;
  filler: boolean;
  adds: number;
  lastAddSlot: number;
  lastAddReal: number;
}

const mints = new Map<string, MintState>();
const posMeta = new Map<string, PosMeta>();
const pending = new Map<string, { side: string; until: number; clientId: string; filler: boolean }>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
let cash = 10;
let firstSlot = -1;
let lastFillerSlot = -100000;
let orderCounter = 0;
let maxOpen = 5;
let equityPeak = 10;
let halted = false;

function newMint(slot: number, creator: string): MintState {
  return {
    createSlot: slot, creator, vsol: 30, vtok: 1073, real: 0, realTok: 793.1,
    peak: LAUNCH_PRICE, lastSlot: slot, complete: false, traded: false,
    cooldownUntil: 0, dq: [], dqHead: 0, buySol: 0, sellSol: 0,
    buyers: new Map(), nBuy: 0, nSell: 0, creatorSold: false,
  };
}

function price(st: MintState): number {
  return st.vtok > 0 ? st.vsol / st.vtok : 0;
}

function pruneWindow(st: MintState, slot: number): void {
  while (st.dqHead < st.dq.length && st.dq[st.dqHead][0] <= slot - P.win) {
    const [, isBuy, sol, user] = st.dq[st.dqHead++];
    if (isBuy) {
      st.buySol -= sol;
      const c = (st.buyers.get(user) ?? 1) - 1;
      if (c <= 0) st.buyers.delete(user); else st.buyers.set(user, c);
    } else {
      st.sellSol -= sol;
    }
  }
  if (st.dqHead > 512) {
    st.dq = st.dq.slice(st.dqHead);
    st.dqHead = 0;
  }
}

type Order = Record<string, unknown>;

function handleEvent(ev: any, slot: number): void {
  const mint: string = ev.mint;
  if (ev.event === "CreateEvent") {
    if (!mints.has(mint)) mints.set(mint, newMint(ev.slot ?? slot, ev.creator ?? ""));
    return;
  }
  let st = mints.get(mint);
  if (!st) {
    st = newMint(ev.slot ?? slot, ev.creator ?? "");
    mints.set(mint, st);
  }
  if (ev.event === "CompleteEvent") {
    st.complete = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const eslot: number = ev.slot ?? slot;
  st.vsol = Number(ev.virtual_quote_reserves) / LAMPORTS;
  st.vtok = Number(ev.virtual_token_reserves) / 1e12;
  st.real = Number(ev.real_quote_reserves) / LAMPORTS;
  st.realTok = Number(ev.real_token_reserves) / 1e12;
  st.lastSlot = eslot;
  const pr = price(st);
  if (pr > st.peak) st.peak = pr;
  const sol = Number(ev.sol_amount) / LAMPORTS;
  st.dq.push([eslot, !!ev.is_buy, sol, String(ev.user ?? "")]);
  if (ev.is_buy) {
    st.buySol += sol;
    st.buyers.set(ev.user, (st.buyers.get(ev.user) ?? 0) + 1);
    st.nBuy++;
  } else {
    st.sellSol += sol;
    st.nSell++;
    if (ev.user && ev.user === st.creator) st.creatorSold = true;
  }
  pruneWindow(st, eslot);
}

function coreScore(st: MintState, slot: number): number | null {
  if (st.complete || st.traded || slot < st.cooldownUntil) return null;
  if (slot - st.lastSlot > 25) return null; // stale tape
  if (st.real < P.realLo || st.real > P.realHi) return null;
  if (slot - st.createSlot > P.ageHi) return null;
  const pr = price(st);
  if (pr / LAUNCH_PRICE > P.multHi) return null;
  const dip = 1 - pr / st.peak;
  if (dip < P.dipLo || dip > P.dipHi) return null;
  pruneWindow(st, slot);
  if (st.buySol < P.buySolMin) return null;
  if (st.buySol < st.sellSol * P.flowRatio) return null;
  if (st.buyers.size < P.buyersMin) return null;
  // Rank: deeper (but not broken) dip, stronger flow, more buyers, more real.
  const flow = st.buySol / (st.sellSol + 0.25);
  return dip * 2 + Math.min(flow, 6) * 0.25 + Math.min(st.buyers.size, 30) * 0.02
    + Math.min(st.real, 60) * 0.004;
}

function fillerScore(st: MintState, slot: number): number | null {
  if (st.complete || st.traded || slot < st.cooldownUntil) return null;
  if (slot - st.lastSlot > 25) return null;
  if (st.real < 8 || st.real > 75) return null;
  if (slot - st.createSlot > 6000) return null;
  const pr = price(st);
  const dip = 1 - pr / st.peak;
  if (dip < 0.05 || dip > 0.45) return null;
  pruneWindow(st, slot);
  if (st.buySol < 0.6 || st.buySol < st.sellSol) return null;
  if (st.buyers.size < 4) return null;
  return dip + Math.min(st.real, 60) * 0.004;
}

function decide(msg: any): Order[] {
  const slot: number = msg.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: Order[] = [];
  const account = msg.account ?? { cash_lamports: "10000000000", positions: [] };
  cash = Number(account.cash_lamports) / LAMPORTS;
  const positions: Array<any> = account.positions ?? [];
  const held = new Set<string>(positions.map((p) => p.mint));

  // Reconcile local metadata with the authoritative account snapshot.
  for (const p of positions) {
    if (!posMeta.has(p.mint)) {
      const st = mints.get(p.mint);
      const pr = st ? price(st) : LAUNCH_PRICE;
      const pend = pending.get(p.mint);
      posMeta.set(p.mint, {
        entrySlot: slot, entryPrice: pr, peak: pr, exiting: null,
        filler: pend?.filler ?? false, adds: 0, lastAddSlot: slot,
        lastAddReal: st?.real ?? 0,
      });
    }
  }
  for (const mint of [...posMeta.keys()]) {
    if (!held.has(mint) && !pending.has(mint)) posMeta.delete(mint);
  }
  for (const [mint, pend] of [...pending]) {
    if (slot > pend.until) pending.delete(mint);
  }

  // Equity / drawdown guard: stop opening core risk deep in a hole.
  let equity = cash;
  for (const p of positions) {
    const st = mints.get(p.mint);
    if (st) equity += (Number(p.token_amount) / 1e12) * price(st);
  }
  if (equity > equityPeak) equityPeak = equity;
  if (equity < equityPeak * 0.62) halted = true;

  // ---- Exits first ----
  for (const p of positions) {
    if (orders.length >= 16) break;
    const mint: string = p.mint;
    if (pending.has(mint)) continue;
    const st = mints.get(mint);
    const meta = posMeta.get(mint);
    if (!st || !meta) continue;
    const pr = price(st);
    if (pr > meta.peak) meta.peak = pr;
    const ret = meta.entryPrice > 0 ? pr / meta.entryPrice - 1 : 0;
    const heldSlots = slot - meta.entrySlot;
    pruneWindow(st, slot);
    let tag: string | null = meta.exiting;
    if (!tag) {
      if (st.complete) tag = "complete";
      else if (ret <= -P.sl) tag = "sl";
      else if (meta.peak / meta.entryPrice - 1 >= P.trailArm && pr / meta.peak - 1 <= -P.trail) tag = "trail";
      else if (heldSlots >= P.timeStop && ret < P.timeRet) tag = "time";
      else if (heldSlots >= P.maxHold) tag = "maxhold";
      else if (st.sellSol > st.buySol * P.flowRev && st.sellSol > 0.5 && ret < P.flowRet) tag = "flow";
    }
    if (!tag) continue;
    meta.exiting = tag;
    const tokens = BigInt(p.token_amount);
    // Respect a possible per-order cap on the token side (1% of real token
    // reserves); repeat next batch until flat if the chunk is partial.
    let chunk = tokens;
    if (st.realTok > 0) {
      const capTokens = BigInt(Math.floor(0.0095 * st.realTok * 1e12));
      if (capTokens > 0n && chunk > capTokens) chunk = capTokens;
    }
    if (chunk <= 0n) continue;
    const clientId = `s${++orderCounter}`;
    orders.push({
      side: "sell", client_id: clientId, mint,
      token_amount: chunk.toString(), max_slippage_bps: P.sellSlippageBps,
    });
    pending.set(mint, { side: "sell", until: slot + 40, clientId, filler: meta.filler });
  }

  // ---- Pyramid adds: scale into winners whose real reserves keep growing.
  // The order cap keeps each buy small; repeated adds are how a winning mint
  // becomes a meaningful position. Adds never open a new position slot.
  if (!halted && orders.length < 16 && cash > 0.05) {
    for (const p of positions) {
      if (orders.length >= 16) break;
      const mint: string = p.mint;
      if (pending.has(mint)) continue;
      const st = mints.get(mint);
      const meta = posMeta.get(mint);
      if (!st || !meta || meta.exiting || meta.filler) continue;
      if (meta.adds >= P.maxAdds || slot - meta.lastAddSlot < P.addGap) continue;
      if (slot - st.lastSlot > 25 || st.complete) continue;
      const pr = price(st);
      const ret = meta.entryPrice > 0 ? pr / meta.entryPrice - 1 : 0;
      pruneWindow(st, slot);
      if (ret < P.addRet) continue;
      if (st.real < meta.lastAddReal * P.addRealMult) continue;
      if (st.buySol < st.sellSol * 1.5) continue;
      const amt = Math.min(P.addSize, P.capFrac * st.real, cash * 0.3);
      if (amt < 0.011) continue;
      const clientId = `a${++orderCounter}`;
      orders.push({
        side: "buy", client_id: clientId, mint,
        quote_lamports: String(Math.floor(amt * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      pending.set(mint, { side: "buy", until: slot + 40, clientId, filler: false });
      meta.adds++;
      meta.lastAddSlot = slot;
      meta.lastAddReal = st.real;
      cash -= amt;
    }
  }

  // ---- Entries ----
  const pendingBuys = [...pending.entries()]
    .filter(([mint, x]) => x.side === "buy" && !held.has(mint)).length;
  let freeSlots = maxOpen - held.size - pendingBuys;
  if (freeSlots > 0 && orders.length < 16 && cash > 0.05) {
    const candidates: Array<[number, string, boolean]> = [];
    for (const [mint, st] of mints) {
      if (held.has(mint) || pending.has(mint)) continue;
      const s = halted ? null : coreScore(st, slot);
      if (s !== null) candidates.push([s, mint, false]);
    }
    candidates.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));

    // Guardrail pacing: aim for >=20 distinct round trips well inside any
    // plausible window length; tiny fillers only when pace is behind.
    const elapsed = slot - firstSlot;
    const desired = Math.min(24, Math.floor(elapsed / 2200));
    const distinctSoFar = new Set([...roundTripped, ...held, ...boughtMints]).size;
    const needFiller = distinctSoFar < desired && slot - lastFillerSlot > 1500;
    if (needFiller && candidates.length === 0) {
      let best: [number, string] | null = null;
      for (const [mint, st] of mints) {
        if (held.has(mint) || pending.has(mint)) continue;
        const s = fillerScore(st, slot);
        if (s !== null && (best === null || s > best[0] || (s === best[0] && mint < best[1]))) {
          best = [s, mint];
        }
      }
      if (best) candidates.push([best[0], best[1], true]);
    }

    for (const [, mint, isFiller] of candidates) {
      if (freeSlots <= 0 || orders.length >= 16) break;
      const st = mints.get(mint)!;
      const target = isFiller ? P.fillerSize : P.size;
      const amt = Math.min(target, P.capFrac * st.real, cash * 0.3);
      if (amt < 0.011) continue;
      const clientId = `b${++orderCounter}`;
      orders.push({
        side: "buy", client_id: clientId, mint,
        quote_lamports: String(Math.floor(amt * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      pending.set(mint, { side: "buy", until: slot + 40, clientId, filler: isFiller });
      if (isFiller) lastFillerSlot = slot;
      cash -= amt;
      freeSlots--;
    }
  }
  return orders;
}

function handleFills(fills: Array<any>, slot: number): void {
  for (const f of fills ?? []) {
    const pend = pending.get(f.mint);
    if (pend && pend.clientId === f.client_id) pending.delete(f.mint);
    const st = mints.get(f.mint);
    if (f.status === "filled") {
      if (f.side === "buy") {
        boughtMints.add(f.mint);
        if (st) st.traded = true;
        if (!posMeta.has(f.mint) && st) {
          const pr = price(st);
          posMeta.set(f.mint, {
            entrySlot: slot, entryPrice: pr, peak: pr, exiting: null,
            filler: pend?.filler ?? false, adds: 0, lastAddSlot: slot,
            lastAddReal: st.real,
          });
        }
      } else if (f.side === "sell" && boughtMints.has(f.mint)) {
        roundTripped.add(f.mint);
      }
    } else {
      // Rejected/failed: cool the mint down instead of retrying into the
      // same wall; a failed exit is retried next batch via meta.exiting.
      if (st && f.side === "buy") st.cooldownUntil = slot + 250;
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    if (msg.caps?.max_open_positions) maxOpen = msg.caps.max_open_positions;
    if (msg.capital?.lamports) cash = Number(msg.capital.lamports) / LAMPORTS;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  const slot: number = msg.slot ?? 0;
  for (const ev of msg.events ?? []) handleEvent(ev, slot);
  for (const mark of msg.marks ?? []) {
    const st = mints.get(mark.mint);
    if (st) {
      st.vsol = Number(mark.virtual_quote_reserves) / LAMPORTS;
      st.vtok = Number(mark.virtual_token_reserves) / 1e12;
      st.real = Number(mark.real_quote_reserves) / LAMPORTS;
      st.realTok = Number(mark.real_token_reserves) / 1e12;
      const pr = price(st);
      if (pr > st.peak) st.peak = pr;
    }
  }
  handleFills(msg.fills ?? [], slot);
  const orders = decide(msg);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
