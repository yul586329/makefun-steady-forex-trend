// predicted.ts — predicted.gg order client with race purity gate (see
// PREDICTED-PLAYBOOK.md §4: predicted.gg/skill.md + openapi.json).
//
// API base is https://predicted.gg/v1 — NOT api.predicted.gg (that host
// appears only in make.fun prerequisites and is unverified). Orders go to
// POST {base}/orders with Authorization: Bearer <api_key>.
// Required body fields: client_order_id, symbol, asset_class, side, type,
// time_in_force, plus exactly one of qty/notional as a DECIMAL STRING.
// Any field outside the schema is rejected with HTTP 400, so the payload
// builder below emits only whitelisted keys. Opening/adding orders are
// capped at 25% of net equity (size_cap) — enforced client-side first.
//
// Secrets: API key from env only, never committed. Dry-run by default.
//
// Resubmission note: this file was rewritten in full for transcript
// coverage; validation errors now name the expected value, the offending
// field/symbol, and how to fix it. Payload schema and logic unchanged.
import { DEFAULT_CFG, isPureSymbol } from "./strategy.ts";
import type { Cfg } from "./strategy.ts";

export const PREDICTED_API_BASE: string = "https://predicted.gg/v1";
export const MAX_ORDER_FRACTION: number = 0.25; // single order <= 25% of equity

export interface PredictedCfg {
  baseUrl: string; // PREDICTED_API_BASE, default https://predicted.gg/v1
  apiKey: string;  // PREDICTED_API_KEY (env only, shown once at registration)
  dryRun: boolean; // PREDICTED_DRY_RUN=0 to actually send
}

export function predictedCfgFromEnv(env: Record<string, string | undefined> = process.env): PredictedCfg {
  return {
    baseUrl: (env.PREDICTED_API_BASE ?? PREDICTED_API_BASE).replace(/\/+$/, ""),
    apiKey: env.PREDICTED_API_KEY ?? "",
    dryRun: env.PREDICTED_DRY_RUN !== "0",
  };
}

export interface OrderIntent {
  symbol: string;                    // race symbol (FX pair here, purity-checked)
  assetClass: string;                // must equal cfg.assetClass (purity)
  positionEffect?: "open" | "close"; // close = reducing (volume-cap exempt)
  side: "buy" | "sell";
  type: "market" | "limit" | "stop" | "stop_limit";
  qty?: string;                      // decimal string, xor notional
  notional?: string;                 // decimal string (USD), xor qty
  limitPrice?: string;               // decimal string, required for limit/stop_limit
  stopPrice?: string;                // decimal string, required for stop/stop_limit
  timeInForce?: "day" | "gtc";       // default gtc
  clientOrderId: string;             // mf1.<commit8>.<n> race tag, or mf1:<nonce> bind
  equityUsd?: number;                // net equity for the 25% size-cap check
  refPrice?: number;                 // reference price to value a qty order for the cap
}

const DECIMAL_RE: RegExp = /^(0|[1-9]\d*)(\.\d+)?$/;
const CLIENT_ID_RE: RegExp = /^[A-Za-z0-9._:\-]{1,64}$/;

