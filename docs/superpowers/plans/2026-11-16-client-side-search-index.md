# Client-side search index Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the overlay's per-keystroke Elasticsearch search with an in-browser asset and pool index that is built once, stored in localStorage, and refreshed through a block-time cursor on each load.

**Architecture:** A new `asset-index.js` fetches every asset_create, asset_update, liquidity_pool_create, and liquidity_pool_delete document in one Elasticsearch query, fills the pre-index asset gap through RPC, and keeps `assets`, `pools`, and `bySymbol` maps. `search.js` drops to synchronous map lookups. `plot_spike.js` reads precision from the same index, with `fetchPrecisions` as a fallback.

**Tech Stack:** Browser JavaScript (no build step), Elasticsearch `_search`, vendored `GrapheneRPCPool`, localStorage, Node 20 for tests.

**Spec:** `docs/superpowers/specs/2026-11-16-client-side-search-index-design.md`

## Global Constraints

- No build step, bundler, or dev server. Scripts load with `<script defer>` and talk through globals.
- Every source has one bucket grid and real prices on a log axis; this plan does not touch series fetching.
- ES reads go through `OverlayData.fetchES` and RPC through a `GrapheneRPCPool` built from `window.GrapheneRPCPool`.
- Precision map keys are asset ids, values are integers. `"1.3.0"` is always present with precision 5.
- Pool descriptors carry the bare `base:quote` as `key`; labels may append ` (N)`.
- Symbols match case-insensitively.
- Node here (20.20.2) has no global `WebSocket`; test probes load `ws` from `/tmp/opencode/node_modules`.
- Tests live in `/tmp/opencode/overlay-tests/`, the existing practice for this project. They are not committed.

## Review Focus

1. `localStorage` throws (private mode, quota, disabled) and the app must still search from memory.
2. A refresh response truncated by `max_result_window` must not advance the cursor past unseen documents.
3. An ES response with `_shards.failed` must throw instead of quietly indexing a subset.
4. Terms that are empty, punctuation only, an asset id, lowercase, or a self-pair (`BTS:bts`) must not throw or produce duplicates.
5. `block_time` strings carry no timezone; treating them as browser-local shifts the cursor window by up to 14 hours.

---

### Task 1: Make `fetchES` reject partial shard responses

**Files:**
- Modify: `data.js:79-81` (`fetchES`), `data.js:114-121` (extract the shard-failure message)
- Test: `/tmp/opencode/overlay-tests/fetch-es.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `OverlayData.fetchES(body)` resolves with the ES response body, and rejects with `Error("Elasticsearch returned partial results: <reason>")` when `_shards.failed` is truthy. `partialResultError(response)` is a module-private helper in `data.js`.

- [ ] **Step 1: Write the failing test**

```js
// /tmp/opencode/overlay-tests/fetch-es.test.js
const assert = require("node:assert");
const test = require("node:test");

test("fetchES rejects a partial shard response", async () => {
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ _shards: { failed: 1, failures: [{ reason: { type: "search_phase_execution_exception", reason: "boom" } }] } }),
  });
  delete require.cache[require.resolve("/workspace/BitShares-Price-Overlay/data.js")];
  const D = require("/workspace/BitShares-Price-Overlay/data.js");
  await assert.rejects(() => D.fetchES({ size: 0 }), /partial results: boom/);
});

