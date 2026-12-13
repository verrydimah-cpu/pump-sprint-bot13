// Pump.fun Paper Sprint bot: liquid-dip mean reversion, capital preserving.
//
// Why this shape: on the dev window every house reference loses money after the
// ~1.25%-per-side curve fees (equal-weight -0.019 SOL, launch sniper -0.52,
// mean reversion pilot -3.20, aggressive momentum -9.60), and an offline replay
// of the dev tape with fill latency on both sides showed momentum, breakout,
// whale-following, launch-sniping and completion-chasing all negative, while
// buying a 25-50% dip from the recent high on a still-liquid curve (real SOL
// reserve >= 15) once buyers step back in was roughly breakeven-to-positive
// with a ~45% win rate. So this bot trades only that setup, once per mint,
// with a fixed stake, a hard stop, a fixed take profit and a short time stop.
// No pyramiding, no re-entry, a portfolio drawdown brake, and tiny probe round
// trips that only pace the 20-coin guardrail if dip entries lag.
//
// Deterministic: no clock, no randomness, no I/O; iteration over
// insertion-ordered maps fed by the batch stream only.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- parameters (few, round numbers; flat regions preferred over grid peaks) ----
const STAKE = 600_000_000n; // 0.60 SOL target; the 1%-of-reserve cap binds first, so
// size scales with the curve's liquidity (bigger only where exit is deepest)
const MIN_BUY = 120_000_000n; // 0.12 SOL: the 1%-of-reserve cap must allow real size
const PROBE = 20_000_000n; // 0.02 SOL guardrail probe (round-trip minimum is 0.01)
const MAX_MAIN = 4; // of 5 open-position slots; one stays free for probes
const HIGH_WINDOW = 1_000; // slots over which the recent high is measured
const FLOW_WINDOW = 30; // slots of tape judged for buyers stepping in
const DD_MIN = 0.25; // enter 25-50% below the recent high: a dip, not a collapse
const DD_MAX = 0.5;
const MIN_RQ = 15; // real SOL reserve bounds: liquid enough to exit, not completing
const MAX_RQ = 60;
const MIN_AGE = 300; // slots since create
const MIN_FLOW_NET = 0.3; // net SOL inflow over the flow window
const MIN_FLOW_BUYS = 3;
const TAKE_PROFIT = 0.15; // exit at +15% liquidation value vs cost
const STOP = 0.08; // exit at -8%
const MAX_HOLD = 350; // slots (~75 s at dev slot times), then the thesis is stale
const EQUITY_FLOOR = 9.3; // SOL: below this, no new main entries (drawdown brake)
const BUY_SLIP_BPS = 800;
const SELL_SLIP_BPS = 10_000; // exits always go through
// Guardrail pacing: 24 distinct round-trip coins targeted by slot 90_000 of the
// run (the final window is 6 h, roughly 100_000 slots at dev slot times).
const PACE_COINS = 24;
const PACE_SLOTS = 90_000;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  price: number;
}

interface Held {
  entrySlot: number;
  probe: boolean;
  exiting: boolean;
}

const tapes = new Map<Pubkey, Tick[]>();
const held = new Map<Pubkey, Held>();
const entered = new Set<Pubkey>(); // mints ever bought (main or probe): never twice
const pendingBuy = new Map<Pubkey, boolean>(); // mint -> isProbe
let firstSlot = -1;
let roundTripCoins = 0;

