# Client-side search index

Date: 2026-11-16
Status: awaiting approval
Supersedes: the per-keystroke Elasticsearch search in `search.js`

## Intent

Search in the overlay should run against chain data held in the browser, not against
Elasticsearch on every keystroke. The app gathers the asset and liquidity-pool objects once,
stores them in localStorage, and refreshes them with an incremental cursor on each load.
Typing then costs nothing.

## What the chain actually gives us

Measured against `https://es.bitshares.dev` and `wss://api.bitshares.dev/wss` on 2026-11-16.

| operation | meaning | docs | fields needed |
|---|---|---|---|
| 10 | `asset_create` | 6,090 | `op_object.symbol`, `op_object.precision`, `operation_result_object.data_string` (new asset id) |
| 11 | `asset_update` | 14,881 | `op_object.asset_to_update`, `op_object.extensions.new_precision` |
| 59 | `liquidity_pool_create` | 541 | `op_object.asset_a`, `op_object.asset_b`, `operation_result_object.data_object.new_objects[0]` (pool id) |
| 60 | `liquidity_pool_delete` | 26 | `op_object.pool` |

Three facts drive the design:

1. **One ES query covers almost everything.** Ops 10, 59 and 60 in a single `_search` return
   6,657 docs in 0.77 s (1.68 MB uncompressed). That yields 6,090 assets and 541 pool
   creates; subtracting the 26 deletes leaves 515 live pools, which matches a full RPC walk
   exactly.
2. **The ES index starts at asset 1.3.551.** No `asset_create` exists in ES below that id.
   `1.3.0` (BTS) exists and has no create op by nature; `1.3.1` through `1.3.99` were never
   created; `1.3.100` through `1.3.550` exist on chain but have no ES document. Filling the
   551 ids in that range costs 0.45 s in 7 `get_objects` calls and brings the index to all
   6,542 live assets. Total first build: 1.22 s, 322 KB stored, identical to the 6.28 s RPC
   walk. The fill matters for pools too: 78 of the 515 live pools hold at least one gap asset
   (`1.3.113` CNY and others), so without it those pools cannot render `base:quote` or match
   a symbol query.
3. **Symbols never change; precision can.** No operation in the entire history carries a
   symbol outside op 10: `op_object.symbol` exists only on creates, and op 11's
   `new_options` has no symbol field. `asset_options` in `bitshares-core` confirms it. What
   does change is precision, through BSIP48's `extensions.new_precision`. There is exactly one
   such update in history (`1.3.5866` to precision 4). The index must apply op 11 updates, or
   that asset scales wrong. The chain refuses a precision change while an asset has supply,
   so a later precision cannot misprice older trades.

## Goals

- Search runs entirely against an in-memory map, with no network on keystroke.
- The index is persisted in localStorage and survives reloads.
- Each load applies only what changed since the stored cursor.
- Pool search understands ids, pairs, and single symbols, as today.
- Precision used for price scaling comes from the same index, so it cannot disagree.

## Non-goals

- No history, candle, or OHLC changes. Data queries keep their current path.
- No IndexedDB, service worker, or build step.
- No feed-producer accounts in the index. Only assets and pools.
- No attempt to catch chain-head objects that ES has not indexed yet. They arrive on the
  next load (see Refresh).

## Approaches considered

1. **Incremental cursor** (chosen). Store the newest block time seen. On load, query ops
   10/11/59/60 after that time, merge, save. Measured 0.3 s per load and 3 docs in the last
   30 days. Catches new assets, new pools, deleted pools, and precision updates.
2. **Full rebuild every load.** 1.2 s every time, no cursor state, no merge rules. Rejected:
   four times the cost for the same result.
3. **Rebuild when older than 24 h.** Free on most loads, but stale for up to a day and blind
   to pool deletes until it runs. Rejected.

## Design

### Module and load order

New file `asset-index.js`, loaded after `data.js` and before `search.js`:

```html
<script src="data.js"></script>
<script src="graphene-rpc.js"></script>
<script src="asset-index.js"></script>
<script src="search.js"></script>
```

`asset-index.js` exposes `AssetIndex` with:

- `ready()`: promise resolving when the first build or refresh finishes, gap fill included.
  Never rejects; a build that produced no index at all resolves to `{ ok: false, error }`.
