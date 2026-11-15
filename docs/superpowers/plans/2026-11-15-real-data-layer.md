# Real data layer implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the synthetic candles in the overlay with true per-bucket OHLC fetched from the public BitShares Elasticsearch cluster, covering pools, executed order-book fills, and price feeds.

**Architecture:** A new `data.js` owns bucket selection, ES query building, async-search execution, caching, and response parsing. `plot_spike.js` keeps the sidebar/plot behavior and asks `data.js` for candles. No raw documents are downloaded: ES returns four numbers per bucket. No RPC is required for this milestone because every value is rebased to 100, which cancels asset precision, and feeds are displayed as a sampled median line rather than candles.

**Tech Stack:** Vanilla browser JS, Plotly, Elasticsearch `_async_search`, `date_histogram`, `top_metrics`, `min`/`max`, runtime fields.

**Spec:** `AGENTS.md` plus the decisions in this conversation (fills for books, median line for feeds, full shared bucket grid).

## Global Constraints

- ES endpoint: `https://es.bitshares.dev/bitshares-*/_async_search`.
- Every source uses the same bucket grid for a given range. The grid is chosen from the range alone, not from the data.
- Target 2,000 buckets per trace. Always request `min_doc_count: 0` with `extended_bounds` so empty buckets stay in the grid.
- Price orientation is by asset id. Pools are op type 63 with `paid`/`received`; books are op type 4 (`fill_order`) with `pays`/`receives`; feeds read `feed.settlement_price.base.amount` and `quote.amount`.
- Feeds render as a line in both styles. Pools and fills render as candles.
- Do not add RPC calls in this milestone.
- One candlestick trace per source, rebased to 100 at the first non-null open.

## Review Focus

- A pool or pair with no trades in the selected range: the plot must show an empty state, not a flat line at 100 or a crash.
- A feed whose producers all published before the range: the line must start where data exists and leave earlier buckets null.
- A range that crosses an index boundary (`bitshares-2021-*` to `2026-*`): the wildcard query must still return one grid.
- A source whose first bucket is empty: rebasing uses its first non-null open, so the trace still starts at 100.
- ES returning `is_running: true` after the first wait: the client must poll instead of rendering a partial result.

---

### Task 1: Bucket grid and query builders

**Files:**
- Create: `data.js`
- Test: `/tmp/opencode/data-probe.js` (throwaway node script)

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `OverlayData.TARGET_POINTS` = 2000
  - `OverlayData.bucketInterval(startMs, stopMs) -> { label: string, seconds: number }`
  - `OverlayData.buildPoolQuery(poolId: string, assetA: string, grid) -> object`
  - `OverlayData.buildFillQuery(assetA: string, assetB: string, grid) -> object`
  - `OverlayData.buildFeedQuery(assetId: string, grid) -> object`
  - `grid` is `{ startMs, endMs, label, seconds }`

- [ ] **Step 1: Write the failing test**

```js
const D = require('/workspace/BitShares-Price-Overlay/data.js');
const { bucketInterval } = D;
const day = 86400e3;
console.log(bucketInterval(Date.now() - day, Date.now()));      // expect label "5m"
console.log(bucketInterval(Date.now() - 7 * day, Date.now()));  // expect label "15m"
console.log(bucketInterval(Date.now() - 365 * day, Date.now()));// expect label "4h"
const q = D.buildFillQuery('1.3.0', '1.3.4157', { startMs: 0, endMs: day, label: '1d', seconds: 86400 });
console.log(q.query.bool.filter.length, q.aggs.d.aggs.lo.min.field);
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node /tmp/opencode/data-probe.js`
Expected: `Cannot find module` or `bucketInterval is not a function`.

- [ ] **Step 3: Implement the grid and builders in `data.js`**

`BUCKET_STEPS` in seconds: 60, 300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 604800, 2592000. Choose the first step where `(endMs - startMs) / (step * 1000) <= 2000`, else the last step.

`buildOhlcAggs()` returns:

```js
{ open: { top_metrics: { metrics: [{ field: 'px' }], sort: { 'block_data.block_time': 'asc' }, size: 1 } },
  close:{ top_metrics: { metrics: [{ field: 'px' }], sort: { 'block_data.block_time': 'desc' }, size: 1 } },
  lo: { min: { field: 'px' } }, hi: { max: { field: 'px' } }, n: { value_count: { field: 'px' } } }
```

All three builders set `size: 0`, `track_total_hits: false`, a runtime field `px` of type `double`, and `aggs.d.date_histogram` with `field: 'block_data.block_time'`, `fixed_interval: grid.label`, `min_doc_count: 0`, and `extended_bounds: { min: ISO(startMs), max: ISO(endMs) }`.