test("fetchES passes a clean response through", async () => {
  global.fetch = async () => ({ ok: true, json: async () => ({ hits: { hits: [] }, _shards: { failed: 0 } }) });
  delete require.cache[require.resolve("/workspace/BitShares-Price-Overlay/data.js")];
  const D = require("/workspace/BitShares-Price-Overlay/data.js");
  const body = await D.fetchES({ size: 0 });
  assert.deepStrictEqual(body.hits.hits, []);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /tmp/opencode && node --test overlay-tests/fetch-es.test.js`
Expected: FAIL, `fetchES` resolves instead of rejecting.

- [ ] **Step 3: Implement `partialResultError` and use it in `fetchES`**

Extract the message building from `execute` (currently lines 115-121) into:

```js
function partialResultError(response) {
    const failure = response._shards && response._shards.failures && response._shards.failures[0];
    const reason = failure && failure.reason
        ? (failure.reason.reason || failure.reason.type || String(failure.reason))
        : "unknown shard failure";
    return new Error(`Elasticsearch returned partial results: ${reason}`);
}
```

`execute` keeps its `is_partial || _shards.failed` condition and throws `partialResultError(response)`.
`fetchES` becomes: call `request`, then `if (response && response._shards && response._shards.failed) throw partialResultError(response);`, then return `response`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /tmp/opencode && node --test overlay-tests/fetch-es.test.js`
Expected: PASS, 2 tests.

- [ ] **Step 5: Commit**

```bash
cd /workspace/BitShares-Price-Overlay
git add data.js
git commit -m "Reject partial shard responses in fetchES"
```

---

### Task 2: Index query builder and merge passes

**Files:**
- Create: `asset-index.js`
- Test: `/tmp/opencode/overlay-tests/asset-index-core.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces, all inside the `AssetIndex` IIFE in `asset-index.js`:
  - `buildIndexQuery({ afterMs, size })` returns an ES body object.
  - `emptyState()` returns `{ assets: new Map(), pools: new Map(), bySymbol: new Map() }`.
  - `applyDocs(state, docs)` mutates `state` and returns `{ cursor }`, the newest consumed `block_time` in epoch ms or `null` when `docs` is empty.
  - `docTime(doc)` returns epoch ms from `doc._source.block_data.block_time`, appending `Z` when the string lacks an offset.

- [ ] **Step 1: Write the failing test**

```js
// /tmp/opencode/overlay-tests/asset-index-core.test.js
const assert = require("node:assert");
const test = require("node:test");
const { buildIndexQuery, emptyState, applyDocs, docTime } =
  require("/workspace/BitShares-Price-Overlay/asset-index.js");

function assetDoc(id, symbol, precision, time) {
  return { _source: {
    block_data: { block_time: time },
    operation_history: {
      op_object: { symbol, precision },
      operation_result_object: { data_string: id },
    },
  } };
}
function precisionDoc(id, precision, time) {
  return { _source: {
    block_data: { block_time: time },
    operation_history: { op_object: { asset_to_update: id, extensions: { new_precision: precision } } },
  } };
}
function poolCreateDoc(poolId, a, b, time) {
  return { _source: {
    block_data: { block_time: time },
    operation_history: {
      op_object: { asset_a: a, asset_b: b },
      operation_result_object: { data_object: { new_objects: [poolId, "1.3.999"] } },
    },
  } };
}
function poolDeleteDoc(poolId, time) {
  return { _source: {
    block_data: { block_time: time },
    operation_history: { op_object: { pool: poolId } },
  } };
}

test("a delete before its create in the array still removes the pool", () => {
  const state = emptyState();
  applyDocs(state, [
    poolDeleteDoc("1.19.66", "2020-01-01T00:00:03"),
    poolCreateDoc("1.19.66", "1.3.0", "1.3.5650", "2020-01-01T00:00:01"),
  ]);
  assert.strictEqual(state.pools.has("1.19.66"), false);
});

test("an asset update rewrites precision", () => {
  const state = emptyState();
  applyDocs(state, [
    assetDoc("1.3.5866", "GAS", 5, "2018-01-01T00:00:00"),
    precisionDoc("1.3.5866", 4, "2020-10-14T10:43:30"),
  ]);
  assert.deepStrictEqual(state.assets.get("1.3.5866"), { symbol: "GAS", precision: 4 });
});

test("asset updates without new_precision are ignored", () => {
  const state = emptyState();
  applyDocs(state, [
    assetDoc("1.3.1", "USD", 4, "2015-10-13T00:00:00"),
    { _source: { block_data: { block_time: "2015-10-14T00:00:00" },
      operation_history: { op_object: { asset_to_update: "1.3.1", extensions: {} } } } },
  ]);
  assert.strictEqual(state.assets.get("1.3.1").precision, 4);
});

test("bySymbol is lowercase and points at the asset id", () => {
  const state = emptyState();
  applyDocs(state, [assetDoc("1.3.5650", "HONEST.BTC", 5, "2019-05-01T00:00:00")]);
  assert.strictEqual(state.bySymbol.get("honest.btc"), "1.3.5650");
});

test("cursor is the newest block time in epoch ms", () => {
  const state = emptyState();
  const { cursor } = applyDocs(state, [
    assetDoc("1.3.1", "USD", 4, "2015-10-13T00:00:00"),
    assetDoc("1.3.2", "CNY", 4, "2015-10-15T12:00:00"),
  ]);
  assert.strictEqual(cursor, Date.parse("2015-10-15T12:00:00Z"));
  assert.strictEqual(docTime({ _source: { block_data: { block_time: "2015-10-13T00:00:00" } } }),
    Date.parse("2015-10-13T00:00:00Z"));
});

test("the query selects the four operations and an optional time floor", () => {
  const body = buildIndexQuery({ afterMs: 1000, size: 2000 });
  const json = JSON.stringify(body);
  for (const op of ["10", "11", "59", "60"]) assert.ok(json.includes(`"${op}"`));
  assert.deepStrictEqual(body.sort, [{ "block_data.block_time": { order: "asc" } }]);
  assert.ok(json.includes("1970-01-01T00:00:01.000Z"));
  assert.strictEqual(buildIndexQuery({ afterMs: null, size: 10000 }).sort, undefined);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /tmp/opencode && node --test overlay-tests/asset-index-core.test.js`
Expected: FAIL, `Cannot find module '.../asset-index.js'`.

- [ ] **Step 3: Create `asset-index.js` with the query builder and merge passes**

Top of file, matching the project's IIFE and export style:

```js
const AssetIndex = (function () {
    "use strict";
```

`buildIndexQuery` filters on the four operation types through one `should`/`minimum_should_match: 1` clause, adds `{ range: { "block_data.block_time": { gte: new Date(afterMs).toISOString() } } }` when `afterMs != null`, sets `sort` only for the incremental case, and limits `_source` to:
`operation_history.op_object.symbol`, `.precision`, `.asset_a`, `.asset_b`, `.pool`, `.asset_to_update`, `.extensions.new_precision`, `operation_history.operation_result_object.data_string`, `.data_object.new_objects`, `block_data.block_time`.

`applyDocs` runs four passes over `docs` and detects the operation by shape, because `operation_type` is not in `_source`:

1. `oh.operation_result_object.data_string && oh.op_object.symbol` → asset create.
2. `oh.op_object.extensions && oh.op_object.extensions.new_precision` → precision update.
3. `oh.operation_result_object.data_object` → pool create, pool id is the first `1.19.` entry in `new_objects`.
4. `oh.op_object.pool` → pool delete.

Pass 4 runs after pass 3, so array order does not matter.

`docTime` appends `Z` when the string does not already end in `Z` or carry a `+`/`-` offset.

Export for Node:

```js
if (typeof module !== "undefined" && module.exports) {
    module.exports = { buildIndexQuery, emptyState, applyDocs, docTime };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /tmp/opencode && node --test overlay-tests/asset-index-core.test.js`
Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
cd /workspace/BitShares-Price-Overlay
git add asset-index.js
git commit -m "Add index query builder and merge passes"
```

---

### Task 3: Build, refresh, gap fill, and storage

**Files:**
- Modify: `asset-index.js`
- Test: `/tmp/opencode/overlay-tests/asset-index-load.test.js`

**Interfaces:**
- Consumes: `buildIndexQuery`, `emptyState`, `applyDocs`, `docTime` from Task 2.
- Produces:
  - `create({ fetchES, getObjects, storage, now })` returns an index instance with `start()`, `ready()`, `status()`, `precisionsFor()`, and the maps `assets`, `pools`, `bySymbol`.
  - `start()` is idempotent and returns a promise. `ready()` calls `start()` and resolves `{ ok: true }` or `{ ok: false, error }`.
  - `status()` returns `{ state, cursor, savedAt, assets, pools, gapFill, error }` where `state` is `"idle" | "loading" | "ready" | "error"`, `assets` and `pools` are counts, `gapFill` is `"pending" | "done" | "failed"`.
  - `precisionsFor()` returns a plain object of id to precision, always including `"1.3.0": 5`.
  - `fetchES(body)` returns an ES body; `getObjects(ids)` returns `{ [id]: object }`; `storage` is a localStorage-shaped object; `now()` returns epoch ms.

- [ ] **Step 1: Write the failing test**

```js
// /tmp/opencode/overlay-tests/asset-index-load.test.js
const assert = require("node:assert");
const test = require("node:test");
const { create, buildIndexQuery } = require("/workspace/BitShares-Price-Overlay/asset-index.js");

function memStorage(seed) {
  const data = seed ? { ...seed } : {};
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; },
    _data: data,
  };
}
function assetDoc(id, symbol, precision, time = "2020-01-01T00:00:00") {
  return { _source: { block_data: { block_time: time },
    operation_history: { op_object: { symbol, precision }, operation_result_object: { data_string: id } } } };
}
function poolDoc(poolId, a, b) {
  return { _source: { block_data: { block_time: "2020-01-01T00:00:00" },
    operation_history: { op_object: { asset_a: a, asset_b: b },
      operation_result_object: { data_object: { new_objects: [poolId] } } } } };
}
const ES_RESPONSE = {
  hits: { total: { value: 4 }, hits: [
    assetDoc("1.3.1", "USD", 4), assetDoc("1.3.2", "CNY", 4),
    poolDoc("1.19.1", "1.3.1", "1.3.2"),
  ] },
};

test("a fresh build stores assets, pools, gap fill, and a cursor", async () => {
  const storage = memStorage();
  const calls = { es: [], rpc: [] };
  const index = create({
    fetchES: async (body) => { calls.es.push(body); return ES_RESPONSE; },
    getObjects: async (ids) => { calls.rpc.push(ids); return { "1.3.0": { id: "1.3.0", symbol: "BTS", precision: 5 } }; },
    storage,
    now: () => 1000,
  });
  const result = await index.ready();
  assert.deepStrictEqual(result, { ok: true });
  assert.strictEqual(index.assets.get("1.3.1").symbol, "USD");
  assert.strictEqual(index.pools.get("1.19.1").b, "1.3.2");
  assert.strictEqual(index.status().gapFill, "done");
  // gap fill asked for 0..2 minus the two created ids, plus BTS seeding
  assert.deepStrictEqual(calls.rpc[0].sort(), ["1.3.0", "1.3.1", "1.3.2"].filter((id) => id !== "1.3.1" && id !== "1.3.2"));
  assert.strictEqual(index.precisionsFor()["1.3.0"], 5);
  assert.ok(storage.getItem("bts-overlay-index-v1"));
});

test("a second load refreshes through the cursor without a full rebuild", async () => {
  const storage = memStorage();
  const bodies = [];
  const index1 = create({
    fetchES: async (body) => { bodies.push(body); return ES_RESPONSE; },
    getObjects: async () => ({}), storage, now: () => 1000,
  });
  await index1.ready();

  bodies.length = 0;
  const index2 = create({
    fetchES: async (body) => { bodies.push(body); return { hits: { total: { value: 0 }, hits: [] } }; },
    getObjects: async () => { throw new Error("gap fill should not run again"); },
    storage, now: () => 2000,
  });
  await index2.ready();
  assert.strictEqual(bodies.length, 1);
  assert.ok(JSON.stringify(bodies[0]).includes("range"));
  assert.strictEqual(index2.assets.get("1.3.1").symbol, "USD");
  assert.strictEqual(index2.status().gapFill, "done");
});

test("a truncated refresh keeps the cursor instead of skipping documents", async () => {
  const storage = memStorage();
  const index1 = create({
    fetchES: async () => ES_RESPONSE, getObjects: async () => ({}), storage, now: () => 1000,
  });
  await index1.ready();
  const before = index1.status().cursor;

  const index2 = create({
    fetchES: async () => ({ hits: { total: { value: 5000 },
      hits: [assetDoc("1.3.900", "NEW", 2, "2021-01-01T00:00:00")] } }),
    getObjects: async () => ({}), storage, now: () => 2000,
  });
  await index2.ready();
  assert.strictEqual(index2.status().cursor, before);
  assert.strictEqual(index2.assets.get("1.3.900").symbol, "NEW");
});

test("a corrupt cache is discarded and rebuilt", async () => {
  const storage = memStorage({ "bts-overlay-index-v1": "{not json" });
  const index = create({
    fetchES: async () => ES_RESPONSE, getObjects: async () => ({}), storage, now: () => 1000,
  });
  assert.deepStrictEqual(await index.ready(), { ok: true });
  assert.strictEqual(index.assets.get("1.3.1").symbol, "USD");
});

test("a storage failure leaves the index usable in memory", async () => {
  const storage = { getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("quota"); }, removeItem: () => {} };
  const index = create({
    fetchES: async () => ES_RESPONSE, getObjects: async () => ({}), storage, now: () => 1000,
  });
  assert.deepStrictEqual(await index.ready(), { ok: true });
  assert.strictEqual(index.assets.get("1.3.2").symbol, "CNY");
});

test("a failed build with no cache reports ok:false and empty maps", async () => {
  const index = create({
    fetchES: async () => { throw new Error("network down"); },
    getObjects: async () => ({}), storage: memStorage(), now: () => 1000,
  });
  const result = await index.ready();
  assert.strictEqual(result.ok, false);
  assert.match(result.error.message, /network down/);
  assert.strictEqual(index.status().state, "error");
});

test("a failed refresh keeps the cached maps and still resolves ok:true", async () => {
  const storage = memStorage();
  const first = create({ fetchES: async () => ES_RESPONSE, getObjects: async () => ({}), storage, now: () => 1000 });
  await first.ready();
  const second = create({
    fetchES: async () => { throw new Error("es down"); },
    getObjects: async () => ({}), storage, now: () => 2000,
  });
  assert.deepStrictEqual(await second.ready(), { ok: true });
  assert.strictEqual(second.assets.get("1.3.1").symbol, "USD");
  assert.strictEqual(second.status().state, "error");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /tmp/opencode && node --test overlay-tests/asset-index-load.test.js`
Expected: FAIL, `create is not a function`.

- [ ] **Step 3: Implement `create` and the load state machine**

Add inside the IIFE:

```js
const CACHE_KEY = "bts-overlay-index-v1";
const VERSION = 1;
const BUILD_SIZE = 10000;
const REFRESH_SIZE = 2000;
const REWIND_MS = 24 * 3600 * 1000;

function create(deps) { ... }
```

`create` builds a closure with `maps = emptyState()`, `state = "idle"`, `cursor = null`, `gapFill = "pending"`, `error = null`, `started = null`.

`start()` (idempotent) sets `state = "loading"`, then:

1. `readCache()`: `storage.getItem(CACHE_KEY)`, `JSON.parse`, and validate `v === VERSION`, `typeof cursor === "number"`, `assets`/`pools` are objects. Any throw or validation failure returns null.
2. No cache → `fetchES(buildIndexQuery({ afterMs: null, size: BUILD_SIZE }))`; `applyDocs`, set `cursor`; seed `1.3.0` as `{ symbol: "BTS", precision: 5 }` and its `bySymbol` entry before the gap fill; then `gapFill()`; save; `state = "ready"`.
3. Cache → restore maps from the payload, then `fetchES(buildIndexQuery({ afterMs: cursor - REWIND_MS, size: REFRESH_SIZE }))`. If `hits.hits.length` is non-zero, `applyDocs` and set `cursor` to the returned cursor, but only when `hits.total.value <= hits.hits.length`; log `console.warn` otherwise. If the cached `gapFill` is not `"done"`, run `gapFill()` again. Save. `state = "ready"`.
4. Any throw: `state = "error"`, `error = e`. If maps are empty, `ready()` resolves `{ ok: false, error: e }`; otherwise `{ ok: true }`.

`gapFill()` computes `maxNum` from the numeric suffix of every `1.3.` key in `assets`, collects `1.3.N` for `N` in `0..maxNum` missing from `assets`, and returns early when the list is empty. It calls `deps.getObjects(ids)` once (the RPC client chunks at 90), and for each non-null result sets `assets` and `bySymbol`. Success sets `gapFill = "done"`; a throw logs, sets `"failed"`, and does not reject.

`save()` serializes `{ v: VERSION, cursor, savedAt: now(), gapFill, assets: {id: [symbol, precision]}, pools: {id: [a, b]} }`. `readCache` and `save` both swallow storage exceptions.

`status()` returns counts, not maps: `{ state, cursor, savedAt, assets: maps.assets.size, pools: maps.pools.size, gapFill, error }`.

`precisionsFor()` returns a plain object containing `"1.3.0": 5` plus every asset id and its precision.

Exports add `create`:

```js
if (typeof module !== "undefined" && module.exports) {
    module.exports = { buildIndexQuery, emptyState, applyDocs, docTime, create };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /tmp/opencode && node --test overlay-tests/asset-index-load.test.js`
Expected: PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
cd /workspace/BitShares-Price-Overlay
git add asset-index.js
git commit -m "Build, refresh, and persist the asset index"
```

---

### Task 4: Rewrite `search.js` as synchronous lookups

**Files:**
- Modify: `search.js` (full rewrite)
- Test: `/tmp/opencode/overlay-tests/search.test.js`

**Interfaces:**
- Consumes: an `AssetIndex` instance exposing `assets: Map<id, {symbol, precision}>`, `pools: Map<id, {a, b}>`, `bySymbol: Map<lowercase symbol, id>`. In Node the module reads `global.AssetIndex`; in the browser `window.AssetIndex`.
- Produces: unchanged exported names, now synchronous:
  - `resolveSymbol(term)` → `{ id, symbol, precision } | null`
  - `resolveSymbolById(id)` → same shape or `null`
  - `searchForBook(term)` → `[{ label, kind, descriptor }]`
  - `searchForFeed(term)` → same
  - `searchForPool(term)` → same, capped at 50
  - `searchAll(term)` → `{ books, feeds, pools }`

- [ ] **Step 1: Write the failing test**

```js
// /tmp/opencode/overlay-tests/search.test.js
const assert = require("node:assert");
const test = require("node:test");
const { create } = require("/workspace/BitShares-Price-Overlay/asset-index.js");

function fakeIndex() {
  const index = create({
    fetchES: async () => ({ hits: { total: { value: 0 }, hits: [] } }),
    getObjects: async () => ({}),
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    now: () => 0,
  });
  index.assets.set("1.3.0", { symbol: "BTS", precision: 5 });
  index.assets.set("1.3.5650", { symbol: "HONEST.BTC", precision: 5 });
  index.assets.set("1.3.4157", { symbol: "XBTSX.BTC", precision: 5 });
  index.assets.set("1.3.113", { symbol: "CNY", precision: 4 });
  index.bySymbol.set("bts", "1.3.0");
  index.bySymbol.set("honest.btc", "1.3.5650");
  index.bySymbol.set("xbtsx.btc", "1.3.4157");
  index.bySymbol.set("cny", "1.3.113");
  index.pools.set("1.19.66", { a: "1.3.0", b: "1.3.5650" });
  index.pools.set("1.19.58", { a: "1.3.0", b: "1.3.4157" });
  index.pools.set("1.19.9", { a: "1.3.113", b: "1.3.0" });
  global.AssetIndex = index;
  delete require.cache[require.resolve("/workspace/BitShares-Price-Overlay/search.js")];
  return require("/workspace/BitShares-Price-Overlay/search.js");
}

test("books need two differing symbols", () => {
  const S = fakeIndex();
  const [book] = S.searchForBook("BTS:HONEST.BTC");
  assert.strictEqual(book.label, "BTS:HONEST.BTC");
  assert.strictEqual(book.descriptor.assetA, "1.3.0");
  assert.strictEqual(book.descriptor.assetB, "1.3.5650");
  assert.deepStrictEqual(S.searchForBook("BTS:bts"), []);
  assert.deepStrictEqual(S.searchForBook("BTS:"), []);
  assert.deepStrictEqual(S.searchForBook("NOPE:BTS"), []);
});

test("feeds match a symbol case-insensitively and accept an asset id", () => {
  const S = fakeIndex();
  const [feed] = S.searchForFeed("honest.btc");
  assert.strictEqual(feed.descriptor.key, "HONEST.BTC");
  assert.strictEqual(feed.descriptor.assetId, "1.3.5650");
  const [byId] = S.searchForFeed("1.3.5650");
  assert.strictEqual(byId.descriptor.key, "HONEST.BTC");
});

test("pools resolve by id, by pair in both orientations, and by symbol", () => {
  const S = fakeIndex();
  const [byId] = S.searchForPool("1.19.66");
  assert.strictEqual(byId.label, "BTS:HONEST.BTC (66)");
  assert.strictEqual(byId.descriptor.key, "BTS:HONEST.BTC");
  assert.strictEqual(byId.descriptor.poolId, "1.19.66");

  const pair = S.searchForPool("HONEST.BTC BTS");
  assert.deepStrictEqual(pair.map((r) => r.descriptor.poolId), ["1.19.66"]);

  const bySymbol = S.searchForPool("BTS");
  assert.deepStrictEqual(bySymbol.map((r) => r.label), [
    "BTS:HONEST.BTC (66)", "BTS:XBTSX.BTC (58)", "CNY:BTS (9)",
  ]);
  assert.deepStrictEqual(S.searchForPool("1.19.404"), []);
});

test("searchAll returns all three buckets and never throws on junk", () => {
  const S = fakeIndex();
  const all = S.searchAll("  :  ");
  assert.deepStrictEqual(all.books, []);
  assert.deepStrictEqual(all.feeds, []);
  assert.deepStrictEqual(all.pools, []);
  assert.deepStrictEqual(S.searchAll("").pools, []);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /tmp/opencode && node --test overlay-tests/search.test.js`
Expected: FAIL, results are empty because the old code awaits ES and returns promises.

- [ ] **Step 3: Rewrite `search.js`**

Keep `splitTerm` (split on `[: ]+`, strip trailing dots, drop empties) and `searchResult`. Delete `SYMBOL_CACHE`, every `fetchES` call, and `resolveSymbols`.

Add a lazy accessor:

```js
function index() {
    return typeof window !== "undefined" ? window.AssetIndex : global.AssetIndex;
}
```

`resolveSymbol(term)` tries `index().assets.get(term)` first (asset id), then `index().bySymbol.get(term.trim().toLowerCase())`, returning `{ id, symbol, precision }`.

`searchForBook`: two terms, both resolve, ids differ; descriptor `{ kind: "books", dataType: "fills", assetA, assetB, key: `${a.symbol}:${b.symbol}` }`.

`searchForFeed`: one term, resolves; descriptor `{ kind: "feeds", dataType: "feed", assetId, key: symbol }`.

`searchForPool`:
- one term matching `/^\d+\.\d+\.\d+$/`: return the pool when `index().pools.has(term)`.
- one term otherwise: resolve, then every pool whose `a` or `b` equals the id.
- two terms: resolve both, then every pool whose pair matches in either orientation.
- Build each result with `poolResult(poolId, pool)`: symbols from `index().assets`, label `${a}:${b} (${Number(poolId.split(".")[2])})`, key `${a}:${b}`, `poolId`, `assetA: pool.a`, `assetB: pool.b`.
- Sort by key ascending, then slice to 50.

`searchAll(term)` returns `{ books: searchForBook(term), feeds: searchForFeed(term), pools: searchForPool(term) }` wrapped in try/catch per bucket returning `[]` on error.

Node header:

```js
if (typeof window === "undefined") {
    global.AssetIndex = global.AssetIndex || require("./asset-index.js");
}
```

Exports unchanged.

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd /tmp/opencode && node --test overlay-tests/search.test.js`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
cd /workspace/BitShares-Price-Overlay
git add search.js
git commit -m "Search the local asset index instead of Elasticsearch"
```

---

### Task 5: Wire the index into the page

**Files:**
- Modify: `index.html:10-13` (script order), `index.html:199-219` (input handler)
- Modify: `asset-index.js` (browser defaults and auto-start)
- Test: `/tmp/opencode/visual-probe/index-page-probe.js`

**Interfaces:**
- Consumes: `AssetIndex.create`, `AssetIndex` instance API from Task 3, `Search.searchAll` from Task 4.
- Produces: `window.AssetIndex` with the same methods as an instance (`start`, `ready`, `status`, `precisionsFor`) plus live getters `assets`, `pools`, `bySymbol`. Auto-starts on `DOMContentLoaded` when `window` exists.

- [ ] **Step 1: Write the failing browser probe**

```js
// /tmp/opencode/visual-probe/index-page-probe.js
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto("file:///workspace/BitShares-Price-Overlay/index.html");
  await page.waitForFunction(() => window.AssetIndex && window.AssetIndex.status().state === "ready", null, { timeout: 120000 });

  const counts = await page.evaluate(() => {
    const s = window.AssetIndex.status();
    return { assets: s.assets, pools: s.pools, gapFill: s.gapFill, cursor: typeof s.cursor, stored: !!localStorage.getItem("bts-overlay-index-v1") };
  });

  await page.click("#searchInput");
  await page.type("#searchInput", "honest.btc", { delay: 40 });
  await page.waitForTimeout(800);
  const feedRows = await page.locator("#boxFeedsItems .search-result").count();
  const poolRows = await page.locator("#boxPoolsItems .search-result").count();
  const poolText = await page.locator("#boxPoolsItems .search-result").first().innerText().catch(() => "");

  await page.reload();
  await page.waitForFunction(() => window.AssetIndex && window.AssetIndex.status().state === "ready", null, { timeout: 120000 });
  const reload = await page.evaluate(() => window.AssetIndex.status());
  const requests = [];
  page.on("request", (r) => { if (!r.url().startsWith("file:")) requests.push(r.url()); });
  await page.click("#searchInput");
  await page.type("#searchInput", "1.19.66", { delay: 30 });
  await page.waitForTimeout(800);
  const idRows = await page.locator("#boxPoolsItems .search-result").count();

  console.log(JSON.stringify({ counts, feedRows, poolRows, poolText, reload: {
    assets: reload.assets, pools: reload.pools, gapFill: reload.gapFill }, idRows, requests, errors }, null, 2));
  await browser.close();
})();
```

- [ ] **Step 2: Run the probe to verify it fails**

Run: `cd /tmp/opencode/visual-probe && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node index-page-probe.js`
Expected: FAIL, `window.AssetIndex` is undefined.

- [ ] **Step 3: Add browser defaults and wire the page**

In `asset-index.js`, after `create`:

```js
let instance = null;
function defaultDeps() {
    return {
        fetchES: (body) => window.OverlayData.fetchES(body),
        getObjects: (ids) => {
            rpc = rpc || new window.GrapheneRPCPool({
                nodes: ["wss://api.bitshares.dev/wss", "wss://node.xbts.io/wss", "wss://btsws.roelandp.nl/wss"],
            });
            return rpc.getObjects(ids);
        },
        storage: window.localStorage,
        now: () => Date.now(),
    };
}
```

`rpc` is a module-level `let rpc = null;`. `get()` creates the singleton on first use.

The exported object exposes `create`, and delegates `start`, `ready`, `status`, `precisionsFor` to `get()`, plus getters for `assets`, `pools`, `bySymbol` that return `get().assets` and friends.

Bottom of the file:

```js
if (typeof window !== "undefined") {
    window.AssetIndex = AssetIndex;
    document.addEventListener("DOMContentLoaded", () => AssetIndex.start());
}
```

In `index.html`, change the script block to:

```html
<script src="data.js" defer></script>
<script src="graphene-rpc.js" defer></script>
<script src="asset-index.js" defer></script>
<script src="search.js" defer></script>
<script src="plot_spike.js" defer></script>
```

In the input handler, replace the `try` body:

```js
const ready = await window.AssetIndex.ready();
if (!ready.ok) throw new Error(ready.error ? ready.error.message : "index unavailable");
const all = window.Search.searchAll(term);
renderResults(all);
```

Keep `setLoading(true)` before the `await` and the existing `finally` that hides it. Keep the error banner text.

- [ ] **Step 4: Run the probe to verify it passes**

Run: `cd /tmp/opencode/visual-probe && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node index-page-probe.js`
Expected: `counts.assets` 6542, `counts.pools` 515, `gapFill` `"done"`, `counts.stored` true, `feedRows` 1, `poolRows` 1, `poolText` contains `BTS:HONEST.BTC (66)`, `reload.gapFill` `"done"`, `idRows` 1, `requests` empty, `errors` empty.

- [ ] **Step 5: Commit**

```bash
cd /workspace/BitShares-Price-Overlay
git add asset-index.js search.js index.html
git commit -m "Load and search the local index from the page"
```

---

### Task 6: Plot precision from the index

**Files:**
- Modify: `plot_spike.js:836-844`
- Test: `/tmp/opencode/visual-probe/precision-source-probe.js`

**Interfaces:**
- Consumes: `window.AssetIndex.status()` and `window.AssetIndex.precisionsFor()`.
- Produces: `state.precisions` filled from the index when its state is `"ready"`, otherwise from `OverlayData.fetchPrecisions(sourceSymbols(), options)`.

- [ ] **Step 1: Write the failing probe**

```js
// /tmp/opencode/visual-probe/precision-source-probe.js
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const esCalls = [];
  page.on("request", (r) => { if (r.url().includes("_async_search") || r.url().includes("/_search")) esCalls.push(r.url()); });
  await page.goto("file:///workspace/BitShares-Price-Overlay/index.html");
  await page.waitForFunction(() => window.AssetIndex && window.AssetIndex.status().state === "ready", null, { timeout: 120000 });
  esCalls.length = 0;
  await page.click("#plotBtn");
  await page.waitForFunction(() => document.getElementById("plotArea").data
    && document.getElementById("plotArea").data.length > 0, null, { timeout: 120000 });
  const precision = await page.evaluate(() => window.AssetIndex.precisionsFor()["1.3.5866"]);
  const precisionQueries = esCalls.filter((u) => u.includes("/_search") && !u.includes("_async_search"));
  console.log(JSON.stringify({ precision, precisionQueries, errors: [] }, null, 2));
  await browser.close();
})();
```

- [ ] **Step 2: Run the probe to verify it fails**

Run: `cd /tmp/opencode/visual-probe && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node precision-source-probe.js`
Expected: FAIL, `precisionQueries` has one entry, because the plot still calls `fetchPrecisions`.

- [ ] **Step 3: Use the index with a fallback**

Replace the `try` block at `plot_spike.js:836-844`:

```js
try {
    const indexReady = window.AssetIndex && window.AssetIndex.status().state === "ready";
    state.precisions = indexReady
        ? window.AssetIndex.precisionsFor()
        : await OverlayData.fetchPrecisions(sourceSymbols(), {
            bypassCache,
            signal: controller.signal,
        });
    if (token !== loadToken) {
        clearTimeout(timeout);
        return;
    }
} catch (error) { /* unchanged */ }
```

Do not filter the map: `buildTraces` reads `state.precisions[source.data.quoteId]` and feed quote assets are not in `sourceSymbols()`.

- [ ] **Step 4: Run the probe to verify it passes**

Run: `cd /tmp/opencode/visual-probe && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node precision-source-probe.js`
Expected: `precision` 4, `precisionQueries` empty.

- [ ] **Step 5: Commit**

```bash
cd /workspace/BitShares-Price-Overlay
git add plot_spike.js
git commit -m "Take asset precision from the local index"
```

---

### Task 7: Parity check, regression, and docs

**Files:**
- Test: `/tmp/opencode/overlay-tests/parity.test.js`
- Modify: `AGENTS.md` (search, data layer, next work sections)

**Interfaces:**
- Consumes: `AssetIndex.create` with real `OverlayData.fetchES` and a real `GrapheneRPCPool`.
- Produces: nothing in the app; proves the index matches a full RPC walk.

- [ ] **Step 1: Write the parity test**

```js
// /tmp/opencode/overlay-tests/parity.test.js
global.WebSocket = require("/tmp/opencode/node_modules/ws");
const assert = require("node:assert");
const test = require("node:test");
const D = require("/workspace/BitShares-Price-Overlay/data.js");
const { GrapheneRPCPool } = require("/workspace/BitShares-Price-Overlay/graphene-rpc.js");
const { create } = require("/workspace/BitShares-Price-Overlay/asset-index.js");

test("the index matches a full RPC walk", { timeout: 300000 }, async () => {
  const rpc = new GrapheneRPCPool({ nodes: ["wss://api.bitshares.dev/wss"] });
  let index;
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  index = create({ fetchES: (b) => D.fetchES(b), getObjects: (ids) => rpc.getObjects(ids), storage, now: () => Date.now() });
  const result = await index.ready();
  assert.strictEqual(result.ok, true);

  const maxAsset = +[...index.assets.keys()].map((id) => +id.split(".")[2]).sort((a, b) => b - a)[0];
  const rpcAssets = await rpc.getObjects(Array.from({ length: maxAsset + 1 }, (_, i) => `1.3.${i}`));
  const rpcAssetIds = Object.keys(rpcAssets).sort();
  assert.deepStrictEqual([...index.assets.keys()].sort(), rpcAssetIds);

  const maxPool = +[...index.pools.keys()].map((id) => +id.split(".")[2]).sort((a, b) => b - a)[0];
  const rpcPools = await rpc.getObjects(Array.from({ length: maxPool + 1 }, (_, i) => `1.19.${i}`));
  assert.deepStrictEqual([...index.pools.keys()].sort(), Object.keys(rpcPools).sort());
});
```

- [ ] **Step 2: Run the parity test**

Run: `cd /tmp/opencode && node --test overlay-tests/parity.test.js`
Expected: PASS. Asset count 6542, pool count 515. If the chain has grown, the counts move but the sets still match.

- [ ] **Step 3: Run the full regression**

Run each, expecting the listed result:

```bash
cd /tmp/opencode && node --test overlay-tests/
cd /tmp/opencode/visual-probe && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node detail-mode-probe.js
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node detail-hover-probe.js
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node producer-names-probe.js
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node feeder-count-probe.js
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node real-data-probe.js
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node actual-prices-probe.js
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node range-dirty-probe.js
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node index-page-probe.js
```

Expected: all Node tests PASS; browser probes report empty `errors`, detail mode still shows 5 traces, actual prices still use a log axis with no book holes, and the range preset still sets the dirty flag.

- [ ] **Step 4: Measure the loads**

Run in the browser console on a hard reload (fresh profile) and on a normal reload:

```js
performance.mark("a");
await window.AssetIndex.ready();
performance.measure("index-ready", "a");
```

Expected: about 1.2 s on a fresh profile, about 0.3 s warm.

- [ ] **Step 5: Update `AGENTS.md`**

In the data layer section, replace the search paragraphs with: the index is built from one ES query over ops 10/11/59/60, gap-filled through RPC for `1.3.100`-`1.3.550`, persisted under `bts-overlay-index-v1`, and refreshed by block-time cursor with a 24 hour rewind. Note that search is synchronous and case-insensitive, that precision comes from the index, and that `fetchPrecisions` remains the fallback.

Add to Next work: `search_after` paging for the 10,000 result window, and pool-share-asset exclusion if share assets ever appear in the pool map.

- [ ] **Step 6: Commit**

```bash
cd /workspace/BitShares-Price-Overlay
git add AGENTS.md
git commit -m "Document the client-side search index"
```
