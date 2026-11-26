// Breakout bot for the pump.fun replay: buy young coins that are already
// moving up on real buy pressure, then exit on a plan instead of hope.
//
// The hello handshake gives the run its capital and caps; every batch then
// arrives for one slot, and onBatch answers that slot with its orders.
// Nothing here reads the clock, the environment or Math.random, so the two
// grading executions of the same replay produce identical orders.
//
// Idea, in one line: only chase a coin while it is young and buyers dominate
// its tape, size every bet the same, and let a take-profit, a stop-loss, a
// trailing stop and a maximum hold time do the selling.
//
// Entry (a coin must pass every filter):
//   - young: created within the last YOUNG_SLOTS slots;
//   - alive: at least MIN_TRADES trades and MIN_BUY_SOL of real buy inflow
//     since creation;
//   - buyers in charge: buys are at least BUY_SHARE_BPS of its SOL volume;
//   - breaking out: price up at least ENTRY_UP_BPS from its first price,
//     but not yet up more than ENTRY_CAP_BPS (never chase the top);
//   - real SOL reserves inside [MIN_REAL_SOL, MAX_REAL_SOL], so the curve
//     is neither dust nor an already-migrated giant;
//   - the per-reply size cap lets us buy at least MIN_BUY.
// Exit (checked for every held position, every batch):
//   - take profit at TAKE_PROFIT_BPS of cost, stop loss at STOP_LOSS_BPS;
//     stop loss at STOP_LOSS_BPS;
//   - trailing stop: once a position peaked at TRAIL_ARM_BPS, sell when it
//     gives back to TRAIL_GIVEBACK_BPS of that peak;
//   - time stop: sell whatever is left after MAX_HOLD_SLOTS slots, so the
//     five open-position slots keep rotating across fresh coins (the
//     guardrail needs round trips on at least 20 distinct mints).
// A sold coin rests for REBUY_COOLDOWN_SLOTS slots before it can be bought
// again, which forces breadth instead of churning one coin.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 4n; // 0.25 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL, below this fees eat the trade
const MIN_REAL_SOL = 5n * LAMPORTS_PER_SOL;
const MAX_REAL_SOL = 80n * LAMPORTS_PER_SOL;
const YOUNG_SLOTS = 3600; // about 13 minutes of slots
const MIN_TRADES = 15;
const MIN_BUY_SOL = LAMPORTS_PER_SOL; // at least 1 SOL of real buy inflow
const BUY_SHARE_BPS = 7000; // buys >= 70% of the coin's SOL volume
const ENTRY_UP_BPS = 1500; // price up at least 15% from its first price
const ENTRY_CAP_BPS = 12000; // price up at most 120% from its first price
const TAKE_PROFIT_BPS = 12000; // sell at 1.20x cost
const STOP_LOSS_BPS = 9000; // sell at 0.90x cost
const TRAIL_ARM_BPS = 11500; // trailing stop arms at 1.15x cost
const TRAIL_GIVEBACK_BPS = 9300; // sell at 93% of the peak value ratio
const MAX_HOLD_SLOTS = 6000; // about 21 minutes of slots
const REBUY_COOLDOWN_SLOTS = 3600;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;
const BPS = 10000n;

interface CoinTrack {
  createdSlot: number;
  firstQuote: bigint;
  firstToken: bigint;
  trades: number;
  buySol: bigint;
  sellSol: bigint;
  /** Slot this run's buy order for the coin was sent, -1 when not holding. */
  boughtSlot: number;
  /** Best value-to-cost ratio seen while holding, in bps. */
  peakBps: number;
  /** Earliest slot the coin may be bought again. */
  cooldownUntil: number;
}

const tracks = new Map<string, CoinTrack>();

function trackFor(mint: string, slot: number): CoinTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: slot,
      firstQuote: 0n,
      firstToken: 0n,
      trades: 0,
      buySol: 0n,
      sellSol: 0n,
      boughtSlot: -1,
      peakBps: 0,
      cooldownUntil: -1,
    };
    tracks.set(mint, t);
  }
  return t;
}