- `assets`: `Map<id, { symbol, precision }>`
- `pools`: `Map<id, { a, b }>`
- `bySymbol`: `Map<lowercase symbol, id>`
- `status()`: `{ state: "idle" | "loading" | "ready" | "error", storedAt, cursor, counts,
  gapFill: "pending" | "done" | "failed", error }`

The build starts at script load (`AssetIndex.start()` called on `DOMContentLoaded`), in
parallel with the plot's first fetch.

The gap fill is part of the build: `ready()` does not resolve until it finishes, so the
first search always runs against the full 6,542 assets and every pool label resolves. The
stored payload records whether the fill completed; a failed fill keeps the partial index and
is retried on the next load. On a network that blocks `wss`, the search spinner stays up
until the RPC leg gives up.

`search.js` keeps its exported names but every function becomes synchronous:

- `resolveSymbol(symbol)` returns `{ id, precision, symbol }` or `null`.
- `resolveSymbolById(id)` returns the same shape.
- `searchAll(term)` returns `{ books, feeds, pools }` directly, no promise.

`index.html`'s input handler awaits `AssetIndex.ready()` before calling `searchAll`. While
the index is loading it shows the existing spinner; the debounce stays at 500 ms.

### Storage schema

Key `bts-overlay-index-v1`:

```json
{
  "v": 1,
  "cursor": 1763286072000,
  "savedAt": 1763286072000,
  "gapFill": "done",
  "assets": { "1.3.5650": ["HONEST.BTC", 5] },
  "pools": { "1.19.66": ["1.3.0", "1.3.5650"] }
}
```

`cursor` is epoch milliseconds, not the ES string: ES returns `block_time` with no offset
(`2026-11-06T12:53:12`), and `new Date(that)` parses as browser-local, shifting the rewind
by up to 14 hours. Values are tuples, not objects, to keep the payload near 250 KB. A
version bump, a JSON parse error, or a payload of the wrong shape all discard the cache and
rebuild. If `localStorage` throws (private mode, quota), the index stays in memory and the
app behaves normally for that session.

### First build

1. One `_search` for ops 10, 11, 59, 60, `size: 10000`, `_source` limited to the fields in
   the table above.
2. Seed `1.3.0` as `["BTS", 5]`.
3. Apply the docs in four passes: creates, precision updates, pool creates, pool deletes.
   Passes, not document order, because hits come back in shard order and a delete can
   precede its create.
4. Gap fill: every id in `0..maxAssetId` missing from the map is fetched with
   `GrapheneRPCPool.getObjects`, which chunks at 90 ids. Today that is 551 ids in 7 calls.
   Null results are skipped. Merge and mark `gapFill: done`.
5. Save, then resolve `ready()`.

Seeding BTS before the fill means a failed or timed out fill cannot drop BTS from symbol
lookup.

`size: 10000` is the `max_result_window` default. At 6,657 docs today the query fits with
room; the module must warn and still apply what it got if `hits.total` approaches the
window. `search_after` paging is the follow-up, not part of this change.

### Refresh

1. Read the cache. If missing, corrupt, or a different `v`, run the first build.
2. Otherwise query ops 10/11/59/60 with `block_data.block_time >= cursor - 24h`, `size: 2000`,
   sorted ascending by `block_time`.
3. If nothing comes back, update `storedAt` and stop.
4. Apply the four passes. Set `cursor` to the newest `block_time` actually consumed. If
   `hits.total` exceeds what came back, leave the cursor alone so the next load re-reads the
   window instead of skipping dropped docs. Save.

A refresh failure while a cache exists keeps the cache and the maps intact. Search keeps
working; only the error state changes. "Search unavailable" is shown only when no index was
ever built.

The 24 hour rewind covers ES indexing lag and any doc that arrives late. Re-applying a doc
is idempotent: setting the same asset, the same pool, or deleting an absent pool all
converge.

### Merge rules

- Op 10 sets `assets[id] = [symbol, precision]` and `bySymbol[symbol.toLowerCase()] = id`.
  No two symbols collide case-insensitively today, and the chain enforces uniqueness, so the
  map has one id per symbol.
- Op 11 with `extensions.new_precision` replaces `assets[asset_to_update].precision`. Op 11
  without it is ignored.
