# BitShares Price Overlay

A browser tool for overlaying multiple BitShares price sources — order books, price feeds, and liquidity pools — on a single logarithmic plot.

## Status

Working data overlay. Four hard-coded default sources sit in the right sidebar: a `BTS:XBTSX.BTC` book, a `HONEST.BTC` feed, a `BTS:HONEST.BTC` pool, and a second `BTS:XBTSX.BTC` pool. The left sidebar search fields, range presets, and Plot button are wired: an asset and pool index builds on page load, searching Books/Feeds/Pools filters that index, and clicking a result adds a source row and replots automatically. Pools and executed order-book fills draw true per-bucket OHLC; feeds draw the median of their producers.

## Features

- One chart, many traces: books, feeds, and pools share one x axis and one y axis, plotted at their actual unit prices on a logarithmic y axis.
- Empty buckets between a source's first and last trade draw a flat candle at the previous close. Buckets outside that span stay empty.
- Right sidebar: a fixed-width list of chosen sources, each row with a type icon and invert, mute/hide, and remove buttons. Row hover brightens that source's trace and dims the others.
- Feed rows expand to list their price feeders, each with an independent mute toggle. The feed line is the median of its unmuted feeders, and the row shows a compact active/total count.
- Center: the source count, a candle/line style switch, Refresh, and a plot that fills the remaining area.
- Pools and fills use true OHLC computed inside Elasticsearch, not resampled client-side. Only four numbers per time bucket leave the cluster.
- Custom range via year/month/day selects; x-axis shows years for spans over ~6 weeks; stepped lines (`hv` shape).
- Hovering a producer or median row in feed detail mode highlights only that trace.
- URL hash sharing (`#s=...&r=...&st=...&q=...`) works with `file://` and never reloads.
- Dark theme, CSS variables, no build step, opens directly in a browser.

## How the data works

`data.js` picks one bucket grid from the range (about 2,000 buckets), then asks Elasticsearch for `min`, `max`, and the first and last price per bucket through a runtime field that orients the amount ratio by asset id. Empty buckets stay in the grid as nulls so every trace shares the same timestamps.

- Pools: op type 63, `paid` and `received`.
- Books: executed fills, op type 4, `pays` and `receives`.
- Feeds: one last publish per producer per bucket, medianed on the shared grid.

Raw amounts are integers. Asset precision comes from `asset_create` operations (op type 10), queried by symbol, and converts the ratio to unit prices with `10 ** (precisionBase - precisionQuote)`. See `AGENTS.md` for the measured query costs and the known simplifications.

## Run

Open `index.html` directly in a browser. Plotly loads from `cdn.plot.ly` and data comes from `https://es.bitshares.dev`, so it needs network access. No build step, bundler, or dev server required. The Elasticsearch endpoint allows the `null` origin, so `file://` works.

## Commands

- Unit tests: `cd /tmp/opencode && node --test overlay-tests/*.test.js`
- Browser probes: `cd /tmp/opencode/visual-probe && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node <probe>.js`
- Commit: descriptive subject under 72 chars, body explains the why. No "update file" or "fix bug" commits.

## Project structure

- `index.html` - Entry point: left sidebar, chart area, right sources sidebar. Wires search, range presets, Plot button, custom range popover.
- `main.css` - Dark theme, CSS variables, sidebars, search fields, source rows, range control, chart-area styles.
- `data.js` - Data layer: bucket grid, ES query builders, async search with polling and cache, OHLC and feed parsers, `fetchES` plain-search export.
- `asset-index.js` - Client-side asset and pool index: one ES query for ops 10/11/59/60, RPC gap fill, localStorage persistence, block-time cursor refresh.
- `search.js` - Left-sidebar search: synchronous lookups in the local index, `resolveSymbol`, `searchForBook`, `searchForFeed`, `searchForPool`.
- `auto-invert.js` - Pure log-range test for auto-inverting a newly added source.
- `plot_spike.js` - App: source descriptors from the DOM, fetch orchestration, trace construction, row controls, `addSource`, `setRange`, dirty flag, URL hash serialize/restore.
- `graphene-rpc.js` - BitShares RPC helpers used for gap-filling the asset/pool index.
- `docs/superpowers/specs/` - Design specs (e.g. `2026-11-17-url-share-design.md`).

`AGENTS.md` is the agent-facing operating manual. It holds the layout conventions, source-row rules, data-layer contract, plot rules, measured limits, pool display rule, search matching, style guide, and URL hash format in detail. Prefer it when implementing or reviewing changes.

## Known gaps (not yet implemented)

- X-axis-only scroll zoom: Plotly 3.5.0's `scrollZoom` is boolean-only, so scroll zooms both axes. `yaxis.autorange: true` with a `plotly_relayout` handler re-forces y autorange after a box zoom pins it.
- No "Clear all" sources button; only "Invert all" exists in `#sourcesBar .sources-tools`.
- Producer names are raw account IDs (`1.2.x`); RPC name resolution is not wired.
