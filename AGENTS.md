# AGENTS.md

## Status

Working data overlay. `index.html` and `main.css` define layout and visual feel. `data.js` holds the bucket grid, Elasticsearch query builders, async search runner, cache, and response parsers. `plot_spike.js` builds sources from the right sidebar, fetches their series, and renders one trace per source.

The four rows in the right sidebar are hard-coded with asset and pool IDs: a `BTS:XBTSX.BTC` book, a `HONEST.BTC` feed, a `BTS:HONEST.BTC` pool, and a second `BTS:XBTSX.BTC` pool. The left sidebar search fields, range presets, and Plot button are wired: an asset and pool index builds on page load, searching Books/Feeds/Pools filters that index, and a click adds a source row and replots automatically. The Plot button glows until clicked, and clicking Plot refetches all sources for the selected range. Refresh is wired and bypasses the cache.

## Run

Open `index.html` directly in a browser. Plotly loads from `cdn.plot.ly` and data comes from `https://es.bitshares.dev`, so it needs network access. No build step, bundler, or dev server. The Elasticsearch endpoint allows the `null` origin, so `file://` works.

## Project structure

- `index.html` - Entry point: left sidebar, chart area, right sources sidebar.
- `main.css` - Dark theme, CSS variables, sidebars, search fields, source rows, range control, and chart-area styles.
- `data.js` - Data layer: bucket grid, ES query builders, async search with polling and cache, OHLC and feed parsers, `fetchES` plain-search export.
- `asset-index.js` - Client-side asset and pool index: one ES query for ops 10/11/59/60, RPC gap fill, localStorage persistence, block-time cursor refresh.
- `search.js` - Left-sidebar search: synchronous lookups in the local index, `resolveSymbol`, `searchForBook`, `searchForFeed`, `searchForPool`.
- `auto-invert.js` - Pure log-range test for auto-inverting a newly added source.
- `plot_spike.js` - App: source descriptors from the DOM, fetch orchestration, trace construction, row controls, `addSource`, `setRange`, dirty flag.
- `docs/superpowers/plans/` - Implementation plans.
- `docs/superpowers/specs/` - Design specs.
- `README.md` - Intent and current status.

## Layout conventions

- Three columns: a fixed left sidebar for range + source search, a flexible center plot, and a fixed right sidebar listing the chosen sources.
- The center column is the source count, the style switch, the Refresh button, and the plot. Nothing else sits above the plot; the plot fills the rest of the middle column.
- Range controls sit at the top of the left sidebar, independent of the source sections: presets (24H, 7D, 30D, 90D, 1Y), a Custom From/To popover, and the Plot button.
- Below the range controls are three vertically separated result sections: **Books**, **Feeds**, **Pools**, driven by one shared search bar. Each box has a section header and a scrolling results list. On desktop the boxes share the leftover sidebar height and scroll inside; nothing grows the page past the viewport.
- Section headers ("Books", "Feeds", "Pools") are high contrast so they are easy to scan. Do not rely on low-contrast muted styling for headers.
- The right sidebar (`#sourcesBar`) lists every chosen source as one row in a fixed-width vertical list. Rows do not wrap; long keys truncate with an ellipsis.

## Source rows

Each row in the right sidebar shows, in order: a source-type icon, the source key, and three action buttons.

- The icon shape identifies the type (book, feed, pool). Its color is the source's trace color (hues grouped by type). Sources of the same type take different shades from that type's palette, so two feeds are not both the same green. It carries no text label.
- Default sources are all visible; none starts muted.
- Actions: invert (swap base and quote), mute/hide (keep the source but drop it from the plot), and remove.
- Inverted and muted are independent states. An inverted row highlights its key and its invert button; a muted row dims and strikes through its key.
- A source whose plotted scale is more than two decades away from the other visible sources shows an amber triangle after its key, and the tooltip gives the measured gap. Scale is the median of log10 prices over the source's highs and lows (feeds use their published values), taken after inversion. Muted sources are left out of the reference and do not show the warning while hidden; a source with no data is never flagged. `BTS:BTC (1.19.96)` sits about 2.3 decades above the default traces and is flagged; its sibling `1.19.67` has no swaps in the default range and stays unflagged.
- Hovering or focusing a row brightens that source's trace and dims the others. The row border and icon also glow in the trace color.
- Feed rows have an expand control. Expanding reveals a virtual `Median` row followed by one row per fetched price feeder (producer). The feed is one line built from the median of every producer that published in range, not one trace per feeder. Producer mute toggles hide that producer's own line in the detail view but never change the median, so showing or hiding feeders does not move the aggregate. Outside detail mode the median is the feed line and cannot be hidden: its toggle is disabled and the trace always draws. In detail mode the `Median` row's eye toggle hides the median line while leaving the producer lines alone, and leaving detail mode clears that hidden state so the normal view always shows the median. The source row stays in place throughout.
- A feed row carries a small feeder count after the key, counting the median as one virtual line: `5` for four feeders plus the median when everything is shown, `4/5` when one line is hidden, and `0/5` in red when every line is hidden. The median only counts as hidden in detail mode. Keep it plain text, not another badge, so the row does not get crowded.
- Producer names are currently raw account IDs (`1.2.x`). Resolving them to account names needs the RPC pool, which is not wired.
- The left sidebar's search bar adds sources; the right sidebar manages sources already added. Do not put remove/invert/mute controls into the left sidebar.

