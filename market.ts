// market.ts — public market data (predicted.gg provides no quotes).
// Kraken public OHLC needs no key; predicted.gg FX fills are on Kraken/
// Massive, so Kraken quotes are the closest free signal source.
//   GET {base}/0/public/OHLC?pair=EURUSD&interval=60
// Also: FX session clock. Market open Sun 17:00 -> Fri 17:00 New York,
// plus the New Year closure Thu 2026-12-31 17:00 ET -> Sun 2027-01-03
// 17:00 ET stated in the bounty text. Scoring splits end 17:00 ET daily.
export interface MarketCfg { baseUrl: string; interval: string; limit: number }

export function marketCfgFromEnv(env: Record<string, string | undefined> = process.env): MarketCfg {
  return {
    baseUrl: env.MARKET_BASE_URL ?? "https://api.kraken.com",
    interval: env.MARKET_INTERVAL ?? "60", // Kraken interval is minutes
    limit: Number(env.MARKET_LIMIT ?? 200),
  };
}

/**
 * predicted.gg FX symbol -> Kraken pair. Live symbols carry a venue
 * suffix (EUR-USD.KRAKEN / USD-JPY.MASSIVE_FX, measured 2026-12-30);
 * strip .KRAKEN/.MASSIVE_FX, then join the pair (EURUSD / USDJPY).
 */
export function krakenPair(symbol: string): string {
  const m: RegExpMatchArray | null = symbol.match(/^([A-Z]{3})-([A-Z]{3})\.(?:KRAKEN|MASSIVE_FX)$/);
  if (!m) throw new Error(`unsupported FX symbol for quotes: ${symbol} (expected e.g. EUR-USD.KRAKEN)`);
  return `${m[1]}${m[2]}`;
}

/** Fetch hourly closes for one FX symbol (last, still-forming candle dropped). */
export async function fetchCloses(symbol: string, cfg: MarketCfg): Promise<number[]> {
  const url: string = `${cfg.baseUrl}/0/public/OHLC?pair=${encodeURIComponent(krakenPair(symbol))}&interval=${cfg.interval}`;
  const res: Response = await fetch(url, { headers: { "user-agent": "steady-forex-bot/1.0" } });
  if (!res.ok) throw new Error(`market data ${symbol}: HTTP ${res.status}`);
  const body: unknown = await res.json();
  const rec: Record<string, unknown> = (body ?? {}) as Record<string, unknown>;
  const errs: unknown = rec.error;
  if (Array.isArray(errs) && errs.length > 0) throw new Error(`market data ${symbol}: kraken ${errs.join(",")}`);
  const result: Record<string, unknown> = (rec.result ?? {}) as Record<string, unknown>;
  const key: string | undefined = Object.keys(result).find((k: string) => k !== "last");
  const rows: unknown = key ? result[key] : undefined;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`market data ${symbol}: empty response`);
  // Kraken OHLC row: [time, open, high, low, close, vwap, volume, count]
  let closes: number[] = rows.map((r: unknown) => Number((r as unknown[])[4]));
  if (closes.length > 2) closes = closes.slice(0, -1); // drop forming candle
  closes = closes.slice(-cfg.limit);
  if (closes.some((c: number) => !(c > 0))) throw new Error(`market data ${symbol}: non-positive close`);
  return closes;
}

export async function fetchAllCloses(symbols: string[], cfg: MarketCfg): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = {};
  for (const s of symbols) out[s] = await fetchCloses(s, cfg);
  return out;
}

// ---------- FX session clock (America/New_York) ----------
const NY_FMT: Intl.DateTimeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", weekday: "short", hour: "numeric",
  hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
});

export interface NyParts { weekday: string; hour: number; dateKey: string }
export function nyParts(d: Date): NyParts {
  const parts: Record<string, string> = {};
  for (const p of NY_FMT.formatToParts(d)) parts[p.type] = p.value;
  return { weekday: parts.weekday, hour: Number(parts.hour) % 24, dateKey: `${parts.year}-${parts.month}-${parts.day}` };
}

/** New Year closure from the bounty text (ET wall-clock bounds as UTC ms). */
const NYE_CLOSE_MS: number = Date.parse("2026-12-31T22:00:00Z"); // Dec 31 17:00 ET
const NYE_OPEN_MS: number = Date.parse("2027-01-03T22:00:00Z");  // Jan  3 17:00 ET

/** True when the FX market is open: Sun 17:00 ET -> Fri 17:00 ET, minus NYE. */
export function isFxOpen(d: Date): boolean {
  const t: number = d.getTime();
  if (t >= NYE_CLOSE_MS && t < NYE_OPEN_MS) return false;
  const { weekday, hour }: NyParts = nyParts(d);
  if (weekday === "Sat") return false;
  if (weekday === "Sun") return hour >= 17;
  if (weekday === "Fri") return hour < 17;
  return true;
}

/** Scoring day key: splits end 17:00 ET, so >=17:00 belongs to next day. */
export function fxDayKey(d: Date): string {
  const { hour, dateKey }: NyParts = nyParts(d);
  if (hour < 17) return dateKey;
  return nyParts(new Date(d.getTime() + 24 * 3600000)).dateKey;
}

/** Trading hours between now and deadline (15-min steps, session-aware). */
export function tradingHoursLeft(now: Date, deadlineMs: number): number {
  let open: number = 0;
  for (let t: number = now.getTime(); t < deadlineMs; t += 900000) {
    if (isFxOpen(new Date(t))) open += 0.25;
  }
  return open;
}
