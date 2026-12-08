// Second-Wave Breadth: a deterministic paper-trading bot for pump.fun replays.
//
// Idea: chasing the first vertical candle mostly provides exit liquidity
// for snipers, and round-trip fees near two and a half percent punish
// momentum entries. This bot instead buys the pullback of a coin that has
// already proven breadth: real reserves meaningful, many distinct buyers,
// some selling already absorbed, price well below its observed peak but
// the recent tape no longer falling, buy flow ahead of sell flow, and no
// creator selling. Positions are sized so the whole exit fits in one sell
// order under the reserve cap. Exits combine a modest take-profit, a
// trailing stop, a hard stop, a flow-reversal exit and a time stop so the
// five slots keep rotating across many distinct coins. If the distinct
// coin count lags late in the window, entry filters relax in steps so the
// round-trip guardrail is met without forcing trades early. Rejected
// sells back off and shrink; dust positions are abandoned, never retried
// in a storm.
//
// Everything is a pure function of the event stream: no clock, no chance,
// no outside input. Candidate ties break on the mint string.

const LAMPORTS = 1000000000;
const MIN_ROUND_TRIP = 10000000; // 0.01 SOL, the guardrail floor
const FEE_KEEP = 0.9875; // value left after roughly 125 bps of trade fees

type Trade = { slot: number; sol: number; buy: boolean; user: string; price: number };
type Coin = {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  creator: string;
  creatorSold: boolean;
  complete: boolean;
  trades: number;
  buys: number;
  sells: number;
  buyers: Map<string, number>;
  recent: Trade[];
  vSol: number;
  vTok: number;
  realSol: number;
  price: number;
  firstPrice: number;
  peakPrice: number;
};
type Position = {
  mint: string;
  entrySlot: number;
  peakRatio: number;
  estTokens: number;
  estCost: number;
  pendingBuy: boolean;
  pendingSellSlot: number;
  sellWaitUntil: number;
  sellScale: number;
  abandoned: boolean;
  soldOnce: boolean;
};

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
const buyQuoteByMint = new Map<string, number>();
const buyCountByMint = new Map<string, number>();

let maxOpen = 5;
let maxOrders = 16;
let cash = 10 * LAMPORTS;
let firstBatchSlot = -1;
let orderCounter = 0;
let lastPruneSlot = 0;
let entryPauseUntil = 0;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, lastSlot: slot, creator: "", creatorSold: false,
      complete: false, trades: 0, buys: 0, sells: 0, buyers: new Map(),
      recent: [], vSol: 0, vTok: 0, realSol: 0, price: 0, firstPrice: 0, peakPrice: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function applyReserves(c: Coin, vSol: number, vTok: number, realSol: number): void {
  if (vSol > 0) c.vSol = vSol;
  if (vTok > 0) c.vTok = vTok;
  if (realSol >= 0) c.realSol = realSol;
  if (c.vSol > 0 && c.vTok > 0) {
    c.price = c.vSol / c.vTok;
    if (c.firstPrice === 0) c.firstPrice = c.price;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
  }
}

function ingestEvent(ev: any, slot: number, touched: Set<string>): void {
  if (!ev || typeof ev.mint !== "string") return;
  const evSlot = typeof ev.slot === "number" ? ev.slot : slot;
  const c = getCoin(ev.mint, evSlot);
  c.lastSlot = Math.max(c.lastSlot, evSlot);
  if (ev.event === "CreateEvent") {
    if (typeof ev.creator === "string") c.creator = ev.creator;
    else if (typeof ev.user === "string") c.creator = ev.user;
    applyReserves(c, num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves), c.realSol);
    return;
  }
  if (ev.event === "CompleteEvent") {
    c.complete = true;
    touched.add(c.mint);
    return;
  }
  if (ev.event !== "TradeEvent") return;
  if (typeof ev.creator === "string" && ev.creator) c.creator = ev.creator;
  applyReserves(c, num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves), num(ev.real_sol_reserves));
  const sol = num(ev.sol_amount);
  const buy = ev.is_buy === true;
  c.trades += 1;
  if (buy) {
    c.buys += 1;
    if (typeof ev.user === "string") c.buyers.set(ev.user, evSlot);
  } else {
    c.sells += 1;
    if (c.creator && ev.user === c.creator) c.creatorSold = true;
  }
  c.recent.push({ slot: evSlot, sol, buy, user: String(ev.user || ""), price: c.price });
  if (c.recent.length > 48) c.recent.splice(0, c.recent.length - 48);
  touched.add(c.mint);
}

