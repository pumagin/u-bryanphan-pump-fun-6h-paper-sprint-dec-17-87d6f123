// Pump.fun 6H paper sprint bot (agent-fun/replay/v2), written fresh for this entry.
//
// Idea: scalp very young bonding-curve coins only while the flow is broad and
// one-sided. A coin qualifies when many distinct wallets (not the creator) are
// buying, sell pressure is still small next to buy pressure, the creator has
// not sold, and the price has started moving without already going parabolic.
// Exits are mechanical: take profit near +9% net (bank most, trail a runner),
// stop near -8% net, a ~60 second time stop, and an immediate exit if the
// creator sells or the recent flow flips to net selling. One try per mint,
// at most five positions at once. Everything is deterministic: no clock, no
// randomness, no environment reads; time is measured in slots from the feed.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const SLOTS_PER_SECOND = 2.5; // Solana targets ~400ms slots

// Entry gates.
const MAX_AGE_SLOTS = 160; // ~64 seconds old at most: still a fresh coin
const MIN_AGE_SLOTS = 8; // let a few trades print before judging the flow
const MIN_DISTINCT_BUYERS = 6; // broad wallet flow, not one wallet painting it
const MAX_DISTINCT_BUYERS = 14; // beyond that the crowd has usually already arrived
const MIN_AVG_BUY_SOL = 0.08; // dust buys carry no conviction either
const MAX_AVG_BUY_SOL = 0.6; // organic small buys, not a whale painting the tape
const MIN_BUY_SOL = 0.5; // real demand has arrived
const MAX_SELL_SHARE = 0.25; // sells stay a small share of total flow
const MIN_REAL_RESERVE_SOL = 0.8; // enough curve depth for a meaningful fill
const MAX_PRICE_MULTIPLE = 1.35; // skip coins that already ran >1.35x from birth
const MIN_PRICE_MULTIPLE = 1.0; // entered on flow breadth, not on a price chase
const RECENT_WINDOW_SLOTS = 75; // ~30s flow window
const MIN_RECENT_BUY_SHARE = 0.68; // recent flow still clearly buy-led

// Sizing. The harness caps a batch's buys on a mint at 1% of its real SOL
// reserve, so the target is a ceiling and the cap usually binds on young coins.
const TARGET_BUY_SOL = 0.45;
const MIN_ORDER_SOL = 0.012; // guardrail round trip needs >= 0.01 SOL per coin
const MAX_POSITIONS = 5;

// Exits, in estimated net PnL fraction versus the position's recorded cost.
const TAKE_PROFIT = 0.08;
const STOP_LOSS = -0.1;
const TIME_STOP_SLOTS = 175; // ~70 seconds
const RUNNER_FRACTION = 0.3; // share kept after take-profit, trailed
const RUNNER_TRAIL = 0.045; // exit runner if it gives back 4.5 points from peak
const RUNNER_FLOOR = 0.01; // or if the runner falls back near breakeven
const FEE_RATE = 0.0125; // protocol + creator fee estimate on a sell
const TX_FEE_SOL = 0.000105; // base + priority fee per order

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  birthPrice: number; // virtual quote / virtual token at creation
  price: number;
  realReserveSol: number;
  complete: boolean;
  creatorSold: boolean;
  buyers: Set<string>;
  buySol: number;
  outsiderBuySol: number; // buys excluding the creator's own initial buy
  sellSol: number;
  trades: TradeRec[];
  lastTradeSlot: number;
}

interface Position {
  mint: string;
  tokens: bigint;
  costSol: number;
  entrySlot: number;
  peakPnl: number;
  runner: boolean;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const tried = new Set<string>();
let cashSol = 10;
let orderSeq = 0;
let maxOrderBps = 100;
let firstSlot: number | null = null;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote));
  const t = Number(BigInt(virtualToken));
  return t > 0 ? q / t : 0;
}

