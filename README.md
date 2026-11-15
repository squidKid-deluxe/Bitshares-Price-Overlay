# BitShares Price Overlay

A browser tool for overlaying multiple BitShares price sources — order books, price feeds, and liquidity pools — on a single mostly full-screen plot.

## Status

Mockup plus a synthetic plotting spike. `index.html` and `main.css` define the layout and visual feel. `plot_spike.js` renders five synthetic sources with Plotly so the candle overlay can be reviewed. Nothing is wired to Elasticsearch or the RPC pool.

## Intended features

- One chart, many traces: add books, feeds, or pools by token pair (e.g. `BTS:HONEST`, `HONEST.BTC`).
- Left sidebar: range controls at the top (presets 24H / 7D / 30D / 90D / 1Y, custom From/To, Plot), then three vertically separated source sections — Books, Feeds, and Pools — each with its own search field.
- Right sidebar: a fixed-width vertical list of the chosen sources, each row with a type icon and invert, mute/hide, and remove buttons. Row hover brightens that source's trace in the plot.
- Feed rows expand to list their price feeders, each with an independent mute toggle. The feed trace is the median of its unmuted feeders.
- Center: the source count, a candle/line style switch, Refresh, and a plot that fills the remaining area.
- Each added source becomes its own color-coded candlestick trace, rebased to 100 at the start of the range so different quote units can share one axis.
- Pool rows always show `base:quote`; duplicates are disambiguated with the pool ID in parentheses. See `AGENTS.md`.
- Dark theme, CSS variables, no build step, opens directly in a browser.

## Repos this combines ideas from

- `BitShares-Historical-Charts` — pool and order-book price history
- `feed-graph-js` — command-bar UI, chips, range presets, custom range, HTML legend, outage lane, pure core + impure app split, Node tests
- `Feed-Market-Overlay` — adaptive bucketing, multi-source overlay concepts

## Run

Open `index.html` directly in a browser. The plot spike loads Plotly from `cdn.plot.ly`, so it needs network access. No build step or dev server required.

## Next

Functionality is not yet implemented beyond the synthetic plot spike. Review the overlay first, then decide on data sources, bucketing, per-trace inversion, and the pure-core / app split before any real code is written.
