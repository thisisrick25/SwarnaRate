import type { ScraperLogEntry, ScraperTelemetrySummary } from '@/lib/types';

export function summarizeScraperStats(
  logs: ScraperLogEntry[],
  cacheTtlSec: number
): ScraperTelemetrySummary {
  const totalRequests = logs.length;
  const successCount = logs.filter((l) => l.ok).length;
  const errorCount = totalRequests - successCount;
  const successRatePct =
    totalRequests > 0
      ? Number(((successCount / totalRequests) * 100).toFixed(1))
      : 100;

  const latencies = logs
    .map((l) => l.latencyMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((acc, v) => acc + v, 0) / latencies.length)
      : null;

  const rejectedTotal = logs.reduce(
    (acc, l) => acc + (typeof l.rejectedCount === 'number' ? l.rejectedCount : 0),
    0
  );

  return {
    totalRequests,
    successCount,
    errorCount,
    successRatePct,
    avgLatencyMs,
    rejectedTotal,
    cacheTtlSec,
  };
}
