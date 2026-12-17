// Floor-and-flow paper-trading bot for the pumpfun-replay/v2 protocol.
//
// Idea: a pump.fun bonding curve cannot trade below its launch price
// (real quote reserves are >= 0), so a coin still within ~25% of launch
// has bounded downside and multi-x upside. We only buy such coins when
// fresh flow confirms life: at least 6 distinct buyers in 30s, buys
// dominating volume, the creator has put in >= 0.5 SOL and has not sold,
// and the coin is under 150 seconds old. Winners get pyramided (up to 3
// add-on buys while flow stays strong); exits are take-profit +30%,
// stop-loss -30%, a 15% trailing stop once up 20%, and a 240s time stop
// for coins that go nowhere. A second, tiny-stake sleeve only trades
// when the round-trip pace would otherwise miss the 20-coin guardrail.
//
// Deterministic: no clock, no randomness, no environment reads. Time
// comes from event block_time values in the replay itself.

const LAMPORTS = 1_000_000_000;
const LAUNCH_PRICE = 30 / 1.073e15; // virtual quote / virtual tokens at creation
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, approximately
const TX_FEE = 105_000; // base + priority, lamports (hello may override below)

// Sleeve A (quality) entry filters.
const A_MAX_AGE = 150;
const A_MAX_MULT = 1.25;
const A_MIN_BUYERS = 6;
const A_WIN = 30;
const A_MIN_BUY_SHARE = 0.6;
const A_MIN_NET_INFLOW = 0.2;
const A_MIN_CREATOR_BUY = 0.5;
const A_STAKE = 0.15; // SOL, further capped by the 1%-of-reserve order cap
const A_TP = 0.3;
const A_SL = 0.3;
const A_TIME_STOP = 240;
const A_MAX_HOLD = 900;

// Sleeve B (guardrail pace) entry filters: looser, tiny stake.
const B_MAX_AGE = 300;
const B_MAX_MULT = 1.35;
const B_MIN_BUYERS = 5;
const B_STAKE = 0.012;
const B_TP = 0.25;
const B_SL = 0.2;
const B_TIME_STOP = 180;
const B_MAX_HOLD = 600;

const TRAIL_ARM = 0.2;
const TRAIL = 0.15;
const ADD_MIN_GAIN = 0.14; // only pyramid a position already up this much
const MIN_STAKE_LAMPORTS = 10_500_000; // above the 0.01 SOL round-trip floor
const MAX_POSITIONS = 5;

type Trade = { t: number; sol: number; user: string; price: number };
type MintState = {
  created: number;
  creator: string;
  creatorBuy: number;
  creatorSold: boolean;
  vq: number; // virtual quote reserves, SOL
  vt: number; // virtual token reserves, raw units
  rq: number; // real quote reserves, SOL
  complete: boolean;
  peakPrice: number;
  hist: Trade[];
  offQ: number; // own net curve quote flow, SOL
  offT: number; // own net tokens taken out
};
type PosMeta = {
  entryT: number;
  entryPrice: number;
  peak: number;
  adds: number;
  lastAdd: number;
  sleeve: string;
  tp: number;
  sl: number;
  timeStop: number;
  maxHold: number;
  bought: number; // SOL paid into this round trip
};

const mints = new Map<string, MintState>();
const meta = new Map<string, PosMeta>();
const pending = new Map<string, { side: string; mint: string; quote: number }>();
const countedMints = new Set<string>();
let cash = 10 * LAMPORTS;
let positions = new Map<string, { tokens: number; cost: number }>();
let nowT = 0;
let startT = 0;
let orderSeq = 0;
let txFee = TX_FEE;
let maxOrders = 16;

function priceOf(m: MintState): number {
  const vt = Math.max(1, m.vt - m.offT);
  return (m.vq + m.offQ) / vt;
}

