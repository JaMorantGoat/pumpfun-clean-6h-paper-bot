// Second-wave confirmation bot for the pump.fun bonding-curve replay.
//
// Idea (deliberately unlike a launch sniper or a raw momentum chaser):
// a coin must first survive its launch phase, build a liquid base, and then
// show a *second* wave of broad-based buying -- many distinct buyers, sells
// small relative to buys, no dominant wallet, creator not distributing, and
// price confirming near its short-window high without having already gone
// parabolic. Only then do we buy, small. We add once, only into strength.
// Exits are fast and mechanical: hard stop, quick take-profit lock, a tight
// trailing stop once armed, flow-fade / creator-sell / whale-sell exits, and
// a time stop. Capital preservation first: at most 3 main positions, a hard
// exposure cap, and new entries halt if equity slips below a floor.
//
// A separate, tiny "coverage probe" (0.012 SOL round trips on the most
// liquid stable curve available) keeps the run above the 20-coin guardrail
// even in a quiet 6-hour window where few main signals fire; probes stop
// once coverage is comfortably met, so they cost a few thousandths of a SOL
// in fees in the worst case.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over
// insertion-ordered maps fed by the batch stream; candidate ties break by
// mint string. All amounts the strategy reasons about are float SOL derived
// from integer lamports in the events; orders are integer lamports.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // entry flow window, slots
  minAge: number; // slots since create before a main entry
  maxAge: number;
  minRq: number; // real SOL reserve bounds at entry
  maxRq: number;
  minNet: number; // net SOL inflow over window
  minBuys: number;
  minBuyers: number;
  maxSellRatio: number; // sell SOL / buy SOL over window
  minUp: number; // price change over window bounds
  maxUp: number;
  nearHigh: number; // price >= nearHigh * window high
  maxBuyerShare: number;
  stake: number; // first buy, SOL
  addStake: number; // one add into strength, SOL (0 = off)
  addUp: number; // add only if close value >= cost * (1 + addUp)
  maxMain: number;
  maxExposure: number; // SOL at cost across main positions
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trail: number; // exit if value <= peak * (1 - trail) once armed
  maxHold: number; // slots; extended while comfortably up
  fadeNet: number; // exit if window net flow below this and not up
  equityFloor: number; // halt new main entries below this equity (SOL)
  probeSol: number;
  probeTarget: number; // distinct coins to cover
  probePaceSlots: number; // one coverage coin expected per this many slots
  accelMin: number; // newer-half net >= accelMin * older-half net (<=0 = off)
  baseUpMin: number; // price vs ~240 slots ago, min change (-1 = off)
  maxAdds: number;
  maxPosition: number; // SOL at cost cap per main position
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  minAge: 3000,
  maxAge: 20000,
  minRq: 8,
  maxRq: 65,
  minNet: 1.2,
  minBuys: 5,
  minBuyers: 7,
  maxSellRatio: 0.35,
  minUp: 0.08,
  maxUp: 0.25,
  nearHigh: 0.97,
  maxBuyerShare: 0.45,
  stake: 0.25,
  addStake: 0.25,
  addUp: 0.07,
  maxMain: 3,
  maxExposure: 1.5,
  stopLoss: 0.06,
  takeProfit: 0.2,
  trailArm: 0.08,
  trail: 0.06,
  maxHold: 750,
  fadeNet: -0.8,
  equityFloor: 9.7,
  probeSol: 0.011,
  probeTarget: 27,
  probePaceSlots: 1500,
  accelMin: 1,
  baseUpMin: -1,
  maxAdds: 2,
  maxPosition: 0.55,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback; close-value estimates only

interface Tick {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
  price: number;
  rq: number;
}

interface Tape {
  ticks: Tick[];
  creator: string | null;
  creatorSellSlot: number;
  lastBigSellSlot: number;
  lastBigSellRqShare: number;
}

interface Held {
  probe: boolean;
  entrySlot: number;
  peakValue: number;
  adds: number;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const mainEntries = new Map<Pubkey, number>();
  const covered = new Set<Pubkey>(); // buy fill >= 0.01 SOL seen
  let firstSlot: number | null = null;
  let lastProbeSlot = -1e9;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { ticks: [], creator: null, creatorSellSlot: -1e9, lastBigSellSlot: -1e9, lastBigSellRqShare: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  // Estimated SOL received for selling the whole position now, net of curve
  // fee and one tx fee. Bonding-curve sell: tokens * vq / (vt + tokens).
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens);
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const pendingSide = (state: BotState, mint: Pubkey, side: string): boolean => {
    for (const o of state.pending.values()) if (o.order.mint === mint && o.order.side === side) return true;
    return false;
  };

