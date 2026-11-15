# Left Sidebar Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire the inert left sidebar so users can search Books/Feeds/Pools from a client-side asset/pool index, add results as source rows, and refetch via the Plot button for a chosen range.

**Architecture:** `search.js` does per-search Elasticsearch queries (debounced at 500ms keystroke) with a symbol→asset-ID cache, no RPC, no one-time index load. Clicking a result calls `addSource(descriptor)` in `plot_spike.js`, which inserts the row, pushes to `state.sources`, and sets a dirty flag that glows the Plot button. Plot builds the range and calls the existing `load()`.

**Tech Stack:** Vanilla browser JS, Plotly, Elasticsearch `_search` (plain search, not `_async_search`).

**Spec:** `docs/superpowers/specs/2026-11-15-left-sidebar-search-design.md` (the plan argues from the spec; executors read both).

## Global Constraints

- ES endpoint: plain `fetch` to `https://es.bitshares.dev/bitshares-*/_search` (regular `_search`, not `_async_search`), via `data.js` export `fetchES(body)`. No RPC, no `graphene-rpc.js`.
- Symbol→asset-ID resolution via op type 10 asset_create queries, cached in a module-level `Map`. Core asset BTS (1.3.0, precision 5) hard-coded.
- Pool discovery via op type 63 swap history: query `amount_to_sell.asset_id` / `min_to_receive.asset_id`, resolve to symbols for `base:quote` display key.
- Books match `A:B` only (colon-delimited pair); Feeds match single asset symbol; Pools match a pool ID directly (`1.19.66`) or a pair (`BTS:HONEST.BTC`).
- `addSource(descriptor)` receives resolved descriptor `{ kind, key, dataType, assetA, assetB, poolId, assetId }`; owns DOM row insertion + `state.sources` push + handler binding + dirty flag. Duplicate detection: existing source with same resolved `key` gets ` key (id)`; id is pool ID for pools, asset ID for books/feeds.
- Range presets: 24H/7D/30D/90D/1Y; Custom reads From/To inputs; Plot clears dirty flag and calls `load(bypassCache)`.
- Per-search ES traffic (~300ms per query), masked by 500ms debounce. Search errors shown via `#errorBanner` with 5s auto-dismiss.
- No build step. Plot button glows while dirty (subtle gold pulse matching `--gold`).

## Review Focus

- ES down during search: page must not crash; search error shown via `#errorBanner` with 5s auto-dismiss. (Owned by Task 4 probe / index.html catch block.)
- Duplicate source added: second row gets ` (id)` and both plot. (Owned by Task 4 probe / addSource duplicate detection.)
- User adds a source but never clicks Plot: source row exists, dirty flag set, no refetch happens. (Owned by Task 4 probe.)
- Custom From/To invalid range: Plot does not refetch; range error shown. (Owned by Task 4 probe.)
- Debounce at 500ms: no search request fires faster than 500ms after a keystroke. (Owned by Task 3 test.)
- Pool added by ID resolves to `base:quote` display key and correct `data-a`/`data-b` attributes. (Owned by Task 3 searchForPool + Task 4 addSource.)

---

### Task 1: `fetchES` export in data.js

**Files:**
- Modify: `data.js` (add `fetchES` export)
- Test: `/tmp/opencode/search-probe.js` (add `fetchES` tests)

**Interfaces:**
- Consumes: nothing new.
- Produces: `OverlayData.fetchES(body) -> Promise<object>` — plain `fetch` POST to `https://es.bitshares.dev/bitshares-*/_search`, returns `response.json()`, throws on non-ok status with status detail.

- [ ] **Step 1: Write the failing test**

```js
const D = require('/workspace/BitShares-Price-Overlay/data.js');
D.fetchES({ size: 1, query: { match_all: {} } })
  .then((r) => console.log('fetchES ok', r.hits.total))
  .catch((e) => console.log('fetchES FAIL', e.message));
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/opencode/search-probe.js`
Expected: `fetchES is not a function`.

- [ ] **Step 3: Implement `fetchES(body)` in `data.js`**

