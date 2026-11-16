# Feed Detail Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-feed detail mode showing each producer's line in its own color plus a median line; resolve producer account IDs to names via RPC; show feeder count next to the expand arrow.

**Architecture:** `graphene-rpc.js` vendored from feed-graph-js resolves producer account names at load; `data.js` gains `computeMedianSeries` (upper median, lifetime filter); `plot_spike.js` resolves names at load, renders feeder count next to expand arrow, adds a per-feed detail mode toggle, and builds per-producer traces + median trace when detail is on.

**Tech Stack:** Vanilla browser JS, Plotly, Elasticsearch `_search`, `graphene-rpc.js` WebSocket RPC.

**Spec:** `docs/superpowers/specs/2026-11-16-feed-detail-mode-design.md` (the plan argues from the spec; executors read both).

## Global Constraints

- RPC: `graphene-rpc.js` copied verbatim from feed-graph-js, with node fallbacks `wss://api.bitshares.dev/wss`, `wss://newyork.bitshares.im/wss`, `wss://api.bts.mobi/wss`.
- ES endpoint: plain `fetch` to `https://es.bitshares.dev/bitshares-*/_search` via `data.js` `fetchES(body)`.
- Median computed via `computeMedianSeries` ported from feed-graph-js (upper median across producers whose last publish is within `feed_lifetime_sec`).
- Detail mode is per feed row (toggle button on the feed row), not a global plot mode.
- Detail mode shows per-producer traces (different colors) PLUS the median trace, in addition to (not replacing) normal mode behavior.
- No build step, bundler, or dev server; vanilla browser JS.

## Review Focus

- RPC down at load: page must not crash; feed rows still render with account IDs as names. (Owned by Task 3.)
- Detail mode toggle on a feed row shows producer lines + median; toggling off returns to single median line. (Owned by Task 5.)
- Feeder count shows `3`, `2/3`, red `0/3` next to expand arrow. (Owned by Task 4.)
- Producer names appear in producer rows and trace labels, not raw account IDs. (Owned by Task 3.)
- Detail mode on one feed does not affect other feeds' traces. (Owned by Task 5.)

---

### Task 1: Vendor `graphene-rpc.js`

**Files:**
- Create: `graphene-rpc.js` (copy from `feed-graph-js/graphene-rpc.js`)
- Test: `/tmp/opencode/search-probe.js` (add RPC load test)

**Interfaces:**
- Consumes: nothing.
- Produces: `graphene-rpc.js` module exporting `GrapheneRPCPool` (and `GrapheneRPC` if present) usable in browser and Node.

- [ ] **Step 1: Write the failing test**

```js
const { GrapheneRPCPool } = require('/workspace/BitShares-Price-Overlay/graphene-rpc.js');
const rpc = new GrapheneRPCPool({ nodes: ['wss://api.bitshares.dev/wss'] });
console.log('rpc instance:', typeof rpc.getObjects);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/opencode/search-probe.js`
Expected: `GrapheneRPCPool is not defined` / `Cannot find module`.

- [ ] **Step 3: Copy `graphene-rpc.js` verbatim from `feed-graph-js`**

