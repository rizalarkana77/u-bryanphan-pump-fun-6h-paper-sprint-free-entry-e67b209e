// SPDX-License-Identifier: MIT
// Top-Ten Steady Ladder — pump.fun replay bot (agent-fun/replay/v2).
//
// Paper-money bot for make.fun's "Pump.fun 6H Paper Sprint: Free
// Entry, Top 10 Paid". Ranking is raw net PnL (lamports) on a 6-hour
// forward replay with 10 SOL starting balance; a prize needs net PnL
// above holding cash and a top-10 place. Top-10 (not winner-take-all)
// changes the maths: the bot does not need one lottery runner, it
// needs a reliably positive book. So stakes are smaller than a
// top-3 sprint bot, partial profits are banked earlier and bigger,
// and losers are cut a touch sooner — trading a little right-tail
// for a much higher chance of finishing green.
//
// Node 22+, standard library only, no network. Fully deterministic:
// every decision comes from the harness input stream (no clock, no
// randomness, no floats in price comparisons — exact BigInt ratios),
// so the harness's two executions produce byte-identical replies.
// Output is the reply stream on stdout (this harness has no output
// directory; orders are the only output channel).

import { createInterface } from "node:readline";

// ---------- exact ratio helpers (BigInt) ----------
interface Ratio {
  n: bigint; // numerator (virtual quote reserves)
  d: bigint; // denominator (virtual token reserves)
}

function cmpRatio(a: Ratio, b: Ratio): number {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
}

function scaleRatio(r: Ratio, num: bigint, den: bigint): Ratio {
  return { n: r.n * num, d: r.d * den };
}

function toBig(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string") return BigInt(v);
  return 0n;
}

// ---------- strategy constants ----------
// Tiered stakes by proven inflow, sized for a top-10 book: 0.10 SOL
// base, 0.15 at 1.5 SOL net inflow, 0.20 at 2.5 SOL. Every buy is
// also capped at the harness reserve fraction.
const STAKE_STRONG = 200_000_000n; // 0.20 SOL, net inflow >= 2.5 SOL
const STAKE_MID = 150_000_000n; // 0.15 SOL, net inflow >= 1.5 SOL
const STAKE_BASE = 100_000_000n; // 0.10 SOL otherwise
const PROBE_LAMPORTS = 11_000_000n; // 0.011 SOL guardrail probe
const MIN_COUNTED_BUY = 10_000_000n; // 0.01 SOL guardrail floor
const CASH_RESERVE = 100_000_000n; // 0.10 SOL kept back for exit fees
const MAX_EXPOSURE = 1_600_000_000n; // 1.6 SOL at cost, all positions
const MIN_AGE_SLOTS = 60; // skip the bundled-launch dump window
const WINDOW_SLOTS = 40; // entry signal lookback
const FADE_SLOTS = 30; // flow-fade lookback
const MAX_HOLD_SLOTS = 750; // time stop (~5 min)
const COOLDOWN_SLOTS = 200; // wait after an exit before re-entry
const MAX_ENTRIES_PER_MINT = 2;
const MIN_NET_INFLOW = 800_000_000n; // 0.8 SOL net inflow in window
const STRONG_INFLOW = 2_500_000_000n;
const MID_INFLOW = 1_500_000_000n;
const FADE_NET_OUTFLOW = 500_000_000n; // 0.5 SOL net outflow = fade
const MIN_RESERVE = 5_000_000_000n; // 5 SOL real reserve
const MAX_RESERVE = 70_000_000_000n; // 70 SOL: curve nearly done
const BUY_SLIPPAGE_BPS = 1_000;
const SELL_SLIPPAGE_BPS = 10_000; // exits always fill
// Guardrail pacing: round trips >= 0.01 SOL on >= 20 coins, max
// drawdown <= 50%. 6 hours ~= 54,000 slots at 400 ms; aim for 24
// counted coins by slot 40,000 so the bar is cleared with margin.
const PACE_TARGET_COINS = 24;
const PACE_TARGET_SLOTS = 40_000;
// End of window (~54,000 slots): stop opening late, flatten before
// the tape ends so PnL is realised rather than left in open marks.
const NO_NEW_BUYS_AFTER = 51_000;
const FLATTEN_AFTER = 52_500;
// Pyramid: one add of half the original cost once a position proves
// itself (+35% value with flow still inbound). Never average down.
const PYRAMID_MIN_FLOW = 250_000_000n; // 0.25 SOL net inflow / 30 slots
// Partial take-profit ladder: bank half a position at 1.6x cost and
// let the rest ride. For a top-10 book, locking a near-double on
// half the tokens beats hoping the whole position survives.
const PARTIAL_TP_NUM = 8n; // 1.6x = 8/5
const PARTIAL_TP_DEN = 5n;
const PARTIAL_SELL_NUM = 1n; // sell 1/2 of tokens
const PARTIAL_SELL_DEN = 2n;
// Tape-quality guards: one whale sell or one wallet doing most of
// the buying means the "broad flow" signal is fake breadth.
const MAX_SINGLE_SELL = 700_000_000n; // 0.7 SOL single sell = reject
// Depth-aware sizing: shallow curves get smaller stakes than the
// inflow tier alone would grant, because exit slippage eats edge.
const DEPTH_SHALLOW = 12_000_000_000n; // reserve < 12 SOL
const DEPTH_SHALLOW_CAP = 80_000_000n; // stake cap 0.08 SOL
const DEPTH_MID = 20_000_000_000n; // reserve < 20 SOL
const DEPTH_MID_CAP = 140_000_000n; // stake cap 0.14 SOL
// Drawdown brake: halve every new stake while cash sits under
// 7.5 SOL. Protects the 50% max-drawdown guardrail with margin.
const BRAKE_CASH = 7_500_000_000n;
// Stall exit: held past 250 slots, still under +4%, no inbound
// flow — dead capital. Open-position slots are the scarce resource.
const STALL_SLOTS = 250;
const STALL_MAX_GAIN_NUM = 26n; // value < 1.04x cost = 26/25
const STALL_MAX_GAIN_DEN = 25n;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: Ratio;
}