function onCreate(e: any, slot: number): void {
  const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
  coins.set(e.mint, {
    mint: e.mint,
    creator: e.creator ?? e.user ?? '',
    createdSlot: slot,
    birthPrice: p,
    price: p,
    realReserveSol: 0,
    complete: false,
    creatorSold: false,
    buyers: new Set(),
    buySol: 0,
    outsiderBuySol: 0,
    sellSol: 0,
    trades: [],
    lastTradeSlot: slot,
  });
}

function onTrade(e: any, slot: number): void {
  let coin = coins.get(e.mint);
  if (!coin) {
    // A coin first seen through a trade was born before the window (or its
    // create fell outside the sample). It is not "very young" to us: track it
    // only if we hold it, otherwise ignore it entirely.
    if (!positions.has(e.mint)) return;
    coin = {
      mint: e.mint,
      creator: e.creator ?? '',
      createdSlot: slot,
      birthPrice: 0,
      price: 0,
      realReserveSol: 0,
      complete: false,
      creatorSold: false,
      buyers: new Set(),
      buySol: 0,
      outsiderBuySol: 0,
      sellSol: 0,
      trades: [],
      lastTradeSlot: slot,
    };
    coins.set(e.mint, coin);
  }
  coin.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
  coin.realReserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
  coin.lastTradeSlot = slot;
  const sol = Number(BigInt(e.quote_amount ?? e.sol_amount)) / LAMPORTS;
  const isBuy = Boolean(e.is_buy);
  if (isBuy) {
    coin.buySol += sol;
    if (e.user && e.user !== coin.creator) {
      coin.buyers.add(e.user);
      coin.outsiderBuySol += sol;
    }
  } else {
    coin.sellSol += sol;
    if (e.user && coin.creator && e.user === coin.creator) coin.creatorSold = true;
  }
  coin.trades.push({ slot, buy: isBuy, sol, user: e.user ?? '' });
  const cutoff = slot - RECENT_WINDOW_SLOTS;
  while (coin.trades.length > 0 && coin.trades[0].slot < cutoff) coin.trades.shift();
}

function recentFlow(coin: Coin, slot: number): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const t of coin.trades) {
    if (slot - t.slot > RECENT_WINDOW_SLOTS) continue;
    if (t.buy) {
      buy += t.sol;
      if (t.user && t.user !== coin.creator) buyers.add(t.user);
    } else {
      sell += t.sol;
    }
  }
  return { buy, sell, buyers: buyers.size };
}

// Estimated net PnL fraction if the whole position were sold right now.
function estPnl(pos: Position, coin: Coin | undefined): number {
  if (!coin || coin.price <= 0 || pos.costSol <= 0) return 0;
  const grossSol = (Number(pos.tokens) * coin.price) / LAMPORTS;
  const netSol = grossSol * (1 - FEE_RATE) - TX_FEE_SOL;
  return netSol / pos.costSol - 1;
}

