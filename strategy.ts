// Launch-press momentum strategy for the pump.fun 6h paper sprint.
//
// The edge: most of a pump.fun curve's climb happens in the first minute after
// launch. A curve that reaches 28-45 SOL of real reserve within 60 slots of its
// CreateEvent on a burst of net inflow (10 SOL over 10 slots) and is still near
// its own peak keeps climbing far more often than a slow, late, or crowded one.
// So: enter at the crossing, press (add) into strength as the curve climbs
// (each add capped at 1% of the reserve, the harness limit), bank a slice at the
// first target and trail the rest.

export interface Params {
  minAge: number; // slots since CreateEvent before an entry is allowed
  maxAge: number; // slots since CreateEvent after which an entry is refused
  minRqSol: number; // minimum real SOL reserve of the curve
  maxRqSol: number; // maximum real SOL reserve of the curve
  maxBuyers: number; // most distinct buyers the coin may already have (0 = no limit)
  flowSlots: number; // window of the rolling net-flow filter, in slots
  flowMinSol: number; // minimum net inflow over that window, in SOL
  maxDipFromPeak: number; // entry needs price >= peakPrice * (1 - maxDipFromPeak)
  minRise: number; // entry needs rq now >= rq flowSlots ago * (1 + minRise)
  stakeSol: number; // most one buy may spend, in SOL
  pressGain: number; // price gain over the last buy that triggers a press add
  maxAdds: number; // press adds after the first buy
  coinCapSol: number; // most a single coin may absorb, in SOL
  tp1Gain: number; // gain at which the first slice is banked
  tp1Frac: number; // share of the position banked there
  trailArm: number; // gain at which the trailing stop arms
  trailPct: number; // distance of the trailing stop below the high-water gain
  stopPct: number; // hard stop loss once the trailing stop is armed
  earlyStopPct: number; // hard stop loss while the position has not armed
  maxHold: number; // slots a position may be held
  maxPositions: number; // open positions allowed
  cooldown: number; // slots to wait before re-entering a coin we left
  exitOnDevSell: boolean; // leave when the creator sells
  slippageBps: number; // max slippage on a buy
  sellSlippageBps: number; // max slippage on a sell
  minSpendSol: number; // smallest buy worth sending
  retryGap: number; // slots between two entry attempts on the same coin
  stallSlots: number; // exit when the price has not made a new high for this many slots (0 = off)
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 60,
  minRqSol: 28,
  maxRqSol: 45,
  maxBuyers: 0,
  flowSlots: 10,
  flowMinSol: 10,
  maxDipFromPeak: 0.02,
  minRise: 0,
  stakeSol: 0.75,
  pressGain: 0.02,
  maxAdds: 15,
  coinCapSol: 4,
  tp1Gain: 0.4,
  tp1Frac: 0.3,
  trailArm: 0.2,
  trailPct: 0.35,
  stopPct: 0.3,
  earlyStopPct: 0.12,
  maxHold: 400,
  maxPositions: 5,
  cooldown: 200,
  exitOnDevSell: false,
  slippageBps: 800,
  sellSlippageBps: 4000,
  minSpendSol: 0.02,
  retryGap: 10,
  stallSlots: 40,
};

const LAMP = 1_000_000_000;
const BPS = 10_000n;

const sol = (x: number): bigint => BigInt(Math.round(x * LAMP));

interface Flow {
  slot: number;
  sol: number;
}

interface RqSample {
  slot: number;
  rq: number;
}

interface Coin {
  created: number;
  buyers: Set<string>;
  peakPrice: number;
  flow: Flow[];
  netFlow: number;
  lastTrade: number;
  devSold: number;
  cooldownUntil: number;
  lastTry: number;
  entrySlot: number;
  lastBuyPrice: number;
  adds: number;
  spent: bigint;
  banked: boolean;
  hwm: number;
  hwmSlot: number;
  rqHist: RqSample[];
}

