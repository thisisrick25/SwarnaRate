import { NextRequest } from 'next/server';
import { getLiveMarketSnapshot } from '@/lib/market-snapshot';
import type { BullionMarketData } from '@/lib/types';

export const dynamic = 'force-dynamic';

function buildMarketSignature(data: BullionMarketData): string {
  const sellerSig = data.sellers
    .map((s) => `${s.id}:${s.finalPrice}:${s.updatedAt}`)
    .join('|');
  const latestLog = data.scraperLogs[0]?.t ?? 0;
  const paritySig = data.globalParity
    ? `${data.globalParity.comexUsdPerOz}:${data.globalParity.usdInr}`
    : 'none';
  return `${data.mcx.ltp}:${data.mcx.updatedAt}:${data.mcx.ticks.length}:${latestLog}:${data.scraperLogs.length}:${data.otherPuritiesLoaded}:${paritySig}:${sellerSig}`;
}

export async function GET(request: NextRequest) {
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      let lastSignature = '';

      const sendEvent = (event: string, data: unknown) => {
        if (closed) return;
        const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        controller.enqueue(encoder.encode(payload));
      };

      const sendHeartbeat = () => {
        if (closed) return;
        controller.enqueue(encoder.encode(`: keepalive ${Date.now()}\n\n`));
      };

      const pushLatest = async (forceSend = false) => {
        if (closed) return;
        try {
          const snapshot = await getLiveMarketSnapshot(false);
          const sig = `${buildMarketSignature(snapshot.gold)}##${buildMarketSignature(snapshot.silver)}`;
          if (forceSend || sig !== lastSignature) {
            lastSignature = sig;
            sendEvent('snapshot', snapshot);
          } else {
            sendHeartbeat();
          }
        } catch (err) {
          const message =
            err instanceof Error ? err.message : 'Stream fetch error';
          sendEvent('feed-error', { error: message });
        }
      };

      await pushLatest(true);

      const timer = setInterval(() => {
        void pushLatest(false);
      }, 5000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        try {
          controller.close();
        } catch {
          // stream already closed
        }
      };

      request.signal.addEventListener('abort', cleanup);
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
