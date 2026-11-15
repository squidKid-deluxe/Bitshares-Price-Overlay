# BitShares Price Overlay

A browser tool for overlaying multiple BitShares price sources — order books, price feeds, and liquidity pools — on a single mostly full-screen plot.

## Status

Mockup only. No functionality yet. `index.html` and `main.css` define the layout and visual feel; nothing is wired to Elasticsearch, the RPC pool, or Plotly.

## Intended features

- One chart, many traces: add books, feeds, or pools by token pair (e.g. `BTS:HONEST`, `HONEST.BTC`).
- Sidebar: range controls at the top (presets 24H / 7D / 30D / 90D / 1Y, custom From/To, Plot), then three vertically separated source sections — Books, Feeds, and Pools — each with its own search field and chip list.
- Each added source becomes its own trace with its own color and a legend toggle.
- Pool chips always show `base:quote`; duplicates are disambiguated with the pool ID in parentheses. See `AGENTS.md`.
- Dark theme, CSS variables, no build step, opens directly in a browser.

## Repos this combines ideas from

- `BitShares-Historical-Charts` — pool and order-book price history
- `feed-graph-js` — command-bar UI, chips, range presets, custom range, HTML legend, outage lane, pure core + impure app split, Node tests
- `Feed-Market-Overlay` — adaptive bucketing, multi-source overlay concepts

## Run

Open `index.html` directly in a browser. No build step or dev server required.

## Next

Functionality is not yet implemented. Review the mockup first, then decide on data sources, per-trace inversion, and the pure-core / app split before any code is written.
