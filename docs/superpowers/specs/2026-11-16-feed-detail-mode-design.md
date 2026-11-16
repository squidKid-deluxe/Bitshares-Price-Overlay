# Feed detail mode + producer names — design doc

**Status:** Draft — awaiting approval

## Intent and why

Users want to inspect individual price feeders (producers) rather than only the median line. The current UI shows each feed as a single median line with raw account IDs in the producer list and no feeder count next to the expand arrow. This change:

1. Shows the feeder count (e.g. `3`, `2/3`, red `0/3`) next to the expand arrow on feed rows.
2. Resolves producer account IDs to names via RPC (`graphene-rpc.js`, vendored from feed-graph-js).
3. Adds a per-feed "detail mode" toggle that shows each producer's line in its own color, plus a median line calculated with feed-graph-js's `computeMedianSeries` (upper median, lifetime filter).
4. Detail mode is per feed (toggle on the feed row), not a global plot mode.

## Goals

1. Feeder count rendered next to the expand button on feed rows (`3`, `2/3`, red `0/3`).
2. Producer names resolved from account IDs via RPC getObjects; names shown in producer rows and trace labels.
3. Per-feed detail mode toggle; when on, the feed renders one trace per producer (different colors) plus a median trace; when off, back to the single median line.
4. Median computed via `computeMedianSeries` ported from feed-graph-js (upper median across producers whose last publish is within `feed_lifetime_sec`).
5. RPC uses `graphene-rpc.js` with multiple node fallbacks (vendored, unchanged).
6. No changes to books/pools behavior.

## Non-goals

- Global detail mode (all feeds at once). Detail mode is per feed.
- RPC account resolution for books/pools (only feed producers).
- Feed `feed_lifetime_sec` liveness gating beyond what `computeMedianSection` already does.
- Producer account name resolution cached permanently (RPC call happens at load).

## Constraints

- ES endpoint: plain `fetch` to `https://es.bitshares.dev/bitshares-*/_search` via `data.js` `fetchES`.
- RPC endpoint: `graphene-rpc.js` WebSocket with node fallbacks (`wss://api.bitshares.dev/wss`, etc.).
- No build step, bundler, or dev server; vanilla browser JS.
- Detail mode applies per feed row; other traces unaffected.
- Median line continues to render in normal mode; in detail mode it renders alongside producer lines.

## Files to touch

- **Create:** `graphene-rpc.js` — copy from `feed-graph-js` (vendored, unchanged).
- **Modify:** `data.js` — add `computeMedianSeries` port; `parseFeed` keeps producers with account IDs; add `medianSeriesLifetime` (or param) for detail mode.
- **Modify:** `plot_spike.js` — vendor RPC client usage; resolve producer names at load; `addSource`/`buildProducerList` show names; feed row shows feeder count next to expand arrow; detail mode toggle on feed row; `buildTraces` produces per-producer traces + median when detail is on; hover/restyle updated for multiple traces per feed.
- **Modify:** `main.css` — feeder count style next to expand arrow; detail mode toggle button style; producer row name styling.
- **Create:** `docs/superpowers/specs/2026-11-16-feed-detail-mode-design.md` (this doc).
- **Update:** `AGENTS.md` — document detail mode, producer names, feeder count placement.
- **Test:** `/tmp/opencode/search-probe.js` (unchanged, still passes) + Playwright browser probe (add feed, detail mode shows producer lines + median).

## Approaches considered and dropped

- **RPC via minimal WebSocket wrapper:** Dropped. You specified vendoring `graphene-rpc.js`; it handles reconnect/failover across multiple nodes, which matters for account name resolution.
- **Global detail mode:** Dropped. You specified per-feed detail mode.
- **Median via simple client-side average:** Dropped. You specified `computeMedianSeries` (upper median) from feed-graph-js.
- **Single multi-segment trace for producers:** Dropped. Per-producer traces give independent colors and hover labels.

---

Approver: reply with approval, corrections, or a "theirs" pile of questions. Nothing gets built until this doc is approved.
