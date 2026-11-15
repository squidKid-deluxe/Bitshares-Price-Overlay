/*
 * Throwaway spike: synthetic OHLC data so we can look at multi-source
 * candle overlays before wiring real data.
 *
 * One candlestick trace per source. Every source is rebased to 100 at the
 * start of the range, so sources quoted in different units still share one
 * y-axis. Right-sidebar rows control invert / mute / remove. Hovering a row
 * brightens its trace. Feed rows expand to show individual price feeders.
 */
(function () {
    "use strict";

    const STEP_MS = 4 * 3600 * 1000;
    const BAR_COUNT = 42;

    const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

    const COLORS = {
        books: ["#6fb1ff", "#4a8df0"],
        feeds: ["#38c793", "#2aa87c"],
        pools: ["#c79bff", "#a974f0"],
    };

    // Spread and per-bar noise differ a little so the sources are not identical.
    const SOURCE_SPECS = [
        { key: "BTS:HONEST", type: "books", vol: 0.0038, spread: 0.006 },
        { key: "HONEST.USD:BTS", type: "books", vol: 0.0042, spread: 0.007 },
        { key: "HONEST.BTC", type: "feeds", vol: 0.0029, spread: 0.005, producers: ["xeroc", "bhuz", "dele-puppy"] },
        { key: "HONEST.USD", type: "feeds", vol: 0.0046, spread: 0.008, producers: ["xeroc", "zen", "openledger"] },
        { key: "BTS:HONEST", type: "pools", vol: 0.0024, spread: 0.004 },
    ];

    function mulberry32(seed) {
        return function () {
            seed |= 0;
            seed = (seed + 0x6d2b79f5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function gaussian(rand) {
        return (rand() + rand() + rand() - 1.5) * 2;
    }

    function buildMarket(rand) {
        const market = [0];
        for (let i = 1; i < BAR_COUNT; i += 1) {
            market.push(market[i - 1] + gaussian(rand) * 0.006);
        }
        return market;
    }

    function generateSeries(market, seed, spec) {
        const rand = mulberry32(seed);
        const start = Date.UTC(2026, 10, 8, 0, 0, 0);
        let previous = 100;
        const candles = [];

        for (let i = 0; i < BAR_COUNT; i += 1) {
            const open = previous;
            const close = 100 * Math.exp(market[i] + gaussian(rand) * spec.vol);
            const high = Math.max(open, close) * (1 + rand() * spec.spread);
            const low = Math.min(open, close) * (1 - rand() * spec.spread);
            candles.push({ t: start + i * STEP_MS, open, high, low, close });
            previous = close;
        }

        return candles;
    }

    function median(values) {
        const sorted = values.slice().sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    function aggregateFeed(source) {
        const active = source.producers.filter((producer) => !producer.muted && producer.candles);
        if (!active.length) {
            source.candles = null;
            return;
        }

        source.candles = active[0].candles.map((candle, index) => ({
            t: candle.t,
            open: median(active.map((producer) => producer.candles[index].open)),
            high: median(active.map((producer) => producer.candles[index].high)),
            low: median(active.map((producer) => producer.candles[index].low)),
            close: median(active.map((producer) => producer.candles[index].close)),
        }));
    }

    function invert(candle) {
        return {
            t: candle.t,
            open: 1 / candle.open,
            high: 1 / candle.low,
            low: 1 / candle.high,
            close: 1 / candle.close,
        };
    }

    function candlesFor(source) {
        if (!source.candles || !source.candles.length) return [];
        const raw = source.inverted ? source.candles.map(invert) : source.candles;
        const base = raw[0].open;
        return raw.map((candle) => ({
            t: candle.t,
            open: (100 * candle.open) / base,
            high: (100 * candle.high) / base,
            low: (100 * candle.low) / base,
            close: (100 * candle.close) / base,
        }));
    }

    function rgba(hex, alpha) {
        const value = parseInt(hex.slice(1), 16);
        const r = (value >> 16) & 255;
        const g = (value >> 8) & 255;
        const b = value & 255;
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    const state = {
        seed: 1,
        style: "candles",
        sources: SOURCE_SPECS.map((spec) => ({
            ...spec,
            candles: null,
            producers: (spec.producers || []).map((name) => ({ name, muted: false, candles: null })),
        })),
    };

    const plotArea = document.getElementById("plotArea");
    const emptyState = document.getElementById("emptyState");
    const chartTitle = document.getElementById("chartTitle");
    const sourceCount = document.querySelector(".sources-count");

    function regenerate() {
        const market = buildMarket(mulberry32(state.seed * 977 + 13));
        state.sources.forEach((source, index) => {
            if (source.type === "feeds") {
                source.producers.forEach((producer, producerIndex) => {
                    producer.candles = generateSeries(
                        market,
                        state.seed + index * 101 + producerIndex * 37,
                        source,
                    );
                });
                aggregateFeed(source);
            } else {
                source.candles = generateSeries(market, state.seed + index * 101, source);
            }
        });
    }

    function buildTraces() {
        return state.sources.map((source) => {
            const candles = candlesFor(source);
            const x = candles.map((candle) => new Date(candle.t));
            const visible = !source.muted && candles.length > 0;

            if (state.style === "lines") {
                return {
                    type: "scatter",
                    mode: "lines",
                    x,
                    y: candles.map((candle) => candle.close),
                    name: source.key,
                    visible,
                    line: { color: source.color, width: 2 },
                    hovertemplate: `${source.key}<br>%{x|%b %d, %H:%M}<br>%{y:.2f}<extra></extra>`,
                };
            }

            return {
                type: "candlestick",
                x,
                open: candles.map((candle) => candle.open),
                high: candles.map((candle) => candle.high),
                low: candles.map((candle) => candle.low),
                close: candles.map((candle) => candle.close),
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
                    + "O %{open:.2f}  H %{high:.2f}  L %{low:.2f}  C %{close:.2f}<extra></extra>",
            };
        });
    }

    function render() {
        const count = state.sources.length;
        chartTitle.textContent = `${count} source${count === 1 ? "" : "s"}`;
        sourceCount.textContent = String(count);
        emptyState.hidden = count !== 0;
        plotArea.hidden = count === 0;
        if (count === 0) return;

        const traces = buildTraces();
        traces.forEach((trace, index) => {
            state.sources[index]._index = index;
        });

        Plotly.react(plotArea, traces, {
            showlegend: false,
            hovermode: "closest",
            dragmode: "pan",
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
                tickformat: "%b %d",
                hoverformat: "%b %d, %H:%M",
                rangeslider: { visible: false },
            },
            yaxis: {
                color: "#8694a7",
                gridcolor: "#1a222d",
                zeroline: false,
                showline: false,
                title: { text: "Index (start = 100)", font: { size: 11.5 } },
            },
            uirevision: "overlay",
        }, {
            responsive: true,
            displaylogo: false,
            displayModeBar: false,
            scrollZoom: true,
        });
    }

    function restyleHighlight(source) {
        if (!plotArea.data || source.muted || !source.candles || source._index === undefined) return;
        const indices = state.sources.map((item) => item._index);

        if (state.style === "lines") {
            Plotly.restyle(plotArea, {
                "line.width": state.sources.map((item) => (item === source ? 3.5 : 1.4)),
                "line.color": state.sources.map((item) => rgba(item.color, item === source ? 1 : 0.2)),
            }, indices);
            return;
        }

        Plotly.restyle(plotArea, {
            "increasing.fillcolor": state.sources.map((item) => rgba(item.color, item === source ? 0.6 : 0.06)),
            "decreasing.fillcolor": state.sources.map((item) => rgba(item.color, item === source ? 0.32 : 0.02)),
            "increasing.line.color": state.sources.map((item) => rgba(item.color, item === source ? 1 : 0.28)),
            "decreasing.line.color": state.sources.map((item) => rgba(item.color, item === source ? 0.95 : 0.28)),
            "increasing.line.width": state.sources.map((item) => (item === source ? 2 : 1)),
            "decreasing.line.width": state.sources.map((item) => (item === source ? 2 : 1)),
        }, indices);
    }

    function restyleNormal() {
        if (!plotArea.data) return;
        const indices = state.sources.map((item) => item._index);

        if (state.style === "lines") {
            Plotly.restyle(plotArea, {
                "line.width": state.sources.map(() => 2),
                "line.color": state.sources.map((item) => item.color),
            }, indices);
            return;
        }

        Plotly.restyle(plotArea, {
            "increasing.fillcolor": state.sources.map((item) => rgba(item.color, 0.34)),
            "decreasing.fillcolor": state.sources.map((item) => rgba(item.color, 0.1)),
            "increasing.line.color": state.sources.map((item) => item.color),
            "decreasing.line.color": state.sources.map((item) => rgba(item.color, 0.95)),
            "increasing.line.width": state.sources.map(() => 1),
            "decreasing.line.width": state.sources.map(() => 1),
        }, indices);
    }

    function updateFeederCount(source) {
        if (!source.feederCount) return;
        const total = source.producers.length;
        const active = source.producers.filter((producer) => !producer.muted).length;
        source.feederCount.textContent = active === total ? String(total) : `${active}/${total}`;
        source.feederCount.classList.toggle("empty", active === 0);
        source.feederCount.title = `${active} of ${total} price feeders active`;
    }

    function bindProducers(source, row) {
        const expandBtn = row.querySelector(".icon-btn.expand");
        if (!expandBtn) return;

        const list = document.getElementById(expandBtn.getAttribute("aria-controls"));
        if (!list) return;
        source.producersEl = list;
        source.feederCount = row.querySelector(".feeder-count");
        updateFeederCount(source);

        expandBtn.addEventListener("click", () => {
            const open = expandBtn.getAttribute("aria-expanded") === "true";
            expandBtn.setAttribute("aria-expanded", String(!open));
            expandBtn.title = open ? "Show price feeders" : "Hide price feeders";
            expandBtn.setAttribute("aria-label", expandBtn.title);
            list.hidden = open;
        });

        [...list.querySelectorAll(".producer-row")].forEach((producerRow, index) => {
            const producer = source.producers[index];
            if (!producer) return;
            producer.row = producerRow;

            const toggle = producerRow.querySelector(".producer-toggle");
            toggle.addEventListener("click", () => {
                producer.muted = !producer.muted;
                producerRow.classList.toggle("muted", producer.muted);
                toggle.classList.toggle("active", producer.muted);
                toggle.setAttribute("aria-pressed", String(producer.muted));
                toggle.innerHTML = producer.muted ? EYE_OFF : EYE;
                toggle.title = producer.muted
                    ? `Unmute ${producer.name} feed`
                    : `Mute ${producer.name} feed`;
                aggregateFeed(source);
                updateFeederCount(source);
                render();
            });
        });
    }

    function bindRow(source, row) {
        source.row = row;
        source.inverted = row.classList.contains("inverted");
        source.muted = row.classList.contains("muted");
        source.color = COLORS[source.type].shift() || "#d8bc27";
        source._index = undefined;

        row.title = source.key;
        row.style.setProperty("--trace-color", source.color);
        row.style.setProperty("--trace-glow", rgba(source.color, 0.42));
        row.querySelector(".source-icon").style.color = source.color;

        const invertBtn = row.querySelector(".icon-btn.invert");
        const muteBtn = row.querySelector(".icon-btn.mute");
        const removeBtn = row.querySelector(".icon-btn.remove");

        row.addEventListener("mouseenter", () => restyleHighlight(source));
        row.addEventListener("mouseleave", restyleNormal);
        row.addEventListener("focusin", () => restyleHighlight(source));
        row.addEventListener("focusout", restyleNormal);

        invertBtn.addEventListener("click", () => {
            source.inverted = !source.inverted;
            row.classList.toggle("inverted", source.inverted);
            invertBtn.classList.toggle("active", source.inverted);
            invertBtn.setAttribute("aria-pressed", String(source.inverted));
            invertBtn.title = source.inverted ? "Inverted price (click to restore)" : "Invert price";
            render();
        });

        muteBtn.addEventListener("click", () => {
            source.muted = !source.muted;
            row.classList.toggle("muted", source.muted);
            muteBtn.classList.toggle("active", source.muted);
            muteBtn.setAttribute("aria-pressed", String(source.muted));
            muteBtn.title = source.muted ? "Show trace" : "Hide trace";
            muteBtn.innerHTML = source.muted ? EYE_OFF : EYE;
            render();
        });

        removeBtn.addEventListener("click", () => {
            state.sources = state.sources.filter((item) => item !== source);
            if (source.producersEl) source.producersEl.remove();
            row.remove();
            render();
        });

        bindProducers(source, row);
    }

    const rows = document.querySelectorAll("#sourcesBar .source-row");
    state.sources.forEach((source, index) => bindRow(source, rows[index]));

    document.querySelectorAll(".plot-modes [data-style]").forEach((button) => {
        button.addEventListener("click", () => {
            state.style = button.dataset.style;
            document.querySelectorAll(".plot-modes [data-style]").forEach((other) => {
                other.classList.toggle("active", other === button);
            });
            render();
        });
    });

    document.getElementById("refreshBtn").addEventListener("click", () => {
        state.seed += 1;
        regenerate();
        render();
    });

    window.addEventListener("resize", () => {
        if (state.sources.length) Plotly.Plots.resize(plotArea);
    });

    regenerate();
    render();
})();
