import { computeLandedParity, getGlobalSpotSnapshot } from '@/lib/global-parity';
import { summarizeScraperStats } from '@/lib/scraper-telemetry';
import type {
  BullionSellerQuote,
  BullionPurity,
  McxTick,
  ScraperLogEntry,
  SellerCategory,
  BullionMarketData,
} from '@/lib/types';

interface SilverQuoteInput {
  name: string;
  category: SellerCategory;
  karat: BullionPurity;
  product: string;
  grams: number;
  purityFineness: number;
  finalPrice: number;
  url: string;
  updatedAt: number;
  note?: string;
}

interface SilverMcxResult {
  ltp: number;
  close: number;
  change: number;
  changePct: number;
  ticks: McxTick[];
  spotQuotes: SilverQuoteInput[];
  logs: ScraperLogEntry[];
}

interface SilverSellersCache {
  quotes: SilverQuoteInput[];
  logs: ScraperLogEntry[];
  expiresAt: number;
}

interface SilverSnapshotCache {
  data: BullionMarketData;
  expiresAt: number;
}

const SILVER_SNAPSHOT_TTL_MS = 4500;
const SILVER_SELLERS_TTL_MS = 60 * 1000;
const SILVER_SELLERS_RETRY_TTL_MS = 15 * 1000;

const BROWSER_HEADERS: Record<string, string> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept:
    'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'accept-language': 'en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
};

let silverSnapshotCache: SilverSnapshotCache | null = null;
let silverInFlight: Promise<BullionMarketData> | null = null;

let silverSellersCache: SilverSellersCache | null = null;
let silverSellersInFlight: Promise<void> | null = null;

const SILVER_STANDARD_FINENESS: Record<'999' | '925', number> = {
  '999': 0.999,
  '925': 0.925,
};

function parseNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const withoutEntities = raw.replace(/&#x[0-9a-f]+;|&#\d+;|&[a-z]+;/gi, '');
  const cleaned = withoutEntities.replace(/[^0-9.]/g, '');
  const val = Number.parseFloat(cleaned);
  return Number.isFinite(val) && val > 0 ? val : null;
}

