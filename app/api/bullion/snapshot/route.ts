import { NextRequest, NextResponse } from 'next/server';
import { getLiveGoldData } from '@/lib/gold-feed';
import { getLiveMarketSnapshot } from '@/lib/market-snapshot';
import { getLiveSilverData } from '@/lib/silver-feed';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const force = request.nextUrl.searchParams.get('force') === '1';
    const metal = request.nextUrl.searchParams.get('metal');

    if (metal === 'gold') {
      return NextResponse.json(await getLiveGoldData(force));
    }
    if (metal === 'silver') {
      return NextResponse.json(await getLiveSilverData(force));
    }

    const snapshot = await getLiveMarketSnapshot(force);
    return NextResponse.json(snapshot);
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : 'Unable to load bullion market snapshot.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
