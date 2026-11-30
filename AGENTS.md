# AGENTS.md

Single-page BitShares price overlay. Open `index.html` directly in a browser — no build step, no dev server, no `package.json` or `npm` scripts. Plotly loads from `cdn.plot.ly`; data comes from `https://es.bitshares.dev`. Network access is required. `file://` works because the ES endpoint allows the `null` origin.

## Commands

- No test runner or committed test files live in `/workspace`. Historical test commands referenced the ephemeral `/tmp/opencode` directory (not committed, may be empty) — verify before relying on any passing count.
- Browser probes: `cd /tmp/opencode/visual-probe && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node <probe>.js` (also ephemeral).
- Commit: descriptive subject under 72 chars, body explains the why. No "update file" or "fix bug" commits. Commit as `opencode-agent[bot]` (`opencode-agent[bot]@users.noreply.github.com`) with `Co-authored-by: squidKid-deluxe <squid_kid@tutamail.com>`.

## Entrypoints

- `index.html` — DOM wiring: left sidebar, chart, right `#sourcesBar`, search, range presets, Plot button, custom range popover.
- `plot_spike.js` — app: source descriptors, fetch orchestration, trace construction, row controls, `addSource`/`setRange`/`scheduleReload`/`writeHash`/`restoreFromHash`, dirty flag, URL hash restore.
- `data.js` — bucket grid, ES query builders, async search with polling/cache, OHLC and feed parsers, `fetchES` export.
- `search.js` — left-sidebar lookups: `resolveSymbol`, `searchForBook`, `searchForFeed`, `searchForPool`.
- `asset-index.js` — client asset/pool index (ops 10/11/59/60, RPC gap fill, localStorage, block-time cursor refresh).
- `auto-invert.js` — pure log-range auto-invert test.
- `graphene-rpc.js` — BitShares RPC helpers for index gap-fill.
- `main.css` — dark theme CSS variables.

## Data layer (non-obvious contracts)

- History from `https://es.bitshares.dev/bitshares-*/_async_search`; `wait_for_completion_timeout=30s`, poll `is_running`, `keep_alive=5m` on POSTs.
- Retry once after 400 ms only for network failures, 429, 5xx. A 4xx is raised immediately.
- `is_partial` or `_shards.failed` is an error, not a series with holes.
- Grid snaps to whole buckets: start floors to bucket, end uses bucket containing range end. ~2,000 buckets per range, `min_doc_count: 0`, `extended_bounds`. Cap traces at 2,000 buckets.
- Prices are ratios of two amounts; runtime field `px` orients by asset id; `min`/`max` + `top_metrics` per bucket (four numbers per bucket).
- Pool swaps: op 63, `paid`/`received`. Book fills: op 4, `pays`/`receives`. Feeds: `feed.settlement_price.base.amount` / `quote.amount`, reported as `quote / base`.
- Per-producer feed histograms stay sparse (`min_doc_count: 1`). Feed publish with zero/negative base or quote is dropped.
- Asset precision from local index; `1.3.0` hard-coded to precision 5.
- One source failure does not discard the rest.
- Measured: 2,179 buckets (90d hourly) ≈ 535 KB per source, tens of ms. 5-year daily pool query over 20k swaps ≈ 0.6 s; busy pair (1.47M fills) ≈ 12 s, must use async polling.

## Plot rules

- One trace per source, one x axis, one y axis (logarithmic, positive values only). All sources share one bucket grid per range.
- Apply inversion before precision scaling.
- Auto-invert: invert a new source when its natural prices sit outside other visible sources but its reciprocal lands inside (one-decade tolerance, compares against every other visible source including defaults). First source on empty chart keeps natural orientation. Silent startup sources are never auto-inverted.
- Pools/fills draw candlesticks; feeds draw lines (both styles). Candlestick bodies translucent via `increasing.fillcolor`/`decreasing.fillcolor`; wicks opaque.
- Pass nulls through to Plotly for empty buckets; never `new Date(null)`. Feed lines use `connectgaps: true`.
- Hover restyle: `line.*` on feeds/Lines, `increasing.*`/`decreasing.*` on candles. One call must never leave a style the normal-state call cannot undo.
- No Plotly legend, no rangeslider. Refresh/range reloads keep per-feeder mutes by producer name.
- Y axis autozooms on render; scroll zooms both axes (Plotly `scrollZoom` is boolean-only, so x-only scroll is not implemented).

## Source rows & display

- Pool rows always render `base:quote`, even when entered by pool ID (`1.19.66` → `BTS:HONEST.BTC`). If two chosen pools share a `base:quote`, append the last pool-ID number: `base:quote (58)`. Only add the suffix when needed; it matches search results (`1.19.58` → `(58)`).
- Icon shape identifies type (book/feed/pool); color is trace color, grouped by type palette. Two feeds are not both the same green.
- Actions: invert, mute/hide, remove. Inverted and muted are independent. Inverted row highlights key + invert button in blue (`--invert`), not gold.
- A source more than two decades from other visible sources shows an amber triangle (tooltip = measured gap). Muted sources excluded from reference and not flagged while hidden. No-data source never flagged.
- Hover/focus brightens that source's trace, dims others; row border + icon glow in trace color.
- Feed rows expand to `Median` + one row per producer. Feed line = median of producers that published in range (mute ignored). Producer mutes hide their own line in detail view only; never change the median.
- Outside detail mode median can't be hidden (toggle disabled, trace always draws). In detail mode `Median` eye toggle hides median; leaving detail clears that hidden state.
- Feeder count counts median as one virtual line: `5`, `4/5`, `0/5` red when all hidden. Plain text, not a badge. Producer names are raw `1.2.x` IDs (no RPC name resolution).
- Left sidebar adds sources; right sidebar manages them. No remove/invert/mute controls in the left sidebar.

## Search matching

- Feeds/pools: split on whitespace (AND terms), match every term as substring of any word. Word order doesn't matter. Ranking: whole-word, prefix, inside-word, `|queryLength - resultLength|`, alphabetical. Results never capped.
- Books: same tokenization, cross-product assets into unordered pairs (`A:B` ≡ `B:A`), capped at 100 ranked results. Source assets eligible as bases even when they don't match the query.
- Pool results lead with bases similar to chart sources (score 2 exact, 1 shared symbol word). `plot_spike.js` publishes source asset ids via `Search.setSourceAssets`, adding `1.3.0` for every feed.
- Search errors show via `#errorBanner` (5 s auto-dismiss); popover hidden on error. Duplicate keys get ` (id)` appended.

## Style

- CSS variables in `main.css` (`--page`, `--plot`, `--panel`, `--text`, `--muted`, `--faint`, `--gold`, `--red`, `--green`, `--line`, `--invert`).
- Gold (`--gold`) is the primary accent (Plot button, focus rings). Do not use it for every border.

## URL hash sharing

`#s=b1.3.0:1.3.4157:i0m0d0,f1.3.5650:i1m0d0&r=7d&st=candles&q=honest`
- `s=` — `<kind><ids>:<flags>`; kind `f`/`p`/`b`; flags `i`<inverted>`m`<muted>`d`<detail> (0/1). Display key re-resolved from id on restore.
- `r=` — preset (`24h`,`7d`,`30d`,`90d`,`1y`) or `custom:<startMs>,<endMs>`.
- `st=` — `candles` or `lines` (omitted when default). `q=` — search text.
- Changing source/range/style/query rewrites the hash; never reloads. Malformed hashes ignored; sources never duplicated on restore.
