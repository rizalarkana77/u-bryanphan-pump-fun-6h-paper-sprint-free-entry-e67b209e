// SPDX-License-Identifier: MIT
// "Top-Ten Steady Ladder" — a deterministic paper-trading bot for
// make.fun's Pump.fun 6H Paper Sprint (free entry, top 10 paid).
//
// The prize structure drives the design. Ten paid places and a
// must-beat-cash bar reward a book that finishes green, not a single
// moonshot, so this bot bets modestly, banks half of every position
// that reaches 1.6x cost, and exits losers early. It only buys
// bonding curves whose tape already shows broad, buy-led demand.
//
// Protocol: agent-fun/replay/v2 JSON lines on stdin/stdout, Node 22+
// standard library only, no network, no clock, no randomness. Price
// comparisons use exact BigInt fractions (virtual quote over virtual
// token reserves) instead of floats, so both harness executions of
// the entry emit byte-identical order streams. Orders on stdout are
// the sole output channel for this harness; there is no output
// directory to write, and the bot reads nothing from disk.

import { createInterface } from "node:readline";

// ---- exact fractions -------------------------------------------------
type Frac = { top: bigint; bot: bigint };

const fracCmp = (a: Frac, b: Frac): number => {
  const lhs = a.top * b.bot;
  const rhs = b.top * a.bot;
  return lhs === rhs ? 0 : lhs < rhs ? -1 : 1;
};
const fracMul = (f: Frac, n: bigint, d: bigint): Frac => ({
  top: f.top * n,
  bot: f.bot * d,
});
const big = (v: unknown): bigint =>
  typeof v === "bigint"
    ? v
    : typeof v === "number"
      ? BigInt(Math.trunc(v))
      : typeof v === "string" && v !== ""
        ? BigInt(v)
        : 0n;
const priceFrac = (vq: unknown, vt: unknown): Frac | null => {
  const bot = big(vt);
  return bot === 0n ? null : { top: big(vq), bot };
};
// Mark value of a token pile at a price, in lamports, as a fraction.
const markOf = (tokens: bigint, p: Frac): Frac => ({
  top: tokens * p.top,
  bot: p.bot,
});
// Is fraction f at least num/den times the lamport amount `base`?
const atLeast = (f: Frac, base: bigint, num: bigint, den: bigint): boolean =>
  f.top * den >= base * num * f.bot;
const atMost = (f: Frac, base: bigint, num: bigint, den: bigint): boolean =>
  f.top * den <= base * num * f.bot;

// ---- knobs (lamports unless noted) -----------------------------------
// Stake ladder by proven net inflow in the signal window.
const LADDER: [bigint, bigint][] = [
  [2_500_000_000n, 200_000_000n], // >=2.5 SOL inflow -> 0.20 SOL
  [1_500_000_000n, 150_000_000n], // >=1.5 SOL inflow -> 0.15 SOL
  [800_000_000n, 100_000_000n], //   >=0.8 SOL inflow -> 0.10 SOL
];
const PROBE = 11_000_000n; // guardrail round-trip probe, 0.011 SOL
const COUNTED = 10_000_000n; // 0.01 SOL: smallest buy the bar counts
const FEE_CUSHION = 100_000_000n; // cash kept back for exit fees
const EXPOSURE_CAP = 1_600_000_000n; // total cost across positions
const AGE_MIN = 60; // slots; younger curves are launch-bundle bait
const LOOKBACK = 40; // slots of tape behind an entry signal
const FADE_LOOKBACK = 30; // slots behind flow-fade / pyramid checks
const HOLD_MAX = 750; // slots before the time stop fires
const STALL_AFTER = 250; // slots before a flat position is recycled
const REENTRY_WAIT = 200; // slots of cooldown after an exit
const ENTRIES_PER_COIN = 2;
const FADE_LIMIT = 500_000_000n; // 0.5 SOL net outflow = crowd gone
const RESERVE_MIN = 5_000_000_000n; // real SOL reserve band we trade
const RESERVE_MAX = 70_000_000_000n;
const BUY_SLIP = 1_000; // bps tolerated on entries
const SELL_SLIP = 10_000; // exits must fill, whatever it costs
const WHALE_SELL = 700_000_000n; // one sell this big kills a signal
const PYRAMID_FLOW = 250_000_000n; // inflow needed to press a winner
const BRAKE_CASH = 7_500_000_000n; // below this, stakes halve
// Shallow curves cannot absorb ladder stakes without slippage
// eating the edge on both sides, so cap by reserve depth.
const DEPTH_CAPS: [bigint, bigint][] = [
  [12_000_000_000n, 80_000_000n],
  [20_000_000_000n, 140_000_000n],
];
// Guardrail: >=20 coins with >=0.01 SOL round trips, drawdown
// <=50%. Six hours is roughly 54k slots; pace to 24 coins by 40k.
const PACE_COINS = 24;
const PACE_BY = 40_000;
const LAST_BUY_AT = 51_000; // elapsed slots; stop opening late
const FLATTEN_AT = 52_500; // elapsed slots; realise everything