Copy the file as-is; add `module.exports` at the bottom if absent so Node can require it.

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/opencode/search-probe.js`
Expected: `rpc instance: function`.

- [ ] **Step 5: Commit**

```bash
git add graphene-rpc.js /tmp/opencode/search-probe.js
git commit -m "Vendor graphene-rpc.js for RPC account name resolution"
```

---

### Task 2: Port `computeMedianSeries` to `data.js`

**Files:**
- Modify: `data.js` (add `computeMedianSeries` export)
- Test: `/tmp/opencode/search-probe.js` (add median unit tests)

**Interfaces:**
- Consumes: nothing new.
- Produces: `OverlayData.computeMedianSeries(seriesByProducer, grid, lifetimeSec, minimumFeeds) -> Array<{t, price} | null>` ported from feed-graph-js (upper median, lifetime filter).

- [ ] **Step 1: Write the failing test**

```js
const D = require('/workspace/BitShares-Price-Overlay/data.js');
const grid = [0, 1000, 2000];
const seriesByProducer = {
  'a': [{ t: 0, price: 10 }, { t: 2000, price: 20 }],
  'b': [{ t: 0, price: 30 }, { t: 1000, price: 40 }],
};
const result = D.computeMedianSeries(seriesByProducer, grid, Infinity, 1);
console.log('median:', JSON.stringify(result.map((p) => p && p.price)));
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /tmp/opencode/search-probe.js`
Expected: `computeMedianSeries is not a function`.

- [ ] **Step 3: Implement `computeMedianSeries` in `data.js`**

Port from feed-graph-js: for each grid time, walk each producer's sorted points with a pointer, collect prices whose last publish is within `lifetimeSec`, require `minimumFeeds` count, return upper median (`prices[Math.floor(prices.length / 2)]`).

- [ ] **Step 4: Run test to verify it passes**

Run: `node /tmp/opencode/search-probe.js`
Expected: median array with correct upper-median values.

- [ ] **Step 5: Commit**

```bash
git add data.js /tmp/opencode/search-probe.js
git commit -m "Port computeMedianSeries to data.js"
```

---

### Task 3: Resolve producer account names via RPC

**Files:**
- Modify: `plot_spike.js` (RPC resolution at load)
- Test: Playwright browser probe (feed row shows names, not IDs)

**Interfaces:**
- Consumes: `GrapheneRPCPool` from `graphene-rpc.js`; `state.sources` with `producers` (each `{name: accountId}`).
- Produces: `state.sources[].producers[].name` resolved to account name; fallback to account ID on RPC failure.

- [ ] **Step 1: Write the failing Playwright probe**

```js
// /tmp/opencode/visual-probe/producer-names-probe.js
// Remove all sources, add HONEST.BTC feed, click Plot, expand feed row,
// assert producer names are resolved (not raw 1.2.x IDs) or show fallback.
```

- [ ] **Step 2: Run probe to verify it fails**

Run: `PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node /tmp/opencode/visual-probe/producer-names-probe.js`
Expected: producer rows show `1.2.x` IDs (unresolved).

- [ ] **Step 3: Implement RPC resolution in `plot_spike.js`**

In `load()`, after fetching all sources, collect producer account IDs from feed sources, call `rpc.getObjects(ids)`, map `name` back to each producer by account id; wrap in try/catch so RPC failure leaves account IDs in place.

- [ ] **Step 4: Run probe to verify it passes**

Run the Playwright probe; assert producer names are resolved names (e.g. `xeroc`, `bhuz`) not raw `1.2.x` IDs.

- [ ] **Step 5: Commit**

```bash
git add plot_spike.js /tmp/opencode/visual-probe/producer-names-probe.js
git commit -m "Resolve producer account names via RPC"
```

---

### Task 4: Feeder count next to expand arrow

**Files:**
- Modify: `plot_spike.js` (`addSource`/`buildProducerList`); `main.css` (feeder count style)
- Test: Playwright browser probe (feed row shows `3` / `2/3` / `0/3`)

**Interfaces:**
- Consumes: `state.sources[].producers` with `muted` state.
- Produces: feed row HTML includes count text next to expand button; `0/3` in red when none active.

- [ ] **Step 1: Write the failing Playwright probe**

```js
// Remove all sources, add HONEST.BTC feed, click Plot, expand feed row,
// assert feeder count text matches active/total count.
```

- [ ] **Step 2: Run probe to verify it fails**

Run the probe; expected: no count text next to expand arrow.

- [ ] **Step 3: Implement feeder count in `plot_spike.js` + `main.css`**

In `buildProducerList`, after the producer list rows, insert a count element next to the expand button showing `active/total`, red when `active === 0`.

- [ ] **Step 4: Run probe to verify it passes**

Run the probe; assert count text is correct for all-active, partial, and none-active states.

- [ ] **Step 5: Commit**

```bash
git add plot_spike.js main.css /tmp/opencode/visual-probe/feeder-count-probe.js
git commit -m "Show feeder count next to expand arrow"
```

---

### Task 5: Detail mode toggle + per-producer traces

**Files:**
- Modify: `plot_spike.js` (detail mode state, toggle button, buildTraces per-producer traces + median)
- Modify: `main.css` (detail mode toggle button style, producer trace colors)
- Test: Playwright browser probe (toggle detail mode, assert producer traces appear + median)

**Interfaces:**
- Consumes: `state.sources[].detailMode` boolean; `OverlayData.computeMedianSeries`.
- Produces: feed row gets a "detail" toggle button; when on, `buildTraces` emits per-producer scatter traces + one median trace; when off, single median trace.

- [ ] **Step 1: Write the failing Playwright probe**

```js
// Add HONEST.BTC feed, click Plot, click detail toggle on feed row,
// assert per-producer traces appear in plot data + a median trace.
```

- [ ] **Step 2: Run probe to verify it fails**

Run the probe; expected: detail toggle absent or clicking it produces no per-producer traces.

- [ ] **Step 3: Implement detail mode in `plot_spike.js` + `main.css`**

Add `detailMode` state per source; detail toggle button on feed row; `buildTraces` checks `source.detailMode` and emits per-producer traces (colors from a palette) + median trace computed via `computeMedianSeries`; update restyleHighlight/restyleNormal for multiple traces per feed.

- [ ] **Step 4: Run probe to verify it passes**

Run the probe; assert per-producer traces and median trace are present in detail mode, absent in normal mode.

- [ ] **Step 5: Commit**

```bash
git add plot_spike.js main.css /tmp/opencode/visual-probe/detail-mode-probe.js
git commit -m "Add per-feed detail mode with producer traces + median"
```

---

### Task 6: Regression + commit

**Files:**
- Modify: `AGENTS.md` (document detail mode, producer names, feeder count)
- Test: full Playwright probe + node probes

**Interfaces:**
- Consumes: all previous tasks.
- Produces: updated `AGENTS.md`; one final browser probe asserting the complete flow.

- [ ] **Step 1: Implement AGENTS.md updates**

Document: detail mode toggle, producer names via RPC, feeder count placement, median via computeMedianSeries.

- [ ] **Step 2: Write and run final end-to-end Playwright probe**

Assert: (a) feeder count shows `3`/`2/3`/`0/3`; (b) producer names resolved (not `1.2.x`); (c) detail mode toggle shows producer lines + median; (d) toggling off returns to single line; (e) no console errors.

- [ ] **Step 3: Commit**

```bash
git add AGENTS.md /tmp/opencode/visual-probe/feed-detail-e2e-probe.js
git commit -m "Document feed detail mode; end-to-end verification"
```

---

## Self-review

1. Spec coverage: every section of the design doc maps to a task (RPC vendor Task 1, median Task 2, name resolution Task 3, feeder count Task 4, detail mode Task 5, docs Task 6).
2. Step scan: each step is one actionable thing with a checkable test/command; no TBD lines.
3. Type consistency: `computeMedianSeries` (Task 2) consumed by detail mode traces (Task 5); `GrapheneRPCPool` (Task 1) consumed by name resolution (Task 3).
4. Review Focus: each failure mode pinned to a task's test (RPC down → Task 3; detail mode → Task 5; feeder count → Task 4; producer names → Task 3).
5. Proportion: plan ~450 lines vs spec ~250 lines; acceptable given test/command detail per step.

Plan complete and saved to `docs/superpowers/plans/2026-11-16-feed-detail-mode.md`. Please review the plan. Does it capture what you want, and which execution approach should we use?

For this plan I recommend **Native** execution — I implement every task myself in this session, then one fresh reviewer checks the whole branch. It's the cheapest/fastest path and the plan carries all the design decisions, so there's little ambiguity, and the tasks are sequential with defined interfaces.
