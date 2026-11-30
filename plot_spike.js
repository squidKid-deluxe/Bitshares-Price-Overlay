/*
 * App: reads the chosen sources from the right sidebar, fetches their series
 * from data.js, and renders one trace per source on a shared bucket grid.
 *
 * Pools and fills draw candles from true per-bucket OHLC. Feeds draw a line
 * from the median of their unmuted producers on the same grid. Prices are the
 * chain's real units, scaled by asset precision, and plotted on a log axis.
 * Empty buckets between a source's first and last trade carry the previous
 * close as a flat candle.
 */
(function () {
    "use strict";

    const RANGE_MS = 7 * 86400 * 1000;

    const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

    /*
     * Render a token so the namespace (the part up to and including the dot in
     * each colon-separated segment) is smaller and dimmer:
     * "HONEST.BTC" -> <ns>HONEST.</ns>BTC. A bare segment like "BTS" has no
     * dot and renders unchanged.
     */
    function escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, (c) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&#39;",
            "'": "&#39;",
        }[c]));
    }

    function renderToken(token) {
        if (typeof token !== "string") return String(token);
        return token
            .split(":")
            .map((segment) => {
                const dot = segment.indexOf(".");
                if (dot <= 0) return escapeHtml(segment);
                // The namespace (with its dot) renders smaller and dimmer;
                // the dot is folded into it so there is no bare separator,
                // so "HONEST.BTC" -> <ns>HONEST.</ns>BTC.
                return (
                    `<span class="token-ns">${escapeHtml(segment.slice(0, dot + 1))}</span>`
                    + escapeHtml(segment.slice(dot + 1))
                );
            })
            .join(":");
    }

    window.renderToken = renderToken;

    const COLORS = {
        books: ["#6fb1ff", "#4a8df0", "#7dd3fc", "#60a5fa", "#38bdf8", "#93c5fd"],
        feeds: ["#38c793", "#2dd4bf", "#84cc16", "#10b981", "#4ade80", "#22d3ee"],
        pools: ["#c79bff", "#a974f0", "#d946ef", "#a855f7", "#e879f9", "#7c3aed"],
    };

    const plotArea = document.getElementById("plotArea");
    const emptyState = document.getElementById("emptyState");
    const chartTitle = document.getElementById("chartTitle");
    const sourceCount = document.querySelector(".sources-count");
    const progressLine = document.getElementById("progressLine");
    const errorBanner = document.getElementById("errorBanner");
    const invertAllBtn = document.getElementById("invertAllBtn");

    const state = { style: "candles", sources: [], precisions: { "1.3.0": 5 }, loaded: false, dirty: false, range: null, rangePreset: null };
    let producerListCount = 0;
    let loadToken = 0;
    let loadController = null;
    let reloadTimer = null;

    // Lazy singleton RPC pool for resolving producer account names.
    let rpcPool = null;
    function getRpc() {
        if (!rpcPool) {
            rpcPool = new window.GrapheneRPCPool({ nodes: [
                "wss://api.bitshares.dev/wss",
                "wss://newyork.bitshares.im/wss",
                "wss://api.bts.mobi/wss",
            ] });
        }
        return rpcPool;
    }

    function rgba(hex, alpha) {
        const value = parseInt(hex.slice(1), 16);
        const r = (value >> 16) & 255;
        const g = (value >> 8) & 255;
        const b = value & 255;
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    function readSources() {
        const pools = {
            books: COLORS.books.slice(),
            feeds: COLORS.feeds.slice(),
            pools: COLORS.pools.slice(),
        };
        return [...document.querySelectorAll("#sourcesBar .source-row")].map((row) => {
            const type = row.dataset.type;
            return {
                row,
                type,
                kind: row.dataset.kind,
                key: row.querySelector(".source-key").textContent.trim(),
                assetA: row.dataset.a,
                assetB: row.dataset.b,
                assetId: row.dataset.asset,
                poolId: row.dataset.pool,
                inverted: row.classList.contains("inverted"),
                muted: row.classList.contains("muted"),
                color: pools[type].shift() || "#d8bc27",
                data: null,
                producers: [],
            };
        });
    }

    function mapLimit(items, limit, fn) {
        let next = 0;
        async function worker() {
            while (next < items.length) {
                const index = next;
                next += 1;
                await fn(items[index], index);
            }
        }
        const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
        return Promise.all(workers);
    }

    function sourceSymbols() {
        const symbols = new Set();
        for (const source of state.sources) {
            const key = source.key.replace(/\s*\([^)]*\)$/, "");
            for (const part of key.split(":")) {
                const symbol = part.trim();
                if (symbol) symbols.add(symbol);
            }
        }
        return [...symbols];
    }

    function invertCandle(candle) {
        return {
            t: candle.t,
            o: 1 / candle.o,
            h: 1 / candle.l,
            l: 1 / candle.h,
            c: 1 / candle.c,
        };
    }

    function candleFactor(source) {
        const precisions = state.precisions || {};
        const factor = OverlayData.priceFactor(precisions[source.assetA], precisions[source.assetB]);
        return source.inverted ? 1 / factor : factor;
    }

    function scaledCandle(candle, factor, inverted) {
        const oriented = inverted ? invertCandle(candle) : candle;
        return {
            t: candle.t,
            o: oriented.o * factor,
            h: oriented.h * factor,
            l: oriented.l * factor,
            c: oriented.c * factor,
        };
    }

    function candlesFor(source) {
        const raw = source.data && source.data.candles;
        const grid = source.data && source.data.grid;
        if (!raw || !raw.length || !grid) return [];

        const factor = candleFactor(source);
        const byTime = new Map();
        for (const candle of raw) {
            if (!candle) continue;
            if (![candle.o, candle.h, candle.l, candle.c].every((value) => Number.isFinite(value) && value > 0)) continue;
            byTime.set(candle.t, scaledCandle(candle, factor, source.inverted));
        }
        if (!byTime.size) return [];

        // Empty buckets between the first and last trade repeat the previous
        // close as a flat candle. Buckets outside that span stay null.
        const keys = OverlayData.gridKeys(grid);
        let firstTrade = -1;
        let lastTrade = -1;
        keys.forEach((t, index) => {
            if (!byTime.has(t)) return;
            if (firstTrade < 0) firstTrade = index;
            lastTrade = index;
        });
        const firstTradeCandle = byTime.get(keys[firstTrade]);
        const lastTradeCandle = byTime.get(keys[lastTrade]);

        let previous = null;
        return keys.map((t, index) => {
            const candle = byTime.get(t);
            if (candle) {
                previous = candle.c;
                return candle;
            }
            // Flat candles at the nearest close fill leading/trailing buckets
            // so every trace spans the full range.
            if (index < firstTrade) {
                const c = firstTradeCandle.c;
                return { t, o: c, h: c, l: c, c };
            }
            if (index > lastTrade) {
                const c = lastTradeCandle.c;
                return { t, o: c, h: c, l: c, c };
            }
            return { t, o: previous, h: previous, l: previous, c: previous };
        });
    }

    /*
     * The median is a property of the feed, not of the current view, so it is
     * built from every producer that published in range. Hiding a producer
     * removes its own line from the detail view but leaves the median where it
     * was, which keeps the aggregate comparable while individual feeders are
     * being inspected.
     */
    function feedPoints(source) {
        if (!source.data || !source.data.grid) return [];
        const producers = source.producers.filter((producer) => producer.samples.length);
        if (!producers.length) return [];
        return OverlayData.medianSeries(producers, source.data.grid);
    }

    /*
     * A source's own scale, as the median of its plotted prices in log10.
     * rawScaledValues is in natural orientation, so inverting negates it.
     */
    function sourceLogMedian(source) {
        const values = rawScaledValues(source).filter((value) => Number.isFinite(value) && value > 0);
        if (!values.length) return null;
        const median = OverlayData.median(values.map((value) => Math.log10(value)));
        return source.inverted ? -median : median;
    }

    // Warn when a source sits this many decades away from the rest of the
    // chart. That much gap usually means a different pair or a misquoted one.
    const SCALE_WARNING_DECADES = 2;

    function updateScaleWarnings() {
        const medians = new Map();
        for (const source of state.sources) {
            const median = sourceLogMedian(source);
            if (median !== null) medians.set(source, median);
        }

        for (const source of state.sources) {
            const own = medians.get(source);
            const others = [];
            if (own !== undefined) {
                for (const [other, median] of medians) {
                    if (other !== source && !other.muted) others.push(median);
                }
            }
            const reference = others.length ? OverlayData.median(others) : null;
            const orders = reference === null ? 0 : Math.abs(own - reference);
            // A muted source is not on the chart, so its scale does not
            // matter until it is shown again.
            source.scaleWarning = source.muted || orders <= SCALE_WARNING_DECADES ? null : orders;
            applyScaleWarning(source);
        }
    }

    function applyScaleWarning(source) {
        if (!source.warningEl) return;
        const orders = source.scaleWarning;
        source.warningEl.hidden = !orders;
        if (orders) {
            source.warningEl.title = `Price scale is about ${orders.toFixed(1)} orders of magnitude off from the other visible sources`;
        } else {
            source.warningEl.removeAttribute("title");
        }
    }

    function applyNoDataWarning(source) {
        if (!source.noDataEl) return;
        source.noDataEl.hidden = !source.noData;
        if (source.noData) {
            source.noDataEl.title = "No data in this range";
        } else {
            source.noDataEl.removeAttribute("title");
        }
    }

    function pointsFor(source) {
        const points = feedPoints(source);
        if (!points.length) return [];

        const precisions = state.precisions || {};
        const quoteId = source.data && source.data.quoteId;
        const base = OverlayData.priceFactor(precisions[source.assetId], precisions[quoteId]);
        const factor = source.inverted ? 1 / base : base;

        const oriented = points.map((point) => {
            if (!Number.isFinite(point.price) || point.price <= 0) return { t: point.t, price: null };
            const orientedPrice = source.inverted ? 1 / point.price : point.price;
            return { t: point.t, price: orientedPrice * factor };
        });

        // Fill leading/trailing null buckets with the nearest price so every
        // feed line spans the full range. Interior gaps stay null; connectgaps
        // bridges them on the plot.
        let firstValid = -1;
        let lastValid = -1;
        for (let i = 0; i < oriented.length; i += 1) {
            if (Number.isFinite(oriented[i].price)) {
                if (firstValid < 0) firstValid = i;
                lastValid = i;
            }
        }
        if (firstValid < 0) return [];
        const firstPrice = oriented[firstValid].price;
        const lastPrice = oriented[lastValid].price;

        return oriented.map((point, i) => {
            if (Number.isFinite(point.price)) return point;
            if (i < firstValid) return { t: point.t, price: firstPrice };
            if (i > lastValid) return { t: point.t, price: lastPrice };
            return point;
        });
    }

    function hasData(source) {
        return source.kind === "feed"
            ? pointsFor(source).some((point) => Number.isFinite(point.price))
            : candlesFor(source).some(Boolean);
    }

    /*
     * Scaled prices in the source's natural (non-inverted) orientation.
     * Inverting is a reciprocal, so one orientation is enough to judge how a
     * source's scale compares with the rest of the chart. Candles contribute
     * both extremes so the comparison covers what the log axis actually draws.
     */
    function rawScaledValues(source) {
        if (!source.data) return [];
        const precisions = state.precisions || {};
        if (source.kind === "feed") {
            const quoteId = source.data.quoteId;
            const factor = OverlayData.priceFactor(precisions[source.assetId], precisions[quoteId]);
            return feedPoints(source).map((point) => point.price * factor);
        }
        const factor = OverlayData.priceFactor(precisions[source.assetA], precisions[source.assetB]);
        const values = [];
        for (const candle of source.data.candles || []) {
            if (!candle || !Number.isFinite(candle.h) || !Number.isFinite(candle.l)) continue;
            values.push(candle.h * factor, candle.l * factor);
        }
        return values;
    }

    function sourceLogRange(source) {
        if (!window.AutoInvert) return null;
        return window.AutoInvert.rangeLog10(rawScaledValues(source));
    }

    function sourceDisplayedLogRange(source) {
        const range = sourceLogRange(source);
        if (!range) return null;
        return source.inverted ? { min: -range.max, max: -range.min } : range;
    }

    function visibleLogRange(sources) {
        let min = Infinity;
        let max = -Infinity;
        for (const source of sources) {
            if (source.muted) continue;
            const range = sourceDisplayedLogRange(source);
            if (!range) continue;
            if (range.min < min) min = range.min;
            if (range.max > max) max = range.max;
        }
        return min <= max ? { min, max } : null;
    }

    function seriesOnGrid(samples, grid) {
        const byTime = new Map();
        for (const sample of samples) {
            byTime.set(sample.t, sample.price);
        }
        return OverlayData.gridKeys(grid).map((t) => {
            const price = byTime.get(t);
            return { t, price: Number.isFinite(price) ? price : null };
        });
    }

    function priceScaleFactor(source) {
        const precisions = state.precisions || {};
        const quoteId = source.data && source.data.quoteId;
        const base = OverlayData.priceFactor(precisions[source.assetId], precisions[quoteId]);
        return source.inverted ? 1 / base : base;
    }

    function scalePrice(price, source, factor) {
        if (!Number.isFinite(price) || price <= 0) return null;
        const oriented = source.inverted ? 1 / price : price;
        return oriented * factor;
    }

    function buildTraces() {
        const traces = [];
        for (const source of state.sources) {
            const sourceTraces = buildSourceTraces(source);
            source._indices = sourceTraces.map((_, i) => traces.length + i);
            source._traceColors = sourceTraces.map((t) => {
                if (t.line && t.line.color) return t.line.color;
                if (t.increasing && t.increasing.line && t.increasing.line.color) return t.increasing.line.color;
                return null;
            });
            traces.push(...sourceTraces);
        }
        return traces;
    }

    function buildSourceTraces(source) {
        if (source.kind === "feed") {
            if (source.detailMode) return buildFeedDetailTraces(source);
            const points = pointsFor(source);
            const y = points.map((point) => point.price);
            return [{
                type: "scatter",
                mode: "lines",
                x: points.map((point) => new Date(point.t)),
                y,
                name: source.key,
                visible: !source.muted && y.some(Number.isFinite),
                connectgaps: true,
                line: { color: source.color, width: 2, shape: "hv" },
                hovertemplate: `${source.key}<br>%{x|%b %d, %H:%M}<br>%{y:.6g}<extra></extra>`,
            }];
        }

        const candles = candlesFor(source);
        const visible = !source.muted && candles.some(Boolean);

        if (state.style === "lines") {
            return [{
                type: "scatter",
                mode: "lines",
                x: candles.map((candle) => (candle ? new Date(candle.t) : null)),
                y: candles.map((candle) => (candle ? candle.c : null)),
                name: source.key,
                visible,
                connectgaps: false,
                line: { color: source.color, width: 2, shape: "hv" },
                hovertemplate: `${source.key}<br>%{x|%b %d, %H:%M}<br>%{y:.6g}<extra></extra>`,
            }];
        }

        return [{
            type: "candlestick",
            x: candles.map((candle) => (candle ? new Date(candle.t) : null)),
            open: candles.map((candle) => (candle ? candle.o : null)),
            high: candles.map((candle) => (candle ? candle.h : null)),
            low: candles.map((candle) => (candle ? candle.l : null)),
            close: candles.map((candle) => (candle ? candle.c : null)),
            name: source.key,
            visible,
            increasing: {
                line: { color: source.color, width: 1 },
                fillcolor: rgba(source.color, 0.34),
            },
            decreasing: {
                line: { color: rgba(source.color, 0.95), width: 1 },
                fillcolor: rgba(source.color, 0.1),
            },
            whiskerwidth: 0.35,
            hovertemplate: `${source.key}<br>%{x|%b %d, %H:%M}<br>`
                + "O %{open:.6g}  H %{high:.6g}  L %{low:.6g}  C %{close:.6g}<extra></extra>",
        }];
    }

    function buildFeedDetailTraces(source) {
        const active = source.producers.filter((producer) => !producer.muted);

        const factor = priceScaleFactor(source);
        const traces = [];
        const colorPalette = ["#636efa", "#EF553B", "#00cc96", "#ab63fa", "#FFA15A", "#19d3f3", "#FF6690", "#B6E880"];

        const producerTraceIndex = {};
        let traceIndex = 0;
        for (const producer of active) {
            const y = producer.samples.map((sample) => scalePrice(sample.price, source, factor));
            traces.push({
                type: "scatter",
                mode: "lines",
                x: producer.samples.map((sample) => new Date(sample.t)),
                y,
                name: `${source.key} — ${producer.name}`,
                visible: !source.muted && y.some(Number.isFinite),
                connectgaps: true,
                line: { color: colorPalette[traceIndex % colorPalette.length], width: 1.5, shape: "hv" },
                hovertemplate: `${producer.name}<br>%{x|%b %d, %H:%M}<br>%{y:.6g}<extra></extra>`,
            });
            producerTraceIndex[producer.name] = traceIndex;
            traceIndex += 1;
        }

        const medianPoints = pointsFor(source);
        traces.push({
            type: "scatter",
            mode: "lines",
            x: medianPoints.map((point) => new Date(point.t)),
            y: medianPoints.map((point) => point.price),
            name: `${source.key} — median`,
            visible: !source.muted && !source.medianMuted && medianPoints.some((point) => Number.isFinite(point.price)),
            connectgaps: true,
            line: { color: "#ffffff", width: 2, shape: "hv" },
            hovertemplate: `${source.key} — median<br>%{x|%b %d, %H:%M}<br>%{y:.6g}<extra></extra>`,
        });
        const medianTraceIndex = traceIndex;

        source._producerTraceIndex = producerTraceIndex;
        source._medianTraceIndex = medianTraceIndex;

        return traces;
    }

    function render() {
        const count = state.sources.length;
        chartTitle.textContent = `${count} source${count === 1 ? "" : "s"}`;
        sourceCount.textContent = String(count);

        const dataCount = state.sources.filter(hasData).length;
        const noData = state.loaded && count > 0 && dataCount === 0;
        emptyState.hidden = count !== 0 && !noData;
        emptyState.textContent = count === 0
            ? "Add a price source from books, feeds, or pools to begin"
            : "No data in this range";
        plotArea.hidden = count === 0 || noData;
        if (count === 0) return;

        updateScaleWarnings();
        for (const source of state.sources) applyNoDataWarning(source);
        const traces = buildTraces();

        // Show year labels once the range spans more than ~6 weeks (90D / 1Y),
        // keeping month/day only for shorter ranges.
        const now = Date.now();
        const range = state.range || { startMs: now - RANGE_MS, endMs: now };
        const xTickFormat = range.endMs - range.startMs > 86400000 * 45
            ? "%b %d, %Y"
            : "%b %d";

        Plotly.react(plotArea, traces, {
            showlegend: false,
            hovermode: "closest",
            dragmode: "zoom",
            margin: { l: 56, r: 12, t: 12, b: 30 },
            paper_bgcolor: "#0b1017",
            plot_bgcolor: "#0b1017",
            font: {
                family: 'Inter, ui-sans-serif, system-ui, sans-serif',
                color: "#aab6c6",
                size: 12,
            },
            xaxis: {
                color: "#8694a7",
                gridcolor: "#1a222d",
                zeroline: false,
                showline: false,
                tickformat: xTickFormat,
                hoverformat: "%b %d, %H:%M",
                rangeslider: { visible: false },
            },
            yaxis: {
                type: "log",
                autorange: true,
                color: "#8694a7",
                gridcolor: "#1a222d",
                zeroline: false,
                showline: false,
                title: { text: "Price (log scale)", font: { size: 11.5 } },
            },
        }, {
            responsive: true,
            displaylogo: false,
            displayModeBar: false,
            scrollZoom: true,
        });

        let relayoutLock = false;
        // Scroll/box zoom can pin the y range. Force y back to autorange on
        // every relayout so the y axis always fits the data (auto-zoom), while
        // x keeps whatever zoom the user applied.
        plotArea.on("plotly_relayout", (eventData) => {
            if (relayoutLock) return;
            if (!("yaxis.range" in eventData) && eventData["yaxis.autorange"] !== false) return;
            relayoutLock = true;
            const p = Plotly.relayout(plotArea, { "yaxis.autorange": true });
            if (p && p.then) p.then(() => { relayoutLock = false; });
            else setTimeout(() => { relayoutLock = false; }, 0);
        });
    }

    function restyleHighlight(source, highlightIndex) {
        if (!plotArea.data || source.muted) return;

        const lines = state.sources.filter((item) => item._indices
            && (item.kind === "feed" || state.style === "lines"));
        if (lines.length) {
            const indices = [];
            const widths = [];
            const colors = [];
            for (const item of lines) {
                const detailMode = item.kind === "feed" && item.detailMode;
                const itemIsHovered = item === source;
                for (let i = 0; i < item._indices.length; i++) {
                    const idx = item._indices[i];
                    const isHighlighted = highlightIndex !== undefined
                        ? idx === highlightIndex
                        : itemIsHovered;
                    indices.push(idx);
                    widths.push(isHighlighted ? 3.5 : detailMode ? 1.5 : 1.4);
                    const original = item._traceColors && item._traceColors[i] !== null
                        ? item._traceColors[i]
                        : item.color;
                    colors.push(isHighlighted ? original : rgba(original, 0.2));
                }
            }
            if (colors.length === indices.length) {
                Plotly.restyle(plotArea, { "line.width": widths, "line.color": colors }, indices);
            } else {
                Plotly.restyle(plotArea, { "line.width": widths }, indices);
            }
        }

        const candles = state.sources.filter((item) => item._indices
            && item.kind !== "feed" && state.style !== "lines");
        if (candles.length) {
            const indices = [];
            const incFill = [];
            const decFill = [];
            const incLine = [];
            const decLine = [];
            const incWidth = [];
            const decWidth = [];
            for (const item of candles) {
                const isHovered = item === source;
                for (let i = 0; i < item._indices.length; i++) {
                    indices.push(item._indices[i]);
                    incFill.push(rgba(item.color, isHovered ? 0.6 : 0.06));
                    decFill.push(rgba(item.color, isHovered ? 0.32 : 0.02));
                    incLine.push(rgba(item.color, isHovered ? 1 : 0.28));
                    decLine.push(rgba(item.color, isHovered ? 0.95 : 0.28));
                    incWidth.push(isHovered ? 2 : 1);
                    decWidth.push(isHovered ? 2 : 1);
                }
            }
            Plotly.restyle(plotArea, {
                "increasing.fillcolor": incFill,
                "decreasing.fillcolor": decFill,
                "increasing.line.color": incLine,
                "decreasing.line.color": decLine,
                "increasing.line.width": incWidth,
                "decreasing.line.width": decWidth,
            }, indices);
        }
    }

    function restyleNormal() {
        if (!plotArea.data) return;

        const lines = state.sources.filter((item) => item._indices
            && (item.kind === "feed" || state.style === "lines"));
        if (lines.length) {
            const indices = [];
            const widths = [];
            const colors = [];
            for (const item of lines) {
                const detailMode = item.kind === "feed" && item.detailMode;
                for (let i = 0; i < item._indices.length; i++) {
                    indices.push(item._indices[i]);
                    widths.push(detailMode ? 1.5 : 2);
                    if (detailMode) {
                        colors.push(item._traceColors && item._traceColors[i] !== null
                            ? item._traceColors[i]
                            : item.color);
                    } else {
                        colors.push(item.color);
                    }
                }
            }
            if (colors.length === indices.length) {
                Plotly.restyle(plotArea, { "line.width": widths, "line.color": colors }, indices);
            } else {
                Plotly.restyle(plotArea, { "line.width": widths }, indices);
            }
        }

        const candles = state.sources.filter((item) => item._indices
            && item.kind !== "feed" && state.style !== "lines");
        if (candles.length) {
            const indices = [];
            const incFill = [];
            const decFill = [];
            const incLine = [];
            const decLine = [];
            const incWidth = [];
            const decWidth = [];
            for (const item of candles) {
                for (let i = 0; i < item._indices.length; i++) {
                    indices.push(item._indices[i]);
                    incFill.push(rgba(item.color, 0.34));
                    decFill.push(rgba(item.color, 0.1));
                    incLine.push(item.color);
                    decLine.push(rgba(item.color, 0.95));
                    incWidth.push(1);
                    decWidth.push(1);
                }
            }
            Plotly.restyle(plotArea, {
                "increasing.fillcolor": incFill,
                "decreasing.fillcolor": decFill,
                "increasing.line.color": incLine,
                "decreasing.line.color": decLine,
                "increasing.line.width": incWidth,
                "decreasing.line.width": decWidth,
            }, indices);
        }
    }

    function updateFeederCount(source) {
        if (!source.feederCount) return;
        if (!state.loaded) {
            source.feederCount.textContent = "";
            source.feederCount.title = "";
            source.feederCount.classList.remove("empty");
            return;
        }
        if (!source.data) {
            source.feederCount.textContent = "";
            source.feederCount.title = "Feeder data unavailable";
            source.feederCount.classList.remove("empty");
            return;
        }
        const total = source.producers.length;
        const active = source.producers.filter((producer) => !producer.muted).length;
        if (!total) {
            source.feederCount.textContent = "0";
            source.feederCount.classList.remove("empty");
            source.feederCount.title = "No price feeders in this range";
            return;
        }
        // The median counts as one virtual line above the producers. Outside
        // detail mode it is always drawn, so it always counts as active there.
        const lines = total + 1;
        const medianHidden = source.medianMuted && source.detailMode;
        const activeLines = active + (medianHidden ? 0 : 1);
        source.feederCount.textContent = activeLines === lines ? String(lines) : `${activeLines}/${lines}`;
        source.feederCount.classList.toggle("empty", activeLines === 0);
        source.feederCount.title = `${activeLines} of ${lines} feeder lines active`;
    }

    function medianToggleTitle(source) {
        if (!source.detailMode) return "Median is always shown outside detail mode";
        return source.medianMuted ? "Show median" : "Hide median";
    }

    function buildProducerList(source) {
        const list = source.producersEl;
        if (!list) return;
        list.innerHTML = "";

        // Virtual row for the aggregate line. The median is only hideable in
        // detail mode, where its line is one of several; outside detail mode it
        // is the feed itself, so the toggle stays disabled and the line draws.
        if (source.producers.length) {
            const row = document.createElement("div");
            row.className = "producer-row median";
            if (source.medianMuted) row.classList.add("muted");

            const name = document.createElement("span");
            name.className = "producer-name";
            name.textContent = "Median";
            name.title = source.detailMode
                ? "Median of all feeders"
                : "Always shown outside detail mode";

            const toggle = document.createElement("button");
            toggle.className = "producer-toggle";
            toggle.type = "button";
            toggle.disabled = !source.detailMode;
            toggle.setAttribute("aria-pressed", String(source.medianMuted));
            toggle.classList.toggle("active", source.medianMuted);
            toggle.innerHTML = source.medianMuted ? EYE_OFF : EYE;
            toggle.title = medianToggleTitle(source);

            row.addEventListener("mouseenter", () => {
                if (!source.detailMode || source._medianTraceIndex === undefined) return;
                restyleHighlight(source, source._indices[source._medianTraceIndex]);
            });
            row.addEventListener("mouseleave", restyleNormal);

            toggle.addEventListener("click", () => {
                if (!source.detailMode) return;
                source.medianMuted = !source.medianMuted;
                row.classList.toggle("muted", source.medianMuted);
                toggle.classList.toggle("active", source.medianMuted);
                toggle.setAttribute("aria-pressed", String(source.medianMuted));
                toggle.innerHTML = source.medianMuted ? EYE_OFF : EYE;
                toggle.title = medianToggleTitle(source);
                updateFeederCount(source);
                render();
                writeHash();
            });

            row.append(name, toggle);
            list.append(row);
        }

        for (const producer of source.producers) {
            const row = document.createElement("div");
            row.className = "producer-row";
            if (producer.muted) row.classList.add("muted");

            const name = document.createElement("span");
            name.className = "producer-name";
            name.textContent = producer.name;
            name.title = producer.name;

            const toggle = document.createElement("button");
            toggle.className = "producer-toggle";
            toggle.type = "button";
            toggle.setAttribute("aria-pressed", String(producer.muted));
            toggle.innerHTML = producer.muted ? EYE_OFF : EYE;
            toggle.title = `${producer.muted ? "Unmute" : "Mute"} ${producer.name} feed`;

            row.addEventListener("mouseenter", () => {
                if (!source.detailMode || source._producerTraceIndex[producer.name] === undefined) return;
                restyleHighlight(source, source._indices[source._producerTraceIndex[producer.name]]);
            });
            row.addEventListener("mouseleave", restyleNormal);

            toggle.addEventListener("click", () => {
                producer.muted = !producer.muted;
                row.classList.toggle("muted", producer.muted);
                toggle.classList.toggle("active", producer.muted);
                toggle.setAttribute("aria-pressed", String(producer.muted));
                toggle.innerHTML = producer.muted ? EYE_OFF : EYE;
                toggle.title = `${producer.muted ? "Unmute" : "Mute"} ${producer.name} feed`;
                updateFeederCount(source);
                render();
            });

            row.append(name, toggle);
            list.append(row);
        }

        updateFeederCount(source);
    }

    function bindProducers(source, row) {
        const expandBtn = row.querySelector(".icon-btn.expand");
        if (!expandBtn) return;

        const list = document.getElementById(expandBtn.getAttribute("aria-controls"));
        if (!list) return;
        source.producersEl = list;
        source.feederCount = row.querySelector(".feeder-count");

        expandBtn.addEventListener("click", () => {
            const open = expandBtn.getAttribute("aria-expanded") === "true";
            expandBtn.setAttribute("aria-expanded", String(!open));
            expandBtn.title = open ? "Show price feeders" : "Hide price feeders";
            expandBtn.setAttribute("aria-label", expandBtn.title);
            list.hidden = open;
        });

        buildProducerList(source);
    }

    function applyInvertState(source) {
        const inverted = source.inverted === true;
        if (source.row) {
            source.row.classList.toggle("inverted", inverted);
            const invertBtn = source.row.querySelector(".icon-btn.invert");
            if (invertBtn) {
                invertBtn.classList.toggle("active", inverted);
                invertBtn.setAttribute("aria-pressed", String(inverted));
                invertBtn.title = inverted ? "Inverted price (click to restore)" : "Invert price";
            }
        }
        updateInvertAllButton();
    }

    function updateInvertAllButton() {
        invertAllBtn.disabled = state.sources.length === 0;
    }

    /*
     * A source added by the user is quoted one way round; the chart may
     * already be showing the other. Judge every new source against the chart
     * as it was before this batch so two sources added together cannot drag
     * each other into range. With no other source on the chart there is no
     * scale to fit, so the first source keeps its natural orientation.
     */
    function autoInvertPendingSources() {
        const pending = state.sources.filter((source) => source.pendingAutoInvert);
        if (!pending.length || !window.AutoInvert) return;
        const chart = visibleLogRange(state.sources.filter((source) => !source.pendingAutoInvert));
        for (const source of pending) {
            const range = sourceLogRange(source);
            if (!range) {
                source.pendingAutoInvert = false;
                continue;
            }
            // No reference chart (empty chart or every source is pending):
            // keep the source's current orientation rather than flipping it.
            if (!chart) {
                source.pendingAutoInvert = false;
                continue;
            }
            source.pendingAutoInvert = false;
            const inverted = window.AutoInvert.shouldInvert(chart, range);
            if (inverted === source.inverted) continue;
            source.inverted = inverted;
            applyInvertState(source);
            writeHash();
        }
    }

    function bindRow(source, row) {
        row.title = source.key;
        row.style.setProperty("--trace-color", source.color);
        row.style.setProperty("--trace-glow", rgba(source.color, 0.42));
        row.querySelector(".source-icon").style.color = source.color;

        const invertBtn = row.querySelector(".icon-btn.invert");
        const muteBtn = row.querySelector(".icon-btn.mute");
        const removeBtn = row.querySelector(".icon-btn.remove");
        const detailBtn = row.querySelector(".icon-btn.detail");

        row.addEventListener("mouseenter", () => restyleHighlight(source));
        row.addEventListener("mouseleave", restyleNormal);
        row.addEventListener("focusin", () => restyleHighlight(source));
        row.addEventListener("focusout", restyleNormal);

        invertBtn.addEventListener("click", () => {
            source.inverted = !source.inverted;
            source.pendingAutoInvert = false;
            applyInvertState(source);
            render();
            writeHash();
        });

        muteBtn.addEventListener("click", () => {
            source.muted = !source.muted;
            row.classList.toggle("muted", source.muted);
            muteBtn.classList.toggle("active", source.muted);
            muteBtn.setAttribute("aria-pressed", String(source.muted));
            muteBtn.title = source.muted ? "Show trace" : "Hide trace";
            muteBtn.innerHTML = source.muted ? EYE_OFF : EYE;
            render();
            writeHash();
        });

        removeBtn.addEventListener("click", () => {
            state.sources = state.sources.filter((item) => item !== source);
            if (source.producersEl) source.producersEl.remove();
            row.remove();
            publishSourceAssets();
            updateInvertAllButton();
            render();
            writeHash();
        });

        if (detailBtn) {
            detailBtn.addEventListener("click", () => {
                source.detailMode = !source.detailMode;
                detailBtn.classList.toggle("active", source.detailMode);
                detailBtn.setAttribute("aria-pressed", String(source.detailMode));
                if (!source.detailMode) source.medianMuted = false;
                buildProducerList(source);
                render();
                writeHash();
            });
        }

        bindProducers(source, row);
        applyInvertState(source);
    }

    function setRange(range, preset) {
        state.range = range;
        state.rangePreset = preset || null;
        state.dirty = true;
        document.getElementById("plotBtn").classList.add("dirty");
        writeHash();
    }

    /*
     * Tell the search which assets are already on the chart so pools with a
     * similar base can rank first. Feeds are BTS-quoted, so they add BTS too.
     */
    function publishSourceAssets() {
        if (!window.Search || !window.Search.setSourceAssets) return;
        const ids = [];
        for (const source of state.sources) {
            if (source.type === "feeds") {
                if (source.assetId) ids.push(source.assetId);
                ids.push("1.3.0");
            } else if (source.type === "pools") {
                // Only the base counts as a source asset for pool base scoring.
                // The quote must not, or a plotted BTS:honest.usd would make
                // honest.USD:btwty.eos tie BTS:XBTSX.USDT on score 2.
                if (source.assetA) ids.push(source.assetA);
            } else {
                // Books are unordered pairs; either side can be the base.
                if (source.assetA) ids.push(source.assetA);
                if (source.assetB) ids.push(source.assetB);
            }
        }
        window.Search.setSourceAssets(ids);
    }

    /*
     * Batch rapid adds into one refetch. load() bumps its token, so the last
     * add wins and earlier fetches are discarded without stacking requests.
     */
    function scheduleReload() {
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
            reloadTimer = null;
            load(false);
        }, 250);
    }

    /*
     * URL hash sharing: serialize the current chart configuration into a
     * compact key=value hash, and restore from one. Format:
     *   #s=f1.3.5650:i1m0d1,p1.19.96:i0m0&r=7d&st=candles&q=btc&t=pools
     *   s= sources: kind letter (f=feed,p=pool,b=book) + id(s) + flags i/m/d
     *   r= range: preset code (24h,7d,30d,90d,1y) or custom:<start>,<end>
     *   st= style: candles or lines (omitted when default candles)
     *   q= search query text
     *   t= search tab: books, feeds, or pools (omitted when default books)
     * Only user-added state is encoded; silent startup defaults are not
     * written unless the user keeps them on screen.
     */
    let hashWriteLocked = false;
    let pendingSearchTab = null;

    function applySearchTab() {
        if (!pendingSearchTab || typeof window.openTab !== "function") return;
        window.openTab(
            "box" + pendingSearchTab.charAt(0).toUpperCase() + pendingSearchTab.slice(1)
        );
        pendingSearchTab = null;
    }

    function sourceHashEntry(source) {
        let kind, id;
        if (source.type === "pools") {
            kind = "p";
            id = source.poolId;
        } else if (source.type === "feeds") {
            kind = "f";
            id = source.assetId;
        } else {
            kind = "b";
            id = `${source.assetA}:${source.assetB}`;
        }
        const flags =
            `i${source.inverted ? 1 : 0}`
            + `m${source.muted ? 1 : 0}`
            + `d${source.detailMode ? 1 : 0}`;
        return `${kind}${id}:${flags}`;
    }

    function parseFlags(flagsStr) {
        const flags = { inverted: false, muted: false, detailMode: false };
        for (const [, key, val] of flagsStr.matchAll(/([imd])([01])/g)) {
            if (key === "i") flags.inverted = val === "1";
            else if (key === "m") flags.muted = val === "1";
            else if (key === "d") flags.detailMode = val === "1";
        }
        return flags;
    }

    function serializeHash() {
        const parts = [];
        const sources = state.sources.map(sourceHashEntry);
        if (sources.length) parts.push(`s=${encodeURIComponent(sources.join(","))}`);

        if (state.rangePreset) {
            parts.push(`r=${state.rangePreset}`);
        } else if (state.range) {
            parts.push(`r=custom:${state.range.startMs},${state.range.endMs}`);
        }

        if (state.style !== "candles") parts.push(`st=${state.style}`);

        const searchInput = document.getElementById("searchInput");
        const query = searchInput ? searchInput.value.trim() : "";
        if (query) parts.push(`q=${encodeURIComponent(query)}`);

        // Remember which search tab (books/feeds/pools) is open. "books" is
        // the default, so it is omitted like the default candles style.
        const activeTabBtn = document.querySelector(".search-tabs .tab-button.active");
        const tab = activeTabBtn ? activeTabBtn.dataset.target.replace(/^box/, "").toLowerCase() : "books";
        if (tab && tab !== "books") parts.push(`t=${encodeURIComponent(tab)}`);

        return parts.length ? "#" + parts.join("&") : "";
    }

    function writeHash() {
        if (hashWriteLocked) return;
        const hash = serializeHash();
        if (hash !== location.hash) {
            if (hash) location.hash = hash;
            else history.replaceState(null, "", location.pathname + location.search);
        }
    }

    function restoreFromHash(hash) {
        const queryString = hash.startsWith("#") ? hash.slice(1) : hash;
        if (!queryString) return;

        const params = new URLSearchParams(queryString);

        const sourcesParam = params.get("s");
        if (sourcesParam) {
            const pools = window.AssetIndex.pools;
            const assets = window.AssetIndex.assets;
            for (const entry of sourcesParam.split(",")) {
                if (!entry) continue;
                const kind = entry.charAt(0);
                const rest = entry.slice(1);
                const lastColon = rest.lastIndexOf(":");
                if (lastColon <= 0) continue;
                const idsPart = rest.slice(0, lastColon);
                const flags = parseFlags(rest.slice(lastColon + 1));

                let descriptor;
                if (kind === "p") {
                    const pool = pools.get(idsPart);
                    if (!pool) continue;
                    const aAsset = assets.get(pool.a);
                    const bAsset = assets.get(pool.b);
                    if (!aAsset || !bAsset) continue;
                    descriptor = {
                        kind: "pools",
                        dataType: "pool",
                        poolId: idsPart,
                        assetA: pool.a,
                        assetB: pool.b,
                        key: `${aAsset.symbol}:${bAsset.symbol}`,
                    };
                } else if (kind === "f") {
                    const asset = assets.get(idsPart);
                    if (!asset) continue;
                    descriptor = {
                        kind: "feeds",
                        dataType: "feed",
                        assetId: idsPart,
                        key: asset.symbol,
                    };
                } else if (kind === "b") {
                    const [assetA, assetB] = idsPart.split(":");
                    const aAsset = assets.get(assetA);
                    const bAsset = assets.get(assetB);
                    if (!aAsset || !bAsset) continue;
                    descriptor = {
                        kind: "books",
                        dataType: "fills",
                        assetA,
                        assetB,
                        key: `${aAsset.symbol}:${bAsset.symbol}`,
                    };
                }
                if (!descriptor) continue;
                // Skip sources already on screen (matched by kind + ids, not
                // display key, since books and pools can share a key) so
                // restoring a hash never duplicates them.
                const typeByKind = { f: "feeds", p: "pools", b: "books" };
                const expectedType = typeByKind[kind];
                const alreadyPresent = state.sources.some((s) =>
                    s.type === expectedType &&
                    ((descriptor.poolId && s.poolId === descriptor.poolId) ||
                    (descriptor.assetId && s.assetId === descriptor.assetId) ||
                    (descriptor.assetA && s.assetA === descriptor.assetA && s.assetB === descriptor.assetB))
                );
                if (alreadyPresent) continue;
                descriptor.inverted = flags.inverted;
                descriptor.muted = flags.muted;
                descriptor.detailMode = flags.detailMode;
                window.addSource(descriptor);
            }
        }

        const rangeParam = params.get("r");
        if (rangeParam) {
            if (rangeParam.startsWith("custom:")) {
                const rest = rangeParam.slice("custom:".length);
                const comma = rest.indexOf(",");
                if (comma > 0) {
                    const startMs = Number(rest.slice(0, comma));
                    const endMs = Number(rest.slice(comma + 1));
                    if (
                        Number.isFinite(startMs)
                        && Number.isFinite(endMs)
                        && endMs > startMs
                        && (!state.range || state.range.startMs !== startMs || state.range.endMs !== endMs)
                    ) {
                        window.setRange({ startMs, endMs });
                        state.rangePreset = null;
                        document
                            .querySelectorAll("#rangePresets button[data-preset]")
                            .forEach((b) => b.classList.remove("active"));
                        window.scheduleReload();
                    }
                }
            } else {
                const days = { "24h": 1, "7d": 7, "30d": 30, "90d": 90, "1y": 365 }[rangeParam];
                if (days && state.rangePreset !== rangeParam) {
                    const now = Date.now();
                    window.setRange(
                        { startMs: now - days * 86400 * 1000, endMs: now },
                        rangeParam
                    );
                    document
                        .querySelectorAll("#rangePresets button[data-preset]")
                        .forEach((b) => {
                            b.classList.toggle(
                                "active",
                                b.dataset.preset.toLowerCase() === rangeParam
                            );
                        });
                    window.scheduleReload();
                }
            }
        }

        const styleParam = params.get("st");
        if (styleParam && styleParam !== "candles") {
            const btn = document.querySelector(`.plot-modes [data-style="${styleParam}"]`);
            if (btn) btn.click();
        }

        const queryParam = params.get("q");
        if (queryParam) {
            const searchInput = document.getElementById("searchInput");
            if (searchInput) {
                searchInput.value = queryParam;
                searchInput.dispatchEvent(new Event("input", { bubbles: true }));
            }
        }

        const tabParam = params.get("t");
        if (tabParam && /^(books|feeds|pools)$/.test(tabParam)) {
            pendingSearchTab = tabParam;
        }
        applySearchTab();
    }

    function addSource(descriptor, silent) {
        const { kind, key, dataType, assetA, assetB, poolId, assetId, muted: mutedInitially, inverted: invertedInitially } = descriptor;
        const type = kind === "books" ? "books" : kind === "feeds" ? "feeds" : "pools";
        // Same group, different shade: pick the first color of this type that
        // is not already on the chart, so two feeds stay distinguishable.
        const color = (() => {
            const palette = COLORS[type];
            const used = new Set(state.sources
                .filter((source) => source.type === type)
                .map((source) => source.color));
            return palette.find((shade) => !used.has(shade)) || palette[used.size % palette.length];
        })();

        // Duplicate detection: if an existing source has the same resolved key,
        // disambiguate by appending the pool number (or asset id for books/feeds).
        let displayKey = key;
        const existingKey = state.sources.some((s) => s.key === key);
        if (existingKey) {
            const suffix = poolId
                ? ` (${Number(poolId.split(".").pop())})`
                : ` (${assetId || assetA || assetB})`;
            displayKey = `${key}${suffix}`;
        }

        const row = document.createElement("div");
        row.className = "source-row";
        row.dataset.type = type;
        row.dataset.kind = dataType;
        if (assetA) row.dataset.a = assetA;
        if (assetB) row.dataset.b = assetB;
        if (poolId) row.dataset.pool = poolId;
        if (assetId) row.dataset.asset = assetId;

        const icon = document.createElement("span");
        icon.className = "source-icon";
        icon.title = type.charAt(0).toUpperCase() + type.slice(1);
        const iconSvg = type === "books"
            ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>'
            : type === "feeds"
            ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>';
        icon.innerHTML = iconSvg;

        const keySpan = document.createElement("span");
        keySpan.className = "source-key";
        keySpan.innerHTML = renderToken(displayKey);

        const warningSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
        const warningEl = document.createElement("span");
        warningEl.className = "scale-warning";
        warningEl.hidden = true;
        warningEl.innerHTML = warningSvg;

        // Gray circle when a source published nothing in range (for example a
        // pool with no swaps). Distinct from the amber scale warning.
        const noDataSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/></svg>';
        const noDataEl = document.createElement("span");
        noDataEl.className = "no-data-warning";
        noDataEl.hidden = true;
        noDataEl.innerHTML = noDataSvg;

        const actions = document.createElement("span");
        actions.className = "source-actions";

        const makeBtn = (className, title, aria, svg) => {
            const btn = document.createElement("button");
            btn.className = "icon-btn " + className;
            btn.type = "button";
            btn.title = title;
            btn.setAttribute("aria-label", aria);
            btn.innerHTML = svg;
            return btn;
        };

        const invertSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 20V4"/><path d="M4 7l3-3 3 3"/><path d="M17 4v16"/><path d="M14 17l3 3 3-3"/></svg>';
        const muteSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
        const removeSvg = '&times;';

        if (type === "feeds") {
            const expandSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
            const expandBtn = makeBtn("expand", "Show price feeders", "Show price feeders", expandSvg);
            expandBtn.setAttribute("aria-expanded", "false");
            expandBtn.setAttribute("aria-controls", `producersFeed${producerListCount}`);
            actions.appendChild(expandBtn);

            const feederCountSpan = document.createElement("span");
            feederCountSpan.className = "feeder-count";
            actions.appendChild(feederCountSpan);
        }

        actions.appendChild(makeBtn("invert", "Invert price", "Invert price", invertSvg));
        actions.appendChild(makeBtn("mute", "Hide trace", "Hide trace", muteSvg));
        if (type === "feeds") {
            const detailSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="2"/></svg>';
            const detailBtn = makeBtn("detail", "Show detail mode", "Show detail mode", detailSvg);
            detailBtn.setAttribute("aria-pressed", "false");
            actions.appendChild(detailBtn);
        }
        actions.appendChild(makeBtn("remove", "Remove source", "Remove source", removeSvg));

        row.appendChild(icon);
        row.appendChild(keySpan);
        row.appendChild(warningEl);
        row.appendChild(noDataEl);
        row.appendChild(actions);

        const sourceList = document.getElementById("sourcesBar").querySelector(".source-list");
        sourceList.appendChild(row);

        if (type === "feeds") {
            const list = document.createElement("div");
            list.id = `producersFeed${producerListCount}`;
            list.className = "producer-list";
            list.hidden = true;
            sourceList.appendChild(list);
            producerListCount += 1;
        }

        const source = {
            row,
            warningEl,
            noDataEl,
            type,
            kind: dataType,
            key: displayKey,
            assetA,
            assetB,
            assetId,
            poolId,
            inverted: invertedInitially === true,
            muted: mutedInitially || false,
            detailMode: false,
            medianMuted: false,
            noData: false,
            color,
            data: null,
            producers: [],
        };

        state.sources.push(source);
        publishSourceAssets();
        if (!silent) {
            source.pendingAutoInvert = true;
            state.dirty = true;
            document.getElementById("plotBtn").classList.add("dirty");
            scheduleReload();
            writeHash();
        }

        bindRow(source, row);

        if (mutedInitially) {
            row.classList.add("muted");
            const muteBtn = row.querySelector(".icon-btn.mute");
            muteBtn.classList.add("active");
            muteBtn.setAttribute("aria-pressed", "true");
            muteBtn.innerHTML = EYE_OFF;
            muteBtn.title = "Show trace";
        }
    }

    async function load(bypassCache) {
        if (state.dirty) {
            state.dirty = false;
            document.getElementById("plotBtn").classList.remove("dirty");
        }
        const token = loadToken + 1;
        loadToken = token;
        if (loadController) loadController.abort();
        const controller = new AbortController();
        loadController = controller;
        const timeout = setTimeout(() => controller.abort(new DOMException("Load timed out after 120 s", "TimeoutError")), 120000);

        errorBanner.hidden = true;
        progressLine.style.width = "35%";

        const sources = state.sources.slice();
        const now = Date.now();
        const range = state.range || { startMs: now - RANGE_MS, endMs: now };
        const failures = [];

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
        } catch (error) {
            clearTimeout(timeout);
            if (token !== loadToken) return;
            progressLine.style.width = "0%";
            errorBanner.textContent = `Could not load asset precision: ${error.message}`;
            errorBanner.hidden = false;
            return;
        }

        try {
            await mapLimit(sources, 4, async (source) => {
                if (token !== loadToken) return;
                try {
                    const data = await OverlayData.fetchSource(source, range, {
                        bypassCache,
                        signal: controller.signal,
                    });
                    if (token !== loadToken || !state.sources.includes(source)) return;
                    const mutes = new Map((source.producers || []).map((producer) => [producer.name, producer.muted]));
                    source.data = data;
                    source.producers = (data.producers || []).map((producer) => ({
                        ...producer,
                        muted: mutes.get(producer.name) || false,
                    }));
                    if (source.row.isConnected) buildProducerList(source);
                } catch (error) {
                    if (token !== loadToken || !state.sources.includes(source)) return;
                    failures.push({ key: source.key, message: error.message });
                    source.data = null;
                    source.producers = [];
                    if (source.row.isConnected) buildProducerList(source);
                }
            });
        } finally {
            clearTimeout(timeout);
        }

        // A source that published nothing in range gets a gray no-data icon,
        // distinct from the amber scale warning.
        for (const source of state.sources) {
            source.noData = !hasData(source);
            applyNoDataWarning(source);
        }

        if (token !== loadToken) return;

        autoInvertPendingSources();

        if (failures.length) {
            progressLine.style.width = "0%";
            const detail = failures.length === 1
                ? `${failures[0].key}: ${failures[0].message}`
                : `${failures.length} sources failed (${failures.map((item) => item.key).join(", ")}): ${failures[0].message}`;
            errorBanner.textContent = `Could not load data: ${detail}`;
            errorBanner.hidden = false;
        }

        // Resolve producer account IDs to names via RPC, keeping account IDs
        // as fallback if RPC is unavailable.
        try {
            const rpc = getRpc();
            const feedSources = state.sources.filter((s) => s.kind === "feed");
            const accountIds = [...new Set(feedSources.flatMap((s) =>
                (s.producers || []).map((producer) => producer.name)
            ))];
            if (accountIds.length) {
                const objects = await rpc.getObjects(accountIds);
                const byId = {};
                for (const [id, obj] of Object.entries(objects || {})) {
                    if (obj && obj.name) byId[id] = obj.name;
                }
                for (const source of feedSources) {
                    for (const producer of source.producers || []) {
                        if (byId[producer.name]) producer.name = byId[producer.name];
                    }
                    if (source.row.isConnected) buildProducerList(source);
                }
            }
        } catch (error) {
            // RPC failure: leave account IDs as producer names.
        }

        try {
            if (failures.length < sources.length) state.loaded = true;
            state.sources.forEach(updateFeederCount);
            render();
            if (!failures.length) {
                progressLine.style.width = "100%";
                setTimeout(() => {
                    if (token === loadToken) progressLine.style.width = "0%";
                }, 350);
            }
        } catch (error) {
            progressLine.style.width = "0%";
            errorBanner.textContent = `Could not draw the plot: ${error.message}`;
            errorBanner.hidden = false;
        }
    }

    const defaultSources = [
        { kind: "books", key: "BTS:XBTSX.BTC", dataType: "fills", assetA: "1.3.0", assetB: "1.3.4157" },
        { kind: "feeds", key: "HONEST.BTC", dataType: "feed", assetId: "1.3.5650", inverted: true },
        { kind: "pools", key: "BTS:HONEST.BTC", dataType: "pool", poolId: "1.19.66", assetA: "1.3.0", assetB: "1.3.5650" },
        { kind: "pools", key: "BTS:XBTSX.BTC", dataType: "pool", poolId: "1.19.58", assetA: "1.3.0", assetB: "1.3.4157" },
    ];

    // Don't add silent defaults when a hash already specifies sources —
    // those are restored from the URL instead.
    const hashSources = location.hash.includes("s=");
    defaultSources.forEach((descriptor) => {
        if (!hashSources) addSource(descriptor, true);
    });

    document.querySelectorAll(".plot-modes [data-style]").forEach((button) => {
        button.addEventListener("click", () => {
            state.style = button.dataset.style;
            document.querySelectorAll(".plot-modes [data-style]").forEach((other) => {
                other.classList.toggle("active", other === button);
            });
            render();
            writeHash();
        });
    });

    document.getElementById("refreshBtn").addEventListener("click", () => {
        OverlayData.clearCache();
        load(true);
    });

    invertAllBtn.addEventListener("click", () => {
        if (!state.sources.length) return;
        for (const source of state.sources) {
            source.inverted = source.inverted !== true;
            source.pendingAutoInvert = false;
            applyInvertState(source);
        }
        render();
        writeHash();
    });

    window.addEventListener("resize", () => {
        if (state.sources.length) Plotly.Plots.resize(plotArea);
    });

    // Don't fetch for default sources when a URL hash will restore them.
    if (!hashSources) load(false);

    window.addSource = addSource;
    window.setRange = setRange;
    window.scheduleReload = scheduleReload;
    window.loadSources = load;
    window.serializeHash = serializeHash;
    window.restoreFromHash = restoreFromHash;
    window.writeHash = writeHash;
    window.applySearchTab = applySearchTab;

    /*
     * Restore a saved configuration from the URL hash once the asset index is
     * ready, so pool/asset lookups can resolve symbols. Hash changes while the
     * page is open replay the same restoration.
     */
    async function applyHashOnReady() {
        const ready = await window.AssetIndex.ready();
        if (!ready.ok) return;
        hashWriteLocked = true;
        try {
            restoreFromHash(location.hash);
        } finally {
            hashWriteLocked = false;
        }
    }
    applyHashOnReady();

    window.addEventListener("hashchange", () => {
        hashWriteLocked = true;
        try {
            restoreFromHash(location.hash);
        } finally {
            hashWriteLocked = false;
        }
    });

    window.addEventListener("resize", () => {
        if (state.sources.length) Plotly.Plots.resize(plotArea);
    });
})();