## Data layer

- History comes from `https://es.bitshares.dev/bitshares-*/_async_search`. Requests use `wait_for_completion_timeout=30s`; if the wrapper still reports `is_running`, poll the async search id. POSTs also send `keep_alive=5m`.
- Transport errors retry once after 400 ms only for network failures, 429, and 5xx. A 4xx is deterministic and is raised immediately.
- A wrapper with `is_partial` or a response with `_shards.failed` is an error, not a series with holes. The thrown message names the first shard failure reason from `_shards.failures`.
- The grid snaps to whole buckets before the query is built: start floors to the bucket, end uses the bucket containing the range end. Two loads a few milliseconds apart therefore produce identical request bodies and share one cache entry.
- Prices are not stored numbers; they are ratios of two amounts. Each pool and fill query declares a runtime field `px` that orients the ratio by asset id, then aggregates `min`/`max` plus `top_metrics` ascending and descending per `date_histogram` bucket. Only four numbers per bucket come back.
- Pool swaps are op type 63 with `operation_result_object.data_object.paid` and `received`.
- Book history uses executed fills, op type 4 (`fill_order`), with `pays` and `receives`. It is not posted limit-order prices.
- Feeds read `feed.settlement_price.base.amount` and `quote.amount`, one `top_hits` per producer per bucket. The reported price is `quote / base`, matching the quote-per-base orientation of pools and fills. The feed line is the median of all producers with samples on the shared grid, ignoring mute state.
- Every source shares one bucket grid for a given range. The grid is chosen from the range alone, targets 2,000 buckets, and uses `min_doc_count: 0` with `extended_bounds` so empty buckets stay in the grid.
- Per-producer feed histograms stay sparse (`min_doc_count: 1`). Expanding the full grid for up to 50 producers would return up to 100k buckets.
- A feed publish with a zero or negative base or quote is dropped. A non-positive value would otherwise invert to `Infinity` or disappear on the log axis.
- Feeds currently skip the chain's `feed_lifetime_sec` and `minimum_feeds` rules. A producer counts if it published inside the bucket. Revisit when RPC metadata is wired.
- Asset precision comes from the local index: `asset_create` (op type 10) supplies the symbol and initial precision, and `asset_update` (op type 11) overrides it when `operation_history.op_object.extensions.new_precision` exists. Assets `1.3.100`-`1.3.550` have no create record in Elasticsearch and are filled through RPC. The core asset `1.3.0` has no create operation and is hard-coded to precision 5.
- The asset index is built from one `_search` over ops 10/11/59/60, filtered so op 11 requires `extensions.new_precision` (other asset updates are irrelevant and would exceed the 10,000 result window). It is persisted under `bts-overlay-index-v2` in localStorage and refreshed on later loads by a block-time cursor with a 24 hour rewind. A truncated refresh (`hits.total > returned`) keeps the old cursor. Search is synchronous and case-insensitive; a failed build with no cache reports `ok: false`, a failed refresh keeps the cached maps. `fetchPrecisions` remains the fallback when the index is not ready.
- Each indexed asset carries `isMpa`: true when the asset_create document has `bitasset_opts`, or when the RPC gap fill returns a `bitasset_data_id`. BTS and every UIA are false. Feed search lists only `isMpa` assets, matching the `bitasset_data_id` filter feed-graph-js uses.
- Pool creates (op type 59) resolve their pool id from `operation_result_object.data_object.new_objects`; pool deletes (op type 60) remove it. Deletes apply in a separate pass because hits arrive in shard order, not block order.
- Raw prices are integer-amount ratios. Convert to unit prices with `10 ** (precisionBase - precisionQuote)`. Books and pools orient the ratio as quote per base, so the factor uses the row's asset A and asset B. Feeds use the feed's base asset and the quote asset reported in the same hit.

