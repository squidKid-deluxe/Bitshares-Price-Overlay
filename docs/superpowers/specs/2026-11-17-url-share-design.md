# Link a saved chart configuration via URL hash — design doc

**Status:** Approved — implemented

## Intent and why

Users want to share or bookmark a specific chart state: which sources are plotted, which are inverted/muted, detail mode per feed, the time range, and the plot style. Today nothing persists — refreshing the page loses everything. Since this is a client-side app with no server, the URL hash (`#`) is the natural persistence mechanism: changing it never reloads the page, works with `file://`, and JS can read/write it freely.

## Goals

1. Shareable bookmarkable state: copying the URL shares the exact chart configuration.
2. Back/forward navigation works: changing the hash updates the chart; clicking back/forward replays previous configurations.
3. Custom ranges need an explicit Apply (they stay dirty until Plot is clicked); preset ranges autoupdate as today.
4. Nothing gets lost: the hash always reflects the current on-screen state, including sources added after page load.
5. No JSON in the hash — compact key=value pairs that a human could read or tweak.

## Non-goals

- Persistence across devices (no server, no localStorage sync of shares).
- Short URLs or URL shortening.
- Encoding search input / result selections (only what is plotted).
- Editing the hash manually and having every typo tolerated gracefully — malformed hashes are ignored, leaving current state untouched.

## Hash format

Compact key=value pairs, ampersand-separated, placed after `#`:

```
#s=1.19.96:i0m0d0,1.3.5650:i1d1&r=7d&st=candles&q=btc
```

- `s=` — sources, comma-separated. Each entry is `<assetIdOrPoolId>:i<inverted>m<muted>d<detail>` where flags are `0`/`1` and omitted flags default to `0`. The key (e.g. `BTS:BTC`) is *not* encoded — it is re-resolved from the id on restore, so the hash stays short and keys never drift out of sync with the index.
- `r=` — range. Either a preset code (`24h`, `7d`, `30d`, `90d`, `1y`) or `custom:<startMs>,<endMs>` for explicit milliseconds.
- `st=` — plot style: `candles` or `lines`.
- `q=` — current search query text. Restoring sets the search input and reruns the search.

Parameters that match the current defaults may be omitted; absence means default. Only sources that are actually plotted appear in `s=`.

Example: `#s=1.3.5650:i1&r=90d&q=honest` means "HONEST.BTC feed inverted, 90 day range, default style, no other sources, search box shows `honest`."

## State captured

- Each source row: kind (book/feed/pool), resolving id (asset id or pool id), inverted, muted, detail mode (feeds only), median muted (feeds only).
- Range: active preset code, or custom start/end ms.
- Style: candles or lines.
- Search: current query text in `q=`.

Not captured: search input, search result selections, hover state, progress line, error banner.

## Files to touch

- **Create:** `docs/superpowers/specs/2026-11-17-url-share-design.md` (this doc).
- **Modify:** `plot_spike.js` — add `serializeHash()` and `restoreFromHash()`, wire hash writing into every state mutation (add/remove source, invert, mute, detail toggle, median toggle, range change, style change), add `hashchange` listener, apply restored state after the asset index is ready.
- **Modify:** `index.html` — expose `setRange`/`scheduleReload`/`loadSources` as needed (already exposed); ensure `addSource` writes the hash.
- **Modify:** `AGENTS.md` — document URL hash sharing and the hash format.
- **Test:** Playwright browser probe (add sources, invert/mute/detail, change range/style, verify hash updates; set hash on a fresh page, verify config restores).

## Approaches considered and dropped

- **JSON in the hash (`#{"sources":[...]}`):** Dropped. You specifically rejected it as clunky and ugly; the compact `key=value` form is shorter and human-readable.
- **`window.location.search` query string:** Dropped. Query strings can trigger page reloads on some servers and are less conventional for client-side state than the hash.
- **localStorage + `beforeunload`:** Dropped. Only survives on the same device/browser; doesn't support sharing a link with someone else.
- **Serialize source keys instead of ids:** Dropped. Keys are display strings that can collide (hence the `(58)` disambiguation) and depend on index state; ids are stable and unambiguous.
- **Restore synchronously on hash read:** Dropped. Sources fetch asynchronously; restore must wait for `AssetIndex.ready()` and then add sources one by one, letting each fetch settle via the existing dirty/replot machinery.

## Edge cases

- **Malformed hash:** Ignored entirely; current state is untouched and the hash is left as-is (not rewritten).
- **Unknown source id:** Skipped with no error; the rest of the configuration still restores.
- **Source already on the chart:** `addSource` deduplicates by key, so a hash listing a source already present is a no-op for that entry.
- **Empty sources + custom range:** Restored range applies even with zero sources; adding a source later draws in that range.
- **Hash written while restore is in progress:** Each `location.hash` assignment is atomic; concurrent restore and user edits race harmlessly because restore only *adds* and never removes existing sources.

---

Approver: reply with approval, corrections, or a "theirs" pile of questions. Nothing gets built until this doc is approved.