async function fetchTextWithTimeout(
  url: string,
  timeoutMs = 5000
): Promise<{ status: number; text: string; latencyMs: number }> {
  const started = Date.now();
  const res = await fetch(url, {
    headers: BROWSER_HEADERS,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { status: res.status, text, latencyMs: Date.now() - started };
}

function isSilverWithinParity(
  finalPrice: number,
  grams: number,
  fineness: number,
  mcxLtpPerKg: number
): boolean {
  if (
    !Number.isFinite(finalPrice) ||
    finalPrice <= 0 ||
    grams <= 0 ||
    mcxLtpPerKg <= 0
  ) {
    return false;
  }
  const normPerKg999 = (finalPrice / grams) * 1000 * (0.999 / fineness);
  return normPerKg999 >= mcxLtpPerKg * 0.85 && normPerKg999 <= mcxLtpPerKg * 1.9;
}

function buildSilverQuoteMetrics(params: {
  id: string;
  name: string;
  category: SellerCategory;
  karat: BullionPurity;
  product: string;
  grams: number;
  purityFineness: number;
  finalPrice: number;
  mcxLtpPerKg: number;
  url: string;
  updatedAt: number;
  note?: string;
}): BullionSellerQuote {
  const perGram999 = params.mcxLtpPerKg / 1000;
  const preGst = params.finalPrice / 1.03;
  const silverVal = perGram999 * params.grams * (params.purityFineness / 0.999);
  const markup = preGst - silverVal;
  const gst = params.finalPrice - preGst;
  const per1kg999 =
    (params.finalPrice / params.grams) * 1000 * (0.999 / params.purityFineness);
  const stdFineness =
    params.karat === '925'
      ? SILVER_STANDARD_FINENESS['925']
      : SILVER_STANDARD_FINENESS['999'];
  const per1kgKarat =
    (params.finalPrice / params.grams) * 1000 * (stdFineness / params.purityFineness);
  const breakevenPct =
    silverVal > 0
      ? Number((((params.finalPrice - silverVal) / silverVal) * 100).toFixed(2))
      : 0;

  return {
    id: params.id,
    name: params.name,
    category: params.category,
    karat: params.karat,
    product: params.product,
    grams: params.grams,
    purityFineness: params.purityFineness,
    purityLabel: Math.round(params.purityFineness * 1000).toString(),
    finalPrice: Math.round(params.finalPrice),
    metalValueAtMcx: Math.round(silverVal),
    markupAmount: Math.round(markup),
    markupPct: silverVal > 0 ? Number(((markup / silverVal) * 100).toFixed(2)) : 0,
    gstAmount: Math.round(gst),
    normalizedPureUnit: Math.round(per1kg999),
    normalizedStandardUnit: Math.round(per1kgKarat),
    vsLowest: 0,
    vsLowestPct: 0,
    breakevenPct,
    url: params.url,
    updatedAt: params.updatedAt,
    isDigital: false,
    note: params.note,
  };
}

async function fetchMcxSilverAndTicks(): Promise<SilverMcxResult> {
  const bullionsUrl = 'https://bullions.co.in/';
  const yfUrl =
    'https://query1.finance.yahoo.com/v8/finance/chart/SI=F?range=5d&interval=15m';
  const now = Date.now();
  const logs: ScraperLogEntry[] = [];
  const spotQuotes: SilverQuoteInput[] = [];

  const [buRes, yfRes] = await Promise.allSettled([
    fetchTextWithTimeout(bullionsUrl, 5000),
    fetchTextWithTimeout(yfUrl, 4500),
  ]);

  let ltp = 0;
  let close = 0;

  if (buRes.status === 'fulfilled' && buRes.value.status === 200) {
    const html = buRes.value.text;
    const stripped = html
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#x20b9;|&#8377;/gi, '₹')
      .replace(/\s+/g, ' ');

    const mcxMatch = stripped.match(
      /Silver\s*(?:·|&middot;)?\s*₹\s*per\s*kg\s*India\s*Commodity\s*Exchange\s*₹\s*([0-9,]+)[\s\S]{0,180}?Previous\s*close\s*₹?\s*([0-9,]+)/i
    );
    const parsedLtp = parseNumber(mcxMatch?.[1]);
    const parsedClose = parseNumber(mcxMatch?.[2]);

    if (parsedLtp && parsedLtp > 20000) {
      ltp = parsedLtp;
      close = parsedClose && parsedClose > 20000 ? parsedClose : parsedLtp;
      logs.push({
        t: now,
        site: 'bullions.co.in',
        ok: true,
        latencyMs: buRes.value.latencyMs,
        httpStatus: buRes.value.status,
        msg: `MCX Silver ₹${Math.round(ltp).toLocaleString('en-IN')}/kg (prev ₹${Math.round(close).toLocaleString('en-IN')})`,
      });
    }

    // Extract 999 Fine and 925 Sterling 1kg India spot rates from embedded JSON
    const m999 = html.match(
      /"k":"Fine","h":"999"[^}]*"p":\[\d+,\d+,\d+,(\d+(?:\.\d+)?)/i
    );
    const m925 = html.match(
      /"k":"Sterling","h":"925"[^}]*"p":\[\d+,\d+,\d+,(\d+(?:\.\d+)?)/i
    );
    const spot999 =
      parseNumber(m999?.[1]) ??
      parseNumber(
        stripped.match(/Silver\s+999\s+Fine\s+silver[\s\S]{0,60}?₹\s*([0-9,]+)/i)?.[1]
      );
    const spot925 = parseNumber(m925?.[1]);

    const refLtp = ltp || spot999 || 0;
    if (
      spot999 &&
      refLtp > 0 &&
      isSilverWithinParity(spot999 * 1.03, 1000, 0.999, refLtp)
    ) {
      spotQuotes.push({
        name: 'Bullions.co.in',
        category: 'Market Benchmark',
        karat: '999',
        product: '1kg Silver (999) Fine Spot Rate',
        grams: 1000,
        purityFineness: 0.999,
        finalPrice: spot999 * 1.03,
        url: bullionsUrl,
        updatedAt: now,
        note: 'Spot parity + 3% GST (excl. making)',
      });
    }
    if (
      spot925 &&
      refLtp > 0 &&
      isSilverWithinParity(spot925 * 1.03, 1000, 0.925, refLtp)
    ) {
      spotQuotes.push({
        name: 'Bullions.co.in',
        category: 'Market Benchmark',
        karat: '925',
        product: '1kg Sterling Silver (925) Spot Rate',
        grams: 1000,
        purityFineness: 0.925,
        finalPrice: spot925 * 1.03,
        url: bullionsUrl,
        updatedAt: now,
        note: 'Sterling 925 spot + 3% GST (excl. making)',
      });
    }
  } else {
    logs.push({
      t: now,
      site: 'bullions.co.in',
      ok: false,
      msg:
        buRes.status === 'fulfilled'
          ? `HTTP ${buRes.value.status} on MCX Silver`
          : 'MCX Silver fetch timeout',
    });
  }

  // Fallback MCX estimate via IBJA if bullions.co.in didn't return MCX LTP
  if (ltp <= 0) {
    try {
      const ibjaRes = await fetchTextWithTimeout('https://ibjarates.com/', 4500);
      if (ibjaRes.status === 200) {
        const pm = parseNumber(
          ibjaRes.text.match(/id="lblSilver999_PM"[^>]*>([0-9,]+)/i)?.[1]
        );
        const am = parseNumber(
          ibjaRes.text.match(/id="lblSilver999_AM"[^>]*>([0-9,]+)/i)?.[1]
        );
        if (pm || am) {
          ltp = pm ?? am ?? 0;
          close = am ?? ltp;
        }
      }
    } catch {
      // handled below
    }
  }

  if (ltp <= 0) {
    throw new Error('Unable to fetch live MCX Silver benchmark.');
  }

  // Build intraday ticks scaled from COMEX Silver intraday session onto MCX LTP
  let ticks: McxTick[] = [];
  if (yfRes.status === 'fulfilled' && yfRes.value.status === 200) {
    try {
      const parsed = JSON.parse(yfRes.value.text) as {
        chart?: {
          result?: Array<{
            meta?: { regularMarketPrice?: number; chartPreviousClose?: number };
            timestamp?: number[];
            indicators?: { quote?: Array<{ close?: Array<number | null> }> };
          }>;
        };
      };
      const chart = parsed.chart?.result?.[0];
      const timestamps = chart?.timestamp ?? [];
      const closes = chart?.indicators?.quote?.[0]?.close ?? [];
      const lastYf =
        chart?.meta?.regularMarketPrice ??
        closes.filter((v): v is number => typeof v === 'number').at(-1);

      if (lastYf && lastYf > 0 && timestamps.length > 1) {
        const scale = ltp / lastYf;
        const rawTicks: McxTick[] = [];
        for (let i = 0; i < timestamps.length; i++) {
          const c = closes[i];
          if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
            rawTicks.push({
              t: timestamps[i] * 1000,
              p: Math.round(c * scale),
            });
          }
        }
        if (rawTicks.length > 1) {
          ticks = rawTicks.slice(-96);
        }
      }
    } catch {
      // keep ticks empty if Yahoo chart parse fails
    }
  }

  const change = ltp - close;
  const changePct = close > 0 ? (change / close) * 100 : 0;

  return {
    ltp,
    close,
    change,
    changePct,
    ticks,
    spotQuotes,
    logs,
  };
}

interface ScraperResult {
  quotes: SilverQuoteInput[];
  logs: ScraperLogEntry[];
}

async function scrapeBangaloreRefinerySilver(
  mcxLtpPerKg: number
): Promise<ScraperResult> {
  const url =
    'https://www.bangalorerefinery.com/collections/silver-bars-coins/products.json?limit=50';
  const site = 'bangalorerefinery.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver bars` }],
      };
    }

    const parsed = JSON.parse(text) as {
      products?: Array<{
        title?: string;
        handle?: string;
        variants?: Array<{ price?: string }>;
      }>;
    };

    const candidates: Array<{
      title: string;
      handle: string;
      grams: number;
      price: number;
    }> = [];

    for (const p of parsed.products ?? []) {
      const title = p.title ?? '';
      const handle = p.handle ?? '';
      if (!/silver/i.test(title) || !/999/i.test(title)) continue;
      const wtMatch = title.match(/(\d+(?:\.\d+)?)\s*(?:gram|gm|g)\b/i);
      const price = parseNumber(p.variants?.[0]?.price);
      if (!wtMatch || !price) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      if (isSilverWithinParity(price, grams, 0.999, mcxLtpPerKg)) {
        candidates.push({ title, handle, grams, price });
      }
    }

    const preferredWeights = [1000, 500, 250, 100, 50, 20, 10];
    let chosen: (typeof candidates)[number] | undefined;
    for (const w of preferredWeights) {
      const m = candidates.filter((c) => c.grams === w).sort((a, b) => a.price - b.price);
      if (m[0]) {
        chosen = m[0];
        break;
      }
    }
    if (!chosen && candidates.length > 0) {
      chosen = candidates.sort((a, b) => a.price / a.grams - b.price / b.grams)[0];
    }

    if (!chosen) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'No 999 silver bar matched parity' }],
      };
    }

    return {
      quotes: [
        {
          name: 'Bangalore Refinery',
          category: 'Refinery / Mint',
          karat: '999',
          product: chosen.title,
          grams: chosen.grams,
          purityFineness: 0.999,
          finalPrice: chosen.price,
          url: `https://www.bangalorerefinery.com/products/${chosen.handle}`,
          updatedAt: now,
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `Bangalore Refinery Silver ${chosen.grams}g ₹${Math.round(chosen.price).toLocaleString('en-IN')}`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapePnGadgilSilver(mcxLtpPerKg: number): Promise<ScraperResult> {
  const url = 'https://www.pngadgil.com/collections/bullions/products.json?limit=30';
  const site = 'pngadgil.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver chips` }],
      };
    }

    const parsed = JSON.parse(text) as {
      products?: Array<{
        title?: string;
        handle?: string;
        variants?: Array<{ price?: string }>;
      }>;
    };

    const candidates: Array<{
      title: string;
      handle: string;
      grams: number;
      price: number;
    }> = [];

    for (const p of parsed.products ?? []) {
      const title = p.title ?? '';
      const handle = p.handle ?? '';
      if (!/silver/i.test(title)) continue;
      const wtMatch = title.match(/(\d+(?:\.\d+)?)\s*(?:gms|gm|gram|g)\b/i);
      const price = parseNumber(p.variants?.[0]?.price);
      if (!wtMatch || !price) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      if (isSilverWithinParity(price, grams, 0.999, mcxLtpPerKg)) {
        candidates.push({ title, handle, grams, price });
      }
    }

    const preferredWeights = [100, 50, 10, 5];
    let chosen: (typeof candidates)[number] | undefined;
    for (const w of preferredWeights) {
      const m = candidates.filter((c) => c.grams === w).sort((a, b) => a.price - b.price);
      if (m[0]) {
        chosen = m[0];
        break;
      }
    }

    if (!chosen) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'No PNG silver item matched parity' }],
      };
    }

    return {
      quotes: [
        {
          name: 'PN Gadgil',
          category: 'Jeweller',
          karat: '999',
          product: chosen.title,
          grams: chosen.grams,
          purityFineness: 0.999,
          finalPrice: chosen.price,
          url: `https://www.pngadgil.com/products/${chosen.handle}`,
          updatedAt: now,
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `PN Gadgil Silver ${chosen.grams}g ₹${Math.round(chosen.price).toLocaleString('en-IN')}`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapeVaibhavSilver(mcxLtpPerKg: number): Promise<ScraperResult> {
  const url =
    'https://www.vaibhavjewellers.com/silver/silver-coins.html?product_list_limit=48';
  const site = 'vaibhavjewellers.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver coins` }],
      };
    }

    const blocks = text.split('product-item-info').slice(1);
    const candidates: Array<{
      title: string;
      url: string;
      grams: number;
      price: number;
    }> = [];

    for (const b of blocks) {
      const u = b.match(/class="product-item-link"[^>]*href="([^"]+)"[^>]*>\s*([^<]+)/);
      const p = b.match(/data-price-amount="([0-9.]+)"/);
      if (!u || !p) continue;
      const title = u[2].trim();
      const price = Number.parseFloat(p[1]);
      const wtMatch = title.match(/(\d+(?:\.\d+)?)\s*(?:grams|gram|gms|gm|g)\b/i);
      if (!wtMatch) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      if (isSilverWithinParity(price, grams, 0.999, mcxLtpPerKg)) {
        candidates.push({ title, url: u[1], grams, price });
      }
    }

    const preferredWeights = [1000, 500, 100, 50, 20, 10];
    let chosen: (typeof candidates)[number] | undefined;
    for (const w of preferredWeights) {
      const m = candidates.filter((c) => c.grams === w).sort((a, b) => a.price - b.price);
      if (m[0]) {
        chosen = m[0];
        break;
      }
    }

    if (!chosen) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'No Vaibhav silver item matched parity' }],
      };
    }

    return {
      quotes: [
        {
          name: 'Vaibhav Jewellers',
          category: 'Jeweller',
          karat: '999',
          product: chosen.title,
          grams: chosen.grams,
          purityFineness: 0.999,
          finalPrice: chosen.price,
          url: chosen.url,
          updatedAt: now,
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `Vaibhav Silver ${chosen.grams}g ₹${Math.round(chosen.price).toLocaleString('en-IN')}`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapeGivaSilver(mcxLtpPerKg: number): Promise<ScraperResult> {
  const url = 'https://www.giva.co/collections/silver-coins/products.json?limit=30';
  const site = 'giva.co';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver coins` }],
      };
    }

    const parsed = JSON.parse(text) as {
      products?: Array<{
        title?: string;
        handle?: string;
        variants?: Array<{ price?: string }>;
      }>;
    };

    const candidates: Array<{
      title: string;
      handle: string;
      grams: number;
      price: number;
    }> = [];

    for (const p of parsed.products ?? []) {
      const title = p.title ?? '';
      const handle = p.handle ?? '';
      if (!/silver/i.test(title) || !/coin/i.test(title)) continue;
      const wtMatch = title.match(/(\d+(?:\.\d+)?)\s*(?:g|gm|gram)\b/i);
      const price = parseNumber(p.variants?.[0]?.price);
      if (!wtMatch || !price) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      if (isSilverWithinParity(price, grams, 0.999, mcxLtpPerKg)) {
        candidates.push({ title, handle, grams, price });
      }
    }

    const chosen = candidates.sort((a, b) => a.price / a.grams - b.price / b.grams)[0];
    if (!chosen) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'No Giva silver coin matched parity' }],
      };
    }

    return {
      quotes: [
        {
          name: 'Giva',
          category: 'Jeweller',
          karat: '999',
          product: chosen.title,
          grams: chosen.grams,
          purityFineness: 0.999,
          finalPrice: chosen.price,
          url: `https://www.giva.co/products/${chosen.handle}`,
          updatedAt: now,
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `Giva Silver ${chosen.grams}g ₹${Math.round(chosen.price).toLocaleString('en-IN')}`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapeGujaratGoldCentreSilver(
  mcxLtpPerKg: number
): Promise<ScraperResult> {
  const url = 'https://www.gujaratgoldcentre.com/silver-coins-and-bars';
  const site = 'gujaratgoldcentre.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver ticker` }],
      };
    }

    const rateMatch = text.match(/data-rate="silver"[^>]*>\s*₹\s*([0-9.,]+)/i);
    const perGramExGst = parseNumber(rateMatch?.[1]);
    if (!perGramExGst) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'Silver live rate ticker missing' }],
      };
    }

    const final1kg = perGramExGst * 1000 * 1.03;
    if (!isSilverWithinParity(final1kg, 1000, 0.999, mcxLtpPerKg)) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'Silver rate outside parity bounds' }],
      };
    }

    return {
      quotes: [
        {
          name: 'Gujarat Gold Centre',
          category: 'Refinery / Mint',
          karat: '999',
          product: '1kg GGC Fine Silver (999) Live Rate',
          grams: 1000,
          purityFineness: 0.999,
          finalPrice: final1kg,
          url,
          updatedAt: now,
          note: `Live rate ₹${perGramExGst.toFixed(2)}/g + 3% GST`,
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `Gujarat Gold Centre Silver ₹${perGramExGst.toFixed(2)}/g`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapeIbjaSilver(mcxLtpPerKg: number): Promise<ScraperResult> {
  const url = 'https://ibjarates.com/';
  const site = 'ibjarates.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on IBJA silver` }],
      };
    }

    const pm = parseNumber(text.match(/id="lblSilver999_PM"[^>]*>([0-9,]+)/i)?.[1]);
    const am = parseNumber(text.match(/id="lblSilver999_AM"[^>]*>([0-9,]+)/i)?.[1]);
    const exGst1kg = pm ?? am;
    if (!exGst1kg || !isSilverWithinParity(exGst1kg * 1.03, 1000, 0.999, mcxLtpPerKg)) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'IBJA Silver rate outside parity' }],
      };
    }

    return {
      quotes: [
        {
          name: 'IBJA Official',
          category: 'Market Benchmark',
          karat: '999',
          product: '1kg Silver (999) Bullion Benchmark',
          grams: 1000,
          purityFineness: 0.999,
          finalPrice: exGst1kg * 1.03,
          url,
          updatedAt: now,
          note: 'IBJA daily fix + 3% GST (excl. making)',
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `IBJA Silver 999 · ₹${Math.round(exGst1kg).toLocaleString('en-IN')}/kg (ex-GST)`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapeGoodreturnsSilver(mcxLtpPerKg: number): Promise<ScraperResult> {
  const url = 'https://www.goodreturns.in/silver-rates/';
  const site = 'goodreturns.in';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver rates` }],
      };
    }

    const r1kg = parseNumber(
      text.match(/id="silver-1kg-price"[^>]*>([^<]+)/i)?.[1]
    );
    const r1g = parseNumber(text.match(/id="silver-1g-price"[^>]*>([^<]+)/i)?.[1]);
    const exGst1kg = r1kg ?? (r1g ? r1g * 1000 : null);
    if (!exGst1kg || !isSilverWithinParity(exGst1kg * 1.03, 1000, 0.999, mcxLtpPerKg)) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'Goodreturns Silver rate missing' }],
      };
    }

    return {
      quotes: [
        {
          name: 'Goodreturns',
          category: 'Market Benchmark',
          karat: '999',
          product: '1kg Silver (999) India Retail Rate',
          grams: 1000,
          purityFineness: 0.999,
          finalPrice: exGst1kg * 1.03,
          url,
          updatedAt: now,
          note: 'Pan-India retail avg + 3% GST (excl. making)',
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `Goodreturns Silver · ₹${Math.round(exGst1kg).toLocaleString('en-IN')}/kg`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapeGrowwSilver(mcxLtpPerKg: number): Promise<ScraperResult> {
  const url = 'https://www.groww.in/silver-rates';
  const site = 'groww.in';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver rates` }],
      };
    }

    const nd = text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!nd) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'Missing Groww silver payload' }],
      };
    }

    const parsed = JSON.parse(nd[1]) as {
      props?: {
        pageProps?: {
          silverItem?: { spotPrice?: number };
          cityRates?: Array<{ city?: string; todayPrice?: number }>;
        };
      };
    };

    const spot1kg =
      parsed.props?.pageProps?.silverItem?.spotPrice ??
      (parsed.props?.pageProps?.cityRates?.[0]?.todayPrice
        ? parsed.props.pageProps.cityRates[0].todayPrice * 1000
        : undefined);

    if (!spot1kg || !isSilverWithinParity(spot1kg * 1.03, 1000, 0.999, mcxLtpPerKg)) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'Groww Silver rate outside parity' }],
      };
    }

    return {
      quotes: [
        {
          name: 'Groww (India)',
          category: 'Market Benchmark',
          karat: '999',
          product: '1kg Silver (999) Retail Spot Rate',
          grams: 1000,
          purityFineness: 0.999,
          finalPrice: spot1kg * 1.03,
          url,
          updatedAt: now,
          note: 'City benchmark + 3% GST (excl. making)',
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `Groww Silver · ₹${Math.round(spot1kg).toLocaleString('en-IN')}/kg`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function scrapeLiveMintSilver(mcxLtpPerKg: number): Promise<ScraperResult> {
  const url = 'https://www.livemint.com/silver-prices';
  const site = 'livemint.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on silver prices` }],
      };
    }

    const stripped = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const match1kg = stripped.match(/₹\s*([0-9,]+)\s+for\s+1\s*kg/i);
    const exGst1kg = parseNumber(match1kg?.[1]);

    if (!exGst1kg || !isSilverWithinParity(exGst1kg * 1.03, 1000, 0.999, mcxLtpPerKg)) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'LiveMint Silver rate not found' }],
      };
    }

    return {
      quotes: [
        {
          name: 'LiveMint Bullion',
          category: 'Market Benchmark',
          karat: '999',
          product: '1kg Silver (999) Mint Index',
          grams: 1000,
          purityFineness: 0.999,
          finalPrice: exGst1kg * 1.03,
          url,
          updatedAt: now,
          note: 'Excl. making · incl. 3% GST',
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `LiveMint Silver · ₹${Math.round(exGst1kg).toLocaleString('en-IN')}/kg`,
        },
      ],
    };
  } catch (err) {
    return {
      quotes: [],
      logs: [
        {
          t: now,
          site,
          ok: false,
          msg: err instanceof Error ? err.message : 'Fetch error',
        },
      ],
    };
  }
}