## Plot rules

- One trace per source, all sharing one x axis and one y axis.
- All sources must be bucketed onto the same timestamps before plotting. If traces carry different x values, their candles sit at different x positions and read as interleaved columns instead of an overlay.
- Plot actual unit prices, not an index. Sources quote different assets, so the y axis is logarithmic and every value must stay positive.
- Apply inversion before precision scaling. The inverted series uses the reciprocal factor.
- A source added from the search is auto-inverted when its natural prices sit outside the range of the other visible sources but its reciprocal lands inside it. The comparison uses every other visible source as displayed, including the startup defaults, and allows a one-decade tolerance for the spread between markets tracking the same pair. The first source added to an empty chart has no reference and keeps its natural orientation; adding the BTC token to the default chart auto-inverts it from ~1e8 to ~1e-8 to match the default traces. Every new source in a batch is judged against the pre-batch chart, and manual invert clicks win over a pending decision. If neither orientation fits, the source is left alone. The row's invert button reflects the result, and an Invert all button in the sources header toggles every source at once, which flips the chart around 1 without changing the relative positions.
- Silent startup sources are never auto-inverted.
- Pools and fills draw candlesticks. Feeds draw a line in both styles.
- Candlestick traces do not honor trace-level opacity reliably. Set translucent bodies with `increasing.fillcolor` / `decreasing.fillcolor` (`rgba(...)`) and keep the wick lines opaque.
- Pass nulls through to Plotly for empty buckets. Never build an x coordinate from a null candle: `new Date(null)` is 1970 and stretches the x axis.
- Empty buckets between a source's first and last trade draw a flat candle with `open = high = low = close = previous close`. Leading and trailing buckets outside that span repeat the nearest close so every trace spans the full range. This applies to books and pools in both Candles and Lines styles.
- Feed lines use `connectgaps: true` because a published value persists between updates. Empty buckets at the start of a range still render as gaps.
- Row hover uses `Plotly.restyle` to raise the hovered trace's fill alpha and line width, and lower the others. Do not rebuild the whole plot on hover. Restyle line traces and candlestick traces as two groups: `line.*` on feeds (and everything in Lines mode), `increasing.*`/`decreasing.*` on candles. One call must never leave a style that the matching normal-state call cannot undo.
- Refresh and range reloads keep per-feeder mutes by producer name. Rebuilding producer rows must not resurrect muted feeders.
- One source failing does not discard the rest. Loads settle per source, render every success, and list the failures in the banner. The failed source's trace is dropped so it cannot show stale candles beside fresh ones. A failure from a source removed mid-load is ignored.
- Turn off the Plotly legend and the x-axis rangeslider. The right sidebar is the legend; the rangeslider steals plot height.
- Candles get unreadable past roughly three or four overlaid sources. The Style switch offers close-price lines as the fallback.

## Measured limits

- 2,179 buckets (90 days hourly) cost about 535 KB per source and finish in tens of milliseconds.
- A 5-year daily pool query over 20k swaps takes about 0.6 s. The same range for a busy order-book pair (1.47M fills) takes about 12 s and must use async polling.
- Cap each trace at 2,000 buckets. Ten sources at that size is roughly 5 MB of JSON.

## Pool source display rule

Pool rows always render in `base:quote` form (asset A : asset B), even when the user entered a pool ID. For example, entering `1.19.66` must display as `BTS:HONEST.BTC`, not `1.19.66`.

If two chosen pools would render the same `base:quote` (for example, two separate pools for the same pair, one entered as an ID and one by pair), disambiguate by appending the last number of the pool ID in parentheses:

```
base:quote (58)
```

Only add the `(number)` suffix when needed to distinguish duplicates; a unique pair stays clean as `base:quote`. The suffix matches the number the search results already show, so `1.19.58` appears as `(58)`, not `(1.19.58)`.