/** True when the curve's price is at least `bps` above its first price. */
function priceUpAtLeast(
  curQuote: bigint,
  curToken: bigint,
  firstQuote: bigint,
  firstToken: bigint,
  bps: number,
): boolean {
  if (firstQuote <= 0n || firstToken <= 0n || curToken <= 0n) return false;
  return curQuote * firstToken * BPS >= firstQuote * curToken * (BPS + BigInt(bps));
}

/** What `tokens` are worth now, in lamports, at the curve's reserves. */
function valueLamports(tokens: bigint, curQuote: bigint, curToken: bigint): bigint {
  if (curToken <= 0n) return 0n;
  return (tokens * curQuote) / curToken;
}

/** Value as a ratio of cost, in basis points (10000 = break-even). */
function ratioBps(value: bigint, cost: bigint): number {
  if (cost <= 0n) return 0;
  return Number((value * BPS) / cost);
}

/** The orders for this batch: sells for positions whose exit fired, then buys. */
export function decideOrders(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // 1. Fold this batch's events into the per-coin tape.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint, e.slot);
      t.createdSlot = e.slot;
      t.firstQuote = BigInt(e.virtual_sol_reserves);
      t.firstToken = BigInt(e.virtual_token_reserves);
    } else if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint, e.slot);
      if (t.firstToken === 0n) {
        t.firstQuote = BigInt(e.virtual_sol_reserves);
        t.firstToken = BigInt(e.virtual_token_reserves);
      }
      t.trades += 1;
      if (e.is_buy) t.buySol += BigInt(e.sol_amount);
      else t.sellSol += BigInt(e.sol_amount);
    }
  }

  // 2. Exits: every held position, checked against its own cost basis.
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const t = tracks.get(mint);
    const value = valueLamports(
      holding.token_amount,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    const ratio = ratioBps(value, holding.cost_lamports);
    if (t !== undefined) {
      if (ratio > t.peakBps) t.peakBps = ratio;
    }
    const heldTooLong =
      t !== undefined && t.boughtSlot >= 0 && slot - t.boughtSlot > MAX_HOLD_SLOTS;
    const trailingHit =
      t !== undefined &&
      t.peakBps >= TRAIL_ARM_BPS &&
      ratio * 10000 <= t.peakBps * TRAIL_GIVEBACK_BPS;
    if (ratio >= TAKE_PROFIT_BPS || ratio <= STOP_LOSS_BPS || trailingHit || heldTooLong) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      if (t !== undefined) {
        t.boughtSlot = -1;
        t.peakBps = 0;
        t.cooldownUntil = slot + REBUY_COOLDOWN_SLOTS;
      }
    }
  }

  // 3. Entries: coins that moved in this batch and pass every filter.
  const { caps } = state.hello;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  // Positions being sold free their slot; sells sent above still count until
  // their fills arrive, so count buys against what is committed now.
  let slots = caps.max_open_positions - state.committedPositionCount();
  const selling = new Set<string>();
  for (const o of orders) if (o.side === 'sell') selling.add(o.mint);
  slots += selling.size;

  for (const e of batch.events) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (slots <= 0) break;
    const mint = e.mint;
    if (state.positions.has(mint) || selling.has(mint)) continue;
    const t = tracks.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) continue;
    if (slot < t.cooldownUntil) continue;
    if (slot - t.createdSlot > YOUNG_SLOTS) continue;
    if (t.trades < MIN_TRADES) continue;
    const volume = t.buySol + t.sellSol;
    if (volume <= 0n) continue;
    if (t.buySol < MIN_BUY_SOL) continue;
    if (t.buySol * BPS < BigInt(BUY_SHARE_BPS) * volume) continue;
    if (
      !priceUpAtLeast(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        t.firstQuote,
        t.firstToken,
        ENTRY_UP_BPS,
      )
    ) {
      continue;
    }
    if (
      priceUpAtLeast(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        t.firstQuote,
        t.firstToken,
        ENTRY_CAP_BPS,
      )
    ) {
      continue;
    }
    if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
    if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (free < amount + tx) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    t.boughtSlot = slot;
    t.peakBps = 0;
    free -= amount + tx;
    slots -= 1;
  }

  return orders;
}
