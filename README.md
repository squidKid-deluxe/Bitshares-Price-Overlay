# BitShares Price Overlay

A browser tool for overlaying multiple BitShares price sources — order books, price feeds, and liquidity pools — on a single mostly full-screen plot.

## Status

Working data overlay. Five hard-coded sources are fetched from the public BitShares Elasticsearch cluster. Pools and executed order-book fills draw true per-bucket OHLC; feeds draw the median of their unmuted producers. The left sidebar search fields, range presets, and Plot button are still inert.

## Features

- One chart, many traces: books, feeds, and pools share one x axis and one y axis, rebased to 100 at the first value so different quote units line up.
- Right sidebar: a fixed-width list of chosen sources, each row with a type icon and invert, mute/hide, and remove buttons. Row hover brightens that source's trace.
- Feed rows expand to list their price feeders, each with an independent mute toggle. The feed line is the median of its unmuted feeders, and the row shows a compact active/total count.
- Center: the source count, a candle/line style switch, Refresh, and a plot that fills the remaining area.
- Pools and fills use true OHLC computed inside Elasticsearch, not resampled client-side. Only four numbers per time bucket leave the cluster.
- Dark theme, CSS variables, no build step, opens directly in a browser.

## How the data works

`data.js` picks one bucket grid from the range (about 2,000 buckets), then asks Elasticsearch for `min`, `max`, and the first and last price per bucket through a runtime field that orients the amount ratio by asset id. Empty buckets stay in the grid as nulls so every trace shares the same timestamps.

- Pools: op type 63, `paid` and `received`.
- Books: executed fills, op type 4, `pays` and `receives`.
- Feeds: one last publish per producer per bucket, medianed on the shared grid.

Asset precision is not needed because every series is rebased. See `AGENTS.md` for the measured query costs and the known simplifications.

## Repos this combines ideas from

- `BitShares-Historical-Charts` — pool and order-book price history
- `feed-graph-js` — command-bar UI, chips, range presets, custom range, HTML legend, outage lane, pure core + impure app split, Node tests
- `Feed-Market-Overlay` — adaptive bucketing, multi-source overlay concepts

## Run

Open `index.html` directly in a browser. Plotly loads from `cdn.plot.ly` and data comes from `es.bitshares.dev`, so it needs network access. No build step or dev server required.

## Next

Wire the left sidebar search to add sources, connect the range controls to refetching, and resolve producer account IDs to names.
