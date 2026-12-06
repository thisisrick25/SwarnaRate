'use client';

import React, { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, ExternalLink, Github, Globe, Moon, Sun } from 'lucide-react';
import type { BullionMarketSnapshot, BullionMetal } from '@/lib/types';
import BullionComparison from './BullionComparison';

const THEME_STORAGE_KEY = 'swarnarate_theme_v1';

function DashboardSkeleton() {
  return (
    <div
      className="space-y-6"
      aria-busy="true"
      aria-label="Loading live Indian bullion seller prices"
    >
      <div className="space-y-2">
        <div className="h-8 w-80 max-w-full rounded-lg bg-slate-200/80 dark:bg-slate-800/80" />
        <div className="h-4 w-96 max-w-full rounded bg-slate-200/60 dark:bg-slate-800/60" />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {[0, 1].map((i) => (
          <div
            key={i}
            className="h-44 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3"
          >
            <div className="h-3.5 w-40 rounded bg-slate-200/70 dark:bg-slate-800/70" />
            <div className="h-8 w-44 rounded bg-slate-200/90 dark:bg-slate-800/90" />
            <div className="h-16 w-full rounded bg-slate-100 dark:bg-slate-800/40" />
          </div>
        ))}
      </div>
      <div className="h-96 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4">
        <div className="h-5 w-52 rounded bg-slate-200/70 dark:bg-slate-800/70" />
        <div className="h-64 w-full rounded-lg bg-slate-100 dark:bg-slate-800/40" />
      </div>
    </div>
  );
}

