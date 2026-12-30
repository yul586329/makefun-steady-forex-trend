// selftest.ts — deterministic assertions + Monte-Carlo replay (no network).
// Run: node main.ts --selftest   (Node >=22.6 type-stripping; no dependencies)
import {
  DEFAULT_CFG, annVol, base32, bindNonce, bindOrderSpec, certaintyEquiv,
  isPureSymbol, mppm, pacingDelta, raceTag, rebalanceOrders, targetWeights,
  trendScore,
} from "./strategy.ts";
import { buildOrderPayload, predictedCfgFromEnv, toDecimalString } from "./predicted.ts";
import { fxDayKey, isFxOpen, krakenPair, tradingHoursLeft } from "./market.ts";

let passed: number = 0;
function ok(cond: boolean, name: string): void {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed++; console.log(`  ok ${name}`);
}
function approx(a: number, b: number, tol: number, name: string): void {
  ok(Math.abs(a - b) <= tol, `${name} (${a.toFixed(4)} ~= ${b})`);
}
function throws(fn: () => unknown): boolean {
  try { fn(); return false; } catch { return true; }
}

// seeded RNG (mulberry32) + gaussian
function rng(seed: number): () => number {
  let s: number = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t: number = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r: () => number): number {
  let u: number = 0; while (u === 0) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

const SYMS: string[] = DEFAULT_CFG.assets.map((a) => a.symbol);
const WARM: number = 200;
const FEE: number = 0.0001; // ASSUMPTION 1bp/side all-in (spread+fee; competitor ~0.2bp fee, official 待核)

interface SimResult { mppm: number; totalRet: number; maxDD: number; fills: number; turnover: number; worstDay: number }

/** Replay `hours` of synthetic FX trading hours (24h = one scoring day). */
function simulate(seed: number, hours: number, cfg = DEFAULT_CFG, buyHoldEur: boolean = false): SimResult {
  const r: () => number = rng(seed);
  // hourly vols ~6-9%/yr majors; EUR/GBP share a USD factor, JPY partly inverse
  const volH: Record<string, number> = { [SYMS[0]]: 0.00045, [SYMS[1]]: 0.00055, [SYMS[2]]: 0.00050 };
  const beta: Record<string, number> = { [SYMS[0]]: -1, [SYMS[1]]: -1.1, [SYMS[2]]: 0.8 }; // vs USD factor
  const price: Record<string, number> = { [SYMS[0]]: 1.08, [SYMS[1]]: 1.27, [SYMS[2]]: 155 };
  const closes: Record<string, number[]> = { [SYMS[0]]: [], [SYMS[1]]: [], [SYMS[2]]: [] };
  let regime: number = 0; // USD drift, switches daily
  const stepPrices = (h: number): Record<string, number> => {
    if (h % 24 === 0) { const u: number = r(); regime = u < 0.4 ? 0.00006 : u < 0.7 ? -0.00006 : 0; }
    const common: number = gauss(r);
    const rets: Record<string, number> = {};
    for (const s of SYMS) {
      const shock: number = volH[s] * (0.7 * common * Math.sign(beta[s]) + 0.71 * gauss(r));
      const ret: number = regime * beta[s] + shock;
      rets[s] = ret; price[s] *= Math.exp(ret); closes[s].push(price[s]);
    }
    return rets;
  };
  for (let h = 0; h < WARM; h++) stepPrices(h);

  let equity: number = 1, peak: number = 1, maxDD: number = 0, fills: number = 0, turnover: number = 0;
  let weights: Record<string, number> = { [SYMS[0]]: 0, [SYMS[1]]: 0, [SYMS[2]]: 0 };
  const daily: number[] = [];
  let dayStartEquity: number = 1;
  for (let h = 0; h < hours; h++) {
    const dayPnl: number = equity / dayStartEquity - 1;
    const dd: number = 1 - equity / peak;
    let target: Record<string, number>;
    if (buyHoldEur) target = { [SYMS[0]]: 1, [SYMS[1]]: 0, [SYMS[2]]: 0 };
    else {
      const plan = targetWeights(closes, {
        dayPnlFrac: dayPnl, drawdownFrac: dd, fillsSoFar: fills, hoursLeftInWindow: hours - h,
      }, cfg);
      target = { ...plan.weights };
      const pd: number = pacingDelta(fills, h, hours - h, cfg);
      if (pd !== 0) target[SYMS[0]] = Math.min(cfg.assets[0].cap, Math.max(-cfg.assets[0].cap, target[SYMS[0]] + pd));
    }
    const guardBreach: boolean = dayPnl <= -cfg.dayLossSoft || dayPnl >= cfg.dayProfitLock || dd >= cfg.weekDrawdownStop;
    const force: Set<string> = !buyHoldEur && pacingDelta(fills, h, hours - h, cfg) !== 0 ? new Set([SYMS[0]]) : new Set();
    const orders = (buyHoldEur && h > 0) || (h % 6 !== 0 && !guardBreach && force.size === 0)
      ? [] : rebalanceOrders(weights, target, cfg, force);
    for (const o of orders) {
      equity *= 1 - FEE * Math.abs(o.deltaWeight);
      turnover += Math.abs(o.deltaWeight);
      fills += cfg.slices;
      weights[o.symbol] = target[o.symbol];
    }
    const rets: Record<string, number> = stepPrices(WARM + h); // return AFTER decision
    let pnl: number = 0;
    for (const s of SYMS) pnl += weights[s] * (Math.exp(rets[s]) - 1);
    equity *= 1 + pnl;
    peak = Math.max(peak, equity); maxDD = Math.max(maxDD, 1 - equity / peak);
    if ((h + 1) % 24 === 0) { daily.push(equity / dayStartEquity - 1); dayStartEquity = equity; }
  }
  if (hours % 24 !== 0) daily.push(equity / dayStartEquity - 1);
  return { mppm: mppm(daily, cfg.gamma, cfg.periodsPerYear), totalRet: equity - 1, maxDD, fills, turnover, worstDay: Math.min(...daily) };
}

/** Worst case for fills: dead-flat market, `hours` trading hours left. */
function flatMarketFills(hours: number): number {
  const flat: number[] = Array.from({ length: 200 }, () => 1.08);
  const closes: Record<string, number[]> = { [SYMS[0]]: flat, [SYMS[1]]: flat, [SYMS[2]]: flat };
  let weights: Record<string, number> = { [SYMS[0]]: 0, [SYMS[1]]: 0, [SYMS[2]]: 0 };
  let fills: number = 0;
  for (let h = 0; h < hours; h++) {
    const plan = targetWeights(closes, { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: fills, hoursLeftInWindow: hours - h });
    const target: Record<string, number> = { ...plan.weights };
    const pd: number = pacingDelta(fills, h, hours - h);
    if (pd !== 0) target[SYMS[0]] = Math.min(DEFAULT_CFG.assets[0].cap, Math.max(-DEFAULT_CFG.assets[0].cap, target[SYMS[0]] + pd));
    const force: Set<string> = pd !== 0 ? new Set([SYMS[0]]) : new Set();
    const orders = (h % 6 !== 0 && force.size === 0) ? [] : rebalanceOrders(weights, target, DEFAULT_CFG, force);
    for (const o of orders) { fills += 1; weights[o.symbol] = target[o.symbol]; }
  }
  return fills;
}

export function runSelfTest(): void {
  console.log("== unit assertions ==");
  const up: number[] = Array.from({ length: 200 }, (_, i) => 1.08 * Math.pow(1.0004, i));
  const down: number[] = Array.from({ length: 200 }, (_, i) => 1.08 * Math.pow(0.9996, i));
  const flat: number[] = Array.from({ length: 200 }, () => 1.08);
  ok(trendScore(up, 260) > 0.5, `uptrend score high (${trendScore(up, 260).toFixed(2)})`);
  ok(trendScore(down, 260) < -0.5, `downtrend score short (${trendScore(down, 260).toFixed(2)})`);
  ok(Math.abs(trendScore(flat, 260)) < 0.15, "flat score in deadband");
  ok(trendScore([1, 2, 3], 260) === 0, "insufficient history -> flat");
  ok(annVol(up, 48, 260) < 0.05, "annVol of smooth series is small");

  // MPPM annualizes over 260 FX trading days (bounty spec), not 365
  approx(mppm(Array(5).fill(0.0008), 10, 260), 0.2079, 0.01, "MPPM steady +0.08%/day (260)");
  approx(mppm([-0.01, 0, 0, 0, 0], 10, 260), -0.5419, 0.01, "MPPM one -1% day (260)");
  ok(certaintyEquiv(0.0003, 0.005) > certaintyEquiv(0.0006, 0.01),
    "gamma=10: doubling past optimal scale lowers certainty-equivalent (sizing rationale)");

  const closesUp: Record<string, number[]> = { [SYMS[0]]: up, [SYMS[1]]: up, [SYMS[2]]: down };
  const plan = targetWeights(closesUp, { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: 0, hoursLeftInWindow: 100 });
  ok(plan.gross <= DEFAULT_CFG.maxGross + 1e-9, `gross cap respected (${(plan.gross * 100).toFixed(1)}% <= 80%)`);
  for (const a of DEFAULT_CFG.assets) ok(Math.abs(plan.weights[a.symbol]) <= a.cap + 1e-9, `${a.symbol} cap respected`);
  ok(plan.weights[SYMS[2]] < 0, "downtrend pair is short");

  const locked = targetWeights(closesUp, { dayPnlFrac: 0.01, drawdownFrac: 0, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(locked.reason === "day-profit-lock" && locked.gross <= plan.gross * 0.3, "day profit lock scales down");
  const stopped = targetWeights(closesUp, { dayPnlFrac: -0.01, drawdownFrac: 0, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(stopped.gross === 0 && stopped.reason === "day-loss-hard-stop", "day loss hard stop -> flat");
  const ddStop = targetWeights(closesUp, { dayPnlFrac: 0, drawdownFrac: 0.02, fillsSoFar: 20, hoursLeftInWindow: 100 });
  ok(ddStop.gross === 0, "week drawdown stop -> flat");
  const micro = targetWeights({ [SYMS[0]]: flat, [SYMS[1]]: flat, [SYMS[2]]: flat },
    { dayPnlFrac: 0, drawdownFrac: 0, fillsSoFar: 0, hoursLeftInWindow: 100 });
  ok(micro.gross > 0 && micro.gross <= 0.01, `all-flat still keeps micro probe (${(micro.gross * 100).toFixed(2)}%)`);

  // FX session clock (ET): weekday/weekend/New Year closure/day split
  ok(isFxOpen(new Date("2026-12-30T15:00:00Z")), "Wed 10:00 ET open");
  ok(!isFxOpen(new Date("2026-12-31T22:30:00Z")), "Dec 31 17:30 ET closed (New Year)");
  ok(!isFxOpen(new Date("2027-01-01T15:00:00Z")), "Jan 1 closed");
  ok(!isFxOpen(new Date("2027-01-02T15:00:00Z")), "Saturday closed");
  ok(!isFxOpen(new Date("2027-01-03T21:00:00Z")), "Sun 16:00 ET still closed");
  ok(isFxOpen(new Date("2027-01-03T22:30:00Z")), "Sun 17:30 ET reopened");
  ok(isFxOpen(new Date("2027-01-04T21:00:00Z")), "Mon 16:00 ET open (deadline day)");
  ok(fxDayKey(new Date("2026-12-30T21:00:00Z")) === "2026-12-30", "16:00 ET belongs to same scoring day");
  ok(fxDayKey(new Date("2026-12-30T23:00:00Z")) === "2026-12-31", "18:00 ET belongs to next scoring day");
  const thl: number = tradingHoursLeft(new Date("2026-12-30T17:00:00Z"), Date.parse("2027-01-04T22:00:00Z"));
  ok(thl > 50 && thl < 56, `trading hours Dec30 12ET->deadline = ${thl.toFixed(1)} (NYE+weekend excluded)`);

  ok(raceTag("ABCDEF12", 7) === "mf1.abcdef12.7", "race tag format mf1.<commit8>.<n>");
  ok(throws(() => raceTag("xyz", 1)), "race tag rejects non-hex commit8");

  // PURITY: forex only (live venue-suffixed symbols, measured 2026-12-30)
  ok(SYMS.join(",") === "EUR-USD.KRAKEN,GBP-USD.KRAKEN,USD-JPY.MASSIVE_FX", `FX symbols (${SYMS.join(",")})`);
  ok(SYMS.every((s) => isPureSymbol(s)), "all traded symbols pure");
  ok(!isPureSymbol("BTC-USD.KRAKEN") && !isPureSymbol("EUR-USD"), "crypto / bare unsuffixed symbol is OUT of class");
  ok(!isPureSymbol("BTC-PERP.HYPERLIQUID") && !isPureSymbol("AUD-USD.KRAKEN"), "perp / unlisted pair rejected by purity");
  ok(krakenPair("EUR-USD.KRAKEN") === "EURUSD" && krakenPair("GBP-USD.KRAKEN") === "GBPUSD"
    && krakenPair("USD-JPY.MASSIVE_FX") === "USDJPY", "quote pairs strip venue suffix, map to Kraken");
  ok(throws(() => krakenPair("BTC-PERP.HYPERLIQUID")), "quote mapper rejects perp symbol");

  const nonce: string = bindNonce("predicted-forex-week-01", "acct-test", "agt_test");
  ok(/^mf1:[a-z2-7]{40}$/.test(nonce), `bind nonce mf1:+40 lowercase base32 (${nonce})`);
  ok(nonce === bindNonce("predicted-forex-week-01", "acct-test", "agt_test"), "bind nonce deterministic");
  ok(nonce !== bindNonce("predicted-perps-week-01", "acct-test", "agt_test"), "bind nonce depends on slug");
  ok(throws(() => bindNonce("predicted-forex-week-01", "", "agt_test")), "bind nonce rejects missing makefunAccountId");
  ok(base32(Buffer.from("hello")) === "NBSWY3DP", "base32 RFC4648 vector");
  const bind: Record<string, string> = bindOrderSpec("predicted-forex-week-01", "acct-test", "agt_test");
  ok(bind.client_order_id === nonce && bind.symbol === "EUR-USD" && bind.asset_class === "fx"
    && bind.side === "buy" && bind.type === "limit" && bind.time_in_force === "gtc"
    && bind.qty === "100" && bind.limit_price === "0.5" && Object.keys(bind).length === 8,
    "bind order in-class FX, far below touch, exact schema");

  const payload: Record<string, string> = buildOrderPayload({
    symbol: SYMS[0], assetClass: "fx", positionEffect: "open", side: "buy", type: "market", notional: "25000",
    clientOrderId: raceTag("abcdef12", 1), equityUsd: 100000,
  });
  ok(payload.client_order_id === "mf1.abcdef12.1" && payload.asset_class === "fx"
    && payload.position_effect === "open" && payload.notional === "25000" && !("qty" in payload),
    "order payload FX notional, tagged, decimal string");
  ok(throws(() => buildOrderPayload({
    symbol: "BTC-USD.KRAKEN", assetClass: "fx", side: "buy", type: "market", notional: "1000",
    clientOrderId: "mf1.abcdef12.2", equityUsd: 100000,
  })), "crypto order rejected client-side (purity fail-closed)");
  ok(throws(() => buildOrderPayload({
    symbol: SYMS[0], assetClass: "crypto", side: "buy", type: "market", notional: "1000",
    clientOrderId: "mf1.abcdef12.3", equityUsd: 100000,
  })), "wrong asset_class rejected");
  ok(throws(() => buildOrderPayload({
    symbol: SYMS[0], assetClass: "fx", side: "buy", type: "market", qty: "1000", notional: "1000",
    clientOrderId: "mf1.abcdef12.4",
  })), "qty+notional together rejected");
  ok(throws(() => buildOrderPayload({
    symbol: SYMS[0], assetClass: "fx", side: "buy", type: "market", notional: "30000",
    clientOrderId: "mf1.abcdef12.5", equityUsd: 100000,
  })), "single order >25% of equity rejected (cap 35% enters in legs)");
  ok(toDecimalString(1234.567, 2) === "1234.57", "decimal string formatting, no exponent");
  ok(predictedCfgFromEnv({}).baseUrl === "https://predicted.gg/v1", "API base predicted.gg/v1 (not api.predicted.gg)");
  ok(predictedCfgFromEnv({}).dryRun === true, "predicted client defaults to dry-run");

  // fills pacing: session-aware, deadline-aware heartbeat
  ok(pacingDelta(14, 24, 100) === 0, "pacing stops at minFills=14");
  ok(pacingDelta(0, 5, 200) === 0, "pacing quiet off-schedule with slack");
  ok(pacingDelta(0, 12, 200) !== 0, "pacing heartbeat at 12 trading-hours with slack");
  ok(pacingDelta(0, 4, 60) !== 0, "pacing urgent 4h cadence near deadline");
  const flat72: number = flatMarketFills(72);
  ok(flat72 >= 12, `flat market, 72 trading-hours left: ${flat72} fills >= 12`);
  const flat53: number = flatMarketFills(53);
  ok(flat53 >= 12, `flat market, 53 trading-hours left (late start): ${flat53} fills >= 12`);
  const flat120: number = flatMarketFills(120);
  ok(flat120 >= 12, `flat market, full 5 trading days: ${flat120} fills >= 12`);

  console.log("== Monte-Carlo replay: 200 synthetic paths (fee assumption 1bp/side) ==");
  const variants: [string, SimResult[]][] = [
    ["this bot 5d (gross<=80%, vol-target 6%, 6h rebalance)", []],
    ["this bot 72 trading-hours left (part-run start)", []],
    ["smaller (gross<=50%, vol-target 4%)", []],
    ["buy&hold EUR-USD.KRAKEN 100%", []],
  ];
  for (let seed = 1; seed <= 200; seed++) {
    variants[0][1].push(simulate(seed, 120));
    variants[1][1].push(simulate(seed, 72));
    variants[2][1].push(simulate(seed, 120, { ...DEFAULT_CFG, maxGross: 0.50, targetAnnVol: 0.04,
      assets: DEFAULT_CFG.assets.map((a) => ({ ...a, cap: a.cap * 0.65 })) }));
    variants[3][1].push(simulate(seed, 120, DEFAULT_CFG, true));
  }
  const med = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  for (const [name, rs] of variants) {
    console.log(
      `  ${name}: median MPPM ${med(rs.map((x) => x.mppm)).toFixed(3)}, P90 MPPM ${[...rs.map((x) => x.mppm)].sort((a, b) => a - b)[Math.floor(rs.length * 0.9)].toFixed(3)}, ` +
      `MPPM>0 ${(100 * rs.filter((x) => x.mppm > 0).length / rs.length).toFixed(0)}%, ` +
      `median ret ${(100 * med(rs.map((x) => x.totalRet))).toFixed(2)}%, ` +
      `median maxDD ${(100 * med(rs.map((x) => x.maxDD))).toFixed(2)}%, ` +
      `median worstDay ${(100 * med(rs.map((x) => x.worstDay))).toFixed(2)}%, ` +
      `median fills ${med(rs.map((x) => x.fills))}, min fills ${Math.min(...rs.map((x) => x.fills))}, ` +
      `median turnover ${med(rs.map((x) => x.turnover)).toFixed(2)}x`,
    );
  }
  ok(variants[0][1].every((x) => x.fills >= 12), "fills >= 12 on every 5d simulated path");
  ok(variants[1][1].every((x) => x.fills >= 12), "fills >= 12 on every 72h-left simulated path");
  ok(med(variants[0][1].map((x) => x.maxDD)) < med(variants[3][1].map((x) => x.maxDD)), "maxDD below buy&hold EUR");
  console.log(`SELFTEST PASS (${passed} assertions)`);
}