The left sidebar search implements this: searching Books/Feeds/Pools reads the local index (built on load, 500ms debounced keystroke) synchronously, and clicking a result adds a row via `addSource()`. Non-silent adds schedule one reload 250 ms later, so the new source is fetched and drawn without pressing Plot; the search text and result lists stay in place so several sources can be added in a row. Range presets and Custom From/To set `state.range`; clicking Plot clears dirty and calls `load(true)`.

Feeds and pools split the query on whitespace into AND terms, then split each term on `:` and `.` into words. A result matches when every query word is a substring of one of its words. Feeds list only market-pegged assets, so `BTS:HONEST` matches `HONEST.BTSDEV` but BTS and UIAs never appear. Pools index `base:quote:1.19.id`, so `xbts usdt` matches `BTS:XBTSX.USDT (48)` and `BTS:HONEST.BTC` matches both `BTS:HONEST.BTC (66)` and `XBTSX.BTC:HONEST.BTC (442)` because word order does not matter. A live asset id (`1.3.5650`) pins that exact asset in feeds and limits pools to those holding it; a live pool id (`1.19.404`) matches that pool directly. Ranking puts whole-word matches first, then word prefixes, then inside-word matches, then the result whose length is closest to the query length, then alphabetical order. Results are never capped. Books still require an exact `A:B` pair where both symbols resolve and differ.

Pool results also lead with bases that resemble what is already on the chart. `plot_spike.js` publishes the source asset ids through `Search.setSourceAssets`, adding `1.3.0` for every feed because feeds are quoted in BTS. A pool base scores 2 when it is one of those assets and 1 when it shares a symbol word with one (`HONEST.BTC` shares `BTC`), and that score sorts before the normal match ranking. So a HONEST.BTC feed put `BTS:...` pools first, while an `XBTSX.BTC` source pulls `...BTC` bases up next to it. `logRanking` can dump the query, source set, and per-row sort keys to the console, but `LOG_RANKING` is false on master; the `dev` branch turns it on.

Search errors (ES down, malformed response) are shown via `#errorBanner` with a 5-second auto-dismiss; the search popover is hidden on error. Duplicate keys get ` (id)` appended (pool ID for pools, asset ID for books/feeds).

## Next work

- Add `search_after` paging so the index build survives the 10,000 result window. Today the op 11 exists filter keeps the build at about 6,660 documents.
- Exclude liquidity-pool share assets from the pool map if the chain ever reports shares as pool sides.
- Extend the display rule to a pool colliding with a book for the same pair. The default `BTS:XBTSX.BTC` book and hidden pool share a key; only the type icon separates them.
- Resolve producer account IDs to names through the RPC pool.
- Decide whether feed liveness should follow `feed_lifetime_sec`.
- Delete abandoned async searches by id. `keep_alive=5m` bounds them today.
- Split `data.js` into a pure core and an impure app module if it grows. Today it mixes query building with fetching, which is acceptable while one file still fits in context.

## Style

- Dark theme driven by CSS variables in `main.css` (`--page`, `--plot`, `--panel`, `--text`, `--muted`, `--faint`, `--gold`, `--red`, `--green`, `--line`).
- Keep contrast readable: headers use the full text color, not the faint color.
- Gold (`--gold`) is the primary accent, used for the Plot button and focus rings. Do not use it for every border.
- Inverted sources are blue (`--invert`), not gold. Gold stays with the primary accent and the amber scale warning, so an inverted source and a flagged source never look alike.

## URL hash sharing

The whole chart configuration is linkable via the URL hash (`#...`), which works with `file://` and never reloads the page. The format is compact key=value pairs:

```
#s=b1.3.0:1.3.4157:i0m0d0,f1.3.5650:i1m0d0&r=7d&st=candles&q=honest
```

- `s=` — sources, comma-separated. Each entry is `<kind><ids>:<flags>` where kind is `f` (feed), `p` (pool), or `b` (book), ids are the asset/pool id(s), and flags are `i`<inverted>`m`<muted>`d`<detail> (0/1). The display key is re-resolved from the id on restore.
- `r=` — range: preset code (`24h`, `7d`, `30d`, `90d`, `1y`) or `custom:<startMs>,<endMs>`.
- `st=` — plot style: `candles` or `lines` (omitted when default candles).
- `q=` — current search query text.

Changing any source, range, style, or search query rewrites the hash. Loading a URL with a hash restores the configuration once the asset index is ready. Malformed hashes are ignored.
