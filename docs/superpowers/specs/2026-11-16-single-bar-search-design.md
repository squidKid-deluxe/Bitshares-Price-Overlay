# Single-bar search redesign — design doc

**Status:** Draft — awaiting approval

## Intent and why

Replace the three separate left-sidebar search fields (Books/Feeds/Pools, each with its own popover) with one search bar and three fixed-size result boxes. The user types once, all three source types fire in parallel against Elasticsearch, and results appear in three clearly labeled, color-coded boxes with a loading indicator during ES queries. Clicking a result still calls `addSource()` and sets the Plot-button dirty glow.

## Goals

1. Single input field replaces the three per-section search fields.
2. Three fixed-size result boxes: Books (blue, `#6fb1ff`), Feeds (green, `#38c793`), Pools (purple, `#c79bff`) — colors match existing type-icon hues.
3. Each box clearly labeled ("Books", "Feeds", "Pools") with its type color as header accent / border.
4. All three ES queries fire on every debounced keystroke (500ms).
5. Loading state (spinner + "Searching…" text) shows while any ES query is in flight.
6. Clicking a result calls `addSource(descriptor)`, clears the input, sets dirty flag, glows Plot button — unchanged behavior.
7. Errors shown via `#errorBanner` (existing pattern).

## Non-goals

- Tabbed single results area (Approach B) — user explicitly wants three boxes.
- Unified badge list (Approach C) — doesn't match the box requirement.
- Client-side index load / localStorage — already dropped in favor of per-search ES.
- Resolving producer account IDs — still deferred.

## Anti-goals

- Do not keep the three separate search fields/popovers.
- Do not add per-keystroke ES traffic beyond the 500ms debounce.
- Do not change the `addSource` contract, `setRange`, or Plot-button glow behavior.

## Constraints

- ES endpoint: plain `fetch` to `https://es.bitshares.dev/bitshares-*/_search` via `data.js` `fetchES(body)`.
- Debounce at 500ms (already set).
- Books match `A:B` only (colon-delimited pair); Feeds match single symbol; Pools match pool ID or pair.
- No build step, bundler, or dev server; vanilla browser JS.
- Right sidebar source management unchanged (invert/mute/remove stay on right sidebar).

## Files to touch

- **Modify:** `index.html` — replace three search fields + popovers with single search bar + three result boxes; wire input to all three search functions; loading overlay; keep popover IDs or replace with box containers.
- **Modify:** `search.js` — no functional change needed (functions already exist); may add a combined `searchAll(term)` returning `{books, feeds, pools}`.
- **Modify:** `main.css` — styles for the single search bar, three boxes, colored headers, loading animation.
- **Modify:** `plot_spike.js` — no change expected (consumes `addSource` already).
- **Create:** `docs/superpowers/specs/2026-11-16-single-bar-search-design.md` (this doc).
- **Update:** `AGENTS.md` — document single search bar + three boxes.
- **Test:** `/tmp/opencode/search-probe.js` (unchanged, still passes) + Playwright browser probe for the new UI.

## What's left to the builder

- Exact box layout (side-by-side vs stacked in the narrow sidebar) — proposal: stacked vertically in sidebar, each box full sidebar width.
- Loading indicator style — proposal: small spinner + "Searching…" text at the top of the results area, or a per-box skeleton.
- Empty state per box — proposal: "No results" text when a type has no matches.
- Whether the input clears automatically after clicking a result — proposal: yes, matches current behavior.

## Approaches considered and dropped

- **Approach B — Tabbed single box:** Dropped. Requires an extra click to switch types; user explicitly wants three visible boxes.
- **Approach C — Unified badge list:** Dropped. Doesn't match the three-box requirement.
- **Approach D — Three separate search fields (current):** Dropped. User wants a single bar.

---

Approver: reply with approval, corrections, or a "theirs" pile of questions. Nothing gets built until this doc is approved.
