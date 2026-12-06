# SwarnaRate — Real-Time India Gold & Silver Bullion Terminal

SwarnaRate is a live market intelligence and seller comparison terminal for physical, vaulted, and digital Gold and Silver bullion in India. It benchmarks real-time **MCX futures** and **global COMEX import landed parity** against live retail, refinery, and exchange-settled quotes normalized by exact weight and fineness.

- **Repository:** [github.com/thisisrick25/SwarnaRate](https://github.com/thisisrick25/SwarnaRate)
- **Creator:** [swapnaneel.me](https://swapnaneel.me/)

---

## Key Features

- **Multi-Metal & Multi-Purity Normalization**
  - **Gold:** `24K (999 / 999.9 / 995)`, `22K (916)`, `18K (750)`, and `14K (585)` normalized per `10g` (or `999` pure equivalent in `All Karats`).
  - **Silver:** `999 (Fine)` and `925 (Sterling)` normalized per `1kg` (with per-`10g` and `900 Coin` MCX parity references).
  - **Size Support:** Filters across standard coins and larger bullion bars (`8g`, `10g`, `20g`, `50g`, `100g` for Gold; `10g`, `100g`, `500g`, `1kg` for Silver).
- **Global Spot (`COMEX`) vs. MCX Landed Import Parity**
  - Pulls live `GC=F` (Gold USD/oz), `SI=F` (Silver USD/oz), and `USDINR=X` FX rates.
  - Computes raw spot INR, **6% Indian customs duty** (`5% BCD + 1% AIDC`) ex-GST landed parity, **landed + 3% GST**, and **MCX Domestic Basis** (`₹` and `%`) dynamically scaled to the active purity tab.
- **Interactive Crosshair MCX Chart**
  - SVG intraday chart (`McxInteractiveChart`) with hover and touch crosshair tracking, exact IST tick readouts, toggleable **Prev Close / Session Mean** reference lines, and a **Seller Spread** overlay comparing MCX to the lowest active seller ask.
- **Round-Trip Friction & Breakeven Analytics**
  - Isolates pre-GST metal value at MCX, making/minting markup (`₹` and `%`), and `3%` bullion GST per SKU.
  - Computes sortable **Breakeven (`breakevenPct`)** — the exact percentage spot appreciation required to break even on purchase price (markup + non-recoverable `3%` GST) — plus **Bid-Ask Spread (`bidAskSpreadPct`)** when digital sell-back rates are listed.
- **Live Scraper Log & Pipeline Telemetry**
  - Tracks per-source HTTP status codes, request latency (`ms`), parity-outlier rejections, aggregate success rate, average latency, and cache TTL, filterable by `All`, `Errors`, and `Diagnostics`.
- **One-Click Exports & Real-Time SSE Feed**
  - Client-side **CSV** (with UTF-8 BOM and IST timestamps) and **JSON** exports reflecting the currently filtered and sorted comparison view.
  - Expandable **`GET /api/bullion/stream`** endpoint panel with one-click URL and `curl` copy.

---

## Architecture

```text
├── app/
│   ├── api/bullion/
│   │   ├── snapshot/route.ts      # On-demand REST snapshot (?metal=gold|silver&force=1)
│   │   └── stream/route.ts        # Server-Sent Events (SSE) stream emitting 5s delta snapshots
│   ├── globals.css                # Tailwind v4 styles
│   ├── layout.tsx                 # Root layout, metadata, theme configuration
│   └── page.tsx                   # Main server entry rendering BullionDashboard
├── components/
│   ├── BullionDashboard.tsx       # SSE client connection, metal switch, flash states, theme toggle
│   ├── McxInteractiveChart.tsx    # Interactive crosshair SVG chart with spread & reference overlays
│   └── BullionComparison.tsx      # Purity tabs, landed parity strip, filters, table, CSV/JSON, logs
├── lib/
│   ├── gold-feed.ts               # Gold MCX benchmark, 24K/22K/18K/14K scrapers & parity filter
│   ├── silver-feed.ts             # Silver MCX benchmark, 999/925 scrapers, intraday tick scaling
│   ├── market-snapshot.ts         # Combined Gold + Silver snapshot aggregator
│   ├── global-parity.ts           # Yahoo Finance GC=F, SI=F, USDINR=X fetcher & duty/GST parity math
│   ├── scraper-telemetry.ts       # Pipeline success rate, latency, and rejection aggregator
│   ├── format.ts                  # INR currency, signed delta, and Asia/Kolkata IST formatters
│   ├── types.ts                   # Shared TypeScript interfaces for quotes, parity, and telemetry
│   └── utils.ts                   # Utility helpers
└── package.json
```

```mermaid
flowchart LR
    subgraph Upstream["Upstream Market & Retail Sources"]
        MCX["MCX Benchmark Feed\n(bullions.co.in / IBJA)"]
        RETAIL["Direct Indian Scrapers\n(Refineries, Jewellers, Benchmarks)"]
        YF["Yahoo Finance\n(GC=F, SI=F, USDINR=X)"]
    end

    subgraph Server["Next.js Server Pipeline (lib/)"]
        GOLD["gold-feed.ts\n4.5s Snapshot + 60s Scrapers\n+ Parity Sanity Filter"]
        SILVER["silver-feed.ts\n4.5s Snapshot + 60s Scrapers\n+ Scaled 5d/15m Ticks"]
        SNAPSHOT["market-snapshot.ts\nCombined Metal Snapshot"]
        PARITY["global-parity.ts\n15s TTL Cache\n6% Duty + 3% GST Landed Parity"]
        TELEM["scraper-telemetry.ts\nHTTP Status, Latency ms & Rejections"]
    end

    subgraph API["Next.js App Router API"]
        SSE["GET /api/bullion/stream\n5s Signature-Diffed SSE"]
        REST["GET /api/bullion/snapshot\nOn-Demand JSON Snapshot"]
    end

    subgraph Client["React 19 Client Terminal"]
        DASH["BullionDashboard.tsx\nEventSource + Flash States + Metal Switch"]
        COMP["BullionComparison.tsx\nPurity Tabs, Landed Parity, Breakeven Table,\nTelemetry Logs, CSV/JSON Export"]
        CHART["McxInteractiveChart.tsx\nSVG Crosshair, Prev/Mean Refs & Ask Spread"]
    end

    MCX --> GOLD
    RETAIL --> GOLD
    MCX --> SILVER
    RETAIL --> SILVER
    YF --> PARITY
    YF -->|"5d/15m session ticks"| GOLD
    YF -->|"5d/15m session ticks"| SILVER

    PARITY --> GOLD
    PARITY --> SILVER
    TELEM --> GOLD
    TELEM --> SILVER

    GOLD --> SNAPSHOT
    SILVER --> SNAPSHOT
    GOLD --> REST
    SILVER --> REST
    SNAPSHOT --> SSE
    SNAPSHOT --> REST

    SSE -->|"event: snapshot / keepalive"| DASH
    REST -. "Fallback / Force Sync" .-> DASH
    DASH --> COMP
    COMP --> CHART
```

---

## Normalization & Quantitative Methodology

### 1. Weight & Fineness Normalization
Every listing is decomposed into its pure metal value at live MCX benchmark (`mcxLtp`, per `10g` for Gold or `1000g` for Silver) and normalized to the active benchmark unit:

- **Pre-GST Seller Price:** `preGst = finalPrice / 1.03`
- **MCX Metal Value (`metalValueAtMcx`):**
  - Gold (`10g` unit): `(mcxLtp / 10) * grams * (purityFineness / 0.999)`
  - Silver (`1kg` unit): `(mcxLtp / 1000) * grams * (purityFineness / 0.999)`
- **Making / Minting Markup:** `markupAmount = preGst - metalValueAtMcx` (`markupPct = (markupAmount / metalValueAtMcx) * 100`)
- **Normalized Unit Cost:**
  - At active purity standard (`24K/22K/18K/14K` or `999/925`): scaled by `stdFineness / purityFineness`.
  - In `All` view: normalized to `999` pure equivalent (`0.999 / purityFineness`).

### 2. Round-Trip Breakeven & Bid-Ask Spread
- **Breakeven vs. MCX (`breakevenPct`):**
  $$\text{breakevenPct} = \frac{\text{finalPrice} - \text{metalValueAtMcx}}{\text{metalValueAtMcx}} \times 100$$
  Captures both seller markup and the non-recoverable `3%` GST paid at retail purchase.
- **Digital Gold Bid-Ask Spread (`bidAskSpreadPct`):**
  $$\text{bidAskSpreadPct} = \frac{\text{askPerGram} - \text{sellBackPerGram}}{\text{askPerGram}} \times 100$$

### 3. Global Spot (`COMEX`) Landed Import Parity
Implemented in `lib/global-parity.ts` (`1 troy oz = 31.1034768g`, `15s` TTL cache):
- **Raw Spot INR:** `(comexUsdPerOz / 31.1034768) * benchmarkUnitGrams * usdInr`
- **Landed Parity (ex-GST):** `rawInr * 1.06` (`6%` customs duty: `5%` BCD + `1%` AIDC)
- **Landed Parity (+3% GST):** `landedExGst * 1.03`
- **MCX Domestic Basis:** `mcxLtp - landedExGst` (`mcxBasisPct = (basis / landedExGst) * 100`)

### 4. Outlier & Parity Filtering
Scraped SKUs undergo strict sanity guards before entering the comparison table:
- **Gold:** `0.90x <= normalized999 <= 1.35x` MCX LTP
- **Silver:** `0.85x <= normalized999 <= 1.90x` MCX LTP

Rejected SKUs are excluded from pricing and logged with diagnostic counts in the telemetry pipeline.

---

## Data Sources & Fallback Resilience

- **Gold Direct Feed (`lib/gold-feed.ts`):**
  1. Direct MCX Gold benchmark & 24K retail pipeline (`bullions.co.in` MCX Gold with `ibjarates.com` fallback, `GC=F` 5-day/15-min intraday ticks, and direct Shopify/Magento 24K coin/bar scrapers, `4.5s` snapshot cache) — zero third-party aggregators or API keys required.
  2. Concurrent background scrapers (`60s` cache TTL) across Indian jewellers, refineries, and benchmarks (Bangalore Refinery, Ranka Jewellers, Senco Gold, Vaibhav Jewellers, Khazana, PC Chandra, Thangamayil, CaratLane, IBJA, Goodreturns, Groww, LiveMint, Bullions.co.in, GoldRate24).
- **Silver (`lib/silver-feed.ts`):**
  - Live MCX Silver benchmark & spot quotes via `bullions.co.in` (with `ibjarates.com` fallback), scaled `SI=F` 5-day/15-min intraday ticks, and concurrent direct scrapers (Bangalore Refinery, PN Gadgil, Vaibhav Jewellers, GIVA, Gujarat Gold Centre, IBJA, Goodreturns, Groww, LiveMint).

---

## API Reference

### `GET /api/bullion/snapshot`
Returns an on-demand JSON snapshot.

- **Query parameters:**
  - `metal=gold` — returns `BullionMarketData` for Gold.
  - `metal=silver` — returns `BullionMarketData` for Silver.
  - *(omitted)* — returns combined `BullionMarketSnapshot` (`{ fetchedAt, gold, silver }`).
  - `force=1` — bypasses the short-lived `4.5s` snapshot cache.

```bash
curl -s "http://localhost:3000/api/bullion/snapshot?metal=gold" | jq '.globalParity, .scraperStats'
```

### `GET /api/bullion/stream`
Real-time **Server-Sent Events (`text/event-stream`)** feed pushing combined Gold & Silver updates every `5` seconds when prices, parity, ticks, or scraper logs change.

- **Events:**
  - `event: snapshot` — JSON-serialized `BullionMarketSnapshot` payload on connect and whenever state signatures change.
  - `event: feed-error` — JSON error object if an upstream poll throws.
  - `: keepalive <timestamp>` — SSE comment heartbeat when state is unchanged.

```bash
curl -N -H "Accept: text/event-stream" "http://localhost:3000/api/bullion/stream"
```

---

## Getting Started

### Prerequisites
- Node.js `20+`
- npm or bun

### Installation & Local Development

1. **Clone & install dependencies:**
   ```bash
   git clone https://github.com/thisisrick25/SwarnaRate.git
   cd SwarnaRate
   npm install
   ```

2. **Run the development server (port `3000`):**
   ```bash
   npm run dev
   ```
   No third-party API keys or secrets are required — open [http://localhost:3000](http://localhost:3000).

3. **Build & lint for production:**
   ```bash
   npm run lint
   npm run build
   npm run start
   ```

---

## Tech Stack

- **Framework:** Next.js 15 (App Router, API Routes, Server Components)
- **Language & Runtime:** TypeScript 5.9, React 19, Node.js
- **Styling & Motion:** Tailwind CSS v4, `motion/react`, `lucide-react`

---

## Links

- **GitHub:** [https://github.com/thisisrick25/SwarnaRate](https://github.com/thisisrick25/SwarnaRate)
- **Website:** [https://swapnaneel.me/](https://swapnaneel.me/)
