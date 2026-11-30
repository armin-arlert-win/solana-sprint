// Solana sprint bot — momentum strategy, written fresh from the build brief.
//
// Idea (brief section 4, momentum frame): only trade curves that have already
// survived their launch. A curve is a candidate when, over a short recent
// window, real buyers keep pushing SOL in, the price is climbing but has not
// run away, and it sits near its window high. We enter small, add to the
// position only while the inflow continues and the price keeps stepping up,
// and we cut every loser fast with a stop loss, a trailing stop, or a maximum
// holding time. A tiny probe tier exists only to clear the 20-coin guardrail:
// cheap 0.01 SOL first entries on weaker momentum when fewer than 25 distinct
// coins have been entered so far.
//
// Everything here is deterministic: decisions depend only on the slot number
// and on the events the harness has delivered, in the order they arrived.
// No clock, no randomness, no environment reads. Iteration follows map
// insertion order, so two runs produce byte-identical action logs.
//
// Protocol words for the record: this module is driven once per hello and
// once per batch; each batch it returns the orders for that slot.

import { LAMPORTS_PER_SOL, type Batch, type Bot, type BotState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n lamports per SOL.

export interface SprintParams {
  /** Length of the recent window, in slots. */
  windowSlots: number;
  /** Minimum net SOL inflow (buys minus sells) inside the window for a full entry. */
  minNetSol: number;
  /** Minimum number of buy trades inside the window for a full entry. */
  minBuys: number;
  /** Minimum distinct buyers inside the window for a full entry. */
  minBuyers: number;
  /** Minimum price rise over the window for a full entry (fraction). */
  minRise: number;
  /** Maximum price rise over the window for a full entry (fraction). */
  maxRise: number;
  /** Price must be at least this fraction of the window high. */
  nearHigh: number;
  /** Minimum age of a curve, in slots since its CreateEvent, before a full entry. */
  minAgeSlots: number;
  /** Minimum age before a cheap probe entry (probes may enter younger curves). */
  probeMinAgeSlots: number;
  /** First buy size, in SOL. */
  firstBuySol: number;
  /** Size of each pyramid add, in SOL. */
  addBuySol: number;
  /** Maximum total stake per coin, in SOL. */
  maxStakeSol: number;
  /** Maximum pyramid adds per coin. */
  maxAdds: number;
  /** Minimum price step-up over the last buy price before an add (fraction). */
  addStepUp: number;
  /** Stop loss: sell when position value falls to this fraction of cost. */
  stopKeep: number;
  /** Trailing stop: sell when value falls to this fraction of its peak. */
  trailKeep: number;
  /** Trailing stop only arms once value reaches this multiple of cost. */
  trailArm: number;
  /** Maximum holding time, in slots from the first buy. */
  maxHoldSlots: number;
  /** Slots to wait before re-entering a coin after an exit. */
  cooldownSlots: number;
  /** Maximum total SOL deployed across open positions. */
  maxExposureSol: number;
  /** How many distinct coins the probe tier tries to reach. */
  probeTargetCoins: number;
  /** Probe buy size, in SOL (the guardrail round-trip minimum is 0.01 SOL). */
  probeBuySol: number;
  /** Looser inflow bar used only by the probe tier. */
  probeMinNetSol: number;
  /** Looser buyer bar used only by the probe tier. */
  probeMinBuyers: number;
  /** Looser rise bar used only by the probe tier. */
  probeMinRise: number;
}

export const DEFAULT_PARAMS: SprintParams = {
  windowSlots: 30,
  minNetSol: 3,
  minBuys: 5,
  minBuyers: 8,
  minRise: 0.15,
  maxRise: 0.8,
  nearHigh: 0.98,
  minAgeSlots: 1000,
  probeMinAgeSlots: 300,
  firstBuySol: 0.05,
  addBuySol: 0.05,
  maxStakeSol: 2,
  maxAdds: 0,
  addStepUp: 0.1,
  stopKeep: 0.9,
  trailKeep: 0.85,
  trailArm: 1.05,
  maxHoldSlots: 600,
  cooldownSlots: 150,
  maxExposureSol: 6,
  probeTargetCoins: 80,
  probeBuySol: 0.01,
  probeMinNetSol: 0.3,
  probeMinBuyers: 3,
  probeMinRise: 0,
};

/** One trade as seen on the wire, reduced to what the strategy needs. */
interface SeenTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

/** Per-coin bookkeeping kept by the strategy itself. */
interface CoinBook {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  complete: boolean;
  trades: SeenTrade[];
  lastTradeSlot: number;
  /** Slot of the first buy we placed on this coin (null until entered). */
  enteredSlot: number | null;
  /** Slot of our most recent buy on this coin. */
  lastBuySlot: number;
  /** Price at our most recent buy. */
  lastBuyPrice: number;
  /** How many buys (first + adds) we have placed on this coin. */
  buysPlaced: number;
  /** Best value/cost ratio seen while holding. */
  peakRatio: number;
  /** Do not re-enter before this slot. */
  coolUntil: number;
  /** True once this coin has ever been entered (counts toward the probe target). */
  everEntered: boolean;
  /** True when the current open position started as a cheap probe buy. */
  probePosition: boolean;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1_000_000_000));
}

