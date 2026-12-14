// Pump.fun Paper Sprint (6h) — defensive two-sleeve paper bot, agent-fun/replay/v2.
// Written fresh for this bounty. Paper only; no network, no clock, no randomness:
// every decision is a pure function of the batch stream, so two runs match byte for byte.
//
// Theme points (hard gate): net PnL after fees on an unseen 6h replay; >=20 coins with
// >=0.01 SOL round trips; max drawdown <=50%; deterministic reruns; beat hold-cash (>0).
// Lesson carried in: an earlier breadth-breakout bot graded +0.297 SOL on dev yet lost on
// 14/14 stress copies, so this bot caps risk first and chases upside second:
//   sleeve A "strict early momentum": age 2-20 slots, >=12 distinct buyers, creator has
//     not sold, sell volume <=10% of buy volume, runup <=2.0x, stake <=0.025 SOL,
//     take-profit +18%, stop -10%, out within 10 slots or on creator sell. Looser
//     versions (4-8 buyers, bigger stakes, longer holds, completion-ride sleeve B)
//     all graded materially worse on dev (-0.13..-0.41 SOL) and were cut: latency-2
//     fills erase most of the apparent momentum edge, so size stays lottery-small.
//   sleeve B "completion ride" code is retained but disabled by parameter
//     (rideReserveMin above any real reserve) after grading -0.35 SOL on dev.
//   guardrail probes: 0.0125 SOL round trips on liquid flat curves, paced to reach
//     26 distinct coins well before the window ends (bar is 20).
// Portfolio caps: <=4 main positions (1 slot reserved for probes), <=0.20 SOL at cost
// including in-flight stakes, stop opening main positions after -0.12 SOL marked loss.
// The paper bankroll is what
// these caps protect: a single bundled-launch dump can cost at most ~0.006-0.02 SOL.

const P = {
  earlyStake: 25_000_000n, // 0.025 SOL, strict-signal only, lottery sizing
  earlyMinBuy: 15_000_000n,
  earlyAgeMin: 2,
  earlyAgeMax: 20,
  earlyMinBuyers: 12,
  earlyMaxSellRatio: 0.1,
  earlyRunupMin: 1.0,
  earlyRunupMax: 2.0,
  earlyTp: 0.18,
  earlySl: -0.1,
  earlyMaxHold: 10,
  rideStake: 180_000_000n, // 0.18 SOL
  rideReserveMin: 450_000_000_000n, // variant: ride off, strict early only
  rideReserveMax: 78_000_000_000n,
  rideTp: 0.35,
  rideSl: -0.12,
  rideMaxHold: 900,
  probeStake: 12_500_000n, // 0.0125 SOL, above the 0.01 round-trip bar
  probeTargetCoins: 26,
  maxMain: 4,
  maxExposure: 200_000_000n,
  lossStop: -120_000_000n,
  buySlipBps: 800,
  sellSlipBps: 10000,
};

type Curve = {
  mint: string; createdSlot: number | null; creator: string | null;
  vTok: bigint; vQuote: bigint; rQuote: bigint; complete: boolean;
  createPrice: number; price: number; peakPrice: number; peakReserve: bigint;
  buyers: Set<string>; buyVol: bigint; sellVol: bigint; devSold: boolean;
  lastTradeSlot: number; lastWasBuy: boolean; trades: number;
  flow: { slot: number; net: bigint }[]; // recent net flow entries
};
type Pos = { mint: string; sleeve: string; entrySlot: number; peakValue: number };

const curves = new Map<string, Curve>();
const positions = new Map<string, Pos>(); // our intent; account is source of truth for tokens
const pending = new Map<string, { mint: string; side: string; sleeve: string; amount: bigint }>();
const roundTripCoins = new Set<string>();
const boughtCoins = new Set<string>();
const tradedMain = new Set<string>(); // one main entry per coin, ever: no churn re-entry
let cash = 10_000_000_000n;
let holdings = new Map<string, { tokens: bigint; cost: bigint }>();
let firstSlot: number | null = null;
let orderSeq = 0;
let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105_000n;