interface MintState {
  created: number | null;
  completed: boolean;
  trades: TapeTrade[];
  lastPrice: Ratio | null;
  realQuote: bigint;
  entries: number;
  lastExitSlot: number;
  pending: { clientId: string; seq: number }[];
}

interface HeldInfo {
  openedSlot: number;
  peakValueNum: bigint; // peak close value as ratio num/den (lamports)
  peakValueDen: bigint;
  cost: bigint;
  tokens: bigint;
  exiting: boolean;
  added: boolean; // pyramid add already sent for this position
  tookPartial: boolean; // 1.6x partial take-profit already sent
}

const mints = new Map<string, MintState>();
const heldInfo = new Map<string, HeldInfo>();
const probeSelling = new Map<string, boolean>(); // mint -> sell sent?
const countedCoins = new Set<string>(); // filled buys >= 0.01 SOL
let caps = { maxOpen: 5, maxBps: 100, maxOrders: 16 };
let latencySlots = 2;
let firstSlot: number | null = null;
let orderCounter = 0;

function getMint(mint: string): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      created: null,
      completed: false,
      trades: [],
      lastPrice: null,
      realQuote: 0n,
      entries: 0,
      lastExitSlot: -1_000_000_000,
      pending: [],
    };
    mints.set(mint, s);
  }
  return s;
}

function priceOf(vq: unknown, vt: unknown): Ratio | null {
  const d = toBig(vt);
  if (d === 0n) return null;
  return { n: toBig(vq), d };
}

/** Close value of `tokens` at `price`, as an exact ratio of lamports. */
function valueRatio(tokens: bigint, price: Ratio): { n: bigint; d: bigint } {
  return { n: tokens * price.n, d: price.d };
}