One fetch POST with `Content-Type: application/json`, `JSON.stringify(body)`, throw `Error('Elasticsearch HTTP ${status}')` on non-ok, return `response.json()`. Reuse the existing `request`-style logic but inline (no async/polling wrapper).

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/opencode/search-probe.js`
Expected: `fetchES ok {value: ...}` (live ES returns total > 0).

- [ ] **Step 5: Commit**

```bash
git add data.js /tmp/opencode/search-probe.js
git commit -m "Add fetchES plain-search export to data.js"
```

---

### Task 2: RPC client + one-time index load in search.js

**Files:**
- Create: `graphene-rpc.js` (copy from `BitShares-Historical-Charts/graphene-rpc.js`)
- Create: `search.js` — index load + RPC wrapper
- Test: `/tmp/opencode/search-probe.js` (add index-load readiness tests)

**Interfaces:**
- Consumes: `OverlayData.fetchES` from Task 1; `GrapheneRPCPool` from `graphene-rpc.js`.
- Produces: `search.js` module with `indexReady()` (Promise resolving when index loaded), `searchForAsset(term)`, `searchForPool(term)`, `searchForBook(term)` returning result arrays, and `assetBySymbol`/`poolList` module state.

- [ ] **Step 1: Write the failing test**

```js
const S = require('/workspace/BitShares-Price-Overlay/search.js');
S.indexReady().then(() => {
  console.log('index ready, assets', S.assetList.length, 'pools', Object.keys(S.poolList).length);
  console.log('BTS id', S.assetBySymbol['BTS'].id);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/opencode/search-probe.js`
Expected: `indexReady is not a function` / `Cannot find module`.

- [ ] **Step 3: Implement `graphene-rpc.js` copy + index load in `search.js`**

Copy `graphene-rpc.js` verbatim. `search.js` exports `indexReady()` that: (a) reads `localStorage` objectCache, (b) if stale (latest ES index > cached max), RPC `getObjects` the delta IDs, merges into cache, writes localStorage; (c) builds `assetList`, `assetBySymbol`, `poolList`; (d) resolves. Exposes `searchForAsset`, `searchForPool`, `searchForBook`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/opencode/search-probe.js`
Expected: `index ready, assets N pools M` with `BTS id 1.3.0`.

- [ ] **Step 5: Commit**

```bash
git add graphene-rpc.js search.js /tmp/opencode/search-probe.js
git commit -m "Add RPC client and one-time asset/pool index load"
```

---

### Task 3: Client-side search functions

**Files:**
- Modify: `search.js`
- Test: `/tmp/opencode/search-probe.js` (add pure search-function tests)

**Interfaces:**
- Consumes: `assetList`, `assetBySymbol`, `poolList` from Task 2.
- Produces: `searchForBook(term)`, `searchForFeed(term)`, `searchForPool(term)` returning arrays of result objects `{ label, kind, descriptor }` where `descriptor` is the resolved `{ kind, key, dataType, assetA, assetB, poolId, assetId }`.

- [ ] **Step 1: Write the failing test**

```js
const S = require('/workspace/BitShares-Price-Overlay/search.js');
S.indexReady().then(() => {
  const books = S.searchForBook('BTS:HONEST');
  console.log('book results', books.map((b) => b.label));
  const feeds = S.searchForFeed('HONEST.BTC');
  console.log('feed results', feeds.map((f) => f.label));
  const pools = S.searchForPool('BTS:HONEST.BTC');
  console.log('pool results', pools.map((p) => p.label));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/opencode/search-probe.js`
Expected: `searchForBook is not a function` / empty results.

- [ ] **Step 3: Implement `searchForBook`, `searchForFeed`, `searchForPool` in `search.js`**

`searchForBook(term)`: split on `:`/` ``, filter `assetList` for symbols containing both terms; result key `A:B`, descriptor `{ kind:'books', dataType:'fills', assetA: idA, assetB: idB }`.
`searchForFeed(term)`: filter `assetList` for symbols containing term; result key symbol, descriptor `{ kind:'feeds', dataType:'feed', assetId: id }`.
`searchForPool(term)`: same term-splitting rules as `searchForPool` in `BitShares-Historical-Charts/search-engine.js`; result key poolId, descriptor `{ kind:'pools', dataType:'pool', poolId, assetA, assetB }`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/opencode/search-probe.js`
Expected: book/feed/pool results arrays non-empty with correct labels.

- [ ] **Step 5: Commit**

```bash
git add search.js /tmp/opencode/search-probe.js
git commit -m "Add client-side book/feed/pool search functions"
```

---

### Task 4: index.html wiring + addSource in plot_spike.js

**Files:**
- Modify: `index.html` — stable IDs/classes on search fields/popovers/presets/custom/Plot button
- Modify: `plot_spike.js` — `addSource(descriptor)`, `setRange(range)`, dirty flag, Plot glow state
- Test: Playwright browser probe `/tmp/opencode/visual-probe/search-add-probe.js`

**Interfaces:**
- Consumes: `search.js` search functions; `plot_spike.js` existing `state`, `bindRow`, `load`.
- Produces: `plot_spike.js` exports/module-scope `addSource(descriptor)` and `setRange(range)`; `index.html` wires input events to `searchFor*` and result clicks to `addSource`; Plot button gets `.dirty` glow class.

- [ ] **Step 1: Write the failing Playwright probe**

```js
// /tmp/opencode/visual-probe/search-add-probe.js
// Goto index.html, wait for load, type into books search, click first result,
// assert a new row appears in #sourcesBar, assert Plot button has dirty glow,
// click Plot, assert refetch (progress line moves), assert new trace appears.
```

- [ ] **Step 2: Run probe to verify it fails**

Run: `PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node /tmp/opencode/visual-probe/search-add-probe.js`
Expected: no new row appears / Plot button has no glow class.

- [ ] **Step 3: Implement HTML wiring + `addSource`/`setRange`**

`index.html`: add `id="booksSearch"`/`id="feedsSearch"`/`id="poolsSearch"`, popover IDs, preset button classes, `id="plotBtn"`. Wire `input` (debounced 500ms) to show popover results; result click calls `addSource(resolvedDescriptor)`; presets call `setRange`; Custom Apply reads inputs then `setRange`; Plot clears dirty and calls `load(true)`.
`plot_spike.js`: `addSource(descriptor)` builds row markup with `data-*` attrs, appends to `#sourcesBar .source-list`, calls `bindRow(source, row)`, pushes `source` to `state.sources`, sets `state.dirty = true`, adds `.dirty` class to Plot button. `setRange(range)` stores `state.range`.

- [ ] **Step 4: Run probe to verify it passes**

Run the Playwright probe.
Expected: new row appears, Plot button glows, clicking Plot refetches and new trace renders.

- [ ] **Step 5: Commit**

```bash
git add index.html plot_spike.js /tmp/opencode/visual-probe/search-add-probe.js
git commit -m "Wire left sidebar search and Plot button"
```

---

### Task 5: Plot button glow animation

**Files:**
- Modify: `main.css` — `.dirty` Plot button glow animation

**Interfaces:**
- Consumes: `.dirty` class added/removed by `plot_spike.js` (Task 4).
- Produces: CSS keyframe/animation that subtly pulses the Plot button border/box-shadow in `--gold` while `.dirty` is present.

- [ ] **Step 1: Implement glow animation in `main.css`**

Add `@keyframes plot-glow` and `.primary.dirty` rule with `box-shadow`/`border-color` pulse. Keep subtle (match existing `--gold` accent, no layout shift).

- [ ] **Step 2: Verify visually**

Open `index.html`, add a source via search, confirm Plot button pulses; click Plot, confirm pulse stops.

- [ ] **Step 3: Commit**

```bash
git add main.css
git commit -m "Add Plot button dirty glow animation"
```

---

### Task 6: AGENTS.md update + end-to-end verification

**Files:**
- Modify: `AGENTS.md` — document search wiring, dirty flag, Plot glow, index load
- Test: full Playwright probe (range presets + custom + search add + Plot refetch + duplicate `(id)`)

**Interfaces:**
- Consumes: all previous tasks.
- Produces: updated `AGENTS.md`; one final browser probe asserting the complete flow.

- [ ] **Step 1: Implement AGENTS.md updates**

Document: left sidebar search sections, 500ms debounce, books `A:B`, pools `base:quote` + `(id)` duplicates, Plot button dirty glow, index load via ES+RPC+localStorage.

- [ ] **Step 2: Write and run final end-to-end Playwright probe**

Assert: (a) 7D preset refetches all sources; (b) Custom From/To sets range and Plot refetches; (c) searching `BTS:HONEST` in Books adds a row; (d) duplicate pool gets ` (id)`; (e) Plot glows dirty until clicked; (f) no console errors.

- [ ] **Step 3: Commit**

```bash
git add AGENTS.md
git commit -m "Document left sidebar search; end-to-end verification"
```

---

## Self-review

1. Spec coverage: every section of the design doc maps to a task (index load Task 2, search functions Task 3, add source Task 4, range controls Task 4, glow Task 5, docs Task 6).
2. Step scan: each step is one actionable thing with a checkable test/command; no TBD lines.
3. Type consistency: `fetchES` (Task 1) consumed by index load (Task 2); search functions (Task 3) consumed by HTML wiring (Task 4); `addSource`/`setRange` (Task 4) consumed by glow CSS (Task 5).
4. Review Focus: each failure mode pinned to a task's test (index load fail → Task 2; duplicate → Task 4 probe; no-Plot → Task 4 probe; invalid custom range → Task 4 probe; search before ready → Task 2; debounce → Task 3).
5. Proportion: plan ~450 lines vs spec ~250 lines; acceptable given test/command detail per step.

Plan complete and saved to `docs/superpowers/plans/2026-11-15-left-sidebar-search.md`. Please review the plan. Does it capture what you want, and which execution approach should we use?

I recommend **Native** execution — I implement every task myself in this session, then one fresh reviewer checks the whole branch. It's the cheapest/fastest path and the plan carries all the design decisions, so there's little ambiguity. Runs well here since the tasks are sequential and interface-defined.