- Op 59 sets `pools[poolId] = [asset_a, asset_b]`.
- Op 60 deletes `pools[op_object.pool]`.
- Pool tuples keep chain order (asset A, asset B). Search results still render
  `base:quote (numericId)`.

### Search behavior

Symbols match case-insensitively. This is a change: the current search sends the typed term
to a keyword term query, so `honest.btc` finds nothing.

- Books: exactly two terms split on `:` or whitespace, both symbols present, ids different.
  One result, key `A:B`, with both asset ids. The id check rejects `BTS:bts`, which now
  resolves to a self-pair.
- Feeds: one term that matches a symbol exactly. One result.
- Pools:
  - `1.19.N`: the pool if it is live.
  - Two terms: every live pool whose pair matches in either orientation, sorted on the
    rendered `A:B` key.
  - One symbol: every live pool holding that asset, sorted on the rendered `A:B` key,
    capped at 50.

Labels may carry ` (N)` for pools. `descriptor.key` always stays the bare `base:quote`,
because `addSource` appends ` (id)` itself on a collision. A term that is an asset id
resolves to the canonical symbol for both label and key, so the same asset added by symbol
and by id dedupes.

`resolveSymbol(term)` also returns a match when the term is an asset id (`1.3.N`), which the
old version did not.

### Precision

`plot_spike.js` currently calls `OverlayData.fetchPrecisions(sourceSymbols())` at the start of
every load. Replace that with `AssetIndex.precisionsFor()`, which returns the whole
id-keyed precision map including `"1.3.0": 5`. It must not filter to the requested symbols:
the plot reads `state.precisions[source.data.quoteId]` and a feed's quote asset is not in
`sourceSymbols()`, so filtering would silently produce a factor of 1. If the index is not
ready or failed, fall back to `fetchPrecisions` so plotting never depends on the index. The
first plot after a cold build uses the fallback, so the `1.3.5866` fix lands on the next
load, not on that first paint.

### Failure handling

- Index build fails: search boxes show "Search unavailable" plus the existing error banner.
  Plotting continues through `fetchPrecisions`. The ES request goes through `data.js`'s
  `fetchES` and must reject on `_shards.failed`, matching the rule the async runner already
  follows; a partial shard response would silently drop a day of ops and advance the cursor
  past them.
- Gap fill fails: keep the partial index, mark `gapFill: failed`, retry on the next load.
  `ready()` still resolves, so search works against what was gathered.
- `localStorage` unavailable: memory only.

## Calls I made

- Case-insensitive matching (old behavior was case-sensitive).
- `ready()` waits for the gap fill, so the first search always sees all 6,542 assets. Your
  call; there is no timeout on the RPC leg, so a blocked `wss` keeps the spinner up and
  search unavailable rather than returning a partial index.
- Asset-id terms resolve in `resolveSymbol`; useful and free.
- 24 hour cursor rewind rather than exact `cursor`.
- Values stored as tuples, arrays rather than objects for assets and pools.
- Spinner stays; the 500 ms debounce stays, since the work is now local.
- `asset-index.js` builds its own `GrapheneRPCPool` from `window.GrapheneRPCPool` with an
  explicit short node list. This costs a second WebSocket beside the one in `plot_spike.js`,
  which keeps its pool module-private.

## Builder's latitude

- Where the refresh promise is started, as long as it starts before the first keystroke
  matters.
- Whether `searchAll` becomes sync or keeps an async signature that resolves immediately.
  `index.html` should not need a rewrite either way.
- Console warning format for the result-window guard.

## Verification

Node verification runs as probes in `/tmp/opencode`, matching this project's existing
practice (no test directory, no `package.json`). Node 20 here has no global `WebSocket`;
the probe shims it with the `ws` package already present in `/tmp/opencode/node_modules`.

- Node: a comparison probe that builds the index from ES plus the gap fill and asserts
  6,542 assets and 515 pools with the same id sets as a full RPC walk.
- Node: merge-order test where a delete doc precedes its create in the input array.
- Node: precision test that `1.3.5866` ends at precision 4.
- Browser probe: fresh profile builds and stores the index; reload refreshes through the
  cursor without a rebuild; `HONEST.BTC`, `1.19.66`, `BTS:XBTSX.BTC` all return the expected
  results; clearing localStorage rebuilds.
- Measure: first build time in the browser, warm load time, and that search keystrokes issue
  no network requests.