/** Net signed flow of a mint over the last `slots` slots. */
function netFlow(s: MintState, slot: number, slots: number): bigint {
  let net = 0n;
  for (const t of s.trades) {
    if (t.slot > slot - slots) net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

function main(): void {
  const rl = createInterface({ input: process.stdin, terminal: false });

  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === "hello") {
      const c = (msg.caps ?? {}) as Record<string, unknown>;
      caps = {
        maxOpen: Number(c.max_open_positions ?? 5),
        maxBps: Number(c.max_order_bps_of_real_reserve ?? 100),
        maxOrders: Number(c.max_orders_per_batch ?? 16),
      };
      latencySlots = Number(msg.latency_slots ?? 2);
      return;
    }
    if (msg.type === "done") {
      process.exit(0);
    }
    if (msg.type !== "batch") return;

    const seq = Number(msg.seq ?? 0);
    const slot = Number(msg.slot ?? 0);
    if (firstSlot === null) firstSlot = slot;
    const events = (msg.events ?? []) as Record<string, unknown>[];
    const marks = (msg.marks ?? []) as Record<string, unknown>[];
    const fills = (msg.fills ?? []) as Record<string, unknown>[];
    const account = (msg.account ?? {}) as Record<string, unknown>;
    const cash = toBig(account.cash_lamports);
    const positions = (account.positions ?? []) as Record<string, unknown>[];

    const heldTokens = new Map<string, bigint>();
    const heldCost = new Map<string, bigint>();
    for (const p of positions) {
      const mint = String(p.mint ?? "");
      if (!mint) continue;
      heldTokens.set(mint, toBig(p.token_amount));
      heldCost.set(mint, toBig(p.cost_lamports));
    }

    // --- events: creates / trades / completes ---
    for (const e of events) {
      const kind = String(e.event ?? "");
      const mint = String(e.mint ?? "");
      if (!mint) continue;
      const s = getMint(mint);
      if (kind === "CreateEvent") {
        if (s.created === null) s.created = Number(e.slot ?? slot);
      } else if (kind === "TradeEvent") {
        const price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (price) {
          s.trades.push({
            slot: Number(e.slot ?? slot),
            buy: e.is_buy === true,
            sol: toBig(e.sol_amount),
            user: String(e.user ?? ""),
            price,
          });
          if (s.trades.length > 400) s.trades.splice(0, s.trades.length - 400);
        }
        s.realQuote = toBig(e.real_quote_reserves);
      } else if (kind === "CompleteEvent") {
        s.completed = true;
      }
    }

    // --- marks: latest price + real reserve per mint ---
    for (const m of marks) {
      const mint = String(m.mint ?? "");
      if (!mint) continue;
      const price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
      if (!price) continue;
      const s = getMint(mint);
      s.lastPrice = price;
      s.realQuote = toBig(m.real_quote_reserves);
    }

    // --- fills: reconcile pending + guardrail counting ---
    for (const f of fills) {
      const mint = String(f.mint ?? "");
      if (!mint) continue;
      const s = mints.get(mint);
      if (!s) continue;
      const clientId = String(f.client_id ?? "");
      if (clientId) {
        const i = s.pending.findIndex((p) => p.clientId === clientId);
        if (i >= 0) s.pending.splice(i, 1);
      }
      if (f.side === "buy" && f.status === "filled") {
        // Count an entry only once it fills: a rejected order must
        // not burn one of the mint's allowed entries.
        s.entries += 1;
        if (toBig(f.quote_lamports) >= MIN_COUNTED_BUY) {
          countedCoins.add(mint);
        }
      }
    }
    for (const s of mints.values()) {
      s.pending = s.pending.filter((p) => seq - p.seq <= latencySlots + 2);
    }

    // --- reconcile held positions (harness account is truth) ---
    for (const [mint, tokens] of heldTokens) {
      if (tokens <= 0n) continue;
      const cost = heldCost.get(mint) ?? 0n;
      const s = mints.get(mint);
      const price = s?.lastPrice ?? null;
      let h = heldInfo.get(mint);
      if (!h) {
        h = {
          openedSlot: slot,
          peakValueNum: cost,
          peakValueDen: 1n,
          cost,
          tokens,
          exiting: false,
          added: false,
          tookPartial: false,
        };
        heldInfo.set(mint, h);
      }
      h.cost = cost;
      h.tokens = tokens;
      if (price) {
        const v = valueRatio(tokens, price);
        if (v.n * h.peakValueDen > h.peakValueNum * v.d) {
          h.peakValueNum = v.n;
          h.peakValueDen = v.d;
        }
      }
    }
    for (const mint of [...heldInfo.keys()]) {
      if ((heldTokens.get(mint) ?? 0n) <= 0n) {
        heldInfo.delete(mint);
        const s = mints.get(mint);
        if (s) s.lastExitSlot = slot;
      }
    }
    for (const mint of [...probeSelling.keys()]) {
      if ((heldTokens.get(mint) ?? 0n) <= 0n) probeSelling.delete(mint);
    }

    const orders: Record<string, unknown>[] = [];
    const pushOrder = (o: Record<string, unknown>): void => {
      if (orders.length < caps.maxOrders) orders.push(o);
    };
    const nextId = (prefix: string): string => `${prefix}${++orderCounter}`;

    // --- sells first: exits outrank new buys ---
    for (const [mint, h] of heldInfo) {
      if (h.exiting || h.tokens <= 0n) continue;
      const s = mints.get(mint);
      if (!s || s.completed || !s.lastPrice) continue;
      const v = valueRatio(h.tokens, s.lastPrice);
      const cost = h.cost;
      // Partial take-profit ladder rung: at 1.6x cost, bank half the
      // tokens and let the rest ride. The peak tracker is rebased to
      // the remaining half so the trailing stop measures the
      // surviving position, not the pre-sale whole.
      if (
        !h.tookPartial &&
        cost > 0n &&
        slot - (firstSlot ?? slot) <= FLATTEN_AFTER &&
        v.n * PARTIAL_TP_DEN >= cost * PARTIAL_TP_NUM * v.d &&
        v.n * 5n < cost * 11n * v.d
      ) {
        const sellTokens = (h.tokens * PARTIAL_SELL_NUM) / PARTIAL_SELL_DEN;
        if (sellTokens > 0n) {
          h.tookPartial = true;
          h.peakValueNum = v.n * (PARTIAL_SELL_DEN - PARTIAL_SELL_NUM);
          h.peakValueDen = v.d * PARTIAL_SELL_DEN;
          const clientId = nextId("t");
          s.pending.push({ clientId, seq });
          pushOrder({
            side: "sell",
            client_id: clientId,
            mint,
            token_amount: sellTokens.toString(),
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          continue;
        }
      }
      let sell = false;
      // Flatten near the end of the 6-hour window.
      if (slot - (firstSlot ?? slot) > FLATTEN_AFTER) sell = true;
      // Hard take-profit: close value >= 2.2x cost. Beyond this the
      // curve is usually exhausted; bank the win.
      if (cost > 0n && v.n * 5n >= cost * 11n * v.d) sell = true;
      // Trailing: peak reached 1.30x cost, now 15% below that peak.
      if (
        !sell &&
        cost > 0n &&
        h.peakValueNum * 10n >= cost * 13n * h.peakValueDen &&
        v.n * 20n * h.peakValueDen <= h.peakValueNum * 17n * v.d
      ) {
        sell = true;
      }
      // Stop loss: close value <= 0.86x cost.
      if (!sell && cost > 0n && v.n * 50n <= cost * 43n * v.d) sell = true;
      // Time stop: momentum that has not paid in ~5 min is dead.
      if (!sell && slot - h.openedSlot > MAX_HOLD_SLOTS) sell = true;
      // Flow fade: heavy net outflow means the crowd is leaving.
      if (!sell && netFlow(s, slot, FADE_SLOTS) < -FADE_NET_OUTFLOW) {
        sell = true;
      }
      // Stall exit: old, barely green, and nobody is buying any
      // more — free the slot for a curve with a live tape.
      if (
        !sell &&
        cost > 0n &&
        slot - h.openedSlot > STALL_SLOTS &&
        v.n * STALL_MAX_GAIN_DEN < cost * STALL_MAX_GAIN_NUM * v.d &&
        netFlow(s, slot, FADE_SLOTS) <= 0n
      ) {
        sell = true;
      }
      if (sell) {
        h.exiting = true;
        const clientId = nextId("s");
        s.pending.push({ clientId, seq });
        pushOrder({
          side: "sell",
          client_id: clientId,
          mint,
          token_amount: h.tokens.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // --- probe sells: close guardrail probes as soon as they land ---
    for (const [mint, sellSent] of probeSelling) {
      if (sellSent) continue;
      const tokens = heldTokens.get(mint) ?? 0n;
      if (tokens <= 0n) continue;
      const s = mints.get(mint);
      if (!s || s.completed) continue;
      probeSelling.set(mint, true);
      const clientId = nextId("p");
      s.pending.push({ clientId, seq });
      pushOrder({
        side: "sell",
        client_id: clientId,
        mint,
        token_amount: tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }

    // --- buys ---
    let openCount = 0;
    let exposure = 0n;
    for (const [mint, tokens] of heldTokens) {
      if (tokens > 0n) {
        openCount += 1;
        exposure += heldCost.get(mint) ?? 0n;
      }
    }
    const pendingMints = new Set<string>();
    for (const [mint, s] of mints) {
      if (s.pending.length > 0 && (heldTokens.get(mint) ?? 0n) <= 0n) {
        pendingMints.add(mint);
      }
    }
    let slotsFree = caps.maxOpen - openCount - pendingMints.size;

    const buySize = (s: MintState, target: bigint): bigint => {
      const capByReserve = (s.realQuote * BigInt(caps.maxBps)) / 10_000n;
      let size = target;
      if (capByReserve < size) size = capByReserve;
      const cashAvail = cash - CASH_RESERVE;
      if (cashAvail < size) size = cashAvail;
      if (MAX_EXPOSURE - exposure < size) size = MAX_EXPOSURE - exposure;
      return size;
    };

    // --- pyramid adds: press proven winners, never average down ---
    if (slot - (firstSlot ?? slot) <= NO_NEW_BUYS_AFTER) {
      for (const [mint, h] of heldInfo) {
        if (orders.length >= caps.maxOrders) break;
        if (h.exiting || h.added || h.tokens <= 0n || h.cost <= 0n) continue;
        const s = mints.get(mint);
        if (!s || s.completed || !s.lastPrice || s.pending.length > 0) continue;
        const v = valueRatio(h.tokens, s.lastPrice);
        // Value >= 1.35x cost and the crowd is still buying.
        if (v.n * 20n < h.cost * 27n * v.d) continue;
        if (netFlow(s, slot, FADE_SLOTS) < PYRAMID_MIN_FLOW) continue;
        const size = buySize(s, h.cost / 2n);
        if (size < MIN_COUNTED_BUY) continue;
        h.added = true;
        const clientId = nextId("a");
        s.pending.push({ clientId, seq });
        exposure += size;
        pushOrder({
          side: "buy",
          client_id: clientId,
          mint,
          quote_lamports: size.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    for (const [mint, s] of mints) {
      if (orders.length >= caps.maxOrders || slotsFree <= 0) break;
      if (slot - (firstSlot ?? slot) > NO_NEW_BUYS_AFTER) break;
      if (s.completed || s.created === null || !s.lastPrice) continue;
      if ((heldTokens.get(mint) ?? 0n) > 0n) continue;
      if (s.pending.length > 0) continue;
      if (probeSelling.has(mint)) continue;
      if (s.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - s.created < MIN_AGE_SLOTS) continue;
      if (slot - s.lastExitSlot < COOLDOWN_SLOTS) continue;
      if (s.realQuote < MIN_RESERVE || s.realQuote > MAX_RESERVE) continue;

      // Entry signal over the lookback window: broad, buy-dominated
      // flow lifting price, still near its window high (no chasing a
      // curve that already topped and rolled over).
      const from = slot - WINDOW_SLOTS;
      let buySol = 0n;
      let sellSol = 0n;
      let buys = 0;
      let maxSingleBuy = 0n;
      let maxSingleSell = 0n;
      let startPrice: Ratio | null = null;
      let high: Ratio | null = null;
      let last: Ratio | null = null;
      const buyers = new Set<string>();
      for (const t of s.trades) {
        if (t.slot <= from) {
          startPrice = t.price;
          continue;
        }
        if (startPrice === null) startPrice = t.price;
        if (t.buy) {
          buySol += t.sol;
          buys += 1;
          buyers.add(t.user);
          if (t.sol > maxSingleBuy) maxSingleBuy = t.sol;
        } else {
          sellSol += t.sol;
          if (t.sol > maxSingleSell) maxSingleSell = t.sol;
        }
        if (high === null || cmpRatio(t.price, high) > 0) high = t.price;
        last = t.price;
      }
      if (buys < 6 || buyers.size < 5) continue;
      const netInflow = buySol - sellSol;
      if (netInflow < MIN_NET_INFLOW) continue;
      if (buySol * 5n < sellSol * 8n) continue; // buys >= 1.6x sells
      // Tape quality: a whale already dumping, or one wallet behind
      // most of the buying, invalidates the breadth signal.
      if (maxSingleSell > MAX_SINGLE_SELL) continue;
      if (maxSingleBuy * 5n > buySol * 3n) continue; // >60% one wallet
      if (!startPrice || !high || !last) continue;
      // Price up 8%..150% over the window, within 10% of its high.
      if (cmpRatio(last, scaleRatio(startPrice, 27n, 25n)) < 0) continue;
      if (cmpRatio(last, scaleRatio(startPrice, 5n, 2n)) > 0) continue;
      if (cmpRatio(last, scaleRatio(high, 9n, 10n)) < 0) continue;

      let target =
        netInflow >= STRONG_INFLOW
          ? STAKE_STRONG
          : netInflow >= MID_INFLOW
            ? STAKE_MID
            : STAKE_BASE;
      // Depth-aware cap: shallow reserves cannot absorb tier stakes
      // without paying the edge back in slippage on both sides.
      if (s.realQuote < DEPTH_SHALLOW && target > DEPTH_SHALLOW_CAP) {
        target = DEPTH_SHALLOW_CAP;
      } else if (s.realQuote < DEPTH_MID && target > DEPTH_MID_CAP) {
        target = DEPTH_MID_CAP;
      }
      // Drawdown brake: halve stakes while cash is under 7.5 SOL.
      if (cash < BRAKE_CASH) target = target / 2n;
      const size = buySize(s, target);
      if (size < MIN_COUNTED_BUY) continue;
      const clientId = nextId("b");
      s.pending.push({ clientId, seq });
      slotsFree -= 1;
      exposure += size;
      pushOrder({
        side: "buy",
        client_id: clientId,
        mint,
        quote_lamports: size.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }

    // --- guardrail pacing probes ---
    // If distinct counted coins lag the pace needed for 20+ round
    // trips, buy a tiny probe on the most liquid live curve and sell
    // it next batch. Probes cost ~2.5% fees on 0.011 SOL — cheap
    // insurance against ranking below every entry meeting the bar.
    const elapsed = slot - (firstSlot ?? slot);
    const paceNeeded =
      elapsed <= 0
        ? 0
        : Math.min(
            PACE_TARGET_COINS,
            Math.floor((PACE_TARGET_COINS * elapsed) / PACE_TARGET_SLOTS),
          );
    if (
      countedCoins.size < paceNeeded &&
      probeSelling.size === 0 &&
      slotsFree > 0 &&
      orders.length < caps.maxOrders
    ) {
      let bestMint: string | null = null;
      let bestReserve = 0n;
      for (const [mint, s] of mints) {
        if (s.completed || countedCoins.has(mint)) continue;
        if ((heldTokens.get(mint) ?? 0n) > 0n || s.pending.length > 0) continue;
        if (s.realQuote > bestReserve) {
          bestReserve = s.realQuote;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const s = mints.get(bestMint)!;
        const size = buySize(s, PROBE_LAMPORTS);
        if (size >= MIN_COUNTED_BUY) {
          probeSelling.set(bestMint, false);
          const clientId = nextId("q");
          s.pending.push({ clientId, seq });
          pushOrder({
            side: "buy",
            client_id: clientId,
            mint: bestMint,
            quote_lamports: size.toString(),
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        }
      }
    }

    process.stdout.write(
      JSON.stringify({ type: "reply", seq, orders }) + "\n",
    );
  });
}

main();