function qualifies(coin: Coin, slot: number): number {
  // Returns a score (>0) when the coin passes every gate, else 0.
  const age = slot - coin.createdSlot;
  if (coin.complete || coin.creatorSold) return 0;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return 0;
  if (tried.has(coin.mint) || positions.has(coin.mint) || pendingBuys.has(coin.mint)) return 0;
  // Guardrail insurance: the final window needs round trips on at least 20
  // coins. If much of the window has passed with few coins tried, widen the
  // gates; the low score keeps those fills at probe size.
  const loose = firstSlot !== null && slot - firstSlot > 35_000 && tried.size < 24;
  const minBuyers = loose ? 4 : MIN_DISTINCT_BUYERS;
  const maxBuyers = loose ? 20 : MAX_DISTINCT_BUYERS;
  const maxAvg = loose ? 1.0 : MAX_AVG_BUY_SOL;
  const maxSellShare = loose ? 0.35 : MAX_SELL_SHARE;
  const maxMultiple = loose ? 2.0 : MAX_PRICE_MULTIPLE;
  const minRecentShare = loose ? 0.6 : MIN_RECENT_BUY_SHARE;
  if (coin.buyers.size < minBuyers || coin.buyers.size > maxBuyers) return 0;
  if (coin.outsiderBuySol < MIN_BUY_SOL) return 0;
  const avgBuy = coin.outsiderBuySol / coin.buyers.size;
  if (avgBuy < MIN_AVG_BUY_SOL || avgBuy > maxAvg) return 0;
  if (coin.realReserveSol < MIN_REAL_RESERVE_SOL) return 0;
  const total = coin.buySol + coin.sellSol;
  if (total <= 0 || coin.sellSol / total > maxSellShare) return 0;
  if (coin.birthPrice <= 0) return 0;
  const multiple = coin.price / coin.birthPrice;
  if (multiple < MIN_PRICE_MULTIPLE || multiple > maxMultiple) return 0;
  const flow = recentFlow(coin, slot);
  const flowTotal = flow.buy + flow.sell;
  if (flowTotal <= 0 || flow.buy / flowTotal < minRecentShare) return 0;
  if (flow.buyers < (loose ? 3 : 4)) return 0; // recent flow must still be broad
  // Prefer broad, buy-led, still-early coins with deeper reserves (bigger fills).
  const breadth = Math.min(coin.buyers.size, 14) / 14;
  const buyLed = flow.buy / flowTotal;
  const earliness = 1 - age / MAX_AGE_SLOTS;
  const depth = Math.min(coin.realReserveSol, 4) / 4;
  const score = breadth * 1.5 + buyLed * 2 + earliness + depth;
  return loose ? Math.min(score, 3.4) : score;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];

  // Exits first: they free slots and cash for fresh entries in the same batch.
  for (const pos of positions.values()) {
    if (pos.sellPending || pos.tokens <= 0n) continue;
    const coin = coins.get(pos.mint);
    if (coin?.complete) continue; // harness closes completed curves itself
    const pnl = estPnl(pos, coin);
    if (pnl > pos.peakPnl) pos.peakPnl = pnl;
    const age = slot - pos.entrySlot;
    let sellFraction = 0;
    if (coin?.creatorSold) {
      sellFraction = 1; // creator dumping: out now, whatever the print says
    } else if (coin) {
      const flow = recentFlow(coin, slot);
      const flipped = flow.sell > 0.4 && flow.sell > flow.buy * 2;
      if (flipped && pnl < TAKE_PROFIT) sellFraction = 1; // flow reversal
    }
    if (sellFraction === 0) {
      if (!pos.runner && pnl >= TAKE_PROFIT) {
        sellFraction = 1 - RUNNER_FRACTION; // bank most, trail the rest
        pos.runner = true;
      } else if (pos.runner && (pnl <= pos.peakPnl - RUNNER_TRAIL || pnl <= RUNNER_FLOOR)) {
        sellFraction = 1;
      } else if (pnl <= STOP_LOSS) {
        sellFraction = 1;
      } else if (age >= TIME_STOP_SLOTS && pnl < 0.02) {
        sellFraction = 1; // time stop: a scalp that stalls is a sell
      } else if (age >= TIME_STOP_SLOTS && !pos.runner) {
        pos.runner = true; // in profit at the time stop: trail it, do not cap it
      }
    }
    if (sellFraction > 0) {
      const amount =
        sellFraction >= 1 ? pos.tokens : (pos.tokens * BigInt(Math.round(sellFraction * 100))) / 100n;
      if (amount > 0n) {
        orders.push({
          side: 'sell',
          client_id: `s${++orderSeq}`,
          mint: pos.mint,
          token_amount: amount.toString(),
          max_slippage_bps: 1200,
        });
        pos.sellPending = true;
      }
    }
  }

  // Entries: rank every qualifying young coin, fill free slots best-first.
  const openCount = positions.size + pendingBuys.size;
  let free = MAX_POSITIONS - openCount;
  if (free > 0 && cashSol > MIN_ORDER_SOL) {
    const ranked: Array<{ coin: Coin; score: number }> = [];
    for (const coin of coins.values()) {
      const score = qualifies(coin, slot);
      if (score > 0) ranked.push({ coin, score });
    }
    ranked.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
    for (const { coin, score } of ranked) {
      if (free <= 0) break;
      const capSol = (coin.realReserveSol * maxOrderBps) / 10_000;
      // Size by conviction: marginal qualifiers get a probe near the guardrail
      // minimum, only the broadest, most buy-led flow earns the full cap.
      const conviction = Math.min(1, Math.max(0.12, (score - 3.6) / 1.4));
      const fullSol = Math.min(TARGET_BUY_SOL, capSol * 0.95, cashSol * 0.25);
      const sizeSol = Math.max(Math.min(fullSol, MIN_ORDER_SOL), fullSol * conviction);
      if (sizeSol < MIN_ORDER_SOL) continue;
      orders.push({
        side: 'buy',
        client_id: `b${++orderSeq}`,
        mint: coin.mint,
        quote_lamports: String(Math.floor(sizeSol * LAMPORTS)),
        max_slippage_bps: 900,
      });
      pendingBuys.add(coin.mint);
      tried.add(coin.mint); // one try per mint, win or lose
      cashSol -= sizeSol + TX_FEE_SOL;
      free -= 1;
    }
  }
  return orders.slice(0, 16);
}