The `px` script reads the two amounts and the paid/sell asset id with `doc[...].value`, guards nulls, emits `quote / base` when the paid asset equals `params.a`, and `base / quote` otherwise. Params: `{ a: assetA }`.

Fill filter: `match operation_type` `"4"`, a `should` of the two `pays`/`receives` asset pairs, and the time range.
Pool filter: `match operation_type` `"63"`, `term operation_history.op_object.pool.keyword` = poolId, and the time range.
Feed query: no runtime field. `terms` on `operation_history.op_object.publisher.keyword` size 50, then `date_histogram` on `block_data.block_time` with `fixed_interval: grid.label`, then `top_hits` size 1 sorted by time desc with `fields` for `settlement_price.base.amount` and `settlement_price.quote.amount`, `_source: false`.

- [ ] **Step 4: Run the probe and check the labels**

Run: `node /tmp/opencode/data-probe.js`
Expected: `5m`, `15m`, `4h`, and `7 3` (six filters plus the range, and `min.field` = `px`).

- [ ] **Step 5: Commit**

```bash
git add data.js && git commit -m "Add bucket grid and ES query builders"
```

---

### Task 2: Async search runner and cache

**Files:**
- Modify: `data.js`
- Test: `/tmp/opencode/data-probe.js`

**Interfaces:**
- Produces: `OverlayData.runSearch(body, { signal, bypassCache }) -> Promise<object>` returning the `response` object, not the wrapper.
- Produces: `OverlayData.clearCache()`.

- [ ] **Step 1: Write the failing test**

```js
D.runSearch(D.buildPoolQuery('1.19.58', '1.3.0', { startMs: Date.now()-7*86400e3, endMs: Date.now(), label: '15m', seconds: 900 }))
  .then((r) => console.log('buckets', r.aggregations.d.buckets.length, 'partial', r.is_partial));
```

- [ ] **Step 2: Run it to verify it fails**

Expected: `runSearch is not a function`.

- [ ] **Step 3: Implement `runSearch`**

POST to `https://es.bitshares.dev/bitshares-*/_async_search?wait_for_completion_timeout=30s`. If the wrapper has `is_running: true`, poll `https://es.bitshares.dev/_async_search/{id}?wait_for_completion_timeout=60s` up to 10 times. Return `wrapper.response`. On 429/502/503/504 or a network error, retry once after 1 second unless aborted. Cache successful responses in a `Map` keyed by `JSON.stringify(body)`; `bypassCache` skips the read and overwrites the entry. `clearCache()` empties the map.

- [ ] **Step 4: Run the probe against live ES**

Run: `node /tmp/opencode/data-probe.js`
Expected: `buckets 673 partial false` (any non-zero bucket count, `partial false`).

- [ ] **Step 5: Commit**

```bash
git add data.js && git commit -m "Add async search runner with cache"
```

---

### Task 3: Parsers and fetchers

**Files:**
- Modify: `data.js`
- Test: `/tmp/opencode/data-probe.js`

**Interfaces:**
- Produces: `OverlayData.parseOhlc(response) -> Array<{t, o, h, l, c} | null>`
- Produces: `OverlayData.parseFeed(response) -> { producers: Array<{ name, samples: Array<{ t, price }> }>, points: Array<{ t, price }> }`
- Produces: `OverlayData.fetchSource(source, range, { signal, bypassCache }) -> { kind, candles, points, producers }`

`source` is `{ kind: 'pool'|'fills'|'feed', assetA, assetB, poolId, assetId }`; `range` is `{ startMs, endMs }`.

- [ ] **Step 1: Write the failing test**

```js
const range = { startMs: Date.now() - 7 * 86400e3, endMs: Date.now() };
D.fetchSource({ kind: 'fills', assetA: '1.3.0', assetB: '1.3.4157' }, range)
  .then((s) => {
    const nn = s.candles.filter(Boolean);
    console.log('candles', s.candles.length, 'nonnull', nn.length);
    console.log('ohlc sane', nn.every((c) => c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c)));
    console.log('grid even', s.candles.every((c, i) => i === 0 || c.t - s.candles[i-1].t === 900000));
  });
```

- [ ] **Step 2: Run it to verify it fails**

Expected: `fetchSource is not a function`.

- [ ] **Step 3: Implement the parsers and fetchers**

`parseOhlc` maps each bucket to `{ t: key, o: open.top[0]?.metrics.px ?? null, h: hi.value, l: lo.value, c: close.top[0]?.metrics.px ?? null }`. A bucket is `null` when `doc_count` is 0.

`parseFeed` walks each producer bucket and each time bucket, computes `price = base / quote` from `last.hits.hits[0].fields`, and drops samples with missing amounts. `points` is the per-bucket median of that bucket's producer prices, with `null` where no producer published.