// ---- per-curve and per-position state --------------------------------
type Print = {
  slot: number;
  isBuy: boolean;
  lamports: bigint;
  wallet: string;
  price: Frac;
};
type Curve = {
  bornAt: number | null;
  finished: boolean;
  tape: Print[];
  quote: Frac | null;
  reserve: bigint;
  buysFilled: number;
  exitedAt: number;
  inFlight: { id: string; seq: number }[];
};
type Position = {
  since: number;
  peak: Frac; // best mark seen, lamports as a fraction
  cost: bigint;
  tokens: bigint;
  leaving: boolean;
  pressed: boolean; // pyramid add already used
  banked: boolean; // 1.6x half-sale already used
};

const curves = new Map<string, Curve>();
const positions = new Map<string, Position>();
const probes = new Map<string, boolean>(); // mint -> exit sent?
const countedCoins = new Set<string>();
let limits = { open: 5, bps: 100, perBatch: 16 };
let latency = 2;
let epoch: number | null = null; // first slot the harness showed us
let serial = 0;

const curveOf = (mint: string): Curve => {
  let c = curves.get(mint);
  if (!c) {
    c = {
      bornAt: null,
      finished: false,
      tape: [],
      quote: null,
      reserve: 0n,
      buysFilled: 0,
      exitedAt: -1_000_000_000,
      inFlight: [],
    };
    curves.set(mint, c);
  }
  return c;
};

// Signed SOL flow over a trailing slot window (buys minus sells).
const signedFlow = (c: Curve, now: number, span: number): bigint => {
  let total = 0n;
  for (const p of c.tape) {
    if (p.slot > now - span) total += p.isBuy ? p.lamports : -p.lamports;
  }
  return total;
};

type Order = Record<string, unknown>;

