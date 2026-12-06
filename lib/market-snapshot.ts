import { getLiveGoldData } from '@/lib/gold-feed';
import { getLiveSilverData } from '@/lib/silver-feed';
import type { BullionMarketSnapshot } from '@/lib/types';

export async function getLiveMarketSnapshot(
  force = false
): Promise<BullionMarketSnapshot> {
  const [gold, silver] = await Promise.all([
    getLiveGoldData(force),
    getLiveSilverData(force),
  ]);

  return {
    fetchedAt: new Date().toISOString(),
    gold,
    silver,
  };
}