async function measureSilverScraper(
  fn: () => Promise<ScraperResult>
): Promise<ScraperResult> {
  const started = Date.now();
  const res = await fn();
  const elapsed = Date.now() - started;
  res.logs = res.logs.map((entry) => {
    const httpMatch = entry.msg.match(/\bHTTP\s+(\d{3})\b/i);
    return {
      ...entry,
      latencyMs: entry.latencyMs ?? elapsed,
      httpStatus:
        entry.httpStatus ??
        (httpMatch ? Number.parseInt(httpMatch[1], 10) : entry.ok ? 200 : undefined),
    };
  });
  return res;
}

async function fetchSilverSellersDirect(mcxLtpPerKg: number): Promise<void> {
  if (silverSellersInFlight) return silverSellersInFlight;

  silverSellersInFlight = (async () => {
    try {
      const results = await Promise.allSettled([
        measureSilverScraper(() => scrapeBangaloreRefinerySilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapePnGadgilSilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapeVaibhavSilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapeGivaSilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapeGujaratGoldCentreSilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapeIbjaSilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapeGoodreturnsSilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapeGrowwSilver(mcxLtpPerKg)),
        measureSilverScraper(() => scrapeLiveMintSilver(mcxLtpPerKg)),
      ]);

      const quotes: SilverQuoteInput[] = [];
      const logs: ScraperLogEntry[] = [];

      for (const r of results) {
        if (r.status === 'fulfilled') {
          quotes.push(...r.value.quotes);
          logs.push(...r.value.logs);
        }
      }

      silverSellersCache = {
        quotes,
        logs,
        expiresAt:
          Date.now() +
          (quotes.length > 0 ? SILVER_SELLERS_TTL_MS : SILVER_SELLERS_RETRY_TTL_MS),
      };
    } finally {
      silverSellersInFlight = null;
      silverSnapshotCache = null;
    }
  })();

  return silverSellersInFlight;
}