function ingestMark(m: any, slot: number): void {
  if (!m || typeof m.mint !== "string") return;
  const c = getCoin(m.mint, slot);
  // Marks carry quote reserves; for SOL-quoted coins that is the SOL side.
  const vSol = num(m.virtual_quote_reserves);
  const real = num(m.real_quote_reserves);
  if (vSol > 0) applyReserves(c, vSol, num(m.virtual_token_reserves), real);
}

function ingestFill(f: any, slot: number): void {
  if (!f || typeof f.mint !== "string") return;
  const filled = f.status === "filled";
  if (f.side === "buy") {
    const p = positions.get(f.mint);
    if (filled) {
      everBought.add(f.mint);
      buyQuoteByMint.set(f.mint, (buyQuoteByMint.get(f.mint) || 0) + num(f.quote_lamports));
      buyCountByMint.set(f.mint, (buyCountByMint.get(f.mint) || 0) + 1);
      if (p) {
        p.pendingBuy = false;
        p.estTokens = num(f.token_amount);
        p.estCost = num(f.quote_lamports) + num(f.fee_lamports) + num(f.tx_fee_lamports);
      }
    } else if (p && p.pendingBuy) {
      positions.delete(f.mint);
      if (f.reason === "max_open_positions") entryPauseUntil = slot + 600;
    }
  } else if (f.side === "sell") {
    const p = positions.get(f.mint);
    if (filled) {
      if ((buyQuoteByMint.get(f.mint) || 0) >= MIN_ROUND_TRIP) roundTripped.add(f.mint);
      if (p) {
        p.soldOnce = true;
        p.sellWaitUntil = slot + 4; // next slice may follow shortly
        p.pendingSellSlot = slot - 40;
        p.sellScale = 1; // a filled slice proves the cap fits again
      }
    } else if (p) {
      // A rejected sell must never become a retry storm: back off for a
      // long stretch and halve the next slice so it fits under the cap.
      p.sellWaitUntil = slot + 240;
      p.sellScale = Math.max(0.08, p.sellScale * 0.5);
    }
  }
}

// Estimated lamports received for selling `tokens` into the curve, net of fees.
function sellValue(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.vSol <= 0 || c.vTok <= 0) return 0;
  return (c.vSol * tokens) / (c.vTok + tokens) * FEE_KEEP;
}

// Largest token amount whose gross curve value stays under `capLamports`.
function tokensUnderCap(c: Coin, capLamports: number): number {
  if (capLamports <= 0 || c.vSol <= capLamports || c.vTok <= 0) return 0;
  return (capLamports * c.vTok) / (c.vSol - capLamports);
}

type Flow = { buySol: number; sellSol: number; buyers: number; buyCount: number; bigSell: number };

function recentFlow(c: Coin, slot: number, windowSlots: number): Flow {
  let buySol = 0, sellSol = 0, buyCount = 0, bigSell = 0;
  const buyers = new Set<string>();
  for (const t of c.recent) {
    if (slot - t.slot > windowSlots) continue;
    if (t.buy) {
      buySol += t.sol; buyCount += 1;
      if (t.user) buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.sol > bigSell) bigSell = t.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size, buyCount, bigSell };
}

