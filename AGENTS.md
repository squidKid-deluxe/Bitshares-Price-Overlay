# AGENTS.md

## Status

Static layout plus a throwaway plotting spike. `index.html` and `main.css` define layout and visual feel. `plot_spike.js` generates synthetic OHLC data and renders it with Plotly so the candle overlay can be reviewed. Nothing is wired to Elasticsearch or the RPC pool. Do not treat the spike as production code.

## Run

Open `index.html` directly in a browser. The plot spike loads Plotly from `cdn.plot.ly`, so it needs network access. No build step, bundler, or dev server.

## Project structure

- `index.html` - Entry point: left sidebar, chart area, right sources sidebar.
- `main.css` - Dark theme, CSS variables, sidebars, search fields, source rows, range control, and chart-area styles.
- `plot_spike.js` - Throwaway synthetic-data renderer for the candle-overlay spike.
- `README.md` - Intent and intended features.
- `AGENTS.md` - This file.

## Layout conventions

- Three columns: a fixed left sidebar for range + source search, a flexible center plot, and a fixed right sidebar listing the chosen sources.
- The center column is the source count, the style switch, the Refresh button, and the plot. Nothing else sits above the plot; the plot fills the rest of the middle column.
- Range controls sit at the top of the left sidebar, independent of the source sections: presets (24H, 7D, 30D, 90D, 1Y), a Custom From/To popover, and the Plot button.
- Below the range controls are three vertically separated source sections: **Books**, **Feeds**, **Pools**. Each has a section header, a search field, a results popover, and a hint line.
- Section headers ("Books", "Feeds", "Pools") are high contrast so they are easy to scan. Do not rely on low-contrast muted styling for headers.
- The right sidebar (`#sourcesBar`) lists every chosen source as one row in a fixed-width vertical list. Rows do not wrap; long keys truncate with an ellipsis.

## Source rows

Each row in the right sidebar shows, in order: a source-type icon, the source key, and three action buttons.

- The icon shape identifies the type (book, feed, pool). Its color is the source's trace color (hues grouped by type). It carries no text label.
- Actions: invert (swap base and quote), mute/hide (keep the source but drop it from the plot), and remove.
- Inverted and muted are independent states. An inverted row highlights its key and its invert button; a muted row dims and strikes through its key.
- Hovering or focusing a row brightens that source's trace and dims the others. The row border and icon also glow in the trace color.
- Feed rows have an expand control. Expanding reveals one row per price feeder (producer), each with its own mute toggle. The feed is one trace built from the median of its unmuted feeders, not one trace per feeder. Muting every feeder removes the feed trace while leaving the source row in place.
- A feed row carries a small feeder count after the key: `3` when every feeder is active, `2/3` when some are muted, and `0/3` in red when none are active. Keep it plain text, not another badge, so the row does not get crowded.
- The left sidebar's search fields add sources; the right sidebar manages sources already added. Do not put remove/invert/mute controls into the left sidebar.

## Plot spike

The spike in `plot_spike.js` renders five synthetic sources so the candle overlay can be judged. It is throwaway code, not a data layer.

Overlay rules learned from the spike:

- One candlestick trace per source, all sharing one x axis and one y axis.
- All sources must be bucketed onto the same timestamps before plotting. If traces carry different x values, their candles sit at different x positions and read as interleaved columns instead of an overlay.
- Rebase every source to 100 at the start of the range (`100 * value / firstOpen`). Sources can be quoted in different units (HONEST/BTS, HONEST/BTC), so raw prices cannot share a y axis. Native prices are only valid when every source shares the same quote asset.
- Apply inversion before rebasing.
- Candlestick traces do not honor trace-level opacity reliably. Set translucent bodies with `increasing.fillcolor` / `decreasing.fillcolor` (`rgba(...)`) and keep the wick lines opaque.
- Row hover uses `Plotly.restyle` to raise the hovered trace's fill alpha and line width, and lower the others. Do not rebuild the whole plot on hover.
- Feed sources are synthetic groups of producers. The feed trace is the median of the unmuted producers' OHLC values per bucket; a producer toggle reaggregates and redraws.
- Turn off the Plotly legend and the x-axis rangeslider. The right sidebar is the legend; the rangeslider steals plot height.
- Candles get unreadable past roughly three or four overlaid sources. The Style switch offers close-price lines as the fallback.
- Plotly candlesticks are SVG. Cap the bucket count per source (roughly a few hundred candles) or switch to lines; thousands of candles per source will stall the page.
- Invert, mute, remove, and Refresh are wired in the spike. The Plot button and range presets are not.

## Pool source display rule

Pool rows always render in `base:quote` form (asset A : asset B), even when the user entered a pool ID. For example, entering `1.19.58` must display as `BTS:HONEST`, not `1.19.58`.

If two chosen pools would render the same `base:quote` (for example, two separate pools for the same pair, one entered as an ID and one by pair), disambiguate by appending the pool ID in parentheses:

```
base:quote (1.19.58)
```

Only add the `(id)` suffix when needed to distinguish duplicates; a unique pair stays clean as `base:quote`.

This rule is documented only. It is not implemented in the static mockup.

## Style

- Dark theme driven by CSS variables in `main.css` (`--page`, `--plot`, `--panel`, `--text`, `--muted`, `--faint`, `--gold`, `--red`, `--green`, `--line`).
- Keep contrast readable: headers use the full text color, not the faint color.
- Gold (`--gold`) is the primary accent, used for the Plot button and focus rings. Do not use it for every border.

## Target organization (not yet built)

When functionality is added, follow the `feed-graph-js` organization:

- A pure core module (`price_overlay_core.js`, UMD-wrapped) for parsing, bucket selection, range math, trace specs, and source-row display formatting. Shareable by the browser and Node tests.
- An impure app module (`price_overlay.js`) for DOM, RPC, Elasticsearch, Plotly, caching, and event wiring.
- `tests/` run with `node --test`.
- No framework or build step. Plotly and GrapheneRPC remain the only external pieces (CDN and vendored, respectively).
