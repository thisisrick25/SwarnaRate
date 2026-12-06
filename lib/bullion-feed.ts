import { ThinkingLevel } from '@google/genai';
import { getGeminiClient } from '@/lib/gemini';
import {
  computeLandedParity,
  getGlobalSpotSnapshot,
  type GlobalSpotSnapshot,
} from '@/lib/global-parity';
import { summarizeScraperStats } from '@/lib/scraper-telemetry';
import { getLiveSilverData } from '@/lib/silver-feed';
import type {
  BullionMarketSnapshot,
  BullionSellerQuote,
  KaratPurity,
  McxTick,
  ScraperLogEntry,
  SellerCategory,
  SellerComparisonData,
} from '@/lib/types';

interface BrewclawMcx {
  ltp: number;
  close: number;
  contract: string;
  at: number;
  tradedAt?: number;
}

interface BrewclawSeller {
  name: string;
  product: string;
  grams: number;
  purity: number;
  price: number;
  url: string;
  at: number;
  digital?: boolean;
  sell?: number;
}

interface BrewclawPayload {
  mcx?: BrewclawMcx;
  mcxTicks?: McxTick[];
  sellers?: Record<string, BrewclawSeller>;
  log?: Array<{
    t?: number;
    site?: string;
    ok?: boolean;
    msg?: string;
  }>;
  total?: number;
}

interface PurityQuoteInput {
  name: string;
  category: SellerCategory;
  karat: KaratPurity;
  product: string;
  grams: number;
  purityFineness: number;
  finalPrice: number;
  url: string;
  updatedAt: number;
  note?: string;
}

interface CacheEntry {
  data: SellerComparisonData;
  expiresAt: number;
}

interface OtherPuritiesCache {
  quotes: PurityQuoteInput[];
  logs: ScraperLogEntry[];
  expiresAt: number;
}

const CACHE_TTL_MS = 4500;
const OTHER_PURITIES_TTL_MS = 60 * 1000;
const OTHER_PURITIES_RETRY_TTL_MS = 15 * 1000;

const BROWSER_HEADERS: Record<string, string> = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
  'accept-language': 'en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
};

let sellerCache: CacheEntry | null = null;
let inFlightPromise: Promise<SellerComparisonData> | null = null;

let otherPuritiesCache: OtherPuritiesCache | null = null;
let otherPuritiesInFlight: Promise<void> | null = null;

const REFINERY_NAMES = new Set([
  'MMTC-PAMP',
  'Bangalore Refinery',
  'Aspect Bullion',
  'CoinBazaar (RSBL)',
  'Gujarat Gold Centre',
]);

const KARAT_STANDARD_FINENESS: Record<KaratPurity, number> = {
  '24K': 0.999,
  '22K': 0.916,
  '18K': 0.75,
  '14K': 0.585,
  '999': 0.999,
  '925': 0.925,
};

function classifySeller(name: string, isDigital?: boolean): SellerCategory {
  if (isDigital) return 'Digital Gold';
  if (REFINERY_NAMES.has(name)) return 'Refinery / Mint';
  return 'Jeweller';
}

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

function isWithinParity(
  finalPrice: number,
  grams: number,
  fineness: number,
  mcxLtp: number
): boolean {
  if (!Number.isFinite(finalPrice) || finalPrice <= 0 || grams <= 0 || mcxLtp <= 0) {
    return false;
  }
  const norm999 = (finalPrice / grams) * 10 * (0.999 / fineness);
  return norm999 >= mcxLtp * 0.9 && norm999 <= mcxLtp * 1.35;
}

function buildQuoteMetrics(params: {
  id: string;
  name: string;
  category: SellerCategory;
  karat: KaratPurity;
  product: string;
  grams: number;
  purityFineness: number;
  finalPrice: number;
  mcxLtp: number;
  url: string;
  updatedAt: number;
  isDigital: boolean;
  sellBackPerGram?: number;
  note?: string;
}): BullionSellerQuote {
  const perG999 = params.mcxLtp / 10;
  const preGst = params.finalPrice / 1.03;
  const goldVal = perG999 * params.grams * (params.purityFineness / 0.999);
  const markup = preGst - goldVal;
  const gst = params.finalPrice - preGst;
  const per10g999 =
    (params.finalPrice / params.grams) * 10 * (0.999 / params.purityFineness);
  const stdFineness = KARAT_STANDARD_FINENESS[params.karat];
  const per10gKarat =
    (params.finalPrice / params.grams) *
    10 *
    (stdFineness / params.purityFineness);
  const breakevenPct =
    goldVal > 0
      ? Number((((params.finalPrice - goldVal) / goldVal) * 100).toFixed(2))
      : 0;
  const finalPerGram = params.grams > 0 ? params.finalPrice / params.grams : 0;
  const bidAskSpreadPct =
    typeof params.sellBackPerGram === 'number' &&
    params.sellBackPerGram > 0 &&
    finalPerGram > 0
      ? Number(
          (((finalPerGram - params.sellBackPerGram) / finalPerGram) * 100).toFixed(2)
        )
      : undefined;

  return {
    id: params.id,
    name: params.name,
    category: params.category,
    karat: params.karat,
    product: params.product,
    grams: params.grams,
    purityFineness: params.purityFineness,
    purityLabel: (params.purityFineness * 1000).toFixed(
      params.purityFineness > 0.9995 ? 1 : 0
    ),
    finalPrice: Math.round(params.finalPrice),
    goldValueAtMcx: Math.round(goldVal),
    markupAmount: Math.round(markup),
    markupPct: goldVal > 0 ? Number(((markup / goldVal) * 100).toFixed(2)) : 0,
    gstAmount: Math.round(gst),
    per10g999: Math.round(per10g999),
    per10gKarat: Math.round(per10gKarat),
    vsLowest: 0,
    vsLowestPct: 0,
    breakevenPct,
    bidAskSpreadPct,
    url: params.url,
    updatedAt: params.updatedAt,
    isDigital: params.isDigital,
    sellBackPerGram: params.sellBackPerGram,
    note: params.note,
  };
}

interface ScraperResult {
  quotes: PurityQuoteInput[];
  logs: ScraperLogEntry[];
}