`fetchSource` picks `bucketInterval`, builds the query, runs it, and returns `{ kind, candles, points, producers }` with `candles` for pool/fills and `points`/`producers` for feeds.

- [ ] **Step 4: Run the probe**

Run: `node /tmp/opencode/data-probe.js`
Expected: `candles 673 nonnull > 0`, `ohlc sane true`, `grid even true`.

- [ ] **Step 5: Commit**

```bash
git add data.js && git commit -m "Add ES response parsers and source fetchers"
```

---

### Task 4: Plot real data for the five existing sources

**Files:**
- Modify: `index.html` (script order, source descriptors, loading/error markup)
- Modify: `plot_spike.js` (replace synthetic generation)
- Modify: `main.css` (loading and error styles if needed)

**Interfaces:**
- Consumes: `OverlayData.fetchSource`, `OverlayData.clearCache`.
- Source descriptors in the DOM: each `.source-row` gets `data-kind`, `data-a`, `data-b`, `data-pool`, `data-asset`.

Rows and ids:

- `BTS:HONEST` fills, `data-a="1.3.0"`, `data-b="1.3.5640"`
- `HONEST.USD:BTS` fills, `data-a="1.3.5649"`, `data-b="1.3.0"`
- `HONEST.BTC` feed, `data-asset="1.3.5650"`
- `HONEST.USD` feed, `data-asset="1.3.5649"`
- `BTS:HONEST` pool, `data-pool="1.19.308"`, `data-a="1.3.0"`, `data-b="1.3.5640"`

- [ ] **Step 1: Add the descriptors and script tag**

Add `<script src="data.js"></script>` before `plot_spike.js`. Add the attributes above to the five rows. Add `#plotLoading` and `#plotError` elements inside the plot panel, hidden by default.

- [ ] **Step 2: Replace `regenerate()` with an async `load()`**

`load(bypassCache)` reads the descriptors, calls `fetchSource` for each in parallel with a 4-way cap, stores `candles` or `points` on each source, then calls `render()`. On error, show `#plotError` with the message and keep the previous traces. Refresh calls `clearCache()` then `load(true)`.

- [ ] **Step 3: Build traces from fetched data**

Pools/fills: candlestick from `candles`, skipping null buckets, rebased by the first non-null open. Feeds: scatter line from `points`, rebased by the first non-null price. Both honor invert and mute.

- [ ] **Step 4: Verify in a browser**

Run the Playwright probe against `file:///workspace/BitShares-Price-Overlay/index.html`, wait for `#plotLoading` to hide, assert five traces, assert at least one non-null candle per pool/fill trace, assert the feed trace is a scatter, screenshot to `/tmp/opencode/visual-probe/real-data.png`. No console errors.

- [ ] **Step 5: Commit**

```bash
git add index.html plot_spike.js main.css && git commit -m "Plot real ES candles and feed medians"
```

---

### Task 5: Real feed producer rows

**Files:**
- Modify: `index.html` (empty producer lists)
- Modify: `plot_spike.js`
- Modify: `main.css`

**Interfaces:**
- Consumes: `source.producers` from `fetchSource` (`[{ name, samples }]`).

- [ ] **Step 1: Replace the static producer rows with a builder**

`buildProducerList(source)` creates one `.producer-row` per fetched producer, keeps the existing toggle markup, and re-runs `updateFeederCount`. Call it after `load()`.

- [ ] **Step 2: Verify**

Playwright: expand the HONEST.BTC feed row, assert at least two producer rows, mute one, assert the median line changes and the count becomes `n-1/n`.

- [ ] **Step 3: Commit**

```bash
git add index.html plot_spike.js main.css && git commit -m "Build feed producer rows from live data"
```

---

### Task 6: Loading, empty, and error states

**Files:**
- Modify: `plot_spike.js`
- Modify: `index.html`

- [ ] **Step 1: Add the states**

Show the loading overlay while any fetch is in flight, with a source count. On total failure show the error text and keep the last good plot. On zero non-null points across all sources show `#emptyState` with "No trades in this range".

- [ ] **Step 2: Verify**

Playwright with the network offline: error text appears, no uncaught exception. Playwright with a range where a feed has no data: the feed row still renders and its trace is hidden.

- [ ] **Step 3: Commit**

```bash
git add index.html plot_spike.js && git commit -m "Add loading, empty, and error states"
```

---

## Self-review

- Fills, feeds, and pools each have a fetcher and a trace path.
- Precision is intentionally unused; rebasing cancels it. Absolute price display is out of scope for this milestone.
- Feed median omits the chain's `feed_lifetime_sec` filter. Document that in `AGENTS.md` when implementing Task 3. It is a deliberate simplification, not an oversight.
- The left sidebar search and add/remove behavior stay out of this plan. They need asset and pool lookup (RPC or ES-backed) and deserve their own plan.
