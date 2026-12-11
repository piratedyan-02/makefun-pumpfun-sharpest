// Deep Dip: a mean-reversion bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea: a curve that ran up and then fell 45-70% from its recent high,
// while buyers are still stepping in, tends to bounce part of the way
// back. Buy that dip in small tranches, sell the whole position on a
// partial rebound, a stop, or when the trade goes stale, and spread
// across many coins so no single curve can sink the run. A weaker tier
// takes much smaller (0.01 SOL) positions on shallower dips.
//
// Two confirmations keep it from catching falling knives: the curve must
// still hold a decent share of the real SOL it held at its high (a dip
// whose liquidity has drained rarely bounces), and price must already be
// recovering off its trough. Sizes and the weak tier's faster exit were
// tuned on the kit's dev window; neighbouring settings score similarly,
// so the defaults sit in a flat region rather than on a lucky point.
//
// Deterministic by construction: no clock, no randomness, no I/O, no
// network, no environment. Every decision is a pure function of the
// batches the harness sends, so the two graded executions produce
// byte-identical action logs.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots of price history the recent high is taken over. */
  lookbackSlots: number;
  /** Strong tier: enter this far below the recent high (fractions). */
  dipMin: number;
  dipMax: number;
  /** Weak tier dip band (fractions), for much smaller positions. */
  weakDipMin: number;
  weakDipMax: number;
  /** Real SOL (lamports) the curve must hold now and held at its high. */
  minRealLamports: bigint;
  /** Of the last `flowWindow` trades, at least this many must be buys. */
  flowWindow: number;
  flowMinBuys: number;
  /** Strong tier sizing (lamports). */
  trancheLamports: bigint;
  maxPositionLamports: bigint;
  /** Weak tier sizing (lamports) and how many may be open at once. */
  weakTrancheLamports: bigint;
  weakMaxPositionLamports: bigint;
  weakMaxOpen: number;
  /** Add a tranche only while price is within this fraction of entry. */
  addBand: number;
  /** Exit rules (fractions of cost, slots held). */
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  weakMaxHoldSlots: number;
  /** Slots to wait after an exit before re-entering the same mint. */
  cooldownSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  /** New positions opened per batch, and splits a full exit is sold in. */
  maxNewPerBatch: number;
  sellSplits: number;
  /** Smallest buy worth sending (the guardrail round-trip floor). */
  minBuyLamports: bigint;
  /** Minimum slots between tranche adds to the same position. */
  addCooldownSlots: number;
  /**
   * Real SOL now as a fraction of real SOL at the recent high: the curve
   * must not have drained. Strong tier is stricter than weak.
   */
  strongMinLiquidity: number;
  weakMinLiquidity: number;
  /** Weak tier exit rules (fractions of cost). */
  weakTakeProfit: number;
  weakStopLoss: number;
  /** Price must be at least this fraction above its lookback trough. */
  minBounce: number;
  /** Widen the weak tier if the 20-coin guardrail pace falls behind. */
  guardrailPace: boolean;
}

export const DEFAULT_PARAMS: Params = {
  lookbackSlots: 2500,
  dipMin: 0.45,
  dipMax: 0.7,
  weakDipMin: 0.2,
  weakDipMax: 0.6,
  minRealLamports: 3_000_000_000n,
  flowWindow: 6,
  flowMinBuys: 3,
  trancheLamports: 100_000_000n,
  maxPositionLamports: 250_000_000n,
  weakTrancheLamports: 10_000_000n,
  weakMaxPositionLamports: 10_000_000n,
  weakMaxOpen: 3,
  addBand: 0.05,
  takeProfit: 0.08,
  stopLoss: 0.06,
  maxHoldSlots: 600,
  weakMaxHoldSlots: 60,
  cooldownSlots: 300,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxNewPerBatch: 2,
  sellSplits: 2,
  minBuyLamports: 10_000_000n,
  addCooldownSlots: 150,
  strongMinLiquidity: 0.5,
  weakMinLiquidity: 0.3,
  weakTakeProfit: 0.05,
  weakStopLoss: 0.04,
  minBounce: 0.1,
  guardrailPace: true,
};

