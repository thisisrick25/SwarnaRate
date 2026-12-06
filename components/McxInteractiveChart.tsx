'use client';

import React, { useMemo, useRef, useState } from 'react';
import type { BullionMetal, McxTick } from '@/lib/types';
import { formatINR, formatISTTime, formatSignedINR, formatSignedPct } from '@/lib/format';

interface McxInteractiveChartProps {
  ticks: McxTick[];
  prevClose: number;
  lowestSellerAsk: number | null;
  lowestSellerName?: string | null;
  metal: BullionMetal;
  subtitle: string;
  unitLabel: string;
}

export default function McxInteractiveChart({
  ticks,
  prevClose,
  lowestSellerAsk,
  lowestSellerName,
  metal,
  subtitle,
  unitLabel,
}: McxInteractiveChartProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [showRefs, setShowRefs] = useState(true);
  const [showSellerSpread, setShowSellerSpread] = useState(true);

  const strokeColor = metal === 'silver' ? '#64748B' : '#D97706';
  const gradId = `mcxInteractiveGrad-${metal}`;

  const chart = useMemo(() => {
    if (ticks.length < 2) return null;

    const width = 520;
    const height = 148;
    const padX = 6;
    const padTop = 12;
    const padBottom = 14;
    const plotW = width - padX * 2;
    const plotH = height - padTop - padBottom;

    let minTick = ticks[0].p;
    let maxTick = ticks[0].p;
    let sum = 0;

    for (const tk of ticks) {
      if (tk.p < minTick) minTick = tk.p;
      if (tk.p > maxTick) maxTick = tk.p;
      sum += tk.p;
    }

    const sessionMean = Math.round(sum / ticks.length);

    let yMin = minTick;
    let yMax = maxTick;

    if (showRefs && prevClose > 0) {
      if (prevClose >= minTick * 0.96 && prevClose <= maxTick * 1.04) {
        yMin = Math.min(yMin, prevClose);
        yMax = Math.max(yMax, prevClose);
      }
      yMin = Math.min(yMin, sessionMean);
      yMax = Math.max(yMax, sessionMean);
    }

    const askWithinPlot =
      showSellerSpread &&
      lowestSellerAsk !== null &&
      lowestSellerAsk > 0 &&
      lowestSellerAsk <= maxTick * 1.12;

    if (askWithinPlot && lowestSellerAsk !== null) {
      yMax = Math.max(yMax, lowestSellerAsk);
    }

    const rawSpan = yMax - yMin || Math.max(1, maxTick * 0.002);
    const padVal = rawSpan * 0.08;
    const domainMin = yMin - padVal;
    const domainMax = yMax + padVal;
    const domainSpan = domainMax - domainMin || 1;

    const toX = (i: number) => padX + (i / (ticks.length - 1)) * plotW;
    const toY = (price: number) =>
      padTop + (1 - (price - domainMin) / domainSpan) * plotH;

    const coords = ticks.map((tk, i) => ({
      x: toX(i),
      y: toY(tk.p),
      t: tk.t,
      p: tk.p,
    }));

    const line = `M ${coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' L ')}`;
    const area = `M ${coords[0].x.toFixed(1)},${(height - padBottom).toFixed(1)} L ${coords
      .map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(' L ')} L ${coords[coords.length - 1].x.toFixed(1)},${(
      height - padBottom
    ).toFixed(1)} Z`;

    const prevCloseY =
      prevClose >= domainMin && prevClose <= domainMax ? toY(prevClose) : null;
    const meanY = toY(sessionMean);
    const askY =
      askWithinPlot && lowestSellerAsk !== null ? toY(lowestSellerAsk) : null;

    const spreadRibbon =
      askY !== null
        ? `M ${coords[0].x.toFixed(1)},${askY.toFixed(1)} L ${coords[coords.length - 1].x.toFixed(1)},${askY.toFixed(1)} L ${[...coords]
            .reverse()
            .map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)
            .join(' L ')} Z`
        : null;

    return {
      width,
      height,
      padX,
      padTop,
      padBottom,
      coords,
      line,
      area,
      minTick,
      maxTick,
      sessionMean,
      prevCloseY,
      meanY,
      askY,
      askWithinPlot,
      spreadRibbon,
    };
  }, [ticks, prevClose, lowestSellerAsk, showRefs, showSellerSpread]);

  const activeIdx =
    chart && hoverIdx !== null
      ? Math.max(0, Math.min(chart.coords.length - 1, hoverIdx))
      : chart
        ? chart.coords.length - 1
        : null;

  const activeCoord =
    chart && activeIdx !== null ? chart.coords[activeIdx] : null;

  const handlePointerMove = (clientX: number) => {
    if (!svgRef.current || !chart) return;
    const rect = svgRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (clientX - rect.left) / rect.width;
    const clamped = Math.max(0, Math.min(1, ratio));
    const idx = Math.round(clamped * (chart.coords.length - 1));
    setHoverIdx(idx);
  };

  if (!chart || !activeCoord) {
    return (
      <div className="h-[208px] flex items-center justify-center text-xs text-slate-400 dark:text-slate-500">
        Intraday MCX tick stream awaits market session data
      </div>
    );
  }

  const diffFromClose = activeCoord.p - prevClose;
  const diffPctFromClose = prevClose > 0 ? (diffFromClose / prevClose) * 100 : 0;
  const sellerSpread =
    lowestSellerAsk !== null && lowestSellerAsk > 0
      ? lowestSellerAsk - activeCoord.p
      : null;
  const sellerSpreadPct =
    sellerSpread !== null && activeCoord.p > 0
      ? (sellerSpread / activeCoord.p) * 100
      : null;

  return (
    <div className="space-y-2.5">
      {/* Chart Header + Overlay Toggles */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
          MCX Intraday Chart ({subtitle})
        </span>

        <div className="flex items-center gap-1 p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800/90">
          <button
            type="button"
            onClick={() => setShowRefs((v) => !v)}
            aria-pressed={showRefs}
            className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              showRefs
                ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            Prev / Mean
          </button>
          <button
            type="button"
            onClick={() => setShowSellerSpread((v) => !v)}
            aria-pressed={showSellerSpread}
            className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              showSellerSpread
                ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-400 shadow-xs'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            Seller Spread
          </button>
        </div>
      </div>

      {/* Live Crosshair Readout Strip */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-300 min-h-[20px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-slate-500 dark:text-slate-400">
            {hoverIdx !== null ? 'At' : 'Latest'}{' '}
            {formatISTTime(new Date(activeCoord.t).toISOString())}
          </span>
          <span aria-hidden="true" className="text-slate-400">
            ·
          </span>
          <span className="font-semibold text-slate-900 dark:text-slate-100">
            {formatINR(activeCoord.p)}/{unitLabel}
          </span>
          <span
            className={
              diffFromClose >= 0
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-red-700 dark:text-red-400'
            }
          >
            ({formatSignedINR(diffFromClose)}, {formatSignedPct(diffPctFromClose)})
          </span>
        </div>

        {showSellerSpread && sellerSpread !== null && sellerSpreadPct !== null && (
          <span className="text-emerald-700 dark:text-emerald-400">
            Lowest Ask {formatSignedINR(sellerSpread)} ({formatSignedPct(sellerSpreadPct)})
          </span>
        )}
      </div>

      {/* Interactive Crosshair SVG Plot */}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${chart.width} ${chart.height}`}
        className="w-full h-[148px] select-none touch-none cursor-crosshair"
        preserveAspectRatio="none"
        role="img"
        aria-label={`Interactive MCX ${metal} intraday tick chart`}
        onMouseMove={(e) => handlePointerMove(e.clientX)}
        onMouseLeave={() => setHoverIdx(null)}
        onTouchMove={(e) => {
          if (e.touches[0]) handlePointerMove(e.touches[0].clientX);
        }}
        onTouchEnd={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {[0.25, 0.5, 0.75].map((pct) => {
          const y = chart.height * pct;
          return (
            <line
              key={pct}
              x1={chart.padX}
              x2={chart.width - chart.padX}
              y1={y}
              y2={y}
              stroke="currentColor"
              className="text-slate-200/70 dark:text-slate-800/80"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
            />
          );
        })}

        {chart.spreadRibbon && (
          <path d={chart.spreadRibbon} fill="#10B981" fillOpacity="0.08" />
        )}

        <path d={chart.area} fill={`url(#${gradId})`} />

        {showRefs && chart.prevCloseY !== null && (
          <line
            x1={chart.padX}
            x2={chart.width - chart.padX}
            y1={chart.prevCloseY}
            y2={chart.prevCloseY}
            stroke="#94A3B8"
            strokeWidth="1"
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
          />
        )}

        {showRefs && (
          <line
            x1={chart.padX}
            x2={chart.width - chart.padX}
            y1={chart.meanY}
            y2={chart.meanY}
            stroke="#0284C7"
            strokeOpacity="0.65"
            strokeWidth="1"
            strokeDasharray="2 3"
            vectorEffect="non-scaling-stroke"
          />
        )}

        {chart.askY !== null && (
          <line
            x1={chart.padX}
            x2={chart.width - chart.padX}
            y1={chart.askY}
            y2={chart.askY}
            stroke="#059669"
            strokeWidth="1.25"
            strokeDasharray="5 3"
            vectorEffect="non-scaling-stroke"
          />
        )}

        <path
          d={chart.line}
          fill="none"
          stroke={strokeColor}
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />

        <line
          x1={activeCoord.x}
          x2={activeCoord.x}
          y1={chart.padTop}
          y2={chart.height - chart.padBottom}
          stroke="currentColor"
          className="text-slate-400/70 dark:text-slate-500/70"
          strokeWidth="1"
          strokeDasharray="2 2"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1={chart.padX}
          x2={chart.width - chart.padX}
          y1={activeCoord.y}
          y2={activeCoord.y}
          stroke="currentColor"
          className="text-slate-400/40 dark:text-slate-500/40"
          strokeWidth="1"
          strokeDasharray="2 2"
          vectorEffect="non-scaling-stroke"
        />
        <circle
          cx={activeCoord.x}
          cy={activeCoord.y}
          r="3.5"
          fill={strokeColor}
          stroke="#FFFFFF"
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
        />
      </svg>

      {/* Bottom Session Reference Legend Strip */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span>Low {formatINR(chart.minTick)}</span>
          <span aria-hidden="true">·</span>
          <span className="text-sky-700 dark:text-sky-400">
            Mean {formatINR(chart.sessionMean)}
          </span>
          <span aria-hidden="true">·</span>
          <span>High {formatINR(chart.maxTick)}</span>
          {showSellerSpread && lowestSellerAsk !== null && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-emerald-700 dark:text-emerald-400">
                Ask {formatINR(lowestSellerAsk)}
                {lowestSellerName ? ` (${lowestSellerName})` : ''}
              </span>
            </>
          )}
        </div>
        <span>{ticks.length} ticks</span>
      </div>
    </div>
  );
}