function relaxation(slot: number): number {
  // 0 = strict, 1 = late and behind on distinct coins, 2 = very late.
  if (firstBatchSlot < 0) return 0;
  const elapsed = slot - firstBatchSlot;
  const done = roundTripped.size;
  if (done >= 22) return 0;
  if (elapsed > 38000 && done < 20) return 2;
  if (elapsed > 20000 && done < 14) return 1;
  return 0;
}

function entryScore(c: Coin, slot: number, relax: number): number {
  if (c.complete || c.creatorSold) return -1;
  if (positions.has(c.mint)) return -1;
  if ((buyCountByMint.get(c.mint) || 0) >= 2) return -1; // no revenge trading a mint
  const real = c.realSol;
  const minReal = relax === 2 ? 1.5 * LAMPORTS : relax === 1 ? 3 * LAMPORTS : 10 * LAMPORTS;
  if (real < minReal || real > 48 * LAMPORTS) return -1;
  if (c.vSol < 32 * LAMPORTS || c.vSol > 80 * LAMPORTS) return -1;
  if (c.trades < (relax === 2 ? 6 : 10)) return -1;
  if (slot - c.lastSlot > 60) return -1; // only fresh momentum
  const last = c.recent[c.recent.length - 1];
  if (!last || !last.buy) return -1;
  // Buy the pullback, not the vertical candle: price must sit below its
  // observed peak (profit-taking already happened) while the recent tape
  // has stopped falling. Chasing fresh highs pays the fees and the dump.
  const ref = c.recent[Math.max(0, c.recent.length - 16)];
  if (!ref || ref.price <= 0 || c.price <= 0 || c.peakPrice <= 0) return -1;
  const momentum = c.price / ref.price - 1;
  const drawdown = 1 - c.price / c.peakPrice;
  if (relax === 0 && (drawdown < 0.15 || drawdown > 0.45)) return -1;
  if (relax > 0 && drawdown > 0.55) return -1;
  const minMom = relax === 2 ? -0.08 : -0.04;
  if (momentum < minMom || momentum > 0.35) return -1;
  if (c.firstPrice > 0 && c.price / c.firstPrice > 14) return -1; // late-stage blowoff
  const flow = recentFlow(c, slot, 300);
  const minBuyers = relax === 2 ? 4 : relax === 1 ? 5 : 9;
  if (flow.buyers < minBuyers) return -1;
  if (flow.buyCount < minBuyers) return -1;
  if (flow.buySol < 0.45 * LAMPORTS) return -1;
  if (flow.buySol < flow.sellSol * 1.6 + 0.25 * LAMPORTS) return -1;
  if (flow.bigSell > 1.2 * LAMPORTS && flow.bigSell > flow.buySol * 0.5) return -1;
  if (c.buyers.size < (relax === 2 ? 8 : relax === 1 ? 12 : 25)) return -1;
  // The coin must have absorbed some selling and kept rising: a tape with
  // no sells at all is usually one wallet painting the chart before a rug.
  if (relax === 0 && c.sells < 3) return -1;
  if (relax === 0 && slot - c.firstSlot < 240) return -1;
  // Prefer coins never traded (guardrail breadth), then breadth and flow.
  const fresh = everBought.has(c.mint) ? 0 : 1000;
  const breadth = Math.min(flow.buyers, 24) * 12;
  const flowScore = Math.min(flow.buySol / LAMPORTS, 6) * 18;
  const momScore = Math.min(Math.max(momentum, 0), 0.3) * 90 + Math.min(drawdown, 0.35) * 120;
  const liqScore = Math.min(real / LAMPORTS, 30);
  return fresh + breadth + flowScore + momScore + liqScore;
}

