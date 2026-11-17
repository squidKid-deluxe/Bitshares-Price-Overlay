# AGENTS.md

## Status

Working data overlay. `index.html` and `main.css` define layout and visual feel. `data.js` holds the bucket grid, Elasticsearch query builders, async search runner, cache, and response parsers. `plot_spike.js` builds sources from the right sidebar, fetches their series, and renders one trace per source.

The four rows in the right sidebar are hard-coded with asset and pool IDs: a `BTS:XBTSX.BTC` book, a `HONEST.BTC` feed, a `BTS:HONEST.BTC` pool, and a second `BTS:XBTSX.BTC` pool. The left sidebar search fields, range presets, and Plot button are wired: an asset and pool index builds on page load, searching Books/Feeds/Pools filters that index, and a click adds a source row and replots automatically.

## Run

Open `index.html` directly in a browser. Plotly loads from `cdn.plot.ly` and data comes from `https://es.bitshares.dev`, so it needs network access. No build step, bundler, or dev server. The Elasticsearch endpoint allows the `null` origin, so `file://` works.

## Commands

- Unit tests: `cd /tmp/opencode && node --test overlay-tests/*.test.js` (38 passing)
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
- `docs/superpowers/specs/` - Design specs (e.g. `2026-11-17-url-share-design.md`).

## Layout conventions

- Three columns: fixed left sidebar (range + source search), flexible center plot, fixed right sidebar (`#sourcesBar`) listing chosen sources.
- Range controls at top of left sidebar: presets (24H, 7D, 30D, 90D, 1Y), Custom From/To popover, Plot button.
- Three result sections below range controls: Books, Feeds, Pools, one shared search bar. Each has a section header and scrolling list.
- Section headers ("Books", "Feeds", "Pools") use full text color, not faint/muted.
- Right sidebar rows do not wrap; long keys truncate with ellipsis.

## Source rows

Each row shows: source-type icon, source key, action buttons.

- Icon shape identifies type (book/feed/pool); its color is the trace color (hues grouped by type). Sources of one type take different shades from that type's palette, so two feeds are not both the same green.
- Default sources are all visible; none starts muted.
- Actions: invert (swap base/quote), mute/hide (keep source, drop from plot), remove. Inverted and muted are independent.
- Inverted row highlights its key and invert button in blue (`--invert`), not gold.
- A source more than two decades away from other visible sources shows an amber triangle after its key; tooltip gives the measured gap. Muted sources are excluded from the reference and are not flagged while hidden. A source with no data is never flagged.
- Hover/focus brightens that source's trace and dims others; row border and icon glow in trace color.
- Feed rows have an expand control revealing a virtual `Median` row plus one row per producer. The feed is one line built from the median of every producer that published in range (mute state ignored). Producer mutes hide their own line in detail view but never change the median.
- Outside detail mode the median is the feed line and cannot be hidden: its toggle is disabled and the trace always draws. In detail mode the `Median` row's eye toggle hides the median line; leaving detail mode clears that hidden state.
- Feeder count counts the median as one virtual line: `5` for four feeders plus median, `4/5` when one hidden, `0/5` red when all hidden. Keep it plain text, not a badge.
- Producer names are raw account IDs (`1.2.x`); RPC name resolution is not wired.
- Left sidebar search adds sources; right sidebar manages them. Do not put remove/invert/mute controls in the left sidebar.

## Data layer

- History from `https://es.bitshares.dev/bitshares-*/_async_search`. `wait_for_completion_timeout=30s`; poll `is_running` if needed. `keep_alive=5m` on POSTs.
- Transport errors retry once after 400 ms only for network failures, 429, 5xx. A 4xx is raised immediately.
- `is_partial` or `_shards.failed` is an error, not a series with holes.
- Grid snaps to whole buckets: start floors to bucket, end uses bucket containing range end.
- Prices are ratios of two amounts; runtime field `px` orients by asset id, aggregates `min`/`max` + `top_metrics` per bucket. Four numbers per bucket.
- Pool swaps: op 63, `paid`/`received`. Book fills: op 4, `pays`/`receives`. Feeds: `feed.settlement_price.base.amount` / `quote.amount`, reported as `quote / base`.
- Every source shares one bucket grid per range (~2,000 buckets, `min_doc_count: 0`, `extended_bounds`).
- Per-producer feed histograms stay sparse (`min_doc_count: 1`).
- Feed publish with zero/negative base or quote is dropped.
- Asset precision from local index; `1.3.0` hard-coded to precision 5.
- Feed search lists only `isMpa` assets (BTS and UIAs excluded).