function run(): void {
  const input = createInterface({ input: process.stdin, terminal: false });

  input.on("line", (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === "hello") {
      const caps = (msg.caps ?? {}) as Record<string, unknown>;
      limits = {
        open: Number(caps.max_open_positions ?? 5),
        bps: Number(caps.max_order_bps_of_real_reserve ?? 100),
        perBatch: Number(caps.max_orders_per_batch ?? 16),
      };
      latency = Number(msg.latency_slots ?? 2);
      return;
    }
    if (msg.type === "done") process.exit(0);
    if (msg.type !== "batch") return;

    const seq = Number(msg.seq ?? 0);
    const now = Number(msg.slot ?? 0);
    if (epoch === null) epoch = now;
    const elapsed = now - epoch;
    const events = (msg.events ?? []) as Record<string, unknown>[];
    const marks = (msg.marks ?? []) as Record<string, unknown>[];
    const fills = (msg.fills ?? []) as Record<string, unknown>[];
    const account = (msg.account ?? {}) as Record<string, unknown>;
    const cash = big(account.cash_lamports);

    // The harness account snapshot is ground truth for holdings.
    const heldTokens = new Map<string, bigint>();
    const heldCost = new Map<string, bigint>();
    for (const row of (account.positions ?? []) as Record<string, unknown>[]) {
      const mint = String(row.mint ?? "");
      if (!mint) continue;
      heldTokens.set(mint, big(row.token_amount));
      heldCost.set(mint, big(row.cost_lamports));
    }

    for (const e of events) {
      const mint = String(e.mint ?? "");
      if (!mint) continue;
      const c = curveOf(mint);
      if (e.event === "CreateEvent") {
        if (c.bornAt === null) c.bornAt = Number(e.slot ?? now);
      } else if (e.event === "TradeEvent") {
        const price = priceFrac(
          e.virtual_quote_reserves,
          e.virtual_token_reserves,
        );
        if (price) {
          c.tape.push({
            slot: Number(e.slot ?? now),
            isBuy: e.is_buy === true,
            lamports: big(e.sol_amount),
            wallet: String(e.user ?? ""),
            price,
          });
          if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
        }
        c.reserve = big(e.real_quote_reserves);
      } else if (e.event === "CompleteEvent") {
        c.finished = true;
      }
    }

    for (const m of marks) {
      const mint = String(m.mint ?? "");
      if (!mint) continue;
      const price = priceFrac(
        m.virtual_quote_reserves,
        m.virtual_token_reserves,
      );
      if (!price) continue;
      const c = curveOf(mint);
      c.quote = price;
      c.reserve = big(m.real_quote_reserves);
    }

    for (const f of fills) {
      const c = curves.get(String(f.mint ?? ""));
      if (!c) continue;
      const id = String(f.client_id ?? "");
      const at = c.inFlight.findIndex((o) => o.id === id);
      if (id && at >= 0) c.inFlight.splice(at, 1);
      // Only a filled buy spends one of a coin's two entries, and
      // only a filled buy of 0.01+ SOL counts toward the bar.
      if (f.side === "buy" && f.status === "filled") {
        c.buysFilled += 1;
        if (big(f.quote_lamports) >= COUNTED) {
          countedCoins.add(String(f.mint));
        }
      }
    }
    for (const c of curves.values()) {
      c.inFlight = c.inFlight.filter((o) => seq - o.seq <= latency + 2);
    }

    // Reconcile position bookkeeping with the account snapshot.
    for (const [mint, tokens] of heldTokens) {
      if (tokens <= 0n) continue;
      const cost = heldCost.get(mint) ?? 0n;
      let pos = positions.get(mint);
      if (!pos) {
        pos = {
          since: now,
          peak: { top: cost, bot: 1n },
          cost,
          tokens,
          leaving: false,
          pressed: false,
          banked: false,
        };
        positions.set(mint, pos);
      }
      pos.cost = cost;
      pos.tokens = tokens;
      const quote = curves.get(mint)?.quote;
      if (quote) {
        const mark = markOf(tokens, quote);
        if (fracCmp(mark, pos.peak) > 0) pos.peak = mark;
      }
    }
    for (const mint of [...positions.keys()]) {
      if ((heldTokens.get(mint) ?? 0n) > 0n) continue;
      positions.delete(mint);
      const c = curves.get(mint);
      if (c) c.exitedAt = now;
    }
    for (const mint of [...probes.keys()]) {
      if ((heldTokens.get(mint) ?? 0n) <= 0n) probes.delete(mint);
    }

    const orders: Order[] = [];
    const queue = (o: Order): void => {
      if (orders.length < limits.perBatch) orders.push(o);
    };
    const oid = (tag: string): string => `${tag}${++serial}`;
    const sellOrder = (
      c: Curve,
      mint: string,
      tokens: bigint,
      tag: string,
    ): void => {
      const id = oid(tag);
      c.inFlight.push({ id, seq });
      queue({
        side: "sell",
        client_id: id,
        mint,
        token_amount: tokens.toString(),
        max_slippage_bps: SELL_SLIP,
      });
    };
    const buyOrder = (
      c: Curve,
      mint: string,
      lamports: bigint,
      slip: number,
      tag: string,
    ): void => {
      const id = oid(tag);
      c.inFlight.push({ id, seq });
      queue({
        side: "buy",
        client_id: id,
        mint,
        quote_lamports: lamports.toString(),
        max_slippage_bps: slip,
      });
    };

    // ---- exits before entries: freeing a slot beats opening one ----
    for (const [mint, pos] of positions) {
      if (pos.leaving || pos.tokens <= 0n) continue;
      const c = curves.get(mint);
      if (!c || c.finished || !c.quote) continue;
      const mark = markOf(pos.tokens, c.quote);

      // Ladder rung: at 1.6x cost (but below the 2.2x hard cap),
      // sell half and let the rest ride. Rebase the peak to the
      // surviving half so the trail tracks what is still held.
      if (
        !pos.banked &&
        pos.cost > 0n &&
        elapsed <= FLATTEN_AT &&
        atLeast(mark, pos.cost, 8n, 5n) &&
        !atLeast(mark, pos.cost, 11n, 5n)
      ) {
        const half = pos.tokens / 2n;
        if (half > 0n) {
          pos.banked = true;
          pos.peak = { top: mark.top, bot: mark.bot * 2n };
          sellOrder(c, mint, half, "t");
          continue;
        }
      }

      const age = now - pos.since;
      const flow = signedFlow(c, now, FADE_LOOKBACK);
      const reasons: boolean[] = [
        elapsed > FLATTEN_AT, // tape nearly over: realise PnL
        pos.cost > 0n && atLeast(mark, pos.cost, 11n, 5n), // 2.2x cap
        // Trail: peaked at 1.30x+, now 15% under that peak.
        pos.cost > 0n &&
          atLeast(pos.peak, pos.cost, 13n, 10n) &&
          mark.top * 20n * pos.peak.bot <= pos.peak.top * 17n * mark.bot,
        pos.cost > 0n && atMost(mark, pos.cost, 43n, 50n), // -14% stop
        age > HOLD_MAX, // momentum had its chance
        flow < -FADE_LIMIT, // crowd is leaving; leave with it
        // Stall: old, under +4%, nobody buying — recycle the slot.
        pos.cost > 0n &&
          age > STALL_AFTER &&
          !atLeast(mark, pos.cost, 26n, 25n) &&
          flow <= 0n,
      ];
      if (reasons.some(Boolean)) {
        pos.leaving = true;
        sellOrder(c, mint, pos.tokens, "s");
      }
    }

    // Guardrail probes exit the moment they land.
    for (const [mint, sent] of probes) {
      if (sent) continue;
      const tokens = heldTokens.get(mint) ?? 0n;
      const c = curves.get(mint);
      if (tokens <= 0n || !c || c.finished) continue;
      probes.set(mint, true);
      sellOrder(c, mint, tokens, "p");
    }

    // ---- sizing shared by entries, presses and probes -------------
    let openCount = 0;
    let exposure = 0n;
    for (const [mint, tokens] of heldTokens) {
      if (tokens > 0n) {
        openCount += 1;
        exposure += heldCost.get(mint) ?? 0n;
      }
    }
    let freeSlots = limits.open - openCount;
    for (const [mint, c] of curves) {
      if (c.inFlight.length > 0 && (heldTokens.get(mint) ?? 0n) <= 0n) {
        freeSlots -= 1;
      }
    }
    const sizeFor = (c: Curve, want: bigint): bigint => {
      const byReserve = (c.reserve * BigInt(limits.bps)) / 10_000n;
      let size = want;
      if (byReserve < size) size = byReserve;
      if (cash - FEE_CUSHION < size) size = cash - FEE_CUSHION;
      if (EXPOSURE_CAP - exposure < size) size = EXPOSURE_CAP - exposure;
      return size;
    };

    // ---- press winners: one +50% add, never average down ----------
    if (elapsed <= LAST_BUY_AT) {
      for (const [mint, pos] of positions) {
        if (orders.length >= limits.perBatch) break;
        if (pos.leaving || pos.pressed || pos.cost <= 0n) continue;
        const c = curves.get(mint);
        if (!c || c.finished || !c.quote || c.inFlight.length > 0) continue;
        const mark = markOf(pos.tokens, c.quote);
        if (!atLeast(mark, pos.cost, 27n, 20n)) continue; // under 1.35x
        if (signedFlow(c, now, FADE_LOOKBACK) < PYRAMID_FLOW) continue;
        const size = sizeFor(c, pos.cost / 2n);
        if (size < COUNTED) continue;
        pos.pressed = true;
        exposure += size;
        buyOrder(c, mint, size, BUY_SLIP, "a");
      }
    }

    // ---- fresh entries on proven broad flow ------------------------
    for (const [mint, c] of curves) {
      if (orders.length >= limits.perBatch || freeSlots <= 0) break;
      if (elapsed > LAST_BUY_AT) break;
      if (c.finished || c.bornAt === null || !c.quote) continue;
      if ((heldTokens.get(mint) ?? 0n) > 0n) continue;
      if (c.inFlight.length > 0 || probes.has(mint)) continue;
      if (c.buysFilled >= ENTRIES_PER_COIN) continue;
      if (now - c.bornAt < AGE_MIN) continue;
      if (now - c.exitedAt < REENTRY_WAIT) continue;
      if (c.reserve < RESERVE_MIN || c.reserve > RESERVE_MAX) continue;

      // Summarise the trailing tape: who bought, who sold, and how
      // far price travelled while staying near its window high.
      let buySol = 0n;
      let sellSol = 0n;
      let buyCount = 0;
      let biggestBuy = 0n;
      let biggestSell = 0n;
      let firstPrice: Frac | null = null;
      let highPrice: Frac | null = null;
      let lastPrice: Frac | null = null;
      const wallets = new Set<string>();
      for (const p of c.tape) {
        if (p.slot <= now - LOOKBACK) {
          firstPrice = p.price;
          continue;
        }
        if (firstPrice === null) firstPrice = p.price;
        if (p.isBuy) {
          buySol += p.lamports;
          buyCount += 1;
          wallets.add(p.wallet);
          if (p.lamports > biggestBuy) biggestBuy = p.lamports;
        } else {
          sellSol += p.lamports;
          if (p.lamports > biggestSell) biggestSell = p.lamports;
        }
        if (highPrice === null || fracCmp(p.price, highPrice) > 0) {
          highPrice = p.price;
        }
        lastPrice = p.price;
      }
      if (buyCount < 6 || wallets.size < 5) continue;
      const inflow = buySol - sellSol;
      if (inflow < LADDER[LADDER.length - 1][0]) continue;
      if (buySol * 5n < sellSol * 8n) continue; // buys under 1.6x sells
      // Fake-breadth guards: a whale already dumping, or a single
      // wallet behind most of the buying, voids the signal.
      if (biggestSell > WHALE_SELL) continue;
      if (biggestBuy * 5n > buySol * 3n) continue;
      if (!firstPrice || !highPrice || !lastPrice) continue;
      // Up 8%..150% across the window, within 10% of its high:
      // momentum that has not already topped and rolled over.
      if (fracCmp(lastPrice, fracMul(firstPrice, 27n, 25n)) < 0) continue;
      if (fracCmp(lastPrice, fracMul(firstPrice, 5n, 2n)) > 0) continue;
      if (fracCmp(lastPrice, fracMul(highPrice, 9n, 10n)) < 0) continue;

      let want = LADDER[LADDER.length - 1][1];
      for (const [floor, stake] of LADDER) {
        if (inflow >= floor) {
          want = stake;
          break;
        }
      }
      for (const [depth, cap] of DEPTH_CAPS) {
        if (c.reserve < depth && want > cap) want = cap;
      }
      if (cash < BRAKE_CASH) want = want / 2n; // drawdown brake
      const size = sizeFor(c, want);
      if (size < COUNTED) continue;
      freeSlots -= 1;
      exposure += size;
      buyOrder(c, mint, size, BUY_SLIP, "b");
    }

    // ---- guardrail pacing ------------------------------------------
    // Behind pace on counted coins? Round-trip a 0.011 SOL probe on
    // the deepest live curve. The ~2.5% fee on a probe is cheap
    // insurance against ranking under every bar-meeting entry.
    const pace =
      elapsed <= 0
        ? 0
        : Math.min(PACE_COINS, Math.floor((PACE_COINS * elapsed) / PACE_BY));
    if (
      countedCoins.size < pace &&
      probes.size === 0 &&
      freeSlots > 0 &&
      orders.length < limits.perBatch
    ) {
      let deepest: string | null = null;
      let deepestReserve = 0n;
      for (const [mint, c] of curves) {
        if (c.finished || countedCoins.has(mint)) continue;
        if ((heldTokens.get(mint) ?? 0n) > 0n) continue;
        if (c.inFlight.length > 0) continue;
        if (c.reserve > deepestReserve) {
          deepestReserve = c.reserve;
          deepest = mint;
        }
      }
      if (deepest !== null) {
        const c = curves.get(deepest)!;
        const size = sizeFor(c, PROBE);
        if (size >= COUNTED) {
          probes.set(deepest, false);
          buyOrder(c, deepest, size, SELL_SLIP, "q");
        }
      }
    }

    process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
  });
}

run();