function mintState(mint: string, t: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      created: t, creator: "", creatorBuy: 0, creatorSold: false,
      vq: 30, vt: 1.073e15, rq: 0, complete: false, peakPrice: 0,
      hist: [], offQ: 0, offT: 0,
    };
    mints.set(mint, m);
  }
  return m;
}

function windowStats(m: MintState, win: number) {
  let buyV = 0, sellV = 0, n = 0, firstPrice = 0;
  const buyers = new Set<string>();
  for (const h of m.hist) {
    if (h.t < nowT - win) continue;
    if (n === 0) firstPrice = h.price;
    n++;
    if (h.sol > 0) { buyV += h.sol; buyers.add(h.user); } else { sellV -= h.sol; }
  }
  return { buyV, sellV, n, buyers: buyers.size, firstPrice };
}

function sellRatio(m: MintState, tokens: number, costLamports: number): number {
  const vq = m.vq + m.offQ;
  const vt = Math.max(1, m.vt - m.offT);
  const q = (vq * tokens) / (vt + tokens);
  return (q * FEE_KEEP * LAMPORTS) / Math.max(1, costLamports);
}

function onBatch(batch: any): any[] {
  const orders: any[] = [];
  const touched: string[] = [];

  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== "filled") continue;
    const m = mintState(f.mint, nowT);
    const quoteSol = Number(f.quote_lamports) / LAMPORTS;
    const tokens = Number(f.token_amount);
    if (f.side === "buy") {
      m.offQ += quoteSol / 1.0125;
      m.offT += tokens;
      const pm = meta.get(f.mint);
      if (pm) pm.bought += quoteSol;
    } else {
      m.offQ -= quoteSol / FEE_KEEP;
      m.offT -= tokens;
    }
    void p;
  }

  cash = Number(batch.account.cash_lamports);
  const nextPositions = new Map<string, { tokens: number; cost: number }>();
  for (const pos of batch.account.positions ?? []) {
    const tokens = Number(pos.token_amount);
    if (tokens > 0) nextPositions.set(pos.mint, { tokens, cost: Number(pos.cost_lamports) });
  }
  for (const [mint] of positions) {
    if (!nextPositions.has(mint)) {
      const pm = meta.get(mint);
      if (pm && pm.bought >= 0.01) countedMints.add(mint);
      meta.delete(mint);
    }
  }
  positions = nextPositions;

  for (const mark of batch.marks ?? []) {
    const m = mintState(mark.mint, nowT);
    m.vq = Number(mark.virtual_quote_reserves) / LAMPORTS;
    m.vt = Number(mark.virtual_token_reserves);
    m.rq = Number(mark.real_quote_reserves) / LAMPORTS;
  }

  for (const e of batch.events ?? []) {
    const t = Number(e.block_time ?? nowT);
    if (t > nowT) nowT = t;
    if (startT === 0 && nowT > 0) startT = nowT;
    const m = mintState(e.mint, t);
    if (e.event === "CreateEvent") {
      m.created = t;
      m.creator = e.creator ?? e.user ?? "";
      m.vq = Number(e.virtual_quote_reserves) / LAMPORTS;
      m.vt = Number(e.virtual_token_reserves);
      m.rq = 0;
    } else if (e.event === "TradeEvent") {
      m.vq = Number(e.virtual_quote_reserves) / LAMPORTS;
      m.vt = Number(e.virtual_token_reserves);
      m.rq = Number(e.real_quote_reserves) / LAMPORTS;
      const sol = Number(e.sol_amount) / LAMPORTS;
      const p = priceOf(m);
      if (p > m.peakPrice) m.peakPrice = p;
      if (e.is_buy) {
        if (e.user === m.creator) m.creatorBuy += sol;
      } else if (e.user === m.creator) {
        m.creatorSold = true;
      }
      m.hist.push({ t, sol: e.is_buy ? sol : -sol, user: e.user, price: p });
      while (m.hist.length > 0 && m.hist[0].t < nowT - 180) m.hist.shift();
      touched.push(e.mint);
    } else if (e.event === "CompleteEvent") {
      m.complete = true;
    }
  }

  const pendingMints = new Set<string>();
  let pendingBuyQuote = 0;
  for (const p of pending.values()) {
    pendingMints.add(p.mint);
    if (p.side === "buy") pendingBuyQuote += p.quote;
  }
  let freeCash = cash - pendingBuyQuote - pending.size * txFee;

  const send = (order: any): boolean => {
    if (orders.length >= maxOrders) return false;
    orderSeq++;
    order.client_id = "o" + orderSeq;
    orders.push(order);
    pending.set(order.client_id, {
      side: order.side,
      mint: order.mint,
      quote: order.side === "buy" ? Number(order.quote_lamports) : 0,
    });
    pendingMints.add(order.mint);
    if (order.side === "buy") freeCash -= Number(order.quote_lamports) + txFee;
    else freeCash -= txFee;
    return true;
  };

  // Exits first: they free position slots for entries in later batches.
  for (const [mint, pos] of positions) {
    if (pendingMints.has(mint)) continue;
    const m = mints.get(mint);
    if (!m || m.complete) continue;
    let pm = meta.get(mint);
    if (!pm) {
      pm = {
        entryT: nowT, entryPrice: priceOf(m), peak: priceOf(m), adds: 0,
        lastAdd: nowT, sleeve: "A", tp: A_TP, sl: A_SL,
        timeStop: A_TIME_STOP, maxHold: A_MAX_HOLD, bought: pos.cost / LAMPORTS,
      };
      meta.set(mint, pm);
    }
    const p = priceOf(m);
    if (p > pm.peak) pm.peak = p;
    const ratio = sellRatio(m, pos.tokens, pos.cost);
    const hold = nowT - pm.entryT;
    let reason = "";
    if (ratio >= 1 + pm.tp) reason = "tp";
    else if (ratio <= 1 - pm.sl) reason = "sl";
    else if (pm.peak >= pm.entryPrice * (1 + TRAIL_ARM) && p <= pm.peak * (1 - TRAIL)) reason = "trail";
    else if (hold >= pm.timeStop && ratio < 1.02) reason = "time";
    else if (hold >= pm.maxHold) reason = "maxhold";
    if (reason && freeCash >= txFee) {
      // Take-profit style exits use a zero-slippage limit: the sell only
      // fills if the price holds for the latency window, otherwise it is
      // rejected for free and retried next batch. Stop-loss sells are
      // market orders so capital protection never waits.
      send({
        side: "sell", mint, token_amount: String(Math.floor(pos.tokens)),
        max_slippage_bps: reason === "sl" ? 10000 : 0,
      });
    }
  }

  // Pyramid winners while flow stays strong.
  for (const [mint, pos] of positions) {
    if (pendingMints.has(mint)) continue;
    const m = mints.get(mint);
    const pm = meta.get(mint);
    if (!m || !pm || m.complete || pm.sleeve !== "A") continue;
    if (pm.adds >= 3 || nowT - pm.lastAdd < 20) continue;
    if (sellRatio(m, pos.tokens, pos.cost) < 1 + ADD_MIN_GAIN) continue;
    const w = windowStats(m, 60);
    if (w.buyers < 6 || w.buyV - w.sellV < 0.5) continue;
    const cap = Math.floor((m.rq + m.offQ) * 0.01 * LAMPORTS);
    const stake = Math.min(cap, Math.floor(A_STAKE * LAMPORTS));
    if (stake < MIN_STAKE_LAMPORTS || freeCash < stake + txFee) continue;
    if (send({ side: "buy", mint, quote_lamports: String(stake), max_slippage_bps: 10000 })) {
      pm.adds++;
      pm.lastAdd = nowT;
    }
  }

  // Entries.
  const committed = new Set<string>([...positions.keys()]);
  for (const p of pending.values()) if (p.side === "buy") committed.add(p.mint);
  if (committed.size < MAX_POSITIONS) {
    type Cand = { prio: number; score: number; mint: string; stakeCap: number; sleeve: string };
    const cands: Cand[] = [];
    const seen = new Set<string>();
    // Sleeve B only when round-trip pace risks the 20-coin guardrail.
    const elapsedH = startT > 0 ? (nowT - startT) / 3600 : 0;
    const paceTarget = Math.min(22, 3 + elapsedH * 3.2);
    const bActive = countedMints.size + positions.size < paceTarget;
    const bOpen = [...meta.values()].filter((x) => x.sleeve === "B").length;

    for (const mint of touched) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      if (positions.has(mint) || pendingMints.has(mint)) continue;
      const m = mints.get(mint);
      if (!m || m.complete) continue;
      const age = nowT - m.created;
      const mult = priceOf(m) / LAUNCH_PRICE;
      const w = windowStats(m, A_WIN);
      const total = w.buyV + w.sellV;
      const buyShare = total > 0 ? w.buyV / total : 0;
      const mom = w.firstPrice > 0 ? priceOf(m) / w.firstPrice : 1;

      const aOk =
        age <= A_MAX_AGE && mult <= A_MAX_MULT && m.rq >= 1 &&
        w.n >= A_MIN_BUYERS && w.buyers >= A_MIN_BUYERS &&
        buyShare >= A_MIN_BUY_SHARE && w.buyV - w.sellV >= A_MIN_NET_INFLOW &&
        mom >= 0.8 && mom <= 2.0 && !m.creatorSold &&
        m.creatorBuy >= A_MIN_CREATOR_BUY &&
        (m.peakPrice === 0 || priceOf(m) >= m.peakPrice * 0.7);
      if (aOk) {
        const score = (w.buyV - w.sellV) * Math.sqrt(w.buyers) * Math.min(mom, 1.5);
        cands.push({ prio: 1, score, mint, stakeCap: A_STAKE, sleeve: "A" });
        continue;
      }
      if (bActive && bOpen < 1) {
        const bOk =
          age <= B_MAX_AGE && mult <= B_MAX_MULT && m.rq >= 1 &&
          w.buyers >= B_MIN_BUYERS && buyShare >= A_MIN_BUY_SHARE && !m.creatorSold;
        if (bOk) cands.push({ prio: 0, score: w.buyers, mint, stakeCap: B_STAKE, sleeve: "B" });
      }
    }

    cands.sort((x, y) => y.prio - x.prio || y.score - x.score || (x.mint < y.mint ? -1 : 1));
    let slots = MAX_POSITIONS - committed.size;
    for (const c of cands) {
      if (slots <= 0) break;
      const m = mints.get(c.mint);
      if (!m) continue;
      const cap = Math.floor((m.rq + m.offQ) * 0.01 * LAMPORTS);
      const stake = Math.min(cap, Math.floor(c.stakeCap * LAMPORTS));
      if (stake < MIN_STAKE_LAMPORTS) continue;
      if (freeCash < stake + txFee + LAMPORTS / 2) break;
      if (send({ side: "buy", mint: c.mint, quote_lamports: String(stake), max_slippage_bps: 10000 })) {
        slots--;
        meta.set(c.mint, {
          entryT: nowT, entryPrice: priceOf(m), peak: priceOf(m), adds: 0,
          lastAdd: nowT, sleeve: c.sleeve,
          tp: c.sleeve === "A" ? A_TP : B_TP,
          sl: c.sleeve === "A" ? A_SL : B_SL,
          timeStop: c.sleeve === "A" ? A_TIME_STOP : B_TIME_STOP,
          maxHold: c.sleeve === "A" ? A_MAX_HOLD : B_MAX_HOLD,
          bought: 0,
        });
      }
    }
  }

  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      cash = Number(msg.capital.lamports);
      maxOrders = Number(msg.caps.max_orders_per_batch);
      txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
  }
});