export default function BullionDashboard() {
  const [isDark, setIsDark] = useState(false);
  const [activeMetal, setActiveMetal] = useState<BullionMetal>('gold');

  const [snapshot, setSnapshot] = useState<BullionMarketSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mcxFlashes, setMcxFlashes] = useState<
    Record<BullionMetal, 'up' | 'down' | null>
  >({ gold: null, silver: null });
  const [sellerFlashes, setSellerFlashes] = useState<Record<string, 'up' | 'down'>>({});
  const [istClock, setIstClock] = useState<string>('');

  const prevSnapshotRef = useRef<BullionMarketSnapshot | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Hydrate theme preference
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      try {
        const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
        if (savedTheme === 'dark') {
          document.documentElement.classList.add('dark');
          setIsDark(true);
        } else {
          document.documentElement.classList.remove('dark');
          setIsDark(false);
        }
      } catch {
        // Ignore storage errors
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  // Live 1-second IST wall clock
  useEffect(() => {
    const updateClock = () => {
      setIstClock(
        new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true,
        }).format(new Date()) + ' IST'
      );
    };
    const frame = requestAnimationFrame(updateClock);
    const id = setInterval(updateClock, 1000);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(id);
    };
  }, []);

  const toggleTheme = () => {
    const next = !isDark;
    setIsDark(next);
    if (next) {
      document.documentElement.classList.add('dark');
      localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      localStorage.setItem(THEME_STORAGE_KEY, 'light');
    }
  };

  // Real-time Server-Sent Events (SSE) stream for Gold & Silver MCX + sellers
  useEffect(() => {
    let active = true;
    let eventSource: EventSource | null = null;

    const applySnapshot = (next: BullionMarketSnapshot) => {
      if (!active) return;
      const prev = prevSnapshotRef.current;

      if (prev) {
        const nextMcxFlashes: Record<BullionMetal, 'up' | 'down' | null> = {
          gold:
            next.gold.mcx.ltp > prev.gold.mcx.ltp
              ? 'up'
              : next.gold.mcx.ltp < prev.gold.mcx.ltp
                ? 'down'
                : null,
          silver:
            next.silver.mcx.ltp > prev.silver.mcx.ltp
              ? 'up'
              : next.silver.mcx.ltp < prev.silver.mcx.ltp
                ? 'down'
                : null,
        };

        const prevMap = new Map(
          [...prev.gold.sellers, ...prev.silver.sellers].map((s) => [
            s.id,
            s.finalPrice,
          ])
        );
        const nextSellerFlashes: Record<string, 'up' | 'down'> = {};
        for (const s of [...next.gold.sellers, ...next.silver.sellers]) {
          const oldPrice = prevMap.get(s.id);
          if (oldPrice !== undefined && s.finalPrice !== oldPrice) {
            nextSellerFlashes[s.id] = s.finalPrice > oldPrice ? 'up' : 'down';
          }
        }

        if (
          nextMcxFlashes.gold ||
          nextMcxFlashes.silver ||
          Object.keys(nextSellerFlashes).length > 0
        ) {
          setMcxFlashes(nextMcxFlashes);
          setSellerFlashes(nextSellerFlashes);
          if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
          flashTimerRef.current = setTimeout(() => {
            if (!active) return;
            setMcxFlashes({ gold: null, silver: null });
            setSellerFlashes({});
          }, 1500);
        }
      }

      prevSnapshotRef.current = next;
      setSnapshot(next);
      setError(null);
      setLoading(false);
    };

    const connectStream = () => {
      if (!active) return;
      if (eventSource) {
        eventSource.close();
      }
      const es = new EventSource('/api/bullion/stream');
      eventSource = es;

      es.addEventListener('snapshot', (event) => {
        try {
          const parsed = JSON.parse(
            (event as MessageEvent).data
          ) as BullionMarketSnapshot;
          applySnapshot(parsed);
        } catch {
          // ignore malformed event frame
        }
      });

      es.addEventListener('feed-error', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as {
            error?: string;
          };
          if (parsed?.error) {
            setError(parsed.error);
          }
        } catch {
          // ignore
        } finally {
          setLoading(false);
        }
      });

      es.onerror = () => {
        if (!prevSnapshotRef.current && active) {
          setLoading(false);
        }
      };
    };

    connectStream();

    const onVisibility = () => {
      if (!document.hidden && active) {
        void (async () => {
          try {
            const res = await fetch('/api/bullion/snapshot', { cache: 'no-store' });
            if (res.ok) {
              const payload = (await res.json()) as BullionMarketSnapshot;
              applySnapshot(payload);
            }
          } catch {
            // keep existing stream active
          }
        })();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      if (eventSource) eventSource.close();
    };
  }, []);

  const activeData = snapshot
    ? activeMetal === 'silver'
      ? snapshot.silver
      : snapshot.gold
    : null;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Minimal Single-Row Header */}
      <header className="sticky top-0 z-30 h-16 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs">
        <div className="max-w-[1280px] mx-auto h-full px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-50 whitespace-nowrap shrink-0">
              SwarnaRate
            </span>

            <div
              role="group"
              aria-label="Select bullion metal"
              className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800/90"
            >
              <button
                type="button"
                onClick={() => setActiveMetal('gold')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeMetal === 'gold'
                    ? 'bg-amber-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Gold
              </button>
              <button
                type="button"
                onClick={() => setActiveMetal('silver')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeMetal === 'silver'
                    ? 'bg-slate-700 dark:bg-slate-200 text-white dark:text-slate-900 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Silver
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {istClock && (
              <span className="hidden sm:inline font-mono text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap mr-1">
                {istClock}
              </span>
            )}
            <a
              href="https://github.com/thisisrick25/SwarnaRate"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="View SwarnaRate source on GitHub"
              title="GitHub Repository"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
            >
              <Github className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden md:inline">GitHub</span>
            </a>
            <a
              href="https://swapnaneel.me/"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Visit swapnaneel.me"
              title="swapnaneel.me"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
            >
              <Globe className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="hidden md:inline">swapnaneel.me</span>
            </a>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {isDark ? (
                <Sun className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Moon className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Bullion Seller Comparison Viewport */}
      <main className="flex-1 w-full max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        {loading && !activeData ? (
          <DashboardSkeleton />
        ) : error && !activeData ? (
          <div
            role="alert"
            className="rounded-xl border border-red-200 dark:border-red-900/60 bg-white dark:bg-slate-900 p-6 sm:p-8 max-w-xl mx-auto mt-8 space-y-3"
          >
            <div className="flex items-start gap-3">
              <AlertCircle
                className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Waiting for Live Bullion Stream
                </h2>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  {error} Reconnecting automatically.
                </p>
              </div>
            </div>
          </div>
        ) : activeData ? (
          <motion.div
            key={activeMetal}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          >
            {error && (
              <div
                role="alert"
                className="mb-6 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-xs text-red-800 dark:text-red-200"
              >
                <span>Stream notice: {error} (reconnecting automatically)</span>
              </div>
            )}
            <BullionComparison
              key={activeMetal}
              data={activeData}
              mcxFlash={mcxFlashes[activeMetal]}
              sellerFlashes={sellerFlashes}
            />
          </motion.div>
        ) : null}
      </main>

      <footer className="border-t border-slate-200 dark:border-slate-800 bg-white/80 dark:bg-slate-900/80">
        <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-4 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
          <span>
            SwarnaRate · Real-Time India Gold &amp; Silver Bullion Parity Terminal
          </span>
          <div className="flex items-center gap-4">
            <a
              href="https://github.com/thisisrick25/SwarnaRate"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
            >
              <Github className="w-3.5 h-3.5" aria-hidden="true" />
              <span>GitHub</span>
              <ExternalLink className="w-3 h-3 opacity-70" aria-hidden="true" />
            </a>
            <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
              /
            </span>
            <a
              href="https://swapnaneel.me/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
            >
              <Globe className="w-3.5 h-3.5" aria-hidden="true" />
              <span>swapnaneel.me</span>
              <ExternalLink className="w-3 h-3 opacity-70" aria-hidden="true" />
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