export function createStrategy(params: Params) {
  const p = params;
  const coins = new Map<string, Coin>();

  const coinOf = (mint: string, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: slot,
        buyers: new Set<string>(),
        peakPrice: 0,
        flow: [],
        netFlow: 0,
        lastTrade: slot,
        devSold: -1,
        cooldownUntil: 0,
        lastTry: -1,
        entrySlot: -1,
        lastBuyPrice: 0,
        adds: 0,
        spent: 0n,
        banked: false,
        hwm: -1,
        hwmSlot: -1,
        rqHist: [],
      };
      coins.set(mint, c);
    }
    return c;
  };

  const priceOf = (curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number =>
    Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);

  return {
    onBatch(state: any, batch: any): any[] {
      const slot: number = batch.slot;

      // 1. Bookkeeping from this slot's events.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, e.slot);
          c.created = e.slot;
          c.peakPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.rqHist.push({ slot: e.slot, rq: 0 });
          continue;
        }
        if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, e.slot);
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          const rq = Number(e.real_quote_reserves) / LAMP;
          const amount = Number(e.sol_amount) / LAMP;
          if (price > c.peakPrice) c.peakPrice = price;
          if (e.is_buy) c.buyers.add(e.user);
          else if (e.user === e.creator) c.devSold = e.slot;
          c.flow.push({ slot: e.slot, sol: e.is_buy ? amount : -amount });
          c.netFlow += e.is_buy ? amount : -amount;
          c.lastTrade = e.slot;
          c.rqHist.push({ slot: e.slot, rq });
          continue;
        }
      }

      // 2. Trim the rolling windows.
      for (const c of coins.values()) {
        if (c.flow.length > 0) {
          let drop = 0;
          while (drop < c.flow.length && c.flow[drop].slot < slot - p.flowSlots) {
            c.netFlow -= c.flow[drop].sol;
            drop += 1;
          }
          if (drop > 0) c.flow.splice(0, drop);
        }
        if (c.rqHist.length > 0) {
          let drop = 0;
          while (drop < c.rqHist.length && c.rqHist[drop].slot < slot - 2 * p.flowSlots) {
            drop += 1;
          }
          if (drop > 1) c.rqHist.splice(0, drop - 1);
        }
      }

      const orders: any[] = [];
      const held: Map<string, { token_amount: bigint; cost_lamports: bigint }> = state.positions;
      const tx = state.txFeeLamports();
      let cash = state.freeCashLamports();

      const inflight = new Map<string, string>();
      for (const [, po] of state.pending) inflight.set(po.order.mint, po.order.side);

      const touched = new Set<string>();
      for (const e of batch.events) touched.add(e.mint);

      // 3. Exits and press adds on what we already hold.
      for (const [mint, pos] of held) {
        touched.add(mint);
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (curve === undefined || curve.complete || c === undefined) continue;
        const tokens = pos.token_amount;
        const cost = Number(pos.cost_lamports);
        if (tokens <= 0n || cost <= 0) continue;
        const price = priceOf(curve);
        const value = Number(tokens) * price; // lamports
        const gain = value / cost - 1;
        if (gain > c.hwm) {
          c.hwm = gain;
          c.hwmSlot = slot;
        }
        if (c.entrySlot < 0) c.entrySlot = slot;

        if (inflight.get(mint) === 'sell') continue;

        const devExit = p.exitOnDevSell && c.devSold >= slot - 3;
        let sell = 0n;
        let reason = '';
        const armed = c.hwm >= p.trailArm;
        if (devExit) {
          sell = tokens;
          reason = 'dev';
        } else if (gain <= -(armed ? p.stopPct : p.earlyStopPct)) {
          sell = tokens;
          reason = 'stop';
        } else if (slot - c.entrySlot >= p.maxHold) {
          sell = tokens;
          reason = 'hold';
        } else if (armed && gain <= c.hwm - p.trailPct) {
          sell = tokens;
          reason = 'trail';
        } else if (!armed && p.stallSlots > 0 && slot - c.hwmSlot >= p.stallSlots) {
          sell = tokens;
          reason = 'stall';
        } else if (!c.banked && gain >= p.tp1Gain) {
          sell = (tokens * BigInt(Math.round(p.tp1Frac * 10_000))) / BPS;
          reason = 'tp1';
        }
        if (sell > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sell, max_slippage_bps: p.sellSlippageBps });
          if (reason === 'tp1') {
            c.banked = true;
          } else {
            c.cooldownUntil = slot + p.cooldown;
            c.entrySlot = -1;
            c.adds = 0;
            c.spent = 0n;
            c.banked = false;
            c.hwm = -1;
            c.hwmSlot = -1;
          }
          continue;
        }

        // Press add: the curve kept climbing above our last buy.
        if (
          inflight.get(mint) === undefined &&
          c.adds < p.maxAdds &&
          c.lastBuyPrice > 0 &&
          price >= c.lastBuyPrice * (1 + p.pressGain)
        ) {
          let spend = state.maxBuyLamports(mint);
          if (spend > sol(p.stakeSol)) spend = sol(p.stakeSol);
          const room = sol(p.coinCapSol) - c.spent;
          if (spend > room) spend = room;
          const afford = cash - tx;
          if (spend > afford) spend = afford;
          if (spend >= sol(p.minSpendSol)) {
            orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: p.slippageBps });
            cash -= spend + tx;
            c.adds += 1;
            c.spent += spend;
            c.lastBuyPrice = price;
          }
        }
      }

      // 4. Fresh entries.
      let open = state.committedPositionCount();
      for (const mint of touched) {
        if (open >= p.maxPositions) break;
        if (held.has(mint) || inflight.has(mint)) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (curve === undefined || curve.complete || c === undefined) continue;
        if (slot < c.cooldownUntil) continue;
        if (slot - c.lastTry < p.retryGap) continue;
        const age = slot - c.created;
        if (age < p.minAge || age > p.maxAge) continue;
        const rq = Number(curve.real_quote_reserves) / LAMP;
        if (rq < p.minRqSol || rq > p.maxRqSol) continue;
        if (p.maxBuyers > 0 && c.buyers.size > p.maxBuyers) continue;
        if (c.netFlow < p.flowMinSol) continue;
        const price = priceOf(curve);
        if (c.peakPrice <= 0) continue;
        if (price < c.peakPrice * (1 - p.maxDipFromPeak)) continue;
        if (p.minRise > 0 && c.rqHist.length > 1) {
          const past = c.rqHist.find((r) => r.slot >= slot - p.flowSlots) ?? c.rqHist[0];
          if (past.rq > 0 && rq < past.rq * (1 + p.minRise)) continue;
        }

        let spend = state.maxBuyLamports(mint);
        if (spend > sol(p.stakeSol)) spend = sol(p.stakeSol);
        const afford = cash - tx;
        if (spend > afford) spend = afford;
        if (spend < sol(p.minSpendSol)) continue;

        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: p.slippageBps });
        cash -= spend + tx;
        c.lastTry = slot;
        c.entrySlot = slot;
        c.lastBuyPrice = price;
        c.adds = 0;
        c.spent = spend;
        c.banked = false;
        c.hwm = -1;
        c.hwmSlot = slot;
        open += 1;
      }

      return orders;
    },
  };
}
