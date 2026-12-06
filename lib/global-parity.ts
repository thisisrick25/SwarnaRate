import type { GlobalParityData, ScraperLogEntry } from '@/lib/types';

const TROY_OZ_IN_GRAMS = 31.1034768;
const INDIA_CUSTOMS_DUTY_PCT = 6; // 5% Basic Customs Duty + 1% AIDC
const GLOBAL_PARITY_TTL_MS = 15 * 1000;

export interface GlobalSpotSnapshot {
  goldUsdPerOz: number | null;
  silverUsdPerOz: number | null;
  usdInr: number | null;
  updatedAt: number;
  logs: ScraperLogEntry[];
}

interface ParityCache {
  data: GlobalSpotSnapshot;
  expiresAt: number;
}

let parityCache: ParityCache | null = null;
let parityInFlight: Promise<GlobalSpotSnapshot> | null = null;

async function fetchYahooLastPrice(
  symbol: string
): Promise<{ price: number | null; status: number; latencyMs: number; err?: string }> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?range=1d&interval=15m`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: 'application/json',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(4500),
    });
    const latencyMs = Date.now() - started;
    if (res.status !== 200) {
      return {
        price: null,
        status: res.status,
        latencyMs,
        err: `HTTP ${res.status}`,
      };
    }
    const payload = (await res.json()) as {
      chart?: {
        result?: Array<{
          meta?: { regularMarketPrice?: number };
        }>;
      };
    };
    const price = payload?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (typeof price === 'number' && Number.isFinite(price) && price > 0) {
      return { price, status: res.status, latencyMs };
    }
    return {
      price: null,
      status: res.status,
      latencyMs,
      err: 'Missing regularMarketPrice',
    };
  } catch (err) {
    return {
      price: null,
      status: 0,
      latencyMs: Date.now() - started,
      err: err instanceof Error ? err.message : 'Fetch error',
    };
  }
}

export async function getGlobalSpotSnapshot(): Promise<GlobalSpotSnapshot> {
  if (parityCache && Date.now() < parityCache.expiresAt) {
    return parityCache.data;
  }

  if (parityInFlight) {
    return parityInFlight;
  }

  parityInFlight = (async () => {
    try {
      const now = Date.now();
      const [gc, si, fx] = await Promise.all([
        fetchYahooLastPrice('GC=F'),
        fetchYahooLastPrice('SI=F'),
        fetchYahooLastPrice('USDINR=X'),
      ]);

      const logs: ScraperLogEntry[] = [];
      if (gc.price && fx.price) {
        logs.push({
          t: now,
          site: 'COMEX GC=F / USDINR',
          ok: true,
          latencyMs: Math.max(gc.latencyMs, fx.latencyMs),
          httpStatus: gc.status,
          msg: `Gold $${gc.price.toFixed(2)}/oz · USD/INR ₹${fx.price.toFixed(2)}`,
        });
      } else {
        logs.push({
          t: now,
          site: 'COMEX GC=F / USDINR',
          ok: false,
          latencyMs: Math.max(gc.latencyMs, fx.latencyMs),
          httpStatus: gc.status || fx.status || undefined,
          reason: gc.err || fx.err || 'Parity feed unavailable',
          msg: `Global spot parity error: ${gc.err || fx.err || 'unavailable'}`,
        });
      }

      if (si.price && fx.price) {
        logs.push({
          t: now,
          site: 'COMEX SI=F / USDINR',
          ok: true,
          latencyMs: Math.max(si.latencyMs, fx.latencyMs),
          httpStatus: si.status,
          msg: `Silver $${si.price.toFixed(2)}/oz · USD/INR ₹${fx.price.toFixed(2)}`,
        });
      } else if (!si.price) {
        logs.push({
          t: now,
          site: 'COMEX SI=F / USDINR',
          ok: false,
          latencyMs: Math.max(si.latencyMs, fx.latencyMs),
          httpStatus: si.status || undefined,
          reason: si.err || 'Parity feed unavailable',
          msg: `Global silver spot error: ${si.err || 'unavailable'}`,
        });
      }

      const data: GlobalSpotSnapshot = {
        goldUsdPerOz: gc.price,
        silverUsdPerOz: si.price,
        usdInr: fx.price,
        updatedAt: now,
        logs,
      };

      parityCache = {
        data,
        expiresAt:
          Date.now() + (gc.price && fx.price ? GLOBAL_PARITY_TTL_MS : 8000),
      };
      return data;
    } finally {
      parityInFlight = null;
    }
  })();

  return parityInFlight;
}

export function computeLandedParity(params: {
  symbol: 'GC=F' | 'SI=F';
  comexUsdPerOz: number | null;
  usdInr: number | null;
  benchmarkUnitGrams: number;
  mcxLtp: number;
  updatedAt: number;
}): GlobalParityData | undefined {
  if (
    !params.comexUsdPerOz ||
    !params.usdInr ||
    params.comexUsdPerOz <= 0 ||
    params.usdInr <= 0 ||
    params.mcxLtp <= 0
  ) {
    return undefined;
  }

  const rawInr =
    (params.comexUsdPerOz / TROY_OZ_IN_GRAMS) *
    params.benchmarkUnitGrams *
    params.usdInr;
  const landedExGst = rawInr * (1 + INDIA_CUSTOMS_DUTY_PCT / 100);
  const landedInclGst = landedExGst * 1.03;
  const mcxBasisAmount = params.mcxLtp - landedExGst;
  const mcxBasisPct = landedExGst > 0 ? (mcxBasisAmount / landedExGst) * 100 : 0;

  return {
    symbol: params.symbol,
    comexUsdPerOz: Number(params.comexUsdPerOz.toFixed(2)),
    usdInr: Number(params.usdInr.toFixed(2)),
    rawInr: Math.round(rawInr),
    landedExGst: Math.round(landedExGst),
    landedInclGst: Math.round(landedInclGst),
    mcxBasisAmount: Math.round(mcxBasisAmount),
    mcxBasisPct: Number(mcxBasisPct.toFixed(2)),
    dutyPct: INDIA_CUSTOMS_DUTY_PCT,
    updatedAt: params.updatedAt,
  };
}