interface Sample {
  slot: number;
  price: number;
  real: bigint;
}

interface Tracker {
  /** Decreasing-price deque of samples; the front is the window high. */
  highs: Sample[];
  /** Increasing-price deque; the front is the window trough. */
  lows: Sample[];
  /** The last few trades, oldest first: signed quote flow in lamports. */
  recent: { buy: boolean; flow: bigint }[];
}

interface Meta {
  tier: 'strong' | 'weak';
  firstSlot: number;
  entryPrice: number;
  /** Buy lamports decided and not since rejected/failed. */
  spent: bigint;
  filled: boolean;
  exiting: boolean;
  splitsLeft: number;
  lastBuySlot: number;
}

interface Candidate {
  mint: Pubkey;
  tier: 'strong' | 'weak';
  dip: number;
  price: number;
}

const priceOf = (virtualQuote: bigint, virtualToken: bigint): number =>
  virtualToken > 0n ? Number(virtualQuote) / Number(virtualToken) : 0;

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const trackers = new Map<Pubkey, Tracker>();
  const metas = new Map<Pubkey, Meta>();
  const cooldownUntil = new Map<Pubkey, number>();
  /** client_id -> what was sent, so fills can settle the bookkeeping. */
  const sent = new Map<string, { mint: Pubkey; side: 'buy' | 'sell'; quote: bigint }>();
  let counter = 0;
  let firstSlot = -1;
  const enteredMints = new Set<Pubkey>();

  const nextId = (prefix: string): string => `${prefix}${++counter}`;

  function track(batch: Batch): Pubkey[] {
    const traded: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price <= 0) continue;
      let t = trackers.get(e.mint);
      if (t === undefined) {
        t = { highs: [], lows: [], recent: [] };
        trackers.set(e.mint, t);
      }
      const cutoff = e.slot - params.lookbackSlots;
      while (t.highs.length > 0 && t.highs[0]!.slot < cutoff) t.highs.shift();
      while (t.highs.length > 0 && t.highs[t.highs.length - 1]!.price <= price) t.highs.pop();
      t.highs.push({ slot: e.slot, price, real: BigInt(e.real_quote_reserves) });
      while (t.lows.length > 0 && t.lows[0]!.slot < cutoff) t.lows.shift();
      while (t.lows.length > 0 && t.lows[t.lows.length - 1]!.price >= price) t.lows.pop();
      t.lows.push({ slot: e.slot, price, real: BigInt(e.real_quote_reserves) });
      const amount = BigInt(e.quote_amount !== '0' ? e.quote_amount : e.sol_amount);
      t.recent.push({ buy: e.is_buy, flow: e.is_buy ? amount : -amount });
      if (t.recent.length > params.flowWindow) t.recent.shift();
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        traded.push(e.mint);
      }
    }
    return traded;
  }

  function settleFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const mine = sent.get(f.client_id);
      if (mine === undefined) continue;
      sent.delete(f.client_id);
      const meta = metas.get(mine.mint);
      if (meta === undefined) continue;
      if (mine.side === 'buy') {
        if (f.status === 'filled') meta.filled = true;
        else meta.spent -= mine.quote;
      } else if (f.status === 'filled' && meta.splitsLeft > 0) {
        meta.splitsLeft -= 1;
      }
    }
    // A position that is gone (sold out, completed, flattened) starts its
    // cooldown; a first buy that never filled frees the mint at once.
    for (const [mint, meta] of metas) {
      const held = state.positions.has(mint);
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.mint === mint && p.order.side === 'buy',
      );
      if (!held && !pendingBuy) {
        if (meta.filled) cooldownUntil.set(mint, batch.slot + params.cooldownSlots);
        metas.delete(mint);
      }
    }
  }

  function dipCandidate(state: BotState, mint: Pubkey, allowShallowWeak = false): Candidate | null {
    const t = trackers.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) return null;
    if (t.recent.length < params.flowWindow || t.highs.length === 0) return null;
    const last = t.recent[t.recent.length - 1]!;
    const buys = t.recent.filter((r) => r.buy).length;
    const netFlow = t.recent.reduce((sum, r) => sum + r.flow, 0n);
    if (!last.buy || buys < params.flowMinBuys || netFlow < 0n) return null;
    if (curve.real_quote_reserves < params.minRealLamports) return null;
    const high = t.highs[0]!;
    if (high.real < params.minRealLamports || high.price <= 0) return null;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return null;
    const dip = 1 - price / high.price;
    if (params.minBounce > 0) {
      const trough = t.lows[0];
      if (trough === undefined || price < trough.price * (1 + params.minBounce)) return null;
    }
    const liquidity = Number(curve.real_quote_reserves) / Number(high.real);
    if (dip >= params.dipMin && dip <= params.dipMax && liquidity >= params.strongMinLiquidity)
      return { mint, tier: 'strong', dip, price };
    const weakDipMin = allowShallowWeak ? Math.min(params.weakDipMin, 0.1) : params.weakDipMin;
    if (dip >= weakDipMin && dip <= params.weakDipMax && liquidity >= params.weakMinLiquidity)
      return { mint, tier: 'weak', dip, price };
    return null;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      const traded = track(batch);
      settleFills(state, batch);
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let plannedSpend = 0n;
      const orderCap = state.hello.caps.max_orders_per_batch;

      const pendingSell = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      }

      // Exits first: take profit, stop, or stale, sold in splits.
      for (const mint of [...metas.keys()].sort()) {
        if (orders.length >= orderCap) break;
        const meta = metas.get(mint)!;
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined || curve === undefined || curve.complete) continue;
        if (pendingSell.has(mint)) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || holding.cost_lamports <= 0n) continue;
        if (!meta.exiting) {
          const valueRatio = (Number(holding.token_amount) * price) / Number(holding.cost_lamports);
          const heldSlots = batch.slot - meta.firstSlot;
          const maxHold = meta.tier === 'weak' ? params.weakMaxHoldSlots : params.maxHoldSlots;
          const tp = meta.tier === 'weak' ? params.weakTakeProfit : params.takeProfit;
          const sl = meta.tier === 'weak' ? params.weakStopLoss : params.stopLoss;
          if (
            valueRatio >= 1 + tp ||
            valueRatio <= 1 - sl ||
            heldSlots >= maxHold
          ) {
            meta.exiting = true;
            meta.splitsLeft = params.sellSplits;
          }
        }
        if (!meta.exiting) continue;
        let tokens =
          meta.splitsLeft > 1 ? holding.token_amount / BigInt(meta.splitsLeft) : holding.token_amount;
        // A sell whose gross quote exceeds the curve's real SOL reserve is
        // rejected outright; on a drained curve sell only what it can pay
        // (gross quote t*vq/(vt+t) <= real reserve) and retry the rest.
        const rq = curve.real_quote_reserves;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (rq <= 0n) continue;
        if (vq > rq) {
          const maxTokens = (rq * vt) / (vq - rq);
          if (tokens > maxTokens) tokens = maxTokens;
        }
        if (tokens <= 0n) continue;
        // Skip dust sells that cannot cover the transaction fee.
        const gross = (tokens * vq) / (vt + tokens);
        if (gross <= txFee * 2n && tokens < holding.token_amount) continue;
        const id = nextId('s');
        sent.set(id, { mint, side: 'sell', quote: 0n });
        orders.push({
          side: 'sell',
          client_id: id,
          mint,
          token_amount: tokens,
          max_slippage_bps: params.sellSlippageBps,
        });
        plannedSpend += txFee;
      }

      const buySize = (mint: Pubkey, tier: 'strong' | 'weak', spent: bigint): bigint => {
        const tranche = tier === 'weak' ? params.weakTrancheLamports : params.trancheLamports;
        const cap = tier === 'weak' ? params.weakMaxPositionLamports : params.maxPositionLamports;
        let size = tranche;
        const room = cap - spent;
        if (size > room) size = room;
        // Stay a little under the per-batch cap: the harness measures it
        // against reserves adjusted for our own earlier trades, which can
        // be slightly below the raw curve reserves seen here.
        const orderCapLamports = (state.maxBuyLamports(mint) * 98n) / 100n;
        if (size > orderCapLamports) size = orderCapLamports;
        const free = state.freeCashLamports() - plannedSpend - txFee;
        if (size > free) size = free;
        return size;
      };

      const sendBuy = (mint: Pubkey, tier: 'strong' | 'weak', size: bigint): void => {
        const id = nextId('b');
        sent.set(id, { mint, side: 'buy', quote: size });
        orders.push({
          side: 'buy',
          client_id: id,
          mint,
          quote_lamports: size,
          max_slippage_bps: params.buySlippageBps,
        });
        plannedSpend += size + txFee;
      };

      // Add tranches to open positions still near their entry price, on a
      // fresh trade in this batch that still passes the dip/flow test.
      for (const mint of traded) {
        if (orders.length >= orderCap) break;
        const meta = metas.get(mint);
        if (meta === undefined || meta.exiting || !meta.filled) continue;
        if (pendingSell.has(mint)) continue;
        const cand = dipCandidate(state, mint);
        if (cand === null || cand.tier !== meta.tier) continue;
        if (Math.abs(cand.price / meta.entryPrice - 1) > params.addBand) continue;
        if (batch.slot - meta.lastBuySlot < params.addCooldownSlots) continue;
        const size = buySize(mint, meta.tier, meta.spent);
        if (size < params.minBuyLamports) continue;
        meta.spent += size;
        meta.lastBuySlot = batch.slot;
        sendBuy(mint, meta.tier, size);
      }

      // New entries: strongest dips first, a couple per batch at most.
      // Guardrail pacing: the bar is a round trip on at least 20 coins.
      // If the distinct-coin pace over a 6-hour window projects below a
      // safe margin, widen the weak tier to shallower dips (still 0.01
      // SOL) until the pace recovers.
      const elapsed = batch.slot - firstSlot;
      const allowShallowWeak =
        params.guardrailPace && elapsed > 8000 && enteredMints.size * 54000 < 24 * elapsed;
      const candidates: Candidate[] = [];
      for (const mint of traded) {
        if (metas.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
        const cand = dipCandidate(state, mint, allowShallowWeak);
        if (cand !== null) candidates.push(cand);
      }
      candidates.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier === 'strong' ? -1 : 1;
        if (a.dip !== b.dip) return b.dip - a.dip;
        return a.mint < b.mint ? -1 : 1;
      });

      let opened = 0;
      let committed = state.committedPositionCount();
      let weakOpen = [...metas.values()].filter((m) => m.tier === 'weak').length;
      for (const cand of candidates) {
        if (opened >= params.maxNewPerBatch || orders.length >= orderCap) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        if (cand.tier === 'weak' && weakOpen >= params.weakMaxOpen) continue;
        const size = buySize(cand.mint, cand.tier, 0n);
        if (size < params.minBuyLamports) continue;
        metas.set(cand.mint, {
          tier: cand.tier,
          firstSlot: batch.slot,
          entryPrice: cand.price,
          spent: size,
          filled: false,
          exiting: false,
          splitsLeft: 0,
          lastBuySlot: batch.slot,
        });
        sendBuy(cand.mint, cand.tier, size);
        enteredMints.add(cand.mint);
        opened += 1;
        committed += 1;
        if (cand.tier === 'weak') weakOpen += 1;
      }

      return orders;
    },
  };
}