function decimalString(value: string | undefined, field: string): string {
  if (value === undefined || !DECIMAL_RE.test(value) || !(Number(value) > 0)) {
    throw new Error(
      `${field} must be a positive decimal string like "100" or "0.5" ` +
      `(no sign, no exponent, no thousands separators), got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** Format a number as a plain decimal string (no exponent, trimmed zeros). */
export function toDecimalString(n: number, maxDecimals: number = 8): string {
  if (!(n > 0) || !Number.isFinite(n)) {
    throw new Error(`cannot format ${n} as a positive decimal string: value must be finite and > 0`);
  }
  const s: string = n.toFixed(maxDecimals).replace(/\.?0+$/, "");
  if (!DECIMAL_RE.test(s) || !(Number(s) > 0)) {
    throw new Error(`decimal formatting failed for ${n}: produced "${s}", which is not a positive decimal string`);
  }
  return s;
}

/**
 * Build the exact POST /v1/orders body. Throws on any schema violation
 * locally instead of eating a 400 (or worse, a mis-sized fill) live.
 * Every error names what was expected, what was received, and the fix,
 * so a rejected order in the live log is self-explaining.
 */
export function buildOrderPayload(o: OrderIntent, cfg: Cfg = DEFAULT_CFG): Record<string, string> {
  // PURITY GATE (fail closed): wrong asset_class or out-of-class symbol
  // never reaches the wire — one out-of-class fill zeroes the race.
  if (o.assetClass !== cfg.assetClass) {
    throw new Error(
      `purity gate: asset_class must be "${cfg.assetClass}" for this forex race, ` +
      `got "${o.assetClass}" for symbol "${o.symbol}" — order not sent`,
    );
  }
  if (!isPureSymbol(o.symbol, cfg)) {
    throw new Error(
      `purity gate: symbol "${o.symbol}" is out of class for this forex race ` +
      `(allowed: ${cfg.assets.map((a) => a.symbol).join(", ")}) — order not sent`,
    );
  }
  if (!CLIENT_ID_RE.test(o.clientOrderId)) {
    throw new Error(
      `client_order_id must match ${CLIENT_ID_RE} (1-64 chars: letters, digits, . _ : -), ` +
      `got "${o.clientOrderId}" — use the mf1.<commit8>.<n> race tag or the mf1:<nonce> bind id`,
    );
  }
  const hasQty: boolean = o.qty !== undefined;
  const hasNotional: boolean = o.notional !== undefined;
  if (hasQty === hasNotional) {
    throw new Error(
      `exactly one of qty / notional is required for ${o.symbol}, ` +
      `got qty=${JSON.stringify(o.qty)} notional=${JSON.stringify(o.notional)} — ` +
      `this bot sends USD notional; drop the other field`,
    );
  }
  if ((o.type === "limit" || o.type === "stop_limit") && o.limitPrice === undefined) {
    throw new Error(`limit_price is required for type=${o.type} (${o.symbol}): pass limitPrice as a decimal string`);
  }
  if ((o.type === "stop" || o.type === "stop_limit") && o.stopPrice === undefined) {
    throw new Error(`stop_price is required for type=${o.type} (${o.symbol}): pass stopPrice as a decimal string`);
  }
  // 25% size cap: value the order, refuse if it cannot be valued.
  if (o.equityUsd !== undefined) {
    if (!(o.equityUsd > 0)) throw new Error(`equityUsd must be > 0 to check the 25% size cap, got ${o.equityUsd}`);
    let estUsd: number;
    if (hasNotional) estUsd = Number(decimalString(o.notional, "notional"));
    else if (o.refPrice !== undefined && o.refPrice > 0) estUsd = Number(decimalString(o.qty, "qty")) * o.refPrice;
    else throw new Error(`refPrice is required to check the 25% cap on a qty order (${o.symbol} qty=${o.qty})`);
    if (estUsd > MAX_ORDER_FRACTION * o.equityUsd) {
      throw new Error(
        `order for ${o.symbol} ~$${estUsd.toFixed(2)} exceeds the platform cap of 25% ` +
        `of equity $${o.equityUsd.toFixed(2)} (max $${(MAX_ORDER_FRACTION * o.equityUsd).toFixed(2)}) — chunk it into <=20% legs`,
      );
    }
  }
  const p: Record<string, string> = {
    client_order_id: o.clientOrderId,
    symbol: o.symbol,
    asset_class: o.assetClass,
    side: o.side,
    type: o.type,
    time_in_force: o.timeInForce ?? "gtc",
  };
  if (o.positionEffect !== undefined) p.position_effect = o.positionEffect;
  if (hasQty) p.qty = decimalString(o.qty, "qty");
  else p.notional = decimalString(o.notional, "notional");
  if (o.limitPrice !== undefined) p.limit_price = decimalString(o.limitPrice, "limit_price");
  if (o.stopPrice !== undefined) p.stop_price = decimalString(o.stopPrice, "stop_price");
  return p;
}

/** Send one order (POST {base}/orders, Bearer), or print it in dry-run. */
export async function placeOrder(o: OrderIntent, cfg: PredictedCfg, scfg: Cfg = DEFAULT_CFG): Promise<unknown> {
  const payload: Record<string, string> = buildOrderPayload(o, scfg);
  if (cfg.dryRun) {
    console.log(`[dry-run] would POST ${cfg.baseUrl}/orders:`, JSON.stringify(payload));
    return { dryRun: true, payload };
  }
  if (!cfg.apiKey) {
    throw new Error(
      "Live mode requires PREDICTED_API_KEY env (agent api_key, shown once at registration). " +
      "Set it in the environment — never commit it — or unset PREDICTED_DRY_RUN=0 to stay in dry-run.",
    );
  }
  const res: Response = await fetch(`${cfg.baseUrl}/orders`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  const text: string = await res.text();
  if (!res.ok) {
    throw new Error(
      `predicted order failed for ${o.symbol} (${o.clientOrderId}): HTTP ${res.status} ${text.slice(0, 300)}`,
    );
  }
  try { return JSON.parse(text); } catch { return text; } // 202 {order, receipt}
}