export async function getLiveSilverData(force = false): Promise<BullionMarketData> {
  if (!force && silverSnapshotCache && Date.now() < silverSnapshotCache.expiresAt) {
    return silverSnapshotCache.data;
  }

  if (silverInFlight) {
    return silverInFlight;
  }

  silverInFlight = (async () => {
    try {
      const [mcx, globalSpot] = await Promise.all([
        fetchMcxSilverAndTicks(),
        getGlobalSpotSnapshot().catch(() => null),
      ]);

      if (!silverSellersCache) {
        await fetchSilverSellersDirect(mcx.ltp);
      } else if (Date.now() >= silverSellersCache.expiresAt) {
        void fetchSilverSellersDirect(mcx.ltp);
      }

      const rawQuotes = [...mcx.spotQuotes, ...(silverSellersCache?.quotes ?? [])];
      const rows = rawQuotes
        .map((q, idx) =>
          buildSilverQuoteMetrics({
            id: `${q.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-silver-${q.karat.toLowerCase()}-${idx}`,
            name: q.name,
            category: q.category,
            karat: q.karat,
            product: q.product,
            grams: q.grams,
            purityFineness: q.purityFineness,
            finalPrice: q.finalPrice,
            mcxLtpPerKg: mcx.ltp,
            url: q.url,
            updatedAt: q.updatedAt,
            note: q.note,
          })
        )
        .sort((a, b) => a.normalizedPureUnit - b.normalizedPureUnit);

      const lowest = rows[0]?.normalizedPureUnit ?? 0;
      for (const row of rows) {
        row.vsLowest = Math.max(0, row.normalizedPureUnit - lowest);
        row.vsLowestPct =
          lowest > 0 ? Number(((row.vsLowest / lowest) * 100).toFixed(2)) : 0;
      }

      const silverSpotLog = globalSpot?.logs.find((l) => l.site.includes('SI=F'));
      const mergedLogs = [
        ...(silverSpotLog ? [silverSpotLog] : []),
        ...mcx.logs,
        ...(silverSellersCache?.logs ?? []),
      ]
        .sort((a, b) => b.t - a.t)
        .slice(0, 100);

      const globalParity = computeLandedParity({
        symbol: 'SI=F',
        comexUsdPerOz: globalSpot?.silverUsdPerOz ?? null,
        usdInr: globalSpot?.usdInr ?? null,
        benchmarkUnitGrams: 1000,
        mcxLtp: mcx.ltp,
        updatedAt: globalSpot?.updatedAt ?? Date.now(),
      });

      const scraperStats = summarizeScraperStats(
        mergedLogs,
        Math.round(SILVER_SELLERS_TTL_MS / 1000)
      );

      const now = Date.now();
      const data: BullionMarketData = {
        metal: 'silver',
        benchmarkUnitGrams: 1000,
        benchmarkUnitLabel: '1kg',
        fetchedAt: new Date(now).toISOString(),
        sourceLabel: 'Live MCX Silver & Indian Silver Bullion Quotes',
        mcx: {
          ltp: Math.round(mcx.ltp),
          close: Math.round(mcx.close),
          change: Math.round(mcx.change),
          changePct: Number(mcx.changePct.toFixed(2)),
          parity22k: Math.round(mcx.ltp * (0.916 / 0.999)),
          parity18k: Math.round(mcx.ltp * (0.75 / 0.999)),
          parity14k: Math.round(mcx.ltp * (0.585 / 0.999)),
          parity925: Math.round(mcx.ltp * (0.925 / 0.999)),
          parity900: Math.round(mcx.ltp * (0.9 / 0.999)),
          contract: 'MCX Silver (1kg)',
          updatedAt: now,
          tradedAt: now,
          ticks: mcx.ticks,
        },
        globalParity,
        scraperStats,
        sellers: rows,
        scraperLogs: mergedLogs,
        otherPuritiesLoaded: true,
        totalTracked: rows.length,
      };

      silverSnapshotCache = {
        data,
        expiresAt: Date.now() + SILVER_SNAPSHOT_TTL_MS,
      };
      return data;
    } finally {
      silverInFlight = null;
    }
  })();

  return silverInFlight;
}