## Plot rules

- One trace per source, one x axis, one y axis (logarithmic, positive values only).
- All sources bucketed onto the same timestamps; different x values read as interleaved columns.
- Apply inversion before precision scaling.
- Auto-invert: a new source is inverted when its natural prices sit outside other visible sources but its reciprocal lands inside. Comparison uses every other visible source including startup defaults, with a one-decade tolerance. First source on empty chart keeps natural orientation. Silent startup sources are never auto-inverted.
- Pools/fills draw candlesticks; feeds draw lines in both styles.
- Candlestick bodies translucent via `increasing.fillcolor`/`decreasing.fillcolor`; wick lines opaque.
- Pass nulls through to Plotly for empty buckets; never `new Date(null)` (1970 stretches x axis).
- Feed lines use `connectgaps: true`.
- Hover restyle: `line.*` on feeds/Lines mode, `increasing.*`/`decreasing.*` on candles. One call must never leave a style the normal-state call cannot undo.
- No Plotly legend, no rangeslider.
- Refresh/range reloads keep per-feeder mutes by producer name.
- One source failure does not discard the rest.

## Measured limits

- 2,179 buckets (90 days hourly) ≈ 535 KB per source, tens of ms.
- 5-year daily pool query over 20k swaps ≈ 0.6 s; busy pair (1.47M fills) ≈ 12 s, must use async polling.
- Cap traces at 2,000 buckets.

## Pool source display rule

Pool rows always render `base:quote` (asset A : asset B), even when entered by pool ID — `1.19.66` displays as `BTS:HONEST.BTC`, not `1.19.66`.

If two chosen pools render the same `base:quote`, disambiguate by appending the last pool-ID number:

```
base:quote (58)
```

Only add the suffix when needed; a unique pair stays clean. The suffix matches search results, so `1.19.58` appears as `(58)`, not `(1.19.58)`.

## Search matching

Feeds/pools split query on whitespace into AND terms, then each term on `:` and `.` into words. A result matches when every query word is a substring of one of its words. Word order does not matter. Ranking: whole-word, prefix, inside-word, `|queryLength - resultLength|`, alphabetical. Results are never capped.

Books use the same tokenization (whitespace AND-terms, `:`/`.` word split, live id pinning) but cross-product matching assets into unordered pairs (`A:B` ≡ `B:A`, canonicalized by asset id). A pair is valid only when every query part is matched by at least one of its two symbols. Source assets are also eligible as bases even when they don't match the query (so a `BTS` base already on the chart can pair with a matching `XBTSX.BTC` quote). Single-part queries pair all matching assets against each other; multi-part queries pair base candidates × matching assets where combined coverage spans all parts.

Ranking: source-context base score — **base asset is a source = 2**, quote asset is a source = 1, either side shares a symbol word = 0 — then tier (whole word, prefix, inside word), `|queryLength - resultLength|`, alphabetical. Book cross-products are capped at 100 ranked results — common substrings (e.g. "btc") match hundreds of assets and would otherwise yield tens of thousands of pairs. Add more search terms to narrow.

Pool results lead with bases similar to chart sources (score 2 exact, 1 shared symbol word). `plot_spike.js` publishes source asset ids through `Search.setSourceAssets`, adding `1.3.0` for every feed.

Search errors show via `#errorBanner` (5 s auto-dismiss); popover hidden on error. Duplicate keys get ` (id)` appended.

## Style

- Dark theme, CSS variables in `main.css` (`--page`, `--plot`, `--panel`, `--text`, `--muted`, `--faint`, `--gold`, `--red`, `--green`, `--line`, `--invert`).
- Gold (`--gold`) is the primary accent (Plot button, focus rings). Do not use it for every border.

## URL hash sharing

Whole chart configuration is linkable via URL hash (`#...`), works with `file://`, never reloads:

```
#s=b1.3.0:1.3.4157:i0m0d0,f1.3.5650:i1m0d0&r=7d&st=candles&q=honest
```

- `s=` — sources: `<kind><ids>:<flags>` where kind is `f`/`p`/`b`, ids are asset/pool id(s), flags are `i`<inverted>`m`<muted>`d`<detail> (0/1). Display key re-resolved from id on restore.
- `r=` — range preset (`24h`,`7d`,`30d`,`90d`,`1y`) or `custom:<startMs>,<endMs>`.
- `st=` — `candles` or `lines` (omitted when default).
- `q=` — search query text.

Changing any source, range, style, or search query rewrites the hash. Loading a hash restores configuration once the asset index is ready. Malformed hashes are ignored; sources are never duplicated on restore.