/** Price in lamports of SOL per token unit, from virtual reserves. */
function curvePrice(virtualSol: bigint, virtualTokens: bigint): number {
  if (virtualTokens <= 0n) return 0;
  return Number(virtualSol) / Number(virtualTokens);
}

/** Mark-to-market value, in lamports, of `tokens` at `price`. */
function markValue(tokens: bigint, price: number): number {
  return Number(tokens) * price;
}

export function createStrategy(params: SprintParams): Bot {
  const books = new Map<string, CoinBook>();
  const enteredCoins = new Set<string>();
  let txFee = 105_000n;

  function bookFor(mint: string): CoinBook {
    let book = books.get(mint);
    if (book === undefined) {
      book = {
        createdSlot: null,
        creator: null,
        creatorSold: false,
        complete: false,
        trades: [],
        lastTradeSlot: -1,
        enteredSlot: null,
        lastBuySlot: -1,
        lastBuyPrice: 0,
        buysPlaced: 0,
        peakRatio: 0,
        coolUntil: -1,
        everEntered: false,
        probePosition: false,
      };
      books.set(mint, book);
    }
    return book;
  }

  /** Drop trades older than the window; keep the array short and ordered. */
  function trimTrades(book: CoinBook, nowSlot: number): void {
    const floor = nowSlot - params.windowSlots * 2;
    while (book.trades.length > 0 && book.trades[0].slot < floor) book.trades.shift();
    if (book.trades.length > 120) book.trades.splice(0, book.trades.length - 120);
  }

  interface WindowStats {
    netSol: number;
    buys: number;
    buyers: number;
    rise: number;
    nearHigh: number;
    accelerating: boolean;
  }

  function windowStats(book: CoinBook, nowSlot: number): WindowStats | null {
    const start = nowSlot - params.windowSlots;
    let netSol = 0;
    let buys = 0;
    let firstHalfNet = 0;
    let secondHalfNet = 0;
    let firstPrice = 0;
    let high = 0;
    const buyers = new Set<string>();
    let seen = 0;
    for (const trade of book.trades) {
      if (trade.slot <= start) continue;
      seen += 1;
      if (seen === 1) firstPrice = trade.price;
      if (trade.price > high) high = trade.price;
      const signed = trade.buy ? trade.sol : -trade.sol;
      netSol += signed;
      if (trade.buy) {
        buys += 1;
        buyers.add(trade.user);
      }
      if (trade.slot < start + params.windowSlots / 2) firstHalfNet += signed;
      else secondHalfNet += signed;
    }
    if (seen === 0 || firstPrice <= 0) return null;
    const lastPrice = book.trades[book.trades.length - 1].price;
    return {
      netSol,
      buys,
      buyers: buyers.size,
      rise: lastPrice / firstPrice - 1,
      nearHigh: high > 0 ? lastPrice / high : 0,
      accelerating: secondHalfNet >= firstHalfNet,
    };
  }

  return {
    onHello(state: BotState): void {
      txFee = state.txFeeLamports();
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const caps = state.hello.caps;

      // ---- 1. Fold this batch's events into the per-coin books. ----
      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          const book = bookFor(event.mint);
          book.createdSlot = event.slot;
          book.creator = event.creator;
        } else if (event.event === 'TradeEvent') {
          const book = bookFor(event.mint);
          if (book.createdSlot === null) {
            const curve = state.curves.get(event.mint);
            if (curve !== undefined && curve.created_slot !== null) book.createdSlot = curve.created_slot;
          }
          if (book.creator === null) book.creator = event.creator;
          // A creator sale is the classic rug signal: never touch this coin.
          if (book.creator !== null && event.user === book.creator && !event.is_buy) book.creatorSold = true;
          book.trades.push({
            slot: event.slot,
            buy: event.is_buy,
            sol: Number(BigInt(event.sol_amount)) / 1e9,
            user: event.user,
            price: curvePrice(BigInt(event.virtual_sol_reserves), BigInt(event.virtual_token_reserves)),
          });
          book.lastTradeSlot = event.slot;
          trimTrades(book, nowSlot);
        } else {
          const book = bookFor(event.mint);
          book.complete = true;
        }
      }

      const orders: OrderInput[] = [];
      let freeCash = state.freeCashLamports();
      let openSlots = caps.max_open_positions - state.committedPositionCount();

      // ---- 2. Exits first: stops, trailing stops, max hold, cooldown. ----
      // Iterate holdings in insertion order for determinism.
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        const book = books.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const value = markValue(holding.token_amount, price);
        const cost = Number(holding.cost_lamports);
        if (cost <= 0) continue;
        const ratio = value / cost;
        if (book !== undefined) {
          if (ratio > book.peakRatio) book.peakRatio = ratio;
        }
        const heldLong = book !== undefined && book.enteredSlot !== null && nowSlot - book.enteredSlot >= params.maxHoldSlots;
        const stopped = ratio <= params.stopKeep;
        const trailed = ratio >= params.trailArm && book !== undefined && book.peakRatio >= params.trailArm && ratio <= book.peakRatio * params.trailKeep;
        // Probe positions are cheap guardrail fillers, not profit bets: bank a
        // quick +15% when it comes, cut them at -5% instead of the full stop,
        // and never hold one longer than 300 slots.
        const isProbe = book !== undefined && book.probePosition;
        const probeDone =
          isProbe &&
          (ratio >= 1.15 ||
            ratio <= 0.95 ||
            (book !== undefined && book.enteredSlot !== null && nowSlot - book.enteredSlot >= 300));
        if (!stopped && !trailed && !heldLong && !probeDone) continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        const sell: SellInput = { side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2000 };
        orders.push(sell);
        freeCash -= txFee;
        if (book !== undefined) {
          book.coolUntil = nowSlot + params.cooldownSlots;
          book.enteredSlot = null;
          book.buysPlaced = 0;
          book.peakRatio = 0;
          book.probePosition = false;
        }
      }

      // ---- 3. Pyramid adds on holdings that keep climbing. ----
      for (const [mint, holding] of state.positions) {
        if (orders.length >= caps.max_orders_per_batch) break;
        // Skip a coin we just decided to exit this batch.
        if (orders.some((o) => o.side === 'sell' && o.mint === mint)) continue;
        const curve = state.curves.get(mint);
        const book = books.get(mint);
        if (curve === undefined || curve.complete || book === undefined) continue;
        if (book.buysPlaced >= 1 + params.maxAdds) continue;
        const spent = Number(holding.cost_lamports) / 1e9;
        if (spent >= params.maxStakeSol) continue;
        const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || book.lastBuyPrice <= 0) continue;
        if (price < book.lastBuyPrice * (1 + params.addStepUp)) continue;
        const stats = windowStats(book, nowSlot);
        if (stats === null || stats.netSol < params.minNetSol || !stats.accelerating) continue;
        const room = params.maxStakeSol - spent;
        const sizeSol = Math.min(params.addBuySol, room);
        if (sizeSol < 0.02) continue;
        const amount = solToLamports(sizeSol);
        const cap = state.maxBuyLamports(mint);
        if (cap < amount) continue;
        if (freeCash < amount + txFee) continue;
        const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 };
        orders.push(buy);
        freeCash -= amount + txFee;
        book.buysPlaced += 1;
        book.lastBuySlot = nowSlot;
        book.lastBuyPrice = price;
      }

      // ---- 4. Fresh entries: full momentum, then the cheap probe tier. ----
      const probing = enteredCoins.size < params.probeTargetCoins;
      for (const [mint, book] of books) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        if (book.complete || book.creatorSold) continue;
        // One entry per coin, ever: re-entries add trips and fees but no new
        // guardrail coins, so a coin that already had its chance is done.
        if (book.everEntered) continue;
        if (state.positions.has(mint)) continue;
        let buyPending = false;
        for (const pending of state.pending.values()) {
          if (pending.order.side === 'buy' && pending.order.mint === mint) {
            buyPending = true;
            break;
          }
        }
        if (buyPending) continue;
        if (nowSlot < book.coolUntil) continue;
        if (book.createdSlot === null) continue;
        if (nowSlot - book.lastTradeSlot > params.windowSlots) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (realSol < 2 || realSol > 60) continue;
        const stats = windowStats(book, nowSlot);
        if (stats === null) continue;
        const age = nowSlot - book.createdSlot;
        const full =
          age >= params.minAgeSlots &&
          stats.netSol >= params.minNetSol &&
          stats.buys >= params.minBuys &&
          stats.buyers >= params.minBuyers &&
          stats.rise >= params.minRise &&
          stats.rise <= params.maxRise &&
          stats.nearHigh >= params.nearHigh &&
          stats.accelerating;
        let sizeSol = 0;
        if (full) {
          sizeSol = params.firstBuySol;
        } else if (probing) {
          const probeOk =
            age >= params.probeMinAgeSlots &&
            stats.netSol >= params.probeMinNetSol &&
            stats.buys >= 2 &&
            stats.buyers >= params.probeMinBuyers &&
            stats.rise >= params.probeMinRise &&
            stats.nearHigh >= 0.85 &&
            stats.accelerating;
          if (probeOk) sizeSol = params.probeBuySol;
        }
        if (sizeSol <= 0) continue;
        const amount = solToLamports(sizeSol);
        const cap = state.maxBuyLamports(mint);
        if (cap < amount) continue;
        if (freeCash < amount + txFee) continue;
        // Keep total deployed exposure bounded.
        let deployed = 0;
        for (const holding of state.positions.values()) deployed += Number(holding.cost_lamports) / 1e9;
        if (deployed + sizeSol > params.maxExposureSol) continue;
        const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1500 };
        orders.push(buy);
        freeCash -= amount + txFee;
        openSlots -= 1;
        book.enteredSlot = nowSlot;
        book.lastBuySlot = nowSlot;
        book.lastBuyPrice = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        book.buysPlaced = 1;
        book.peakRatio = 0;
        book.probePosition = sizeSol === params.probeBuySol;
        if (!book.everEntered) {
          book.everEntered = true;
          enteredCoins.add(mint);
        }
      }

      return orders;
    },
  };
}