async function scrapeKhazana22k(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://www.khazanajewellery.com/all-jewellery/gold-coins';
  const site = 'khazanajewellery.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on 22K coins` }],
      };
    }

    const candidates: Array<{ name: string; grams: number; price: number }> = [];
    let rejectedCount = 0;
    const regex = /"item_name"\s*:\s*"([^"]+)"[^}]*?"price"\s*:\s*([0-9.]+)/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const title = m[1];
      const price = Number.parseFloat(m[2]);
      if (!/22k/i.test(title) || !/coin/i.test(title) || !Number.isFinite(price)) {
        continue;
      }
      const wtMatch = title.match(/(\d+(?:\.\d+)?)\s*Gram/i);
      if (!wtMatch) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      if (isWithinParity(price, grams, 0.916, mcxLtp)) {
        candidates.push({ name: title, grams, price });
      } else {
        rejectedCount += 1;
      }
    }

    const chosenList: typeof candidates = [];
    // Pick lowest per-gram coin preferring 10g -> 8g -> 5g -> 2g -> 1g for standard size
    const preferredWeights = [10, 8, 5, 2, 1];
    for (const w of preferredWeights) {
      const matching = candidates
        .filter((c) => c.grams === w)
        .sort((a, b) => a.price - b.price);
      if (matching[0]) {
        chosenList.push(matching[0]);
        break;
      }
    }
    // Also include larger 22K gold coins (20g, 50g, 100g)
    for (const w of [20, 50, 100]) {
      const matching = candidates
        .filter((c) => c.grams === w)
        .sort((a, b) => a.price - b.price);
      if (matching[0]) {
        chosenList.push(matching[0]);
      }
    }

    if (chosenList.length === 0 && candidates.length > 0) {
      chosenList.push(
        candidates.sort((a, b) => a.price / a.grams - b.price / b.grams)[0]
      );
    }

    if (chosenList.length === 0) {
      return {
        quotes: [],
        logs: [
          {
            t: now,
            site,
            ok: false,
            httpStatus: status,
            rejectedCount: rejectedCount || undefined,
            reason: rejectedCount > 0 ? `${rejectedCount} SKU(s) outside MCX parity` : 'No matching 22K coins',
            msg: 'No 22K gold coin matched parity',
          },
        ],
      };
    }

    return {
      quotes: chosenList.map((chosen) => ({
        name: 'Khazana',
        category: 'Jeweller',
        karat: '22K',
        product: chosen.name,
        grams: chosen.grams,
        purityFineness: 0.916,
        finalPrice: chosen.price,
        url,
        updatedAt: now,
      })),
      logs: chosenList.map((chosen, idx) => ({
        t: now,
        site,
        ok: true,
        httpStatus: status,
        rejectedCount: idx === 0 && rejectedCount > 0 ? rejectedCount : undefined,
        reason:
          idx === 0 && rejectedCount > 0
            ? `${rejectedCount} SKU(s) filtered outside parity`
            : undefined,
        msg: `Khazana 22K ${chosen.grams}g ₹${Math.round(chosen.price).toLocaleString('en-IN')}`,
      })),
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

async function scrapePcChandra22k(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://pcchandraindia.com/collections/gold-coin/products.json?limit=250';
  const site = 'pcchandraindia.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on 22K coins` }],
      };
    }

    const parsed = JSON.parse(text) as {
      products?: Array<{
        title?: string;
        handle?: string;
        variants?: Array<{ price?: string; available?: boolean }>;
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
      if (!/22k/i.test(title) || /pendant/i.test(title) || !/coin/i.test(title)) {
        continue;
      }
      const wtMatch = title.match(/(\d+(?:\.\d+)?)\s*(?:gm|g|gram)/i);
      const price = parseNumber(p.variants?.[0]?.price);
      if (!wtMatch || !price) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      if (isWithinParity(price, grams, 0.916, mcxLtp)) {
        candidates.push({ title, handle, grams, price });
      }
    }

    const chosenList: typeof candidates = [];
    const preferredWeights = [10, 5, 8, 3, 2, 1];
    for (const w of preferredWeights) {
      const matching = candidates
        .filter((c) => c.grams === w)
        .sort((a, b) => a.price - b.price);
      if (matching[0]) {
        chosenList.push(matching[0]);
        break;
      }
    }
    for (const w of [20, 50, 100]) {
      const matching = candidates
        .filter((c) => c.grams === w)
        .sort((a, b) => a.price - b.price);
      if (matching[0]) {
        chosenList.push(matching[0]);
      }
    }
    if (chosenList.length === 0 && candidates.length > 0) {
      chosenList.push(
        candidates.sort((a, b) => a.price / a.grams - b.price / b.grams)[0]
      );
    }

    if (chosenList.length === 0) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'No 22K coin matched parity' }],
      };
    }

    return {
      quotes: chosenList.map((chosen) => ({
        name: 'P.C. Chandra',
        category: 'Jeweller',
        karat: '22K',
        product: chosen.title,
        grams: chosen.grams,
        purityFineness: 0.916,
        finalPrice: chosen.price,
        url: `https://pcchandraindia.com/products/${chosen.handle}`,
        updatedAt: now,
      })),
      logs: chosenList.map((chosen) => ({
        t: now,
        site,
        ok: true,
        msg: `P.C. Chandra 22K ${chosen.grams}g ₹${Math.round(chosen.price).toLocaleString('en-IN')}`,
      })),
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

async function scrapeThangamayil22k(mcxLtp: number): Promise<ScraperResult> {
  const listUrl = 'https://www.thangamayil.com/gold-coins.html?product_list_limit=48';
  const site = 'thangamayil.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(listUrl, 4500);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on 22K catalog` }],
      };
    }

    const blocks = text.split('product-item-info').slice(1);
    const k22Items = blocks
      .map((b) => {
        const u = b.match(/class="product-item-link"[^>]*href="([^"]+)"[^>]*>\s*([^<]+)/);
        const p = b.match(/data-price-amount="([0-9.]+)"[^>]*data-price-type="finalPrice"/);
        return u && p && /22k/i.test(u[2])
          ? { title: u[2].trim(), url: u[1], price: Number.parseFloat(p[1]) }
          : null;
      })
      .filter((x): x is { title: string; url: string; price: number } => Boolean(x))
      .sort((a, b) => b.price - a.price);

    if (k22Items.length === 0) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'No 22K gold coins listed' }],
      };
    }

    // Fetch highest-denomination 22K coin page to read exact net weight
    const target = k22Items[0];
    const prod = await fetchTextWithTimeout(target.url, 4000);
    if (prod.status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${prod.status} on 22K product` }],
      };
    }
    const wtMatch = prod.text.match(/Set in 22K gold \(([\d.]+)\s*g\)/i);
    const grams = wtMatch ? Number.parseFloat(wtMatch[1]) : 0;
    if (!grams || !isWithinParity(target.price, grams, 0.916, mcxLtp)) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: '22K weight/parity mismatch' }],
      };
    }

    return {
      quotes: [
        {
          name: 'Thangamayil',
          category: 'Jeweller',
          karat: '22K',
          product: `${target.title} (${grams}g)`,
          grams,
          purityFineness: 0.916,
          finalPrice: target.price,
          url: target.url,
          updatedAt: now,
        },
      ],
      logs: [
        {
          t: now,
          site,
          ok: true,
          msg: `Thangamayil 22K ${grams}g ₹${Math.round(target.price).toLocaleString('en-IN')}`,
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

async function scrapeCaratLane(mcxLtp: number): Promise<ScraperResult> {
  const rateUrl = 'https://www.caratlane.com/gold-rate';
  const coinUrl =
    'https://www.caratlane.com/gold-coins/5g-22kt-plain-gold-coin-gc00045-2y0000.html';
  const site = 'caratlane.com';
  const now = Date.now();
  const quotes: PurityQuoteInput[] = [];
  const logs: ScraperLogEntry[] = [];

  try {
    const [rateRes, coinRes] = await Promise.allSettled([
      fetchTextWithTimeout(rateUrl, 4000),
      fetchTextWithTimeout(coinUrl, 4000),
    ]);

    if (coinRes.status === 'fulfilled' && coinRes.value.status === 200) {
      const priceMatch = coinRes.value.text.match(/"price"\s*:\s*([0-9.]+)/);
      const price = parseNumber(priceMatch?.[1]);
      if (price && isWithinParity(price, 5, 0.916, mcxLtp)) {
        quotes.push({
          name: 'CaratLane',
          category: 'Jeweller',
          karat: '22K',
          product: '5g, 22Kt Plain Gold Coin',
          grams: 5,
          purityFineness: 0.916,
          finalPrice: price,
          url: coinUrl,
          updatedAt: now,
        });
        logs.push({
          t: now,
          site,
          ok: true,
          msg: `CaratLane 22K 5g Coin ₹${Math.round(price).toLocaleString('en-IN')}`,
        });
      }
    } else if (coinRes.status === 'fulfilled') {
      logs.push({
        t: now,
        site,
        ok: false,
        msg: `HTTP ${coinRes.value.status} on 22K 5g coin`,
      });
    }

    if (rateRes.status === 'fulfilled' && rateRes.value.status === 200) {
      const t = rateRes.value.text;
      const m22 = t.match(/22KT[^₹]{0,40}₹\s*([0-9,]+)/);
      const m18 = t.match(/18KT[^₹]{0,40}₹\s*([0-9,]+)/);
      const m14 = t.match(/14KT[^₹]{0,40}₹\s*([0-9,]+)/);

      const pairs: Array<{ karat: KaratPurity; fineness: number; val: number | null }> = [
        { karat: '18K', fineness: 0.75, val: parseNumber(m18?.[1]) },
        { karat: '14K', fineness: 0.585, val: parseNumber(m14?.[1]) },
      ];
      // Add 22K rate card only if coin didn't succeed
      if (!quotes.some((q) => q.karat === '22K')) {
        pairs.unshift({ karat: '22K', fineness: 0.916, val: parseNumber(m22?.[1]) });
      }

      for (const p of pairs) {
        if (!p.val) continue;
        const final10g = p.val * 10 * 1.03;
        if (isWithinParity(final10g, 10, p.fineness, mcxLtp)) {
          quotes.push({
            name: 'CaratLane Rate Card',
            category: 'Market Benchmark',
            karat: p.karat,
            product: `10g ${p.karat} (${Math.round(p.fineness * 1000)}) Retail Rate`,
            grams: 10,
            purityFineness: p.fineness,
            finalPrice: final10g,
            url: rateUrl,
            updatedAt: now,
            note: 'Excl. making · incl. 3% GST',
          });
        }
      }
      if (m18?.[1] || m14?.[1]) {
        logs.push({
          t: now,
          site,
          ok: true,
          msg: `CaratLane rates · 18K ₹${m18?.[1] ?? '—'}/g · 14K ₹${m14?.[1] ?? '—'}/g`,
        });
      }
    } else if (rateRes.status === 'fulfilled' && logs.length === 0) {
      logs.push({
        t: now,
        site,
        ok: false,
        msg: `HTTP ${rateRes.value.status} on rate card`,
      });
    }
  } catch (err) {
    logs.push({
      t: now,
      site,
      ok: false,
      msg: err instanceof Error ? err.message : 'Fetch error',
    });
  }

  return { quotes, logs };
}

async function scrapeIbja(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://ibjarates.com/';
  const site = 'ibjarates.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status}` }],
      };
    }

    const extract10g = (code: string, fallback1gId: string): number | null => {
      const pm = text.match(new RegExp(`id="lblGold${code}_PM"[^>]*>([0-9,]+)`, 'i'));
      const am = text.match(new RegExp(`id="lblGold${code}_AM"[^>]*>([0-9,]+)`, 'i'));
      const v10 = parseNumber(pm?.[1]) ?? parseNumber(am?.[1]);
      if (v10 && v10 > 30000) return v10;
      const cmp = text.match(new RegExp(`id="${fallback1gId}"[^>]*>([0-9,]+)`, 'i'));
      const v1 = parseNumber(cmp?.[1]);
      return v1 ? v1 * 10 : null;
    };

    const specs: Array<{ karat: KaratPurity; code: string; cmpId: string; fineness: number }> = [
      { karat: '22K', code: '916', cmpId: 'GoldRatesCompare916', fineness: 0.916 },
      { karat: '18K', code: '750', cmpId: 'GoldRatesCompare750', fineness: 0.75 },
      { karat: '14K', code: '585', cmpId: 'GoldRatesCompare585', fineness: 0.585 },
    ];

    const quotes: PurityQuoteInput[] = [];
    for (const sp of specs) {
      const exGst10g = extract10g(sp.code, sp.cmpId);
      if (!exGst10g) continue;
      const final10g = exGst10g * 1.03;
      if (isWithinParity(final10g, 10, sp.fineness, mcxLtp)) {
        quotes.push({
          name: 'IBJA Official',
          category: 'Market Benchmark',
          karat: sp.karat,
          product: `10g ${sp.karat} (${sp.code}) Bullion Benchmark`,
          grams: 10,
          purityFineness: sp.fineness,
          finalPrice: final10g,
          url,
          updatedAt: now,
          note: 'IBJA daily fix + 3% GST (excl. making)',
        });
      }
    }

    return {
      quotes,
      logs: [
        {
          t: now,
          site,
          ok: quotes.length > 0,
          msg:
            quotes.length > 0
              ? `IBJA · 22K/18K/14K benchmarks synced (${quotes.length} purities)`
              : 'IBJA rates outside parity bounds',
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

async function scrapeBullionsCoIn(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://bullions.co.in/';
  const site = 'bullions.co.in';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status}` }],
      };
    }

    const stripped = text
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#x20b9;|&#8377;/gi, '₹')
      .replace(/\s+/g, ' ');

    const specs: Array<{
      karat: KaratPurity;
      label: string;
      fineness: number;
      regex: RegExp;
    }> = [
      {
        karat: '22K',
        label: '916',
        fineness: 0.916,
        regex: /916\s+22K\s*(?:·|&middot;)?\s*91\.67%\s*₹\s*([0-9,]+)/i,
      },
      {
        karat: '18K',
        label: '750',
        fineness: 0.75,
        regex: /750\s+18K\s*(?:·|&middot;)?\s*75\.00%\s*₹\s*([0-9,]+)/i,
      },
      {
        karat: '14K',
        label: '583',
        fineness: 0.5833,
        regex: /583\s+14K\s*(?:·|&middot;)?\s*58\.33%\s*₹\s*([0-9,]+)/i,
      },
    ];

    const quotes: PurityQuoteInput[] = [];
    for (const sp of specs) {
      const m = stripped.match(sp.regex);
      const exGst10g = parseNumber(m?.[1]);
      if (!exGst10g) continue;
      const final10g = exGst10g * 1.03;
      if (isWithinParity(final10g, 10, sp.fineness, mcxLtp)) {
        quotes.push({
          name: 'Bullions.co.in',
          category: 'Market Benchmark',
          karat: sp.karat,
          product: `10g ${sp.karat} (${sp.label}) Spot Rate`,
          grams: 10,
          purityFineness: sp.fineness,
          finalPrice: final10g,
          url,
          updatedAt: now,
          note: 'Spot parity + 3% GST (excl. making)',
        });
      }
    }

    return {
      quotes,
      logs: [
        {
          t: now,
          site,
          ok: quotes.length > 0,
          msg:
            quotes.length > 0
              ? `Bullions.co.in · 22K/18K/14K synced (${quotes.length} purities)`
              : 'Bullions.co.in parse mismatch',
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

async function scrapeGoodreturns(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://www.goodreturns.in/gold-rates/';
  const site = 'goodreturns.in';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status}` }],
      };
    }

    const r22 = parseNumber(text.match(/id="22K-price"[^>]*>([^<]+)/i)?.[1]);
    const r18 = parseNumber(text.match(/id="18K-price"[^>]*>([^<]+)/i)?.[1]);

    const quotes: PurityQuoteInput[] = [];
    if (r22 && isWithinParity(r22 * 10 * 1.03, 10, 0.916, mcxLtp)) {
      quotes.push({
        name: 'Goodreturns',
        category: 'Market Benchmark',
        karat: '22K',
        product: '10g 22K (916) India Retail Rate',
        grams: 10,
        purityFineness: 0.916,
        finalPrice: r22 * 10 * 1.03,
        url,
        updatedAt: now,
        note: 'Pan-India retail avg + 3% GST (excl. making)',
      });
    }
    if (r18 && isWithinParity(r18 * 10 * 1.03, 10, 0.75, mcxLtp)) {
      quotes.push({
        name: 'Goodreturns',
        category: 'Market Benchmark',
        karat: '18K',
        product: '10g 18K (750) India Retail Rate',
        grams: 10,
        purityFineness: 0.75,
        finalPrice: r18 * 10 * 1.03,
        url,
        updatedAt: now,
        note: 'Pan-India retail avg + 3% GST (excl. making)',
      });
    }

    return {
      quotes,
      logs: [
        {
          t: now,
          site,
          ok: quotes.length > 0,
          msg:
            quotes.length > 0
              ? `Goodreturns · 22K ₹${r22?.toLocaleString('en-IN')}/g · 18K ₹${r18?.toLocaleString('en-IN')}/g`
              : 'Goodreturns rate selectors missing',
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

async function scrapeGrowwDelhi(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://www.groww.in/gold-rates';
  const site = 'groww.in';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status}` }],
      };
    }

    const nd = text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!nd) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: 'Missing Groww payload' }],
      };
    }

    const parsed = JSON.parse(nd[1]) as {
      props?: {
        pageProps?: {
          goldRateData?: {
            physicalGoldRate?: Record<
              string,
              {
                price?: {
                  TWENTY_TWO?: number;
                  EIGHTEEN?: number;
                };
              }
            >;
          };
        };
      };
    };

    const delhi = parsed.props?.pageProps?.goldRateData?.physicalGoldRate?.delhi?.price;
    const quotes: PurityQuoteInput[] = [];

    if (delhi?.TWENTY_TWO && isWithinParity(delhi.TWENTY_TWO * 10 * 1.03, 10, 0.916, mcxLtp)) {
      quotes.push({
        name: 'Groww (Delhi)',
        category: 'Market Benchmark',
        karat: '22K',
        product: '10g 22K (916) Delhi Retail Rate',
        grams: 10,
        purityFineness: 0.916,
        finalPrice: delhi.TWENTY_TWO * 10 * 1.03,
        url,
        updatedAt: now,
        note: 'Delhi city rate + 3% GST (excl. making)',
      });
    }
    if (delhi?.EIGHTEEN && isWithinParity(delhi.EIGHTEEN * 10 * 1.03, 10, 0.75, mcxLtp)) {
      quotes.push({
        name: 'Groww (Delhi)',
        category: 'Market Benchmark',
        karat: '18K',
        product: '10g 18K (750) Delhi Retail Rate',
        grams: 10,
        purityFineness: 0.75,
        finalPrice: delhi.EIGHTEEN * 10 * 1.03,
        url,
        updatedAt: now,
        note: 'Delhi city rate + 3% GST (excl. making)',
      });
    }

    return {
      quotes,
      logs: [
        {
          t: now,
          site,
          ok: quotes.length > 0,
          msg:
            quotes.length > 0
              ? `Groww Delhi · 22K ₹${delhi?.TWENTY_TWO?.toLocaleString('en-IN')}/g · 18K ₹${delhi?.EIGHTEEN?.toLocaleString('en-IN')}/g`
              : 'Groww city rates outside parity',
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

async function scrapeLiveMint(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://www.livemint.com/gold-prices';
  const site = 'livemint.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status}` }],
      };
    }

    const stripped = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const m22 = stripped.match(
      /24K Gold Rate \(10 grams\)\s*₹\s*([0-9,]+)\s*[+-]?\s*[0-9,]*\s*22K Gold Rate \(10 grams\)/i
    );
    const m18 = stripped.match(
      /22K Gold Rate \(10 grams\)\s*₹\s*([0-9,]+)\s*[+-]?\s*[0-9,]*\s*18K Gold Rate \(10 grams\)/i
    );

    const v22 = parseNumber(m22?.[1]);
    const v18 = parseNumber(m18?.[1]);
    const quotes: PurityQuoteInput[] = [];

    if (v22 && isWithinParity(v22 * 1.03, 10, 0.916, mcxLtp)) {
      quotes.push({
        name: 'LiveMint Bullion',
        category: 'Market Benchmark',
        karat: '22K',
        product: '10g 22K (916) Mint Index',
        grams: 10,
        purityFineness: 0.916,
        finalPrice: v22 * 1.03,
        url,
        updatedAt: now,
        note: 'Excl. making · incl. 3% GST',
      });
    }
    if (v18 && isWithinParity(v18 * 1.03, 10, 0.75, mcxLtp)) {
      quotes.push({
        name: 'LiveMint Bullion',
        category: 'Market Benchmark',
        karat: '18K',
        product: '10g 18K (750) Mint Index',
        grams: 10,
        purityFineness: 0.75,
        finalPrice: v18 * 1.03,
        url,
        updatedAt: now,
        note: 'Excl. making · incl. 3% GST',
      });
    }

    return {
      quotes,
      logs: [
        {
          t: now,
          site,
          ok: quotes.length > 0,
          msg:
            quotes.length > 0
              ? `LiveMint · 22K ₹${v22?.toLocaleString('en-IN')} · 18K ₹${v18?.toLocaleString('en-IN')}`
              : 'LiveMint rate pattern not found',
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

async function scrapeGoldRate24(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://www.goldrate24.com/gold-rates/india/';
  const site = 'goldrate24.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status}` }],
      };
    }

    const stripped = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const extract1g = (karatLabel: string): number | null => {
      const m = stripped.match(
        new RegExp(`Gold Gram\\s+${karatLabel}\\s+([0-9,]+(?:\\.[0-9]+)?)`, 'i')
      );
      return parseNumber(m?.[1]);
    };

    const specs: Array<{ karat: KaratPurity; fineness: number; code: string }> = [
      { karat: '22K', fineness: 0.916, code: '916' },
      { karat: '18K', fineness: 0.75, code: '750' },
      { karat: '14K', fineness: 0.5833, code: '583' },
    ];

    const quotes: PurityQuoteInput[] = [];
    for (const sp of specs) {
      const per1g = extract1g(sp.karat);
      if (!per1g) continue;
      const final10g = per1g * 10 * 1.03;
      if (isWithinParity(final10g, 10, sp.fineness, mcxLtp)) {
        quotes.push({
          name: 'GoldRate24 India',
          category: 'Market Benchmark',
          karat: sp.karat,
          product: `10g ${sp.karat} (${sp.code}) Spot Benchmark`,
          grams: 10,
          purityFineness: sp.fineness,
          finalPrice: final10g,
          url,
          updatedAt: now,
          note: 'India spot benchmark + 3% GST',
        });
      }
    }

    return {
      quotes,
      logs: [
        {
          t: now,
          site,
          ok: quotes.length > 0,
          msg:
            quotes.length > 0
              ? `GoldRate24 · 22K/18K/14K spot rates synced (${quotes.length} purities)`
              : 'GoldRate24 spot rates outside parity',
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

async function scrapeBangaloreRefineryLargeGold(
  mcxLtp: number
): Promise<ScraperResult> {
  const url = 'https://www.bangalorerefinery.com/products.json?limit=250';
  const site = 'bangalorerefinery.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on gold bars` }],
      };
    }

    const parsed = JSON.parse(text) as {
      products?: Array<{
        title?: string;
        handle?: string;
        variants?: Array<{ price?: string }>;
      }>;
    };

    const quotes: PurityQuoteInput[] = [];
    const logs: ScraperLogEntry[] = [];
    const bySize = new Map<number, { title: string; handle: string; price: number; fineness: number }>();

    for (const p of parsed.products ?? []) {
      const title = p.title ?? '';
      const handle = p.handle ?? '';
      if (!/gold/i.test(title) || !/(bar|coin)/i.test(title) || !/24k/i.test(title)) {
        continue;
      }
      const wtMatch = title.match(/\b(20|25|50|100)\s*(?:gram|gm|g)\b/i);
      const price = parseNumber(p.variants?.[0]?.price);
      if (!wtMatch || !price) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      const fineness = /999\.9/.test(title) ? 0.9999 : /995/.test(title) ? 0.995 : 0.999;
      if (!isWithinParity(price, grams, fineness, mcxLtp)) continue;
      const existing = bySize.get(grams);
      if (!existing || price < existing.price) {
        bySize.set(grams, { title, handle, price, fineness });
      }
    }

    for (const [grams, item] of bySize.entries()) {
      quotes.push({
        name: 'Bangalore Refinery',
        category: 'Refinery / Mint',
        karat: '24K',
        product: item.title,
        grams,
        purityFineness: item.fineness,
        finalPrice: item.price,
        url: `https://www.bangalorerefinery.com/products/${item.handle}`,
        updatedAt: now,
      });
      logs.push({
        t: now,
        site,
        ok: true,
        msg: `Bangalore Refinery 24K ${grams}g ₹${Math.round(item.price).toLocaleString('en-IN')}`,
      });
    }

    return { quotes, logs };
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

async function scrapeRankaLargeGold(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://www.rankajewellers.com/products.json?limit=250';
  const site = 'rankajewellers.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on large gold bars` }],
      };
    }

    const parsed = JSON.parse(text) as {
      products?: Array<{
        title?: string;
        handle?: string;
        variants?: Array<{ price?: string }>;
      }>;
    };

    const bySize = new Map<
      number,
      { title: string; handle: string; price: number; fineness: number }
    >();

    for (const p of parsed.products ?? []) {
      const title = p.title ?? '';
      const handle = p.handle ?? '';
      if (!/gold/i.test(title) || !/(bar|coin)/i.test(title) || !/24k/i.test(title)) {
        continue;
      }
      const wtMatch = title.match(/\b(20|25|50|100)\s*(?:gram|gm|g)\b/i);
      const price = parseNumber(p.variants?.[0]?.price);
      if (!wtMatch || !price) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      const fineness = /999\.9/.test(title) ? 0.9999 : /995/.test(title) ? 0.995 : 0.999;
      if (!isWithinParity(price, grams, fineness, mcxLtp)) continue;
      const existing = bySize.get(grams);
      if (
        !existing ||
        price < existing.price ||
        (price === existing.price && /bar/i.test(title))
      ) {
        bySize.set(grams, { title, handle, price, fineness });
      }
    }

    const quotes: PurityQuoteInput[] = [];
    const logs: ScraperLogEntry[] = [];
    for (const [grams, item] of bySize.entries()) {
      quotes.push({
        name: 'Ranka Jewellers',
        category: 'Jeweller',
        karat: '24K',
        product: item.title,
        grams,
        purityFineness: item.fineness,
        finalPrice: item.price,
        url: `https://www.rankajewellers.com/products/${item.handle}`,
        updatedAt: now,
      });
    }

    if (quotes.length > 0) {
      const sizes = [...bySize.keys()].sort((a, b) => a - b).map((g) => `${g}g`).join('/');
      logs.push({
        t: now,
        site,
        ok: true,
        msg: `Ranka Jewellers 24K ${sizes} bars synced`,
      });
    }

    return { quotes, logs };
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

async function scrapeSencoLargeGold(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://sencogoldanddiamonds.com/products/category/coins-and-bars';
  const site = 'sencogoldanddiamonds.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on large bars` }],
      };
    }

    const bestByKey = new Map<
      string,
      {
        karat: KaratPurity;
        grams: number;
        fineness: number;
        title: string;
        slug: string;
        price: number;
      }
    >();

    const itemRegex =
      /"title"\s*:\s*"([^"]+)"[^}]*?"slug"\s*:\s*"([^"]+)"[\s\S]{0,600}?"price"\s*:\s*([0-9]+)/g;
    let m: RegExpExecArray | null;
    while ((m = itemRegex.exec(text)) !== null) {
      const title = m[1];
      const slug = m[2];
      const price = Number.parseFloat(m[3]);
      if (!/gold/i.test(title) || !/(bar|coin)/i.test(title)) continue;
      const wtMatch = title.match(/\b(20|25|50|100)\s*(?:gm|g|gram)\b/i);
      if (!wtMatch || !Number.isFinite(price)) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      const is22k = /22k|916/i.test(title);
      const is24k = /24k|999|995/i.test(title);
      if (!is22k && !is24k) continue;

      const karat: KaratPurity = is22k ? '22K' : '24K';
      const fineness = is22k
        ? 0.916
        : /999\.9/.test(title)
          ? 0.9999
          : /995/.test(title)
            ? 0.995
            : 0.999;

      if (!isWithinParity(price, grams, fineness, mcxLtp)) continue;
      const key = `${karat}-${grams}`;
      const existing = bestByKey.get(key);
      if (!existing || price / fineness < existing.price / existing.fineness) {
        bestByKey.set(key, { karat, grams, fineness, title, slug, price });
      }
    }

    const quotes: PurityQuoteInput[] = [];
    const logs: ScraperLogEntry[] = [];
    for (const item of bestByKey.values()) {
      quotes.push({
        name: 'Senco Gold',
        category: 'Jeweller',
        karat: item.karat,
        product: item.title,
        grams: item.grams,
        purityFineness: item.fineness,
        finalPrice: item.price,
        url: `https://sencogoldanddiamonds.com/products/${item.slug}`,
        updatedAt: now,
      });
      logs.push({
        t: now,
        site,
        ok: true,
        msg: `Senco ${item.karat} ${item.grams}g ₹${Math.round(item.price).toLocaleString('en-IN')}`,
      });
    }

    return { quotes, logs };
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

async function scrapeVaibhavLargeGold(mcxLtp: number): Promise<ScraperResult> {
  const url = 'https://www.vaibhavjewellers.com/gold-coins.html?product_list_limit=60';
  const site = 'vaibhavjewellers.com';
  const now = Date.now();
  try {
    const { status, text } = await fetchTextWithTimeout(url, 5000);
    if (status !== 200) {
      return {
        quotes: [],
        logs: [{ t: now, site, ok: false, msg: `HTTP ${status} on large bars` }],
      };
    }

    const blocks = text.split('product-item-info').slice(1);
    const bySize = new Map<
      number,
      { title: string; url: string; price: number; fineness: number }
    >();

    for (const b of blocks) {
      const u = b.match(/class="product-item-link"[^>]*href="([^"]+)"[^>]*>\s*([^<]+)/);
      const p = b.match(/data-price-amount="([0-9.]+)"/);
      if (!u || !p) continue;
      const title = u[2].trim();
      const price = Number.parseFloat(p[1]);
      if (!/(bar|coin)/i.test(title) || !/24\s*k/i.test(title)) continue;
      const wtMatch = title.match(/\b(20|25|50|100)\s*(?:grams|gram|gms|gm|g)\b/i);
      if (!wtMatch || !Number.isFinite(price)) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      const fineness = /999\.9/.test(title) ? 0.9999 : /995/.test(title) ? 0.995 : 0.999;
      if (!isWithinParity(price, grams, fineness, mcxLtp)) continue;
      const existing = bySize.get(grams);
      if (!existing || price < existing.price) {
        bySize.set(grams, { title, url: u[1], price, fineness });
      }
    }

    const quotes: PurityQuoteInput[] = [];
    const logs: ScraperLogEntry[] = [];
    for (const [grams, item] of bySize.entries()) {
      quotes.push({
        name: 'Vaibhav Jewellers',
        category: 'Jeweller',
        karat: '24K',
        product: item.title,
        grams,
        purityFineness: item.fineness,
        finalPrice: item.price,
        url: item.url,
        updatedAt: now,
      });
      logs.push({
        t: now,
        site,
        ok: true,
        msg: `Vaibhav 24K ${grams}g ₹${Math.round(item.price).toLocaleString('en-IN')}`,
      });
    }

    return { quotes, logs };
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

async function measureScraper(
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

async function fetchOtherPuritiesDirect(mcxLtp: number): Promise<void> {
  if (otherPuritiesInFlight) return otherPuritiesInFlight;

  otherPuritiesInFlight = (async () => {
    try {
      const results = await Promise.allSettled([
        measureScraper(() => scrapeKhazana22k(mcxLtp)),
        measureScraper(() => scrapePcChandra22k(mcxLtp)),
        measureScraper(() => scrapeThangamayil22k(mcxLtp)),
        measureScraper(() => scrapeCaratLane(mcxLtp)),
        measureScraper(() => scrapeIbja(mcxLtp)),
        measureScraper(() => scrapeBullionsCoIn(mcxLtp)),
        measureScraper(() => scrapeGoodreturns(mcxLtp)),
        measureScraper(() => scrapeGrowwDelhi(mcxLtp)),
        measureScraper(() => scrapeLiveMint(mcxLtp)),
        measureScraper(() => scrapeGoldRate24(mcxLtp)),
        measureScraper(() => scrapeBangaloreRefineryLargeGold(mcxLtp)),
        measureScraper(() => scrapeRankaLargeGold(mcxLtp)),
        measureScraper(() => scrapeSencoLargeGold(mcxLtp)),
        measureScraper(() => scrapeVaibhavLargeGold(mcxLtp)),
      ]);

      const quotes: PurityQuoteInput[] = [];
      const logs: ScraperLogEntry[] = [];

      for (const r of results) {
        if (r.status === 'fulfilled') {
          quotes.push(...r.value.quotes);
          logs.push(...r.value.logs);
        }
      }

      otherPuritiesCache = {
        quotes,
        logs,
        expiresAt:
          Date.now() +
          (quotes.length > 0 ? OTHER_PURITIES_TTL_MS : OTHER_PURITIES_RETRY_TTL_MS),
      };
    } finally {
      otherPuritiesInFlight = null;
      sellerCache = null;
    }
  })();

  return otherPuritiesInFlight;
}

function buildComparisonFromFeed(
  raw: BrewclawPayload,
  otherPurities: OtherPuritiesCache | null,
  globalSpot: GlobalSpotSnapshot | null,
  upstreamLog: ScraperLogEntry | null
): SellerComparisonData {
  if (!raw.mcx || !Number.isFinite(raw.mcx.ltp) || raw.mcx.ltp <= 0) {
    throw new Error('Upstream bullion feed missing valid MCX price.');
  }

  const mcxLtp = raw.mcx.ltp;
  const mcxClose = raw.mcx.close || mcxLtp;
  const mcxChange = mcxLtp - mcxClose;
  const mcxChangePct = mcxClose > 0 ? (mcxChange / mcxClose) * 100 : 0;

  const brokerage = 20;
  const dhanFees =
    (mcxLtp * (0.000021 + 0.000001 + 0.001) + brokerage + 125) * 1.18 +
    mcxLtp * 0.00002 +
    300;
  const dhanFinal = mcxLtp * 1.03 + dhanFees;

  const dhanRow = buildQuoteMetrics({
    id: 'dhan-gold-vault-24k',
    name: 'Dhan Gold Vault',
    category: 'Exchange / Vault',
    karat: '24K',
    product: 'MCX Gold Ten 10g Bar',
    grams: 10,
    purityFineness: 0.999,
    finalPrice: dhanFinal,
    mcxLtp,
    url: 'https://dhan.co/support/platforms/gold-vault/what-is-gold-vault-by-dhan/',
    updatedAt: raw.mcx.at || Date.now(),
    isDigital: false,
    note: raw.mcx.contract,
  });

  const sellerEntries = Object.values(raw.sellers ?? {}).filter(
    (s) =>
      s &&
      typeof s.name === 'string' &&
      Number.isFinite(s.price) &&
      s.price > 0 &&
      Number.isFinite(s.grams) &&
      s.grams > 0
  );

  const rows24k: BullionSellerQuote[] = sellerEntries.map((s) => {
    const purity = s.purity > 0 && s.purity <= 1 ? s.purity : 0.999;
    return buildQuoteMetrics({
      id: `${s.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-24k`,
      name: s.name,
      category: classifySeller(s.name, s.digital),
      karat: '24K',
      product: s.product || `${s.grams}g 24K Gold`,
      grams: s.grams,
      purityFineness: purity,
      finalPrice: s.price,
      mcxLtp,
      url: s.url,
      updatedAt: s.at || Date.now(),
      isDigital: Boolean(s.digital),
      sellBackPerGram:
        typeof s.sell === 'number' && Number.isFinite(s.sell)
          ? Math.round(s.sell)
          : undefined,
    });
  });

  const rowsOther: BullionSellerQuote[] = (otherPurities?.quotes ?? []).map((q, idx) =>
    buildQuoteMetrics({
      id: `${q.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${q.karat.toLowerCase()}-${idx}`,
      name: q.name,
      category: q.category,
      karat: q.karat,
      product: q.product,
      grams: q.grams,
      purityFineness: q.purityFineness,
      finalPrice: q.finalPrice,
      mcxLtp,
      url: q.url,
      updatedAt: q.updatedAt,
      isDigital: false,
      note: q.note,
    })
  );

  const combined = [dhanRow, ...rows24k, ...rowsOther].sort(
    (a, b) => a.per10g999 - b.per10g999
  );

  const lowest = combined[0]?.per10g999 ?? 0;
  for (const row of combined) {
    row.vsLowest = Math.max(0, row.per10g999 - lowest);
    row.vsLowestPct =
      lowest > 0 ? Number(((row.vsLowest / lowest) * 100).toFixed(2)) : 0;
  }

  const upstreamLogs: ScraperLogEntry[] = Array.isArray(raw.log)
    ? raw.log
        .filter(
          (entry) =>
            entry &&
            typeof entry.t === 'number' &&
            typeof entry.site === 'string' &&
            typeof entry.msg === 'string'
        )
        .map((entry) => ({
          t: entry.t as number,
          site: entry.site as string,
          ok: Boolean(entry.ok),
          msg: entry.msg as string,
        }))
    : [];

  const goldSpotLog = globalSpot?.logs.find((l) => l.site.includes('GC=F'));
  const mergedLogs = [
    ...(upstreamLog ? [upstreamLog] : []),
    ...(goldSpotLog ? [goldSpotLog] : []),
    ...(otherPurities?.logs ?? []),
    ...upstreamLogs,
  ]
    .sort((a, b) => b.t - a.t)
    .slice(0, 100);

  const globalParity = computeLandedParity({
    symbol: 'GC=F',
    comexUsdPerOz: globalSpot?.goldUsdPerOz ?? null,
    usdInr: globalSpot?.usdInr ?? null,
    benchmarkUnitGrams: 10,
    mcxLtp,
    updatedAt: globalSpot?.updatedAt ?? Date.now(),
  });

  const scraperStats = summarizeScraperStats(
    mergedLogs,
    Math.round(OTHER_PURITIES_TTL_MS / 1000)
  );

  return {
    metal: 'gold',
    benchmarkUnitGrams: 10,
    benchmarkUnitLabel: '10g',
    fetchedAt: new Date().toISOString(),
    sourceLabel: 'Live MCX & Multi-Purity Indian Bullion Seller Quotes',
    mcx: {
      ltp: Math.round(mcxLtp),
      close: Math.round(mcxClose),
      change: Math.round(mcxChange),
      changePct: Number(mcxChangePct.toFixed(2)),
      parity22k: Math.round(mcxLtp * (0.916 / 0.999)),
      parity18k: Math.round(mcxLtp * (0.75 / 0.999)),
      parity14k: Math.round(mcxLtp * (0.585 / 0.999)),
      contract: raw.mcx.contract || 'MCX Gold Ten',
      updatedAt: raw.mcx.at || Date.now(),
      tradedAt: raw.mcx.tradedAt || raw.mcx.at || Date.now(),
      ticks: Array.isArray(raw.mcxTicks) ? raw.mcxTicks : [],
    },
    globalParity,
    scraperStats,
    sellers: combined,
    scraperLogs: mergedLogs,
    otherPuritiesLoaded: Boolean(
      otherPurities && otherPurities.quotes.length > 0
    ),
    totalTracked: (raw.total ?? sellerEntries.length) + 1 + rowsOther.length,
  };
}

async function fetchDirectMcxGoldFallback(): Promise<BrewclawPayload> {
  const bullionsUrl = 'https://bullions.co.in/';
  const yfUrl =
    'https://query1.finance.yahoo.com/v8/finance/chart/GC=F?range=5d&interval=15m';
  const now = Date.now();

  const [buRes, yfRes, brplRes, rankaRes, vaibhavRes] = await Promise.allSettled([
    fetchTextWithTimeout(bullionsUrl, 5000),
    fetchTextWithTimeout(yfUrl, 4500),
    fetchTextWithTimeout('https://www.bangalorerefinery.com/products.json?limit=150', 5000),
    fetchTextWithTimeout('https://www.rankajewellers.com/products.json?limit=250', 5000),
    fetchTextWithTimeout('https://www.vaibhavjewellers.com/gold-coins.html?product_list_limit=60', 5000),
  ]);

  let mcxLtp = 0;
  let mcxClose = 0;
  const fallbackLogs: ScraperLogEntry[] = [];

  if (buRes.status === 'fulfilled' && buRes.value.status === 200) {
    const html = buRes.value.text;
    const stripped = html
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#x20b9;|&#8377;/gi, '₹')
      .replace(/\s+/g, ' ');

    const goldMcxMatch = stripped.match(
      /Gold\s*(?:·|&middot;)?\s*₹\s*per\s*10\s*g\s*India\s*Commodity\s*Exchange\s*₹\s*([0-9,]+)[\s\S]{0,180}?Previous\s*close\s*₹?\s*([0-9,]+)/i
    );
    const parsedLtp = parseNumber(goldMcxMatch?.[1]);
    const parsedClose = parseNumber(goldMcxMatch?.[2]);
    const json999 = parseNumber(
      html.match(/"k":"Standard","h":"999"[^}]*"p":\[\d+,(\d+(?:\.\d+)?)/i)?.[1] ??
        html.match(/"h":"999","f":99\.9,"p":\[\d+,(\d+(?:\.\d+)?)/i)?.[1]
    );

    if (parsedLtp && parsedLtp > 40000) {
      mcxLtp = parsedLtp;
      mcxClose = parsedClose && parsedClose > 40000 ? parsedClose : parsedLtp;
      fallbackLogs.push({
        t: now,
        site: 'bullions.co.in',
        ok: true,
        latencyMs: buRes.value.latencyMs,
        httpStatus: buRes.value.status,
        msg: `MCX Gold fallback ₹${Math.round(mcxLtp).toLocaleString('en-IN')}/10g`,
      });
    } else if (json999 && json999 > 40000) {
      mcxLtp = json999;
      mcxClose = json999;
      fallbackLogs.push({
        t: now,
        site: 'bullions.co.in',
        ok: true,
        latencyMs: buRes.value.latencyMs,
        httpStatus: buRes.value.status,
        msg: `India Gold 999 ₹${Math.round(mcxLtp).toLocaleString('en-IN')}/10g`,
      });
    }
  }

  if (mcxLtp <= 0) {
    try {
      const ibjaRes = await fetchTextWithTimeout('https://ibjarates.com/', 4500);
      if (ibjaRes.status === 200) {
        const pm = parseNumber(
          ibjaRes.text.match(/id="lblGold999_PM"[^>]*>([0-9,]+)/i)?.[1]
        );
        const am = parseNumber(
          ibjaRes.text.match(/id="lblGold999_AM"[^>]*>([0-9,]+)/i)?.[1]
        );
        if (pm || am) {
          mcxLtp = pm ?? am ?? 0;
          mcxClose = am ?? mcxLtp;
        }
      }
    } catch {
      // handled below
    }
  }

  if (mcxLtp <= 0) {
    throw new Error('Direct MCX Gold benchmark unavailable.');
  }

  let mcxTicks: McxTick[] = [];
  if (yfRes.status === 'fulfilled' && yfRes.value.status === 200) {
    try {
      const parsed = JSON.parse(yfRes.value.text) as {
        chart?: {
          result?: Array<{
            meta?: { regularMarketPrice?: number };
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
        const scale = mcxLtp / lastYf;
        const rawTicks: McxTick[] = [];
        for (let i = 0; i < timestamps.length; i++) {
          const c = closes[i];
          if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
            rawTicks.push({ t: timestamps[i] * 1000, p: Math.round(c * scale) });
          }
        }
        if (rawTicks.length > 1) {
          mcxTicks = rawTicks.slice(-96);
        }
      }
    } catch {
      // leave empty
    }
  }

  const sellerMap: Record<string, BrewclawSeller> = {};
  const addShopifyBest = (
    name: string,
    baseUrl: string,
    res: PromiseSettledResult<{ status: number; text: string; latencyMs: number }>
  ) => {
    if (res.status !== 'fulfilled' || res.value.status !== 200) return;
    try {
      const parsed = JSON.parse(res.value.text) as {
        products?: Array<{
          title?: string;
          handle?: string;
          variants?: Array<{ price?: string }>;
        }>;
      };
      let best: { title: string; handle: string; grams: number; price: number; purity: number; perG: number } | null = null;
      for (const p of parsed.products ?? []) {
        const title = p.title ?? '';
        const handle = p.handle ?? '';
        if (!/gold/i.test(title) || !/(bar|coin|vedhani)/i.test(title) || !/24k/i.test(title)) {
          continue;
        }
        const wtMatch = title.match(/\b(10|8|5|2|1)\s*(?:gram|gm|g)\b/i);
        const price = parseNumber(p.variants?.[0]?.price);
        if (!wtMatch || !price) continue;
        const grams = Number.parseFloat(wtMatch[1]);
        const purity = /999\.9/.test(title) ? 0.9999 : /995/.test(title) ? 0.995 : 0.999;
        if (!isWithinParity(price, grams, purity, mcxLtp)) continue;
        const perG = price / grams / purity;
        if (!best || (grams === 10 && best.grams !== 10) || (grams === best.grams && perG < best.perG)) {
          best = { title, handle, grams, price, purity, perG };
        }
      }
      if (best) {
        sellerMap[name] = {
          name,
          product: best.title,
          grams: best.grams,
          purity: best.purity,
          price: best.price,
          url: `${baseUrl}/products/${best.handle}`,
          at: now,
        };
        fallbackLogs.push({
          t: now,
          site: name,
          ok: true,
          latencyMs: res.value.latencyMs,
          httpStatus: res.value.status,
          msg: `${best.grams}g 24K ₹${Math.round(best.price).toLocaleString('en-IN')}`,
        });
      }
    } catch {
      // ignore parse error
    }
  };

  addShopifyBest('Bangalore Refinery', 'https://www.bangalorerefinery.com', brplRes);
  addShopifyBest('Ranka Jewellers', 'https://www.rankajewellers.com', rankaRes);

  if (vaibhavRes.status === 'fulfilled' && vaibhavRes.value.status === 200) {
    const blocks = vaibhavRes.value.text.split('product-item-info').slice(1);
    let best: { title: string; url: string; grams: number; price: number; purity: number } | null = null;
    for (const b of blocks) {
      const u = b.match(/class="product-item-link"[^>]*href="([^"]+)"[^>]*>\s*([^<]+)/);
      const p = b.match(/data-price-amount="([0-9.]+)"/);
      if (!u || !p) continue;
      const title = u[2].trim();
      const price = Number.parseFloat(p[1]);
      if (!/(bar|coin)/i.test(title) || !/24\s*k/i.test(title)) continue;
      const wtMatch = title.match(/\b(10|8|5|2|1)\s*(?:grams|gram|gms|gm|g)\b/i);
      if (!wtMatch || !Number.isFinite(price)) continue;
      const grams = Number.parseFloat(wtMatch[1]);
      const purity = /999\.9/.test(title) ? 0.9999 : /995/.test(title) ? 0.995 : 0.999;
      if (!isWithinParity(price, grams, purity, mcxLtp)) continue;
      if (!best || (grams === 10 && best.grams !== 10) || (grams === best.grams && price < best.price)) {
        best = { title, url: u[1], grams, price, purity };
      }
    }
    if (best) {
      sellerMap['Vaibhav Jewellers'] = {
        name: 'Vaibhav Jewellers',
        product: best.title,
        grams: best.grams,
        purity: best.purity,
        price: best.price,
        url: best.url,
        at: now,
      };
    }
  }

  return {
    mcx: {
      ltp: mcxLtp,
      close: mcxClose,
      contract: 'MCX Gold Ten (Direct)',
      at: now,
      tradedAt: now,
    },
    mcxTicks,
    sellers: sellerMap,
    log: fallbackLogs,
    total: Object.keys(sellerMap).length,
  };
}

async function fetchGroundedFallback(): Promise<BrewclawPayload> {
  const ai = getGeminiClient();
  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: `Search for today's live MCX Gold futures price per 10g in India AND today's live listed 24K gold coin/bar prices (including GST) across major Indian sellers: MMTC-PAMP (10g 999.9 bar), Tanishq (10g 24K coin), CoinBazaar RSBL (10g 999 bar), Augmont (10g digital gold incl 3% GST), Bangalore Refinery (10g 999.9 bar), BlueStone (10g 24K 995 coin), Kalyan Jewellers Candere (10g 24K coin), PN Gadgil (10g 24K 995 coin), Joyalukkas (10g 24K coin), Senco Gold (10g 24K coin).
Return ONLY valid JSON:
{
  "mcxLtp": number,
  "mcxClose": number,
  "contract": "MCX Gold Ten",
  "sellers": [
    {
      "name": "string",
      "product": "string",
      "grams": number,
      "purity": number,
      "price": number,
      "url": "https://...",
      "digital": boolean
    }
  ]
}`,
    config: {
      tools: [{ googleSearch: {} }],
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    },
  });

  const text = response.text ?? '';
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('Unable to extract seller prices from search fallback.');
  }
  const parsed = JSON.parse(match[0]) as {
    mcxLtp?: number;
    mcxClose?: number;
    contract?: string;
    sellers?: BrewclawSeller[];
  };
  const now = Date.now();
  const sellerMap: Record<string, BrewclawSeller> = {};
  const fallbackLogs: ScraperLogEntry[] = [
    {
      t: now,
      site: 'Google Search Grounding',
      ok: true,
      msg: `Fallback market read · MCX ₹${Math.round(parsed.mcxLtp || 0).toLocaleString('en-IN')}/10g`,
    },
  ];

  for (const s of parsed.sellers ?? []) {
    if (s?.name && Number.isFinite(s.price) && s.price > 0) {
      sellerMap[s.name] = {
        ...s,
        grams: s.grams || 10,
        purity: s.purity || 0.999,
        at: now,
      };
      fallbackLogs.push({
        t: now,
        site: s.name,
        ok: true,
        msg: `${s.product} ₹${Math.round(s.price).toLocaleString('en-IN')}`,
      });
    }
  }

  return {
    mcx: {
      ltp: parsed.mcxLtp || 0,
      close: parsed.mcxClose || parsed.mcxLtp || 0,
      contract: parsed.contract || 'MCX Gold Futures',
      at: now,
      tradedAt: now,
    },
    mcxTicks: [],
    sellers: sellerMap,
    log: fallbackLogs,
    total: Object.keys(sellerMap).length,
  };
}

export async function getLiveSellerData(force = false): Promise<SellerComparisonData> {
  if (!force && sellerCache && Date.now() < sellerCache.expiresAt) {
    return sellerCache.data;
  }

  if (inFlightPromise) {
    return inFlightPromise;
  }

  inFlightPromise = (async () => {
    try {
      let raw: BrewclawPayload;
      let upstreamLog: ScraperLogEntry | null = null;
      const upstreamStart = Date.now();

      const [upstreamOutcome, globalSpot] = await Promise.all([
        (async () => {
          try {
            const upstream = await fetch('https://gold.brewclaw.com/api/prices', {
              cache: 'no-store',
              signal: AbortSignal.timeout(6000),
            });
            const latencyMs = Date.now() - upstreamStart;
            if (!upstream.ok) {
              throw new Error(`HTTP ${upstream.status}`);
            }
            const payload = (await upstream.json()) as BrewclawPayload;
            upstreamLog = {
              t: Date.now(),
              site: 'gold.brewclaw.com',
              ok: true,
              latencyMs,
              httpStatus: upstream.status,
              msg: `MCX Gold Ten + ${Object.keys(payload.sellers ?? {}).length} 24K feeds synced`,
            };
            return payload;
          } catch (err) {
            upstreamLog = {
              t: Date.now(),
              site: 'gold.brewclaw.com',
              ok: false,
              latencyMs: Date.now() - upstreamStart,
              reason: err instanceof Error ? err.message : 'Upstream error',
              msg: `Primary MCX feed fallback (${err instanceof Error ? err.message : 'error'})`,
            };
            try {
              return await fetchDirectMcxGoldFallback();
            } catch {
              return await fetchGroundedFallback();
            }
          }
        })(),
        getGlobalSpotSnapshot().catch(() => null),
      ]);

      raw = upstreamOutcome;

      const mcxLtp = raw.mcx?.ltp ?? 0;
      if (mcxLtp > 0) {
        if (!otherPuritiesCache) {
          // Cold start: await direct HTTP scrapers so 22K / 18K / 14K populate immediately
          await fetchOtherPuritiesDirect(mcxLtp);
        } else if (Date.now() >= otherPuritiesCache.expiresAt) {
          // Background refresh so 5s SSE ticks stay instant
          void fetchOtherPuritiesDirect(mcxLtp);
        }
      }

      const data = buildComparisonFromFeed(
        raw,
        otherPuritiesCache,
        globalSpot,
        upstreamLog
      );
      sellerCache = {
        data,
        expiresAt: Date.now() + CACHE_TTL_MS,
      };
      return data;
    } finally {
      inFlightPromise = null;
    }
  })();

  return inFlightPromise;
}

export async function getLiveMarketSnapshot(
  force = false
): Promise<BullionMarketSnapshot> {
  const [gold, silver] = await Promise.all([
    getLiveSellerData(force),
    getLiveSilverData(force),
  ]);
  return {
    fetchedAt: new Date().toISOString(),
    gold,
    silver,
  };
}

