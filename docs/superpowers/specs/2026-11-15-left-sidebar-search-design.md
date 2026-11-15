# Left sidebar search and add-source wiring

**Status:** Draft — awaiting approval

## Intent and why

The left sidebar (range presets, Custom From/To, Plot button, and the Books/Feeds/Pools search sections) is inert. Users can only plot the four hard-coded sources. Wiring it lets users search for any asset or pool, add it as a source row, and refetch for the chosen range. This turns the overlay from a fixed demo into a general tool.

## Goals

1. Search Books/Feeds/Pools from the left sidebar with debounced keystroke filtering over a client-side asset/pool index.
2. Clicking a search result adds a source row to the right sidebar (no refetch); the Plot button glows until clicked.
3. Range presets (24H/7D/30D/90D/1Y) and Custom From/To set the time range; Plot refetches all sources for that range.
4. Pool rows always display `base:quote`; duplicates get ` (id)`; books/feeds show their symbol or pair key.
5. No per-keystroke ES traffic: build the index once at page load via ES index discovery + RPC `getObjects`, cache in localStorage, then filter client-side (adapted from `BitShares-Historical-Charts/search-engine.js`).

## Non-goals

- Resolving producer account IDs to names (already documented as deferred).
- Wiring search results to auto-plot; Plot remains an explicit action.
- Left sidebar remove/invert/mute controls (those stay on the right sidebar per AGENTS.md).

## Anti-goals

- Do not add per-keystroke Elasticsearch queries.
- Do not add RPC calls to the hot path after the initial index load.
- Do not change the right sidebar's row layout or the pool `base:quote` display rule (already documented in AGENTS.md).

## Constraints

- ES endpoint: `https://es.bitshares.dev/bitshares-*/_search` (regular `_search`, not `_async_search`), via `data.js` `fetchES(body)` export. No RPC, no `graphene-rpc.js`.
- Symbol→asset-ID resolution via op type 10 asset_create queries, cached in a module-level `Map`. Core asset BTS (1.3.0, precision 5) hard-coded.
- Pool discovery via op type 63 swap history: query `amount_to_sell.asset_id` / `min_to_receive.asset_id`, resolve to symbols for `base:quote` display key.
- The existing `data.js` `fetchSource` and `plot_spike.js` `readSources`/`load` already support asset-ID-based descriptors; new rows must use the same `data-*` attributes.
- No build step, bundler, or dev server; vanilla browser JS.

## Approach chosen: per-search ES queries

Per-search Elasticsearch queries (debounced at 500ms keystroke) with a symbol→asset-ID cache, no RPC, no one-time index load:

1. **Per-search ES queries** (debounced 500ms):
   - Books: query op type 10 for both symbols, resolve to asset IDs, return `A:B` result.
   - Feeds: query op type 10 for single symbol, resolve to asset ID, return symbol result.
   - Pools: query op type 63 for pool ID or asset pair, resolve to symbols, return pool ID result with `base:quote` key.
   - Results render as clickable rows in the existing popovers.

2. **Add source:**
   - `search.js` resolves symbols to asset IDs and calls `addSource(descriptor)` with a resolved descriptor `{ kind, key, dataType, assetA, assetB, poolId, assetId }`.
   - `addSource(descriptor)` (in `plot_spike.js`) inserts the row into `#sourcesBar` with the right `data-*` attributes, binds invert/mute/remove/hover handlers, pushes to `state.sources`, and sets the "dirty" flag. Duplicate keys get ` (id)` suffix.
   - The Plot button glows while dirty; clicking it clears the flag and calls `load()` for the selected range.

3. **Range controls:**
   - Presets set `RANGE_MS` (24H/7D/30D/90D/1Y); Custom reads From/To inputs.
   - Plot builds `range = { startMs, endMs }` and calls `load(bypassCache)` after `clearCache()`.

## Files to touch

- **Create:** `search.js` — index load + client-side search helpers (`searchForAsset`, `searchForPool`, symbol/pool resolution).
- **Modify:** `index.html` — wire search input events, preset/custom buttons, Plot button glow state; give search fields and popovers stable IDs/classes.
- **Modify:** `plot_spike.js` — add `addSource(descriptor)` to push to `state.sources` and bind row handlers; add `setRange(range)` and a dirty flag; glow the Plot button when dirty; `load()` already refetches all sources.
- **Modify:** `main.css` — Plot button glow animation (subtle, e.g. pulse or border glow) when dirty.
- **Create:** `docs/superpowers/specs/2026-11-15-left-sidebar-search-design.md` (this doc).
- **Update:** `AGENTS.md` — document search wiring, Plot glow, and dirty flag.
- **Test:** `/tmp/opencode/search-probe.js` (node, pure functions) + Playwright browser probe (add a source, glow appears, Plot refetches).

## Settled (confirmed)

- **Debounce:** 500ms.
- **Books:** match `A:B` only (consistent with pools).
- **Per-search ES queries:** no RPC, no `graphene-rpc.js`, no index load, no localStorage index cache. Symbol→asset-ID cache is module-level `Map` only (in-memory).
- **`addSource` contract:** owns DOM row insertion + `state.sources` push + handler binding + dirty flag.
- **Descriptor shape:** resolved `{ kind, key, dataType, assetA, assetB, poolId, assetId }`; resolution in `search.js`.
- **Duplicate rule:** any existing source with the same resolved `key` gets ` (id)`; id is pool ID for pools, asset ID for books/feeds.
- **ES search endpoint:** `data.js` gets a `fetchES(body)` export (plain `_search`, no async/polling); `search.js` uses it.
- **Search errors:** shown via `#errorBanner` with 5s auto-dismiss.

## Still builder-left

- Glow animation style (subtle gold border pulse on the Plot button, matching `--gold`).
- Whether search errors should also clear on next successful search.

## Approaches considered and dropped

- **Approach 2 — RPC one-time index load:** Dropped. RPC `getObjects` walk of ~7000 objects timed out at 5+ minutes, unacceptable for page load. Per-search ES (~300ms per query) masked by 500ms debounce is the viable alternative.
- **Approach 3 — Static hardcoded list:** Dropped. Incomplete and static; users can't find assets/pools not in the list.

---

Approver: reply with approval, corrections, or a "theirs" pile of questions. Nothing gets built until this doc is approved.