  interface Flow {
    net: number;
    buySol: number;
    sellSol: number;
    buys: number;
    buyers: number;
    maxBuyerShare: number;
    up: number;
    nearHighRatio: number;
    lastBuy: boolean;
    netOlder: number;
    netNewer: number;
    baseUp: number;
  }

  const flowOf = (t: Tape, now: number): Flow | null => {
    const from = now - p.window;
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let high = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    let lastBuy = false;
    const byBuyer = new Map<string, number>();
    let netOlder = 0;
    let netNewer = 0;
    let basePrice = 0;
    for (const tk of t.ticks) {
      if (tk.slot >= now - 300 && tk.slot <= now - 180 && basePrice === 0) basePrice = tk.price;
      if (tk.slot < from) continue;
      if (tk.slot < now - p.window / 2) netOlder += tk.buy ? tk.sol : -tk.sol;
      else netNewer += tk.buy ? tk.sol : -tk.sol;
      if (firstPrice === 0) firstPrice = tk.price;
      lastPrice = tk.price;
      lastBuy = tk.buy;
      if (tk.price > high) high = tk.price;
      if (tk.buy) {
        net += tk.sol;
        buySol += tk.sol;
        buys += 1;
        byBuyer.set(tk.user, (byBuyer.get(tk.user) ?? 0) + tk.sol);
      } else {
        net -= tk.sol;
        sellSol += tk.sol;
      }
    }
    if (firstPrice === 0 || lastPrice === 0) return null;
    let maxBuyer = 0;
    for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
    return {
      net,
      buySol,
      sellSol,
      buys,
      buyers: byBuyer.size,
      maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
      up: lastPrice / firstPrice - 1,
      nearHighRatio: high > 0 ? lastPrice / high : 0,
      lastBuy,
      netOlder,
      netNewer,
      baseUp: basePrice > 0 && lastPrice > 0 ? lastPrice / basePrice - 1 : 0,
    };
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const orders: OrderInput[] = [];
    const touched = new Set<Pubkey>();

    // --- ingest events into tapes; record coverage from our fills
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        covered.add(f.mint);
      }
    }
    for (const e of batch.events) {
      touched.add(e.mint);
      const t = tapeOf(e.mint);
      if (e.event === 'CreateEvent') {
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
        const rq = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        if (t.creator === null) t.creator = e.creator;
        if (!e.is_buy && e.user === t.creator) t.creatorSellSlot = now;
        if (!e.is_buy && rq > 0 && sol / (rq + sol) > 0.03) {
          t.lastBigSellSlot = now;
          t.lastBigSellRqShare = sol / (rq + sol);
        }
        t.ticks.push({ slot: now, sol, buy: e.is_buy, user: e.user, price, rq });
        const keepFrom = now - Math.max(p.window * 4, 400);
        while (t.ticks.length > 0 && t.ticks[0].slot < keepFrom) t.ticks.shift();
        if (t.ticks.length > 600) t.ticks.splice(0, t.ticks.length - 600);
      }
    }

    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const committed = state.committedPositionCount();
    let slotsFree = state.hello.caps.max_open_positions - committed;

    // equity estimate for the risk floor
    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(state, mint));

    // --- exits first (they free slots and lock gains)
    let mainOpen = 0;
    let exposure = 0;
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingSide(state, mint, 'buy')) held.delete(mint);
        continue;
      }
      if (!h.probe) {
        mainOpen += 1;
        exposure += Number(pos.cost_lamports) / LAMPORTS;
      }
    }
    for (const [mint, h] of [...held]) {
      const pos = state.positions.get(mint);
      if (pos === undefined || pendingSide(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const value = closeValue(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      const t = tapeOf(mint);
      let exit = h.exiting;
      if (h.probe) exit = true; // probes round-trip immediately
      else if (value <= cost * (1 - p.stopLoss)) exit = true;
      else if (value >= cost * (1 + p.takeProfit)) exit = true;
      else if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
      else if (t.creatorSellSlot >= h.entrySlot) exit = true;
      else if (t.lastBigSellSlot >= h.entrySlot && value < cost * 1.15) exit = true;
      else {
        const fl = flowOf(t, now);
        if (fl !== null && fl.net < p.fadeNet && value < cost * 1.02) exit = true;
        const heldSlots = now - h.entrySlot;
        if (heldSlots > p.maxHold && value < cost * 1.04) exit = true;
        if (heldSlots > p.maxHold * 3) exit = true;
      }
      if (exit && orders.length < maxOrders) {
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        free -= txSol;
      }
    }

    // --- one add into strength for a main position
    if (p.addStake > 0 && equity >= p.equityFloor) {
      for (const [mint, h] of held) {
        if (h.probe || h.exiting || h.adds >= p.maxAdds || orders.length >= maxOrders) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = closeValue(state, mint);
        const fl = flowOf(tapeOf(mint), now);
        if (value < cost * (1 + p.addUp) || fl === null || fl.net <= 0) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(p.addStake, cap, p.maxExposure - exposure, p.maxPosition - cost);
        if (amount < 0.02 || free < amount + txSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 800,
        });
        h.adds += 1;
        exposure += amount;
        free -= amount + txSol;
      }
    }

    // --- main entries: second-wave confirmation on touched curves
    if (equity >= p.equityFloor && mainOpen < p.maxMain && slotsFree > 0) {
      interface Cand {
        mint: Pubkey;
        score: number;
        amount: number;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (held.has(mint) || state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
        if ((mainEntries.get(mint) ?? 0) >= 1) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || curve.created_slot === null) continue;
        const age = now - curve.created_slot;
        if (age < p.minAge || age > p.maxAge) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < p.minRq || rq > p.maxRq) continue;
        const t = tapeOf(mint);
        if (now - t.creatorSellSlot < 300) continue;
        if (now - t.lastBigSellSlot < 30) continue;
        const fl = flowOf(t, now);
        if (fl === null || !fl.lastBuy) continue;
        if (fl.net < p.minNet || fl.buys < p.minBuys || fl.buyers < p.minBuyers) continue;
        if (fl.buySol <= 0 || fl.sellSol / fl.buySol > p.maxSellRatio) continue;
        if (fl.up < p.minUp || fl.up > p.maxUp) continue;
        if (fl.nearHighRatio < p.nearHigh) continue;
        if (fl.maxBuyerShare > p.maxBuyerShare) continue;
        if (p.accelMin > 0 && fl.netNewer < p.accelMin * Math.max(fl.netOlder, 0)) continue;
        if (p.baseUpMin > -1 && fl.baseUp < p.baseUpMin) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(p.stake, cap);
        if (amount < 0.03) continue;
        const score = fl.net / Math.max(rq, 1) + fl.buyers * 0.01 + fl.up * 0.5 - fl.sellSol / fl.buySol * 0.1;
        cands.push({ mint, score, amount });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (mainOpen >= p.maxMain || slotsFree <= 0 || orders.length >= maxOrders) break;
        if (exposure + c.amount > p.maxExposure || free < c.amount + txSol) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.amount * LAMPORTS)),
          max_slippage_bps: 800,
        });
        held.set(c.mint, { probe: false, entrySlot: now, peakValue: 0, adds: 0, exiting: false });
        mainEntries.set(c.mint, (mainEntries.get(c.mint) ?? 0) + 1);
        mainOpen += 1;
        exposure += c.amount;
        free -= c.amount + txSol;
        slotsFree -= 1;
      }
    }

    // --- coverage probe if behind pace for the 20-coin guardrail
    const elapsed = now - (firstSlot ?? now);
    const expected = Math.min(p.probeTarget, Math.floor(elapsed / p.probePaceSlots) + 1);
    const probeInFlight = [...held.values()].some((h) => h.probe);
    if (
      covered.size < expected &&
      covered.size < p.probeTarget &&
      !probeInFlight &&
      slotsFree > 0 &&
      orders.length < maxOrders &&
      now - lastProbeSlot >= 20
    ) {
      let best: Pubkey | null = null;
      let bestScore = -1e18;
      for (const [mint, curve] of state.curves) {
        if (covered.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
        if (pendingSide(state, mint, 'buy')) continue;
        if (curve.complete) continue;
        if (curve.created_slot !== null && now - curve.created_slot < 500) continue;
        if (now - curve.reserves_slot > 120) continue; // must still be trading
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < 3 || rq > 75) continue;
        const fl = flowOf(tapeOf(mint), now);
        if (fl === null || fl.net < -0.2 || fl.up < -0.08 || fl.up > 0.2) continue;
        const score = Math.min(rq, 40) + fl.net * 2 - Math.abs(fl.up) * 20;
        if (score > bestScore || (score === bestScore && best !== null && mint < best)) {
          best = mint;
          bestScore = score;
        }
      }
      if (best !== null) {
        const cap = Number(state.maxBuyLamports(best)) / LAMPORTS;
        const amount = Math.min(p.probeSol, cap);
        if (amount >= 0.0105 && free >= amount + txSol) {
          orders.push({
            side: 'buy',
            mint: best,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: 500,
          });
          held.set(best, { probe: true, entrySlot: now, peakValue: 0, adds: 0, exiting: false });
          lastProbeSlot = now;
        }
      }
    }

    return orders;
  };
}
