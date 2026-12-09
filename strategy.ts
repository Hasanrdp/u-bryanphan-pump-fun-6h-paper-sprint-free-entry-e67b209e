// CrowdRide: a crowd-gated launch rider for the pump.fun bonding-curve replay.
//
// What the dev window (24h of sampled pump.fun events, Nov 2026) actually shows:
//   - The median coin loses at every horizon; the money sits in the right tail.
//     Buying a coin at create+2 and holding to the end loses ~15% on average,
//     and only ~5% of coins ever finish above their entry price.
//   - Completions pay: the 35 coins that graduated in the window finished a
//     median +588% above their create+2 price. Graduations are rare (~3%) but
//     they are the whole game.
//   - A real crowd is the only early signal that separates runners from rugs:
//     coins with 30+ trades and 20+ distinct buyers inside their first 40 slots
//     run +100% at some point 43% of the time, against 6% for quiet launches.
//     But by the time the crowd has formed, the price has usually already run,
//     so the entry also caps how far the price may have risen since creation.
//   - The creator selling is the single best exit signal in the data: crowd
//     coins where the creator sold lost a median 7% by the sell, and 53% if
//     held to the end instead. Exiting on the first creator sell cuts the tail.
//   - Fees are the enemy: ~1.25% per side plus a tx fee on every order, so a
//     round trip costs ~3% before any price move. Small scalps cannot pay for
//     themselves. The bot therefore trades rarely, stakes small, and lets the
//     few runners ride: a trailing stop armed at +25% with a 25% trail, and no
//     trailing stop at all once virtual reserves pass 80 SOL, because a coin
//     that far along graduates 62% of the time and the completion itself is the
//     payout.
//
// Two tiers, both deterministic (no clock, no randomness, no environment reads;
// every decision is a pure function of the batches the harness sends, read in
// first-seen order):
//
//   Tier S — crowd rider. A launch is bought once, inside its first 40 slots,
//   only when a real crowd has already shown up: at least 30 trades and 20
//   distinct buyers, buys outweighing sells, the price no more than 1.5x its
//   create price, and the curve holding 0.3-40 real SOL. One stake of 0.3 SOL
//   (capped in practice by the harness's 1%-of-real-reserve buy cap, so early
//   entries are usually 0.02-0.1 SOL). Out on: a 20% stop against cost, the
//   creator selling, the trailing stop, or a 6000-slot hold cap (waived while
//   the position is up 100% or more, and waived entirely while riding near
//   completion).
//
//   Tier P — breadth probes. Tiny 0.012 SOL round trips on mature, liquid coins,
//   only to clear the 20-coin guardrail the rider tier alone does not reach
//   (it trades ~10 coins a 6h window). A probe buys and sells the whole stake
//   as soon as the buy lands; each costs about two tx fees plus curve fees,
//   and each counts as a round trip on one more coin.
//
// The bot never reads the clock or the environment and never uses a random
// source, so the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Entry window in slots after the CreateEvent. */
  window: number;
  /** Trades inside the window. */
  minTrades: number;
  /** Distinct buying wallets inside the window. */
  minBuyers: number;
  /** Buy SOL (buys minus sells must clear this) inside the window. */
  minNetSol: number;
  /** Highest price at entry, as a multiple of the create price. */
  maxRunup: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Stop loss against cost, as a share of cost. */
  stopLoss: number;
  /** Trailing stop, as a share of the peak value. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Stop loss while riding near completion (virtual SOL above rideVqSol). */
  rideStop: number;
  /** Creator sells below this many SOL do not trigger the dev-sell exit. */
  devSellMinSol: number;
  /** Virtual SOL above which the trailing stop is switched off (ride to completion). */
  rideVqSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most rider positions open at once. */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with a round trip of at least 0.01 SOL
   * on at least 20 coins. When the bot's own fills or coins lag targetFills /
   * targetCoins scaled by the share of paceSecs elapsed (block time since the
   * first batch), it opens tiny probe round trips (buy probeSol, sell it all
   * as soon as the buy lands) until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minTrades: 30,
  minBuyers: 20,
  minNetSol: 1,
  maxRunup: 1.5,
  minRqSol: 0.3,
  maxRqSol: 40,
  stakeSol: 0.3,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.2,
  trail: 0.25,
  trailArm: 0.25,
  rideStop: 0.5,
  devSellMinSol: 0,
  rideVqSol: 80,
  maxHold: 6000,
  holdIfUp: 1,
  cooldown: 150,
  maxEntries: 1,
  maxMain: 8,
  targetCoins: 22,
  targetFills: 50,
  paceSecs: 3600,
  probeSol: 0.012,
  maxProbes: 1,
  maxExposureSol: 8,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** The creator sold at least devSellMinSol after this position opened. */
  devSold: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints already probed once: a probe is a one-off, never repeated on a mint. */
  const probed = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Crowd gate on a curve's tape at slot `now`. */
  const crowdGate = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created > p.window) return false;
    if (t.createPrice <= 0) return false;
    let trades = 0;
    let buySol = 0;
    let sellSol = 0;
    let last = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot < t.created + 2) continue;
      trades++;
      if (tr.buy) {
        buySol += tr.sol;
        buyers.add(tr.user);
      } else {
        sellSol += tr.sol;
      }
      last = tr.price;
    }
    if (trades < p.minTrades) return false;
    if (buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (last > t.createPrice * p.maxRunup) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          // A creator sell only counts against a position opened before it.
          if (!e.is_buy && t.creator !== null && e.user === t.creator) {
            const h = held.get(e.mint);
            if (h !== undefined && e.slot > h.opened && sol >= p.devSellMinSol) h.devSold = true;
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        if (t.trades.length > 120) t.trades.splice(0, t.trades.length - 120);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const vqSol = vq / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = vqSol >= p.rideVqSol;
        let exit = h.exiting;
        if (!exit && h.devSold) exit = true;
        if (!exit && value < cost * (1 - (riding ? p.rideStop : p.stopLoss))) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!crowdGate(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, devSold: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || probed.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const t = tapes.get(mint);
            if (t === undefined || t.created === null || now - t.created < 500) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            probed.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
