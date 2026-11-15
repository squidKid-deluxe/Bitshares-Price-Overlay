# AGENTS.md

## Status

Static mockup. `index.html` and `main.css` define layout and visual feel only. There is no JavaScript, no Plotly, no RPC, and no Elasticsearch wiring yet. Do not add functionality without an approved design first.

## Run

Open `index.html` directly in a browser. No build step, bundler, or dev server.

## Project structure

- `index.html` - Entry point: sidebar + chart area markup.
- `main.css` - Dark theme, CSS variables, sidebar, chips, range control, and chart-area styles.
- `README.md` - Intent and intended features.
- `AGENTS.md` - This file.

## Layout conventions

- The sidebar is a fixed left column. The plot fills the rest of the window.
- Range controls sit at the top of the sidebar, independent of the source sections: presets (24H, 7D, 30D, 90D, 1Y), a Custom From/To popover, and the Plot button.
- Below the range controls are three vertically separated source sections: **Books**, **Feeds**, **Pools**.
- Each source section has, in order: a section header, a contained chip list, a search field, a results popover, and a hint line.
- Section headers ("Books", "Feeds", "Pools") are high contrast so they are easy to scan. Do not rely on low-contrast muted styling for headers.

## Chips

- A chip lives in its own `.chip-list` container, separate from the search field. Do not merge chips and the search input into one box.
- A chip shows only the source key (pair or asset) and a remove button. Do not put a per-chip type badge (B/F/P) on it; the section header already conveys the source type.
- Chips wrap within their section and stay grouped by source type.

## Pool chip display rule

Pool chips always render in `base:quote` form (asset A : asset B), even when the user entered a pool ID. For example, entering `1.19.58` must display as `BTS:HONEST`, not `1.19.58`.

If two chosen pools would render the same `base:quote` (for example, two separate pools for the same pair, one entered as an ID and one by pair), disambiguate by appending the pool ID in parentheses:

```
base:quote (1.19.58)
```

Only add the `(id)` suffix when needed to distinguish duplicates; a unique pair stays clean as `base:quote`.

This rule is documented only. It is not implemented in the static mockup.

## Style

- Dark theme driven by CSS variables in `main.css` (`--page`, `--plot`, `--panel`, `--text`, `--muted`, `--faint`, `--gold`, `--red`, `--green`, `--line`).
- Keep contrast readable: headers use the full text color, not the faint color.
- Gold (`--gold`) is the primary accent, used for the Plot button and focus rings. Do not use it for every border.

## Target organization (not yet built)

When functionality is added, follow the `feed-graph-js` organization:

- A pure core module (`price_overlay_core.js`, UMD-wrapped) for parsing, bucket selection, range math, trace specs, and chip display formatting. Shareable by the browser and Node tests.
- An impure app module (`price_overlay.js`) for DOM, RPC, Elasticsearch, Plotly, caching, and event wiring.
- `tests/` run with `node --test`.
- No framework or build step. Plotly and GrapheneRPC remain the only external pieces (CDN and vendored, respectively).
