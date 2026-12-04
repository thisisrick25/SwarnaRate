export type BullionMetal = 'gold' | 'silver';

export type KaratPurity = '24K' | '22K' | '18K' | '14K' | '999' | '925';

export type SellerCategory =
  | 'Exchange / Vault'
  | 'Digital Gold'
  | 'Refinery / Mint'
  | 'Jeweller'
  | 'Market Benchmark';

export interface BullionSellerQuote {
  id: string;
  name: string;
  category: SellerCategory;
  karat: KaratPurity;
  product: string;
  grams: number;
  purityFineness: number;
  purityLabel: string;
  finalPrice: number;
  goldValueAtMcx: number;
  markupAmount: number;
  markupPct: number;
  gstAmount: number;
  per10g999: number;
  per10gKarat: number;
  vsLowest: number;
  vsLowestPct: number;
  url: string;
  updatedAt: number;
  isDigital: boolean;
  sellBackPerGram?: number;
  note?: string;
}

export interface McxTick {
  t: number;
  p: number;
}

export interface ScraperLogEntry {
  t: number;
  site: string;
  ok: boolean;
  msg: string;
}

export interface SellerComparisonData {
  metal: BullionMetal;
  benchmarkUnitGrams: number;
  benchmarkUnitLabel: string;
  fetchedAt: string;
  sourceLabel: string;
  mcx: {
    ltp: number;
    close: number;
    change: number;
    changePct: number;
    parity22k: number;
    parity18k: number;
    parity14k: number;
    parity925?: number;
    parity900?: number;
    contract: string;
    updatedAt: number;
    tradedAt: number;
    ticks: McxTick[];
  };
  sellers: BullionSellerQuote[];
  scraperLogs: ScraperLogEntry[];
  otherPuritiesLoaded: boolean;
  totalTracked: number;
}

export interface BullionMarketSnapshot {
  fetchedAt: string;
  gold: SellerComparisonData;
  silver: SellerComparisonData;
}