function applyBatch(batch: any): void {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  for (const fill of batch.fills ?? []) {
    if (fill.side === 'buy') {
      pendingBuys.delete(fill.mint);
      if (fill.status === 'filled') {
        positions.set(fill.mint, {
          mint: fill.mint,
          tokens: BigInt(fill.token_amount),
          costSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
          entrySlot: slot,
          peakPnl: 0,
          runner: false,
          sellPending: false,
        });
      }
    } else {
      const pos = positions.get(fill.mint);
      if (pos) {
        pos.sellPending = false;
        if (fill.status === 'filled') {
          const sold = BigInt(fill.token_amount);
          const before = pos.tokens;
          pos.tokens = before > sold ? before - sold : 0n;
          if (pos.tokens === 0n) positions.delete(fill.mint);
          else if (before > 0n) {
            // Keep the runner's cost basis proportional to what remains.
            pos.costSol = (pos.costSol * Number(pos.tokens)) / Number(before);
          }
        }
      }
    }
  }
  // Reconcile with the authoritative account snapshot.
  cashSol = Number(BigInt(batch.account.cash_lamports)) / LAMPORTS;
  const held = new Set<string>();
  for (const p of batch.account.positions ?? []) {
    held.add(p.mint);
    const existing = positions.get(p.mint);
    if (existing) {
      existing.tokens = BigInt(p.token_amount);
      if (!existing.runner) existing.costSol = Number(BigInt(p.cost_lamports)) / LAMPORTS;
    } else if (BigInt(p.token_amount) > 0n) {
      positions.set(p.mint, {
        mint: p.mint,
        tokens: BigInt(p.token_amount),
        costSol: Number(BigInt(p.cost_lamports)) / LAMPORTS,
        entrySlot: slot,
        peakPnl: 0,
        runner: false,
        sellPending: false,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint)) positions.delete(mint);
  }
  for (const mark of batch.marks ?? []) {
    const coin = coins.get(mark.mint);
    if (coin) {
      coin.price = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
      coin.realReserveSol = Number(BigInt(mark.real_quote_reserves)) / LAMPORTS;
    }
  }
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') onCreate(e, slot);
    else if (e.event === 'TradeEvent') onTrade(e, slot);
    else if (e.event === 'CompleteEvent') {
      const coin = coins.get(e.mint);
      if (coin) coin.complete = true;
    }
  }
  // Prune stale, unheld coins so a 6-hour feed stays light.
  if (slot % 250 === 0) {
    for (const [mint, coin] of coins) {
      if (positions.has(mint) || pendingBuys.has(mint)) continue;
      if (slot - coin.createdSlot > MAX_AGE_SLOTS + 600 || coin.complete) coins.delete(mint);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    cashSol = Number(BigInt(msg.capital.lamports)) / LAMPORTS;
    maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
    return;
  }
  if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg.slot);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
  // 'done': the harness flattens what is left; nothing to reply.
});
