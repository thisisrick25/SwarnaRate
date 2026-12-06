'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpDown,
  ArrowUpRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileJson,
  Radio,
  Search,
  X,
} from 'lucide-react';
import type {
  BullionMarketData,
  BullionMetal,
  BullionPurity,
  SellerCategory,
} from '@/lib/types';
import {
  formatINR,
  formatISTTime,
  formatSignedINR,
  formatSignedPct,
} from '@/lib/format';
import McxInteractiveChart from './McxInteractiveChart';

type PurityTab = 'All' | BullionPurity;
type CategoryFilter = 'All' | SellerCategory;
type SortField =
  | 'normalized'
  | 'finalPrice'
  | 'markupPct'
  | 'breakevenPct'
  | 'name'
  | 'purityFineness';

interface BullionComparisonProps {
  data: BullionMarketData;
  mcxFlash: 'up' | 'down' | null;
  sellerFlashes: Record<string, 'up' | 'down'>;
}

const GOLD_PURITY_TABS: Array<{ id: PurityTab; label: string; finenessLabel: string }> = [
  { id: '24K', label: '24K (999)', finenessLabel: '999' },
  { id: '22K', label: '22K (916)', finenessLabel: '916' },
  { id: '18K', label: '18K (750)', finenessLabel: '750' },
  { id: '14K', label: '14K (585)', finenessLabel: '585' },
  { id: 'All', label: 'All Karats', finenessLabel: '999 eq.' },
];

const SILVER_PURITY_TABS: Array<{ id: PurityTab; label: string; finenessLabel: string }> = [
  { id: '999', label: '999 (Fine)', finenessLabel: '999' },
  { id: '925', label: '925 (Sterling)', finenessLabel: '925' },
  { id: 'All', label: 'All Purities', finenessLabel: '999 eq.' },
];

const GOLD_SIZES: Array<{ id: string; label: string; grams: number | null }> = [
  { id: 'All', label: 'All Sizes', grams: null },
  { id: '8g', label: '8g', grams: 8 },
  { id: '10g', label: '10g', grams: 10 },
  { id: '20g', label: '20g', grams: 20 },
  { id: '50g', label: '50g', grams: 50 },
  { id: '100g', label: '100g', grams: 100 },
];

const SILVER_SIZES: Array<{ id: string; label: string; grams: number | null }> = [
  { id: 'All', label: 'All Sizes', grams: null },
  { id: '1kg', label: '1kg', grams: 1000 },
  { id: '500g', label: '500g', grams: 500 },
  { id: '100g', label: '100g', grams: 100 },
  { id: '10g', label: '10g', grams: 10 },
];

function formatRelativeAge(timestampMs: number, referenceMs: number): string {
  const diffSec = Math.max(0, Math.round((referenceMs - timestampMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  return `${hrs}h ago`;
}

function formatLogTime(timestampMs: number): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(timestampMs));
  } catch {
    return '';
  }
}

function downloadFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeCsvCell(value: string | number | undefined | null): string {
  const str = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export default function BullionComparison({
  data,
  mcxFlash,
  sellerFlashes,
}: BullionComparisonProps) {
  const isSilver = data.metal === 'silver';
  const purityTabs = isSilver ? SILVER_PURITY_TABS : GOLD_PURITY_TABS;
  const sizeOptions = isSilver ? SILVER_SIZES : GOLD_SIZES;

  const [purityTab, setPurityTab] = useState<PurityTab>(
    isSilver ? '999' : '24K'
  );
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('All');
  const [finenessFilter, setFinenessFilter] = useState<'All' | '999.9' | '999' | '995'>(
    'All'
  );
  const [sizeFilter, setSizeFilter] = useState<string>('All');
  const [sortField, setSortField] = useState<SortField>('normalized');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [logFilter, setLogFilter] = useState<'all' | 'errors' | 'rejections'>('all');
  const [showSseBar, setShowSseBar] = useState(false);
  const [copiedMode, setCopiedMode] = useState<'url' | 'curl' | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => new Date(data.fetchedAt).getTime());

  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, []);

  const useStandardPurityScale = purityTab !== 'All';
  const activeNormalizedLabel =
    purityTabs.find((k) => k.id === purityTab)?.finenessLabel ?? '999';

  const getNormalizedPrice = (row: BullionMarketData['sellers'][number]) =>
    useStandardPurityScale ? row.normalizedStandardUnit : row.normalizedPureUnit;

  const purityScopedSellers = useMemo(() => {
    if (purityTab === 'All') return data.sellers;
    return data.sellers.filter((s) => s.karat === purityTab);
  }, [data.sellers, purityTab]);

  const activeMcx = useMemo(() => {
    let ratio = 1;
    let ltp = data.mcx.ltp;
    let subtitle = isSilver ? '999 Fine' : '24K · 999';

    if (purityTab === '22K') {
      ratio = 0.916 / 0.999;
      ltp = data.mcx.parity22k;
      subtitle = '22K · 916 Parity';
    } else if (purityTab === '18K') {
      ratio = 0.75 / 0.999;
      ltp = data.mcx.parity18k;
      subtitle = '18K · 750 Parity';
    } else if (purityTab === '14K') {
      ratio = 0.585 / 0.999;
      ltp = data.mcx.parity14k;
      subtitle = '14K · 585 Parity';
    } else if (purityTab === '925') {
      ratio = 0.925 / 0.999;
      ltp = data.mcx.parity925 ?? Math.round(data.mcx.ltp * ratio);
      subtitle = '925 Sterling Parity';
    } else if (purityTab === 'All') {
      subtitle = isSilver ? '999 Fine Eq.' : '999 Eq. Parity';
    }

    const close =
      ratio === 1 ? data.mcx.close : Math.round(data.mcx.close * ratio);
    const change = ratio === 1 ? data.mcx.change : ltp - close;
    const ticks =
      ratio === 1
        ? data.mcx.ticks
        : data.mcx.ticks.map((tk) => ({
            t: tk.t,
            p: Math.round(tk.p * ratio),
          }));

    return {
      ltp,
      close,
      change,
      changePct: data.mcx.changePct,
      ticks,
      subtitle,
      ratio,
    };
  }, [data.mcx, purityTab, isSilver]);

  const activeGlobalParity = useMemo(() => {
    const gp = data.globalParity;
    if (!gp) return null;
    const ratio = activeMcx.ratio;
    const rawInr = Math.round(gp.rawInr * ratio);
    const landedExGst = Math.round(gp.landedExGst * ratio);
    const landedInclGst = Math.round(gp.landedInclGst * ratio);
    const mcxBasisAmount = activeMcx.ltp - landedExGst;
    const mcxBasisPct =
      landedExGst > 0 ? Number(((mcxBasisAmount / landedExGst) * 100).toFixed(2)) : 0;
    return {
      ...gp,
      rawInr,
      landedExGst,
      landedInclGst,
      mcxBasisAmount,
      mcxBasisPct,
    };
  }, [data.globalParity, activeMcx.ratio, activeMcx.ltp]);

  const summaryStats = useMemo(() => {
    const scoped = [...purityScopedSellers].sort((a, b) =>
      purityTab === 'All'
        ? a.normalizedPureUnit - b.normalizedPureUnit
        : a.normalizedStandardUnit - b.normalizedStandardUnit
    );
    const lowestOverall = scoped[0] ?? null;
    const lowestPhysical =
      scoped.find(
        (s) => s.category === 'Refinery / Mint' || s.category === 'Jeweller'
      ) ?? null;
    const highestOverall = scoped[scoped.length - 1] ?? null;

    const markups = scoped
      .filter((s) => s.category !== 'Exchange / Vault')
      .map((s) => s.markupPct)
      .sort((a, b) => a - b);
    const medianMarkup =
      markups.length > 0 ? markups[Math.floor(markups.length / 2)] : 0;

    const spread =
      lowestOverall && highestOverall
        ? (purityTab === 'All'
            ? highestOverall.normalizedPureUnit - lowestOverall.normalizedPureUnit
            : highestOverall.normalizedStandardUnit - lowestOverall.normalizedStandardUnit)
        : 0;

    return { lowestOverall, lowestPhysical, medianMarkup, spread };
  }, [purityScopedSellers, purityTab]);

  const filteredLogs = useMemo(() => {
    if (logFilter === 'errors') {
      return data.scraperLogs.filter((l) => !l.ok);
    }
    if (logFilter === 'rejections') {
      return data.scraperLogs.filter(
        (l) => (l.rejectedCount && l.rejectedCount > 0) || Boolean(l.reason)
      );
    }
    return data.scraperLogs;
  }, [data.scraperLogs, logFilter]);

  const filteredSellers = useMemo(() => {
    const q = search.trim().toLowerCase();
    const targetGrams =
      sizeOptions.find((sz) => sz.id === sizeFilter)?.grams ?? null;

    const list = purityScopedSellers.filter((s) => {
      if (category !== 'All' && s.category !== category) return false;
      if (
        !isSilver &&
        purityTab === '24K' &&
        finenessFilter !== 'All' &&
        s.purityLabel !== finenessFilter
      ) {
        return false;
      }
      if (targetGrams !== null && s.grams !== targetGrams) return false;
      if (q) {
        const hay = `${s.name} ${s.product} ${s.category} ${s.karat}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = [...list].sort((a, b) => {
      if (sortField === 'name') {
        return sortDir === 'asc'
          ? a.name.localeCompare(b.name)
          : b.name.localeCompare(a.name);
      }
      if (sortField === 'normalized') {
        const valA =
          purityTab === 'All' ? a.normalizedPureUnit : a.normalizedStandardUnit;
        const valB =
          purityTab === 'All' ? b.normalizedPureUnit : b.normalizedStandardUnit;
        return sortDir === 'asc' ? valA - valB : valB - valA;
      }
      const diff = a[sortField] - b[sortField];
      return sortDir === 'asc' ? diff : -diff;
    });

    return sorted;
  }, [
    purityScopedSellers,
    purityTab,
    isSilver,
    search,
    category,
    finenessFilter,
    sizeFilter,
    sizeOptions,
    sortField,
    sortDir,
  ]);

  const activeBaseline = useMemo(() => {
    if (filteredSellers.length === 0) return 0;
    return Math.min(
      ...filteredSellers.map((s) =>
        purityTab === 'All' ? s.normalizedPureUnit : s.normalizedStandardUnit
      )
    );
  }, [filteredSellers, purityTab]);

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir(field === 'purityFineness' ? 'desc' : 'asc');
    }
  };

  const resetFilters = () => {
    setSearch('');
    setCategory('All');
    setFinenessFilter('All');
    setSizeFilter('All');
    setSortField('normalized');
    setSortDir('asc');
  };

  const channelOptions: ReadonlyArray<CategoryFilter> = isSilver
    ? ['All', 'Refinery / Mint', 'Jeweller', 'Market Benchmark']
    : [
        'All',
        'Refinery / Mint',
        'Jeweller',
        'Market Benchmark',
        'Digital Gold',
        'Exchange / Vault',
      ];

  const exportCsv = () => {
    const headers = [
      'Rank',
      'Seller',
      'Category',
      'Karat',
      'Product',
      'Weight_g',
      'Fineness',
      'Final_Price_INR',
      'MCX_Value_INR',
      'Markup_INR',
      'Markup_Pct',
      'GST_3Pct_INR',
      `Per_${data.benchmarkUnitLabel}_${activeNormalizedLabel}_INR`,
      'vs_Lowest_INR',
      'Breakeven_vs_MCX_Pct',
      'Bid_Ask_Spread_Pct',
      'Sell_Back_Per_g_INR',
      'URL',
      'Updated_IST',
    ];
    const lines = [headers.join(',')];
    filteredSellers.forEach((row, idx) => {
      const norm = getNormalizedPrice(row);
      const delta = norm - activeBaseline;
      lines.push(
        [
          idx + 1,
          row.name,
          row.category,
          row.karat,
          row.product,
          row.grams,
          row.purityLabel,
          row.finalPrice,
          row.metalValueAtMcx,
          row.markupAmount,
          row.markupPct,
          row.gstAmount,
          norm,
          delta,
          row.breakevenPct,
          row.bidAskSpreadPct ?? '',
          row.sellBackPerGram ?? '',
          row.url,
          formatISTTime(new Date(row.updatedAt).toISOString()),
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    downloadFile(
      `swarnarate-${data.metal}-${purityTab.toLowerCase()}-${stamp}.csv`,
      '\uFEFF' + lines.join('\n'),
      'text/csv;charset=utf-8;'
    );
  };

  const exportJson = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      metal: data.metal,
      purityScope: purityTab,
      normalizedUnit: `${data.benchmarkUnitLabel} (${activeNormalizedLabel})`,
      sseStreamEndpoint: '/api/bullion/stream',
      mcxBenchmark: {
        contract: data.mcx.contract,
        ltp: activeMcx.ltp,
        prevClose: activeMcx.close,
        change: activeMcx.change,
        changePct: activeMcx.changePct,
      },
      globalParity: activeGlobalParity,
      scraperStats: data.scraperStats ?? null,
      sellers: filteredSellers.map((row, idx) => {
        const norm = getNormalizedPrice(row);
        return {
          rank: idx + 1,
          id: row.id,
          name: row.name,
          category: row.category,
          karat: row.karat,
          product: row.product,
          grams: row.grams,
          purityFineness: row.purityFineness,
          purityLabel: row.purityLabel,
          finalPriceInr: row.finalPrice,
          mcxValueInr: row.metalValueAtMcx,
          markupAmountInr: row.markupAmount,
          markupPct: row.markupPct,
          gst3PctInr: row.gstAmount,
          normalizedPerUnitInr: norm,
          vsLowestInr: norm - activeBaseline,
          breakevenVsMcxPct: row.breakevenPct,
          bidAskSpreadPct: row.bidAskSpreadPct ?? null,
          sellBackPerGramInr: row.sellBackPerGram ?? null,
          url: row.url,
          updatedAt: new Date(row.updatedAt).toISOString(),
        };
      }),
    };
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    downloadFile(
      `swarnarate-${data.metal}-${purityTab.toLowerCase()}-${stamp}.json`,
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8;'
    );
  };

  const copySseSnippet = async (mode: 'url' | 'curl') => {
    const origin =
      typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
    const endpoint = `${origin}/api/bullion/stream`;
    const text =
      mode === 'url'
        ? endpoint
        : `curl -N -H "Accept: text/event-stream" "${endpoint}"`;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMode(mode);
      setTimeout(() => setCopiedMode((prev) => (prev === mode ? null : prev)), 2000);
    } catch {
      // Ignore clipboard failures in restricted frames
    }
  };

  const isMcxPositive = activeMcx.change >= 0;
  const errorCount = data.scraperLogs.filter((l) => !l.ok).length;
  const rejectionCount = data.scraperLogs.filter(
    (l) => (l.rejectedCount && l.rejectedCount > 0) || Boolean(l.reason)
  ).length;
  const waitingForOtherPurities =
    !isSilver &&
    purityTab !== '24K' &&
    !data.otherPuritiesLoaded &&
    purityScopedSellers.length === 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="space-y-1.5">
        <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 dark:text-slate-50 text-balance">
          {isSilver
            ? 'Silver Bullion Seller Comparison — India'
            : 'Gold Bullion Seller Comparison — India'}
        </h1>
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span>{data.mcx.contract}</span>
          <span aria-hidden="true">·</span>
          <span>
            {isSilver ? '999 Fine & 925 Sterling' : '24K, 22K, 18K & 14K'}
          </span>
          <span aria-hidden="true">·</span>
          <span>Listed prices incl. making &amp; 3% GST</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">
            Live stream · Synced {formatISTTime(data.fetchedAt)}
          </span>
        </div>
      </div>

      {/* Top Purity Toggle (Controls MCX Benchmark, Chart, Summary Stats & Listings) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Select bullion purity"
          className="inline-flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-200/75 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-800"
        >
          {purityTabs.map((tab) => {
            const count =
              tab.id === 'All'
                ? data.sellers.length
                : data.sellers.filter((s) => s.karat === tab.id).length;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setPurityTab(tab.id);
                  if (tab.id !== '24K') setFinenessFilter('All');
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  purityTab === tab.id
                    ? isSilver
                      ? 'bg-slate-700 dark:bg-slate-200 text-white dark:text-slate-900 shadow-xs'
                      : 'bg-amber-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {tab.label} ({count})
              </button>
            );
          })}
        </div>

        <span className="text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums">
          Benchmark normalized per {data.benchmarkUnitLabel} ({activeNormalizedLabel})
        </span>
      </div>

      {/* MCX Benchmark Overview Card */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: MCX Live Exchange Price + Purity Parities + Global Landed Parity + Summary Stats */}
          <div className="lg:col-span-6 flex flex-col justify-between gap-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  {isSilver
                    ? `MCX Silver Benchmark (${activeMcx.subtitle}) · ${data.mcx.contract}`
                    : `MCX Gold Benchmark (${activeMcx.subtitle}) · ${data.mcx.contract}`}
                </p>
                <div className="flex items-baseline gap-2">
                  <span
                    className={`font-mono text-3xl font-semibold tabular-nums transition-colors duration-300 ${
                      mcxFlash === 'up'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : mcxFlash === 'down'
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-slate-900 dark:text-slate-50'
                    }`}
                  >
                    {formatINR(activeMcx.ltp)}
                  </span>
                  <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                    / {data.benchmarkUnitLabel}
                  </span>
                </div>
                <div className="pt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                  {isMcxPositive ? (
                    <span className="inline-flex items-center gap-1 text-xs font-mono font-medium text-emerald-700 dark:text-emerald-400 tabular-nums">
                      <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                      {formatSignedINR(activeMcx.change)} (
                      {formatSignedPct(activeMcx.changePct)}) today
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-xs font-mono font-medium text-red-700 dark:text-red-400 tabular-nums">
                      <ArrowDownRight className="w-3.5 h-3.5" aria-hidden="true" />
                      {formatSignedINR(activeMcx.change)} (
                      {formatSignedPct(activeMcx.changePct)}) today
                    </span>
                  )}
                </div>
              </div>

              <div className="text-right text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums space-y-1">
                <div>
                  <p>Prev Close</p>
                  <p className="font-medium text-slate-800 dark:text-slate-200">
                    {formatINR(activeMcx.close)}
                  </p>
                </div>
                <p className="text-[11px]">
                  Last tick {formatRelativeAge(data.mcx.updatedAt, nowMs)}
                </p>
              </div>
            </div>

            {/* Live Purity Parity Reference Strip */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-slate-600 dark:text-slate-300 tabular-nums">
              {isSilver ? (
                <>
                  <span>
                    925 Sterling:{' '}
                    <strong className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatINR(data.mcx.parity925 ?? 0)}
                    </strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-400">
                    ·
                  </span>
                  <span>
                    900 Coin:{' '}
                    <strong className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatINR(data.mcx.parity900 ?? 0)}
                    </strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-400">
                    ·
                  </span>
                  <span>
                    Per 10g (999):{' '}
                    <strong className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatINR(Math.round(data.mcx.ltp / 100))}
                    </strong>
                  </span>
                </>
              ) : (
                <>
                  <span>
                    22K (916):{' '}
                    <strong className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatINR(data.mcx.parity22k)}
                    </strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-400">
                    ·
                  </span>
                  <span>
                    18K (750):{' '}
                    <strong className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatINR(data.mcx.parity18k)}
                    </strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-400">
                    ·
                  </span>
                  <span>
                    14K (585):{' '}
                    <strong className="font-semibold text-slate-900 dark:text-slate-100">
                      {formatINR(data.mcx.parity14k)}
                    </strong>
                  </span>
                </>
              )}
            </div>

            {/* Global Spot (COMEX) vs MCX Landed Import Parity */}
            {activeGlobalParity && (
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  <span>
                    COMEX {activeGlobalParity.symbol} ${activeGlobalParity.comexUsdPerOz.toFixed(2)}/oz
                    {' · '}USD/INR ₹{activeGlobalParity.usdInr.toFixed(2)}
                  </span>
                  <span>
                    +{activeGlobalParity.dutyPct}% Duty (ex-GST)
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-3 pt-0.5">
                  <div>
                    <p className="text-slate-500 dark:text-slate-400">
                      Landed (ex-GST)
                    </p>
                    <p className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                      {formatINR(activeGlobalParity.landedExGst)}
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500 dark:text-slate-400">
                      Landed (+3% GST)
                    </p>
                    <p className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                      {formatINR(activeGlobalParity.landedInclGst)}
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500 dark:text-slate-400">
                      MCX Domestic Basis
                    </p>
                    <p
                      className={`mt-0.5 font-mono font-semibold tabular-nums ${
                        activeGlobalParity.mcxBasisAmount >= 0
                          ? 'text-amber-700 dark:text-amber-400'
                          : 'text-emerald-700 dark:text-emerald-400'
                      }`}
                    >
                      {formatSignedINR(activeGlobalParity.mcxBasisAmount)} (
                      {formatSignedPct(activeGlobalParity.mcxBasisPct)})
                    </p>
                  </div>
                </div>
              </div>
            )}

            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 grid grid-cols-3 gap-3 text-xs">
              <div>
                <p className="text-slate-500 dark:text-slate-400">
                  Lowest ({purityTab === 'All' ? '999 eq.' : purityTab})
                </p>
                <p className="mt-0.5 font-mono font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                  {summaryStats.lowestOverall
                    ? formatINR(getNormalizedPrice(summaryStats.lowestOverall))
                    : '—'}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {summaryStats.lowestOverall?.name ?? '—'}
                </p>
              </div>
              <div>
                <p className="text-slate-500 dark:text-slate-400">Lowest Coin / Bar</p>
                <p className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                  {summaryStats.lowestPhysical
                    ? formatINR(getNormalizedPrice(summaryStats.lowestPhysical))
                    : '—'}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {summaryStats.lowestPhysical?.name ?? '—'}
                </p>
              </div>
              <div>
                <p className="text-slate-500 dark:text-slate-400">Median Markup</p>
                <p className="mt-0.5 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                  {summaryStats.medianMarkup >= 0 ? '+' : ''}
                  {summaryStats.medianMarkup.toFixed(1)}%
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
                  Spread {formatINR(summaryStats.spread)}
                </p>
              </div>
            </div>
          </div>

          {/* Right: Interactive Crosshair MCX Chart + Seller Spread Overlay */}
          <div className="lg:col-span-6 pt-4 lg:pt-0 lg:pl-6 border-t lg:border-t-0 lg:border-l border-slate-100 dark:border-slate-800">
            <McxInteractiveChart
              ticks={activeMcx.ticks}
              prevClose={activeMcx.close}
              lowestSellerAsk={
                summaryStats.lowestOverall
                  ? getNormalizedPrice(summaryStats.lowestOverall)
                  : null
              }
              lowestSellerName={summaryStats.lowestOverall?.name ?? null}
              metal={data.metal}
              subtitle={activeMcx.subtitle}
              unitLabel={data.benchmarkUnitLabel}
            />
          </div>
        </div>
      </div>

      {/* Seller Comparison Table Card */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        {/* Toolbar */}
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
          {/* Row 1: Search + Export & Live Stream Actions */}
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search
                className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  isSilver
                    ? 'Search silver seller or bar (e.g. Bangalore Refinery, PNG, 1kg)...'
                    : 'Search seller, purity, or size (e.g. Ranka, 50g, 100g, 916)...'
                }
                aria-label="Filter bullion sellers"
                className="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mr-1">
                {filteredSellers.length} of {purityScopedSellers.length} listings
              </span>

              <button
                type="button"
                onClick={exportCsv}
                disabled={filteredSellers.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Export CSV
              </button>

              <button
                type="button"
                onClick={exportJson}
                disabled={filteredSellers.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileJson className="w-3.5 h-3.5" aria-hidden="true" />
                Export JSON
              </button>

              <button
                type="button"
                onClick={() => setShowSseBar((v) => !v)}
                aria-expanded={showSseBar}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  showSseBar
                    ? 'border-amber-600/50 bg-amber-50/70 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <Radio className="w-3.5 h-3.5" aria-hidden="true" />
                SSE Feed
              </button>
            </div>
          </div>

          {/* Expandable Live SSE Stream Details Strip */}
          {showSseBar && (
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2.5 border-t border-slate-100 dark:border-slate-800 text-xs">
              <div className="flex flex-wrap items-center gap-2 font-mono text-slate-600 dark:text-slate-300">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  GET /api/bullion/stream
                </span>
                <span aria-hidden="true" className="text-slate-400">
                  ·
                </span>
                <span>text/event-stream (5s snapshot ticks for Gold &amp; Silver)</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copySseSnippet('url')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  {copiedMode === 'url' ? (
                    <Check className="w-3 h-3 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3 h-3" aria-hidden="true" />
                  )}
                  {copiedMode === 'url' ? 'Copied URL' : 'Copy URL'}
                </button>
                <button
                  type="button"
                  onClick={() => void copySseSnippet('curl')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  {copiedMode === 'curl' ? (
                    <Check className="w-3 h-3 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3 h-3" aria-hidden="true" />
                  )}
                  {copiedMode === 'curl' ? 'Copied curl' : 'Copy curl'}
                </button>
              </div>
            </div>
          )}

          {/* Row 2: Channel, Fineness (for 24K Gold), & Weight Filters */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label="Filter by seller category"
                className="inline-flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800/90"
              >
                {channelOptions.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategory(cat)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      category === cat
                        ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {cat === 'All' ? 'All Channels' : cat}
                  </button>
                ))}
              </div>

              {!isSilver && purityTab === '24K' && (
                <div
                  role="group"
                  aria-label="Filter 24K fineness"
                  className="inline-flex items-center p-1 rounded-lg bg-slate-100 dark:bg-slate-800/90"
                >
                  {(['All', '999.9', '999', '995'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setFinenessFilter(p)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        finenessFilter === p
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {p === 'All' ? 'All Fineness' : p}
                    </button>
                  ))}
                </div>
              )}

              <div
                role="group"
                aria-label="Filter by product size"
                className="inline-flex items-center p-1 rounded-lg bg-slate-100 dark:bg-slate-800/90"
              >
                {sizeOptions.map((sz) => (
                  <button
                    key={sz.id}
                    type="button"
                    onClick={() => setSizeFilter(sz.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      sizeFilter === sz.id
                        ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {sz.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* High-Density Comparison Table */}
        {waitingForOtherPurities ? (
          <div className="py-12 px-4 text-center space-y-2">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
              Loading live {purityTab} Indian seller quotes...
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Quotes stream in automatically from live Indian bullion &amp; jeweller feeds.
            </p>
          </div>
        ) : filteredSellers.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-4 w-10">#</th>
                  <th className="py-3 px-4">
                    <button
                      type="button"
                      onClick={() => toggleSort('name')}
                      className="inline-flex items-center gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer whitespace-nowrap"
                    >
                      Seller
                      <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 whitespace-nowrap">Product Listed</th>
                  <th className="py-3 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('purityFineness')}
                      className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer whitespace-nowrap"
                    >
                      Purity
                      <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('finalPrice')}
                      className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer whitespace-nowrap"
                    >
                      Final Price
                      <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">
                    {isSilver ? 'Silver at MCX' : 'Gold at MCX'}
                  </th>
                  <th className="py-3 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('markupPct')}
                      className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer whitespace-nowrap"
                    >
                      Markup
                      <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">
                    GST (3%)
                  </th>
                  <th className="py-3 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('breakevenPct')}
                      className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer whitespace-nowrap"
                    >
                      Breakeven
                      <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => toggleSort('normalized')}
                      className="inline-flex items-center justify-end gap-1 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer whitespace-nowrap"
                    >
                      Per {data.benchmarkUnitLabel} ({activeNormalizedLabel})
                      <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">
                    vs Lowest
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-sm">
                {filteredSellers.map((row, idx) => {
                  const normalizedVal = getNormalizedPrice(row);
                  const deltaFromBaseline = normalizedVal - activeBaseline;
                  const isCheapestInView = deltaFromBaseline === 0;
                  const flash = sellerFlashes[row.id];

                  return (
                    <tr
                      key={row.id}
                      className={`transition-colors ${
                        isCheapestInView
                          ? 'bg-emerald-50/40 dark:bg-emerald-950/15'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      <td className="py-3 px-4 font-mono text-xs text-slate-400 dark:text-slate-500 tabular-nums">
                        {idx + 1}
                      </td>
                      <td className="py-3 px-4">
                        <a
                          href={row.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="group inline-flex items-center gap-1.5 font-medium text-slate-900 dark:text-slate-100 hover:text-amber-700 dark:hover:text-amber-400 transition-colors"
                        >
                          <span>{row.name}</span>
                          <ExternalLink
                            className="w-3 h-3 opacity-50 group-hover:opacity-100 shrink-0"
                            aria-hidden="true"
                          />
                        </a>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          {row.category} · {row.karat}
                        </p>
                      </td>
                      <td className="py-3 px-4">
                        <p className="text-slate-800 dark:text-slate-200">
                          {row.product}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {row.note
                            ? row.note
                            : `Checked ${formatRelativeAge(row.updatedAt, nowMs)}`}
                          {row.isDigital && row.sellBackPerGram
                            ? ` · Sell-back ${formatINR(row.sellBackPerGram)}/g`
                            : ''}
                        </p>
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-slate-700 dark:text-slate-300 tabular-nums">
                        {isSilver ? row.purityLabel : `${row.karat} (${row.purityLabel})`}
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-mono font-semibold tabular-nums transition-colors duration-300 ${
                          flash === 'down'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : flash === 'up'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {formatINR(row.finalPrice)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                        {formatINR(row.metalValueAtMcx)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums">
                        <p className="text-slate-900 dark:text-slate-100">
                          {formatINR(row.markupAmount)}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          {row.markupPct >= 0 ? '+' : ''}
                          {row.markupPct.toFixed(1)}%
                        </p>
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                        {formatINR(row.gstAmount)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums">
                        <p className="text-slate-900 dark:text-slate-100">
                          {row.breakevenPct >= 0 ? '+' : ''}
                          {row.breakevenPct.toFixed(1)}%
                        </p>
                        {typeof row.bidAskSpreadPct === 'number' ? (
                          <p className="text-xs text-slate-500 dark:text-slate-400">
                            Bid-Ask {row.bidAskSpreadPct.toFixed(1)}%
                          </p>
                        ) : (
                          <p className="text-xs text-slate-400 dark:text-slate-500">
                            incl. 3% GST
                          </p>
                        )}
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-mono font-semibold tabular-nums transition-colors duration-300 ${
                          flash === 'down'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : flash === 'up'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-slate-900 dark:text-slate-50'
                        }`}
                      >
                        {formatINR(normalizedVal)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">
                        {isCheapestInView ? (
                          <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                            Lowest
                          </span>
                        ) : (
                          <span className="text-slate-600 dark:text-slate-400">
                            +{formatINR(deltaFromBaseline)}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="py-12 px-4 text-center space-y-3">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              No bullion sellers matched your current filters.
            </p>
            <button
              type="button"
              onClick={resetFilters}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Reset Filters
            </button>
          </div>
        )}
      </div>

      {/* Calculation Methodology & Settlement Notes */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-2.5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            How Purities &amp; Sellers Are Normalized
          </h2>
          <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            <strong className="text-slate-800 dark:text-slate-200">
              {isSilver ? 'Silver at MCX' : 'Gold at MCX'}
            </strong>{' '}
            {isSilver
              ? 'values each bar or coin by its exact weight and purity (999 Fine or 925 Sterling) at the live MCX Silver rate.'
              : 'values each item’s exact weight and purity (999.9, 999, 995, 916, 750, or 585) at the live MCX exchange rate.'}{' '}
            <strong className="text-slate-800 dark:text-slate-200">
              Markup
            </strong>{' '}
            isolates the seller&apos;s making, minting, or exchange fee before 3% GST.{' '}
            <strong className="text-slate-800 dark:text-slate-200">
              Per {data.benchmarkUnitLabel}
            </strong>{' '}
            normalizes every weight to {data.benchmarkUnitLabel} at the selected purity standard (or 999 pure equivalent when viewing All).
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 space-y-2.5">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {isSilver
              ? 'Silver Bar Weight vs Minting Premiums'
              : 'Exchange Settlement vs Instant Retail Delivery'}
          </h2>
          <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            {isSilver ? (
              <>
                Because Silver has a lower price per gram than Gold, fixed minting, assay packaging, and insured courier costs have a larger impact on smaller weights.{' '}
                <strong className="text-slate-800 dark:text-slate-200">
                  1kg and 500g refinery bars
                </strong>{' '}
                typically trade within 1–5% of MCX parity (excl. 3% GST), whereas 10g–50g retail coins carry higher per-kg premiums.
              </>
            ) : (
              <>
                The{' '}
                <strong className="text-slate-800 dark:text-slate-200">
                  Dhan Gold Vault
                </strong>{' '}
                benchmark includes MCX Gold Ten (10g) plus brokerage, exchange, SEBI, stamp duty, ~0.1% settlement, ₹125 vault fee, ₹300 MCXCCL packing, 18% GST on charges, and 3% gold GST (excluding courier shipping). Unlike instant retail bars or digital gold (which offers instant sell-back), exchange-settled gold enters your vault after monthly contract expiry for physical delivery.
              </>
            )}
          </p>
        </div>
      </div>

      {/* Live Scraper Log & Pipeline Telemetry */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 flex flex-col justify-between gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Live Scraper Log &amp; Pipeline Telemetry
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
              {data.scraperStats
                ? `Success ${data.scraperStats.successRatePct}% (${data.scraperStats.successCount}/${data.scraperStats.totalRequests}) · Avg Latency ${data.scraperStats.avgLatencyMs !== null ? `${data.scraperStats.avgLatencyMs}ms` : '—'} · Cache TTL ${data.scraperStats.cacheTtlSec}s · ${data.scraperStats.rejectedTotal} parity rejections`
                : isSilver
                  ? `${data.sellers.length} Silver listings (999/925) · ${errorCount} recent HTTP errors`
                  : `${data.sellers.length} Gold listings across 24K/22K/18K/14K · ${errorCount} recent HTTP errors`}
            </p>
          </div>

          <div
            role="group"
            aria-label="Filter scraper log entries"
            className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800/90"
          >
            <button
              type="button"
              onClick={() => setLogFilter('all')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                logFilter === 'all'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              All ({data.scraperLogs.length})
            </button>
            <button
              type="button"
              onClick={() => setLogFilter('errors')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                logFilter === 'errors'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Errors ({errorCount})
            </button>
            <button
              type="button"
              onClick={() => setLogFilter('rejections')}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                logFilter === 'rejections'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Diagnostics ({rejectionCount})
            </button>
          </div>
        </div>

        <div
          className="h-64 overflow-y-auto pr-1 space-y-1.5 font-mono text-xs tabular-nums"
          aria-label="Live scraper log entries"
        >
          {filteredLogs.length > 0 ? (
            filteredLogs.map((entry, i) => (
              <div
                key={`${entry.t}-${entry.site}-${i}`}
                className="flex flex-wrap sm:flex-nowrap items-start gap-2.5 py-0.5 leading-snug"
              >
                <span className="text-slate-400 dark:text-slate-500 shrink-0">
                  {formatLogTime(entry.t)}
                </span>
                {entry.ok ? (
                  <span
                    className="inline-flex items-center text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5"
                    aria-label="Success"
                  >
                    <Check className="w-3.5 h-3.5" aria-hidden="true" />
                  </span>
                ) : (
                  <span
                    className="inline-flex items-center text-red-600 dark:text-red-400 shrink-0 mt-0.5"
                    aria-label="Failed"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </span>
                )}
                <span className="text-slate-800 dark:text-slate-200 font-medium shrink-0">
                  {entry.site}
                </span>
                {(entry.httpStatus !== undefined || entry.latencyMs !== undefined) && (
                  <span className="text-slate-400 dark:text-slate-500 shrink-0">
                    {[
                      entry.httpStatus ? `HTTP ${entry.httpStatus}` : null,
                      entry.latencyMs !== undefined ? `${entry.latencyMs}ms` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                )}
                <span className="text-slate-500 dark:text-slate-400 break-words min-w-0">
                  {entry.msg}
                  {entry.reason ? ` · ${entry.reason}` : ''}
                </span>
              </div>
            ))
          ) : (
            <div className="h-full flex items-center justify-center text-slate-400 dark:text-slate-500">
              No scraper entries recorded for this filter.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