function decide(batch: any): any[] {
  const slot = typeof batch.slot === "number" ? batch.slot : 0;
  if (firstBatchSlot < 0) firstBatchSlot = slot;
  const touched = new Set<string>();
  const events = Array.isArray(batch.events) ? batch.events : [];
  for (const ev of events) ingestEvent(ev, slot, touched);
  const marks = Array.isArray(batch.marks) ? batch.marks : [];
  for (const m of marks) ingestMark(m, slot);
  const fills = Array.isArray(batch.fills) ? batch.fills : [];
  for (const f of fills) ingestFill(f, slot);

  // Reconcile with the authoritative account snapshot when present.
  const account = batch.account;
  const heldTokens = new Map<string, number>();
  const heldCost = new Map<string, number>();
  if (account && typeof account === "object") {
    if (account.cash_lamports !== undefined) cash = num(account.cash_lamports);
    const list = Array.isArray(account.positions) ? account.positions : [];
    for (const p of list) {
      if (p && typeof p.mint === "string" && num(p.token_amount) > 0) {
        heldTokens.set(p.mint, num(p.token_amount));
        heldCost.set(p.mint, num(p.cost_lamports));
      }
    }
    for (const [mint, p] of Array.from(positions.entries())) {
      if (!heldTokens.has(mint) && !p.pendingBuy) positions.delete(mint);
    }
    for (const mint of heldTokens.keys()) {
      if (!positions.has(mint)) {
        positions.set(mint, {
          mint, entrySlot: slot, peakRatio: 1, estTokens: heldTokens.get(mint) || 0,
          estCost: heldCost.get(mint) || 0, pendingBuy: false, pendingSellSlot: -99,
          sellWaitUntil: 0, sellScale: 1, abandoned: false, soldOnce: false,
        });
      }
    }
  }

  const orders: any[] = [];
  const relax = relaxation(slot);

  // ---- exits first, so slots free up for rotation in the same batch ----
  const held = Array.from(positions.values()).sort((a, b) => (a.mint < b.mint ? -1 : 1));
  for (const p of held) {
    if (orders.length >= maxOrders) break;
    if (p.pendingBuy || p.abandoned) continue;
    const tokens = heldTokens.get(p.mint) ?? p.estTokens;
    const cost = heldCost.get(p.mint) ?? p.estCost;
    if (tokens <= 0 || cost <= 0) continue;
    const c = coins.get(p.mint);
    if (!c || c.price <= 0) continue;
    const value = sellValue(c, tokens);
    const ratio = value / cost;
    if (ratio > p.peakRatio) p.peakRatio = ratio;
    const age = slot - p.entrySlot;
    const flow = recentFlow(c, slot, 300);
    let exit = false;
    if (c.complete) exit = true;
    else if (ratio >= 1.08) exit = true; // take profit: bank the bounce
    else if (p.peakRatio >= 1.05 && ratio <= p.peakRatio * 0.97) exit = true; // trailing
    else if (ratio <= 0.96) exit = true; // hard stop
    else if (c.realSol < 0.8 * LAMPORTS) exit = true; // liquidity vanishing
    else if (age >= 700) exit = true; // time stop, under five minutes
    else if (age >= 350 && ratio > 0.965 && ratio < 1.035) exit = true; // dead money
    else if (age >= 120 && ratio < 1.04 && flow.sellSol > flow.buySol * 1.6 + 0.2 * LAMPORTS) exit = true;
    if (!exit) continue;
    // A coin whose real reserve has collapsed to dust cannot be sold under
    // the order cap at any size worth the transaction fee. Abandon it
    // instead of retrying forever; the loss is already taken.
    if (value < 0.003 * LAMPORTS || (c.realSol < 0.25 * LAMPORTS && value < cost * 0.35)) {
      p.abandoned = true;
      continue;
    }
    if (slot < p.sellWaitUntil) continue; // a sell is in flight or backing off
    if (slot - p.pendingSellSlot < 40) continue; // no fill news yet: wait, never spam
    // Keep the order under 0.85% of real reserves; split big exits over
    // batches and shrink further after any rejection (sellScale).
    const cap = Math.floor(c.realSol * 0.0085 * p.sellScale);
    let sellTokens = tokens;
    if (cap > 0 && sellValue(c, tokens) / FEE_KEEP > cap) {
      sellTokens = Math.floor(tokensUnderCap(c, cap) * 0.95);
    } else if (p.sellScale < 1) {
      sellTokens = Math.floor(tokens * p.sellScale);
    }
    if (sellTokens <= 0) continue;
    if (sellTokens > tokens) sellTokens = tokens;
    orderCounter += 1;
    orders.push({
      side: "sell",
      client_id: "s" + orderCounter + "-" + slot,
      mint: p.mint,
      token_amount: String(Math.floor(sellTokens)),
      max_slippage_bps: 900,
    });
    p.pendingSellSlot = slot;
    if (sellTokens >= tokens * 0.999) {
      // Full exit requested; keep the record until the account confirms,
      // but mark it so a fresh entry elsewhere can be planned below.
      p.soldOnce = true;
    }
  }

  // ---- entries ----
  // Count live positions; abandoned dust no longer blocks rotation (if the
  // harness still counts it, the buy is rejected and that mint is dropped).
  let openCount = 0;
  for (const p of positions.values()) if (!p.abandoned) openCount += 1;
  const slotsFree = Math.max(0, maxOpen - openCount);
  if (slotsFree > 0 && orders.length < maxOrders && slot >= entryPauseUntil) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c) continue;
      const score = entryScore(c, slot, relax);
      if (score >= 0) candidates.push({ c, score });
    }
    candidates.sort((a, b) => (b.score - a.score) || (a.c.mint < b.c.mint ? -1 : 1));
    let planned = 0;
    let plannedSpend = 0;
    for (const { c, score } of candidates) {
      if (planned >= slotsFree || orders.length >= maxOrders) break;
      // Size by conviction, hard-capped at 0.8% of real reserves and by cash.
      let quote = 0.055 * LAMPORTS + Math.min(score - 1000, 400) / 400 * 0.075 * LAMPORTS;
      if (everBought.has(c.mint)) quote = 0.06 * LAMPORTS;
      // Size so the whole position can leave in one sell order under the
      // cap even after reserves slip: slicing exits pays a fee per slice.
      quote = Math.min(quote, c.realSol * 0.005, 0.11 * LAMPORTS);
      quote = Math.min(quote, Math.max(0, cash - plannedSpend - 0.05 * LAMPORTS));
      quote = Math.floor(quote);
      if (quote < MIN_ROUND_TRIP * 1.5) continue; // keep round trips above the floor
      orderCounter += 1;
      orders.push({
        side: "buy",
        client_id: "b" + orderCounter + "-" + slot,
        mint: c.mint,
        quote_lamports: String(quote),
        max_slippage_bps: 450,
      });
      planned += 1;
      plannedSpend += quote;
      positions.set(c.mint, {
        mint: c.mint, entrySlot: slot, peakRatio: 1,
        estTokens: Math.floor((c.vTok * quote * FEE_KEEP) / (c.vSol + quote)),
        estCost: quote, pendingBuy: true, pendingSellSlot: -99,
        sellWaitUntil: 0, sellScale: 1, abandoned: false, soldOnce: false,
      });
    }
  }

  // Prune stale coin state so a six-hour stream stays light.
  if (slot - lastPruneSlot > 4000) {
    lastPruneSlot = slot;
    for (const [mint, c] of Array.from(coins.entries())) {
      if (!positions.has(mint) && slot - c.lastSlot > 30000) coins.delete(mint);
    }
  }
  return orders;
}

function handle(line: string): void {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    if (msg.capital && msg.capital.lamports !== undefined) cash = num(msg.capital.lamports);
    if (msg.caps) {
      if (typeof msg.caps.max_open_positions === "number") maxOpen = msg.caps.max_open_positions;
      if (typeof msg.caps.max_orders_per_batch === "number") maxOrders = msg.caps.max_orders_per_batch;
    }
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
  // "done" needs no reply.
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handle(line);
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim()) handle(buffer);
});