function priceOf(vQuote: bigint, vTok: bigint): number {
  if (vTok <= 0n) return 0;
  return Number(vQuote) / Number(vTok);
}
function liqValue(c: Curve, tokens: bigint): number {
  // Constant-product liquidation estimate against virtual reserves, less ~1.3% curve fees.
  if (tokens <= 0n || c.vTok <= 0n) return 0;
  const gross = Number(c.vQuote) * (Number(tokens) / (Number(c.vTok) + Number(tokens)));
  return gross * 0.987;
}
function recentNet(c: Curve, slot: number, window: number): bigint {
  let net = 0n;
  for (const f of c.flow) if (slot - f.slot <= window) net += f.net;
  return net;
}
function maxBuy(c: Curve): bigint {
  if (c.complete) return 0n;
  return (c.rQuote * BigInt(caps.max_order_bps_of_real_reserve)) / 10000n;
}

function onBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  cash = BigInt(batch.account.cash_lamports);
  holdings = new Map();
  for (const p of batch.account.positions ?? []) {
    const t = BigInt(p.token_amount);
    if (t > 0n) holdings.set(p.mint, { tokens: t, cost: BigInt(p.cost_lamports) });
  }
  // fills: learn round trips, clear pending (after holdings rebuild, so cleanup is fresh)
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtCoins.add(f.mint);
    if (f.status === 'filled' && f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
    if (f.status !== 'filled' && p && p.side === 'buy' && !holdings.has(f.mint)) positions.delete(f.mint);
  }
  for (const m of batch.marks ?? []) {
    const c = curves.get(m.mint);
    if (!c) continue;
    c.vTok = BigInt(m.virtual_token_reserves); c.vQuote = BigInt(m.virtual_quote_reserves);
    c.rQuote = BigInt(m.real_quote_reserves);
    c.price = priceOf(c.vQuote, c.vTok);
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    if (c.rQuote > c.peakReserve) c.peakReserve = c.rQuote;
  }
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      const c: Curve = {
        mint: e.mint, createdSlot: e.slot, creator: e.creator ?? e.user ?? null,
        vTok: BigInt(e.virtual_token_reserves), vQuote: BigInt(e.virtual_quote_reserves),
        rQuote: 0n, complete: false, createPrice: 0, price: 0, peakPrice: 0, peakReserve: 0n,
        buyers: new Set(), buyVol: 0n, sellVol: 0n, devSold: false,
        lastTradeSlot: e.slot, lastWasBuy: false, trades: 0, flow: [],
      };
      c.price = priceOf(c.vQuote, c.vTok); c.createPrice = c.price; c.peakPrice = c.price;
      curves.set(e.mint, c);
    } else if (e.event === 'TradeEvent') {
      let c = curves.get(e.mint);
      if (!c) {
        c = {
          mint: e.mint, createdSlot: null, creator: e.creator ?? null,
          vTok: 0n, vQuote: 0n, rQuote: 0n, complete: false, createPrice: 0, price: 0,
          peakPrice: 0, peakReserve: 0n, buyers: new Set(), buyVol: 0n, sellVol: 0n,
          devSold: false, lastTradeSlot: e.slot, lastWasBuy: false, trades: 0, flow: [],
        };
        curves.set(e.mint, c);
      }
      c.vTok = BigInt(e.virtual_token_reserves); c.vQuote = BigInt(e.virtual_quote_reserves);
      c.rQuote = BigInt(e.real_quote_reserves ?? e.real_sol_reserves ?? '0');
      c.price = priceOf(c.vQuote, c.vTok);
      if (c.createPrice === 0) c.createPrice = c.price;
      if (c.price > c.peakPrice) c.peakPrice = c.price;
      if (c.rQuote > c.peakReserve) c.peakReserve = c.rQuote;
      const amt = BigInt(e.quote_amount ?? e.sol_amount ?? '0');
      c.trades += 1; c.lastTradeSlot = e.slot; c.lastWasBuy = !!e.is_buy;
      if (e.is_buy) { c.buyVol += amt; if (e.user) c.buyers.add(e.user); }
      else {
        c.sellVol += amt;
        if (c.creator && e.user === c.creator) c.devSold = true;
      }
      c.flow.push({ slot: e.slot, net: e.is_buy ? amt : -amt });
      if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
    } else if (e.event === 'CompleteEvent') {
      const c = curves.get(e.mint);
      if (c) c.complete = true;
    }
  }

  const orders: any[] = [];
  const send = (o: any, sleeve: string) => {
    if (orders.length >= caps.max_orders_per_batch) return false;
    orderSeq += 1;
    const client_id = `o${orderSeq}`;
    orders.push({ client_id, ...o });
    pending.set(client_id, { mint: o.mint, side: o.side, sleeve, amount: o.side === 'buy' ? BigInt(o.quote_lamports) : 0n });
    return true;
  };
  const pendingBuys = () => [...pending.values()].filter((p) => p.side === 'buy');
  const committed = () => {
    const s = new Set<string>(holdings.keys());
    for (const p of pendingBuys()) s.add(p.mint);
    return s;
  };
  let freeCash = cash;
  for (const p of pending.values()) freeCash -= txFee + p.amount;

  // ---- exits first (deterministic mint order)
  const heldMints = [...holdings.keys()].sort();
  for (const mint of heldMints) {
    const h = holdings.get(mint)!;
    const c = curves.get(mint);
    const pos = positions.get(mint) ?? { mint, sleeve: 'probe', entrySlot: slot, peakValue: 0 };
    if (!c || c.complete) continue; // harness closes completed curves itself
    const value = liqValue(c, h.tokens);
    if (value > pos.peakValue) pos.peakValue = value;
    positions.set(mint, pos);
    const pnl = h.cost > 0n ? value / Number(h.cost) - 1 : 0;
    const held = slot - pos.entrySlot;
    let exit = false;
    if (pos.sleeve === 'probe') exit = true; // probes round-trip immediately
    else if (pos.sleeve === 'ride') {
      exit = pnl >= P.rideTp || pnl <= P.rideSl || held >= P.rideMaxHold ||
        (c.peakReserve > 0n && c.rQuote * 100n <= c.peakReserve * 85n);
    } else {
      exit = pnl >= P.earlyTp || pnl <= P.earlySl || held >= P.earlyMaxHold || c.devSold ||
        (pos.peakValue > Number(h.cost) * 1.1 && value <= pos.peakValue * 0.92);
    }
    if (exit && ![...pending.values()].some((p) => p.mint === mint && p.side === 'sell')) {
      if (send({ side: 'sell', mint, token_amount: h.tokens.toString(), max_slippage_bps: P.sellSlipBps }, pos.sleeve)) {
        positions.delete(mint);
      }
    }
  }

  // ---- portfolio state for entries
  let exposure = 0n;
  let marked = 0;
  for (const [mint, h] of holdings) {
    exposure += h.cost;
    const c = curves.get(mint);
    marked += (c ? liqValue(c, h.tokens) : 0) - Number(h.cost);
  }
  const realizedApprox = Number(cash) - 10_000_000_000 + Number(exposure);
  const totalMarked = realizedApprox + marked;
  for (const p of pendingBuys()) exposure += p.amount; // in-flight stakes count too
  const mainOpen = [...positions.values()].filter((p) => p.sleeve !== 'probe').length;
  const canMain = mainOpen < P.maxMain && exposure < P.maxExposure &&
    BigInt(Math.trunc(totalMarked)) > P.lossStop && committed().size < caps.max_open_positions;

  if (canMain) {
    type Cand = { c: Curve; sleeve: string; stake: bigint; score: number };
    const cands: Cand[] = [];
    const pendingMints = new Set([...pending.values()].map((p) => p.mint));
    // Only curves touched this batch can newly qualify (age/flow/last-trade all move
    // with trades); scanning every curve ever seen each batch is quadratic and slow.
    for (const mint of touched) {
      const c = curves.get(mint);
      if (!c) continue;
      if (c.complete || holdings.has(c.mint) || positions.has(c.mint) || tradedMain.has(c.mint)) continue;
      if (pendingMints.has(c.mint)) continue;
      if (slot - c.lastTradeSlot > 30) continue;
      // sleeve B: completion ride
      if (c.rQuote >= P.rideReserveMin && c.rQuote <= P.rideReserveMax &&
          recentNet(c, slot, 60) >= 1_000_000_000n && !c.devSold) {
        const stake = P.rideStake < maxBuy(c) ? P.rideStake : maxBuy(c);
        if (stake >= 50_000_000n) cands.push({ c, sleeve: 'ride', stake, score: 100 + Number(c.rQuote) / 1e9 });
        continue;
      }
      // sleeve A: early filtered momentum
      if (c.createdSlot === null) continue;
      const age = slot - c.createdSlot;
      if (age < P.earlyAgeMin || age > P.earlyAgeMax) continue;
      if (c.devSold || !c.lastWasBuy) continue;
      if (c.buyers.size < P.earlyMinBuyers) continue;
      if (c.buyVol <= 0n || Number(c.sellVol) > Number(c.buyVol) * P.earlyMaxSellRatio) continue;
      if (c.createPrice <= 0) continue;
      const runup = c.price / c.createPrice;
      if (runup < P.earlyRunupMin || runup > P.earlyRunupMax) continue;
      if (c.rQuote < 300_000_000n || c.rQuote > 12_000_000_000n) continue;
      const stake = P.earlyStake < maxBuy(c) ? P.earlyStake : maxBuy(c);
      if (stake < P.earlyMinBuy) continue;
      cands.push({ c, sleeve: 'early', stake, score: c.buyers.size + runup });
    }
    cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let slotsLeft = P.maxMain - mainOpen;
    for (const cand of cands) {
      if (slotsLeft <= 0 || committed().size + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
      if (freeCash < cand.stake + txFee) continue;
      if (exposure + cand.stake > P.maxExposure) continue;
      if (send({ side: 'buy', mint: cand.c.mint, quote_lamports: cand.stake.toString(), max_slippage_bps: P.buySlipBps }, cand.sleeve)) {
        positions.set(cand.c.mint, { mint: cand.c.mint, sleeve: cand.sleeve, entrySlot: slot, peakValue: 0 });
        tradedMain.add(cand.c.mint);
        freeCash -= cand.stake + txFee;
        exposure += cand.stake;
        slotsLeft -= 1;
      }
    }
  }

  // ---- guardrail probes: pace distinct round-trip coins toward target, front-loaded
  // (6h ~= 54,000 slots; reach 26 by ~30k slots) with urgency relaxation late, so a
  // scarce/illiquid final window still completes the 20-coin bar.
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const paceTarget = Math.min(P.probeTargetCoins, Math.floor((elapsed / 30000) * P.probeTargetCoins) + 6);
  const urgent = elapsed > 36000 && roundTripCoins.size < 22;
  const probeInFlight = pendingBuys().some((p) => p.sleeve === 'probe') ||
    [...positions.values()].some((p) => p.sleeve === 'probe' && holdings.has(p.mint));
  if (roundTripCoins.size < paceTarget && (!probeInFlight || urgent) && (urgent || slot % 10 === 0) &&
      committed().size + orders.filter((o) => o.side === 'buy').length < caps.max_open_positions &&
      freeCash >= P.probeStake + txFee) {
    const minReserve = urgent ? 1_500_000_000n : 3_000_000_000n;
    const maxStale = urgent ? 60 : 20;
    const minPeakShare = urgent ? 0.7 : 0.85;
    const probeCands = [...curves.values()]
      .filter((c) => !c.complete && !holdings.has(c.mint) && !roundTripCoins.has(c.mint) &&
        c.rQuote >= minReserve && slot - c.lastTradeSlot <= maxStale && maxBuy(c) >= P.probeStake &&
        c.peakPrice > 0 && c.price >= c.peakPrice * minPeakShare)
      .sort((a, b) => (a.rQuote === b.rQuote ? (a.mint < b.mint ? -1 : 1) : a.rQuote > b.rQuote ? -1 : 1));
    const c = probeCands[0];
    if (c && send({ side: 'buy', mint: c.mint, quote_lamports: P.probeStake.toString(), max_slippage_bps: 300 }, 'probe')) {
      positions.set(c.mint, { mint: c.mint, sleeve: 'probe', entrySlot: slot, peakValue: 0 });
    }
  }
  return orders;
}

// ---- wire: one JSON line in, one reply line out per batch
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = msg.caps;
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
      cash = BigInt(msg.capital.lamports);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