/** Liquidation value in SOL of `tokens` against the recorded curve, fees deducted. */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = (tokens * vq) / (vt + tokens);
  return (Number(q) / 1e9) * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills: confirm buys, count completed round trips, clear exit flags.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const probe = pendingBuy.get(f.mint);
        pendingBuy.delete(f.mint);
        if (f.status === 'filled' && !held.has(f.mint)) {
          held.set(f.mint, { entrySlot: slot, probe: probe ?? false, exiting: false });
        }
      } else if (f.status === 'filled') {
        if (held.delete(f.mint)) roundTripCoins += 1;
      } else {
        const h = held.get(f.mint);
        if (h) h.exiting = false; // rejected/failed sell: retry next batch
      }
    }

    // Record tape (only what the dip test needs, pruned to the high window).
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let tape = tapes.get(e.mint);
      if (!tape) tapes.set(e.mint, (tape = []));
      const vt = Number(BigInt(e.virtual_token_reserves));
      tape.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        price: vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0,
      });
      while (tape.length > 0 && tape[0].slot < slot - HIGH_WINDOW) tape.shift();
      touched.add(e.mint);
    }

    // ---- exits first: they free position slots and never wait for entries ----
    let equity = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = sellValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equity += value;
      const h = held.get(mint) ?? { entrySlot: slot, probe: false, exiting: false };
      held.set(mint, h);
      if (h.exiting || orders.length >= maxOrders) continue;
      const cost = Number(pos.cost_lamports) / 1e9;
      const age = slot - h.entrySlot;
      const exit = h.probe
        ? age >= 3 // probe: sell as soon as it has landed
        : value >= cost * (1 + TAKE_PROFIT) || value <= cost * (1 - STOP) || age >= MAX_HOLD;
      if (exit) {
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      }
    }

    // ---- entries ----
    const committed = state.committedPositionCount();
    const mainOpen =
      [...held.values()].filter((h) => !h.probe).length +
      [...pendingBuy.values()].filter((p) => !p).length;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    const tryBuy = (mint: Pubkey, want: bigint, min: bigint, probe: boolean): boolean => {
      if (orders.length >= maxOrders) return false;
      const buysSent = orders.filter((o) => o.side === 'buy').length;
      if (committed + buysSent >= state.hello.caps.max_open_positions) return false;
      const cap = (state.maxBuyLamports(mint) * 97n) / 100n; // margin vs own-impact shift
      const amount = cap < want ? cap : want;
      if (amount < min || free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      pendingBuy.set(mint, probe);
      entered.add(mint);
      free -= amount + tx;
      return true;
    };

    if (equity >= EQUITY_FLOOR && mainOpen < MAX_MAIN) {
      // Judge only mints that traded this batch; deepest liquid dip first.
      const candidates: { mint: Pubkey; dd: number }[] = [];
      for (const mint of touched) {
        if (entered.has(mint) || held.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        if (slot - curve.created_slot < MIN_AGE) continue;
        const rq = Number(curve.real_quote_reserves) / 1e9;
        if (rq < MIN_RQ || rq > MAX_RQ) continue;
        const tape = tapes.get(mint) ?? [];
        if (tape.length < MIN_FLOW_BUYS) continue;
        let high = 0;
        let flowNet = 0;
        let flowBuys = 0;
        for (const t of tape) {
          if (t.price > high) high = t.price;
          if (t.slot >= slot - FLOW_WINDOW) {
            flowNet += t.isBuy ? t.sol : -t.sol;
            if (t.isBuy) flowBuys += 1;
          }
        }
        const price = tape[tape.length - 1].price;
        if (high <= 0 || price <= 0) continue;
        const dd = 1 - price / high;
        if (dd < DD_MIN || dd > DD_MAX) continue;
        if (flowNet < MIN_FLOW_NET || flowBuys < MIN_FLOW_BUYS) continue;
        candidates.push({ mint, dd });
      }
      candidates.sort((a, b) => b.dd - a.dd);
      let slotsLeft = MAX_MAIN - mainOpen;
      for (const c of candidates) {
        if (slotsLeft <= 0) break;
        if (tryBuy(c.mint, STAKE, MIN_BUY, false)) slotsLeft -= 1;
      }
    }

    // ---- guardrail probes: only when distinct-coin pace genuinely lags ----
    const elapsed = slot - firstSlot;
    const coinsDoneOrOpen = roundTripCoins + held.size + pendingBuy.size;
    const paceNeed = Math.floor((PACE_COINS * elapsed) / PACE_SLOTS);
    if (elapsed > 2_000 && coinsDoneOrOpen < paceNeed && coinsDoneOrOpen < PACE_COINS) {
      // Most liquid recently-traded mint we have never touched.
      let best: Pubkey | null = null;
      let bestRq = 0;
      for (const mint of touched) {
        if (entered.has(mint) || held.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / 1e9;
        if (rq >= 3 && rq > bestRq) {
          bestRq = rq;
          best = mint;
        }
      }
      if (best) tryBuy(best, PROBE, PROBE, true);
    }

    return orders;
  },
});
