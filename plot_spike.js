/*
 * Throwaway spike: synthetic OHLC data so we can look at multi-source
 * candle overlays before wiring real data.
 *
 * One candlestick trace per source. Every source is rebased to 100 at the
 * start of the range, so sources quoted in different units still share one
 * y-axis. Right-sidebar rows control invert / mute / remove.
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

    // Spread and per-bar noise differ a little so the lines are not identical.
    const SOURCE_SPECS = [
        { key: "BTS:HONEST", type: "books", vol: 0.0038, drift: 0.00045, spread: 0.006 },
        { key: "HONEST.USD:BTS", type: "books", vol: 0.0042, drift: 0.00035, spread: 0.007 },
        { key: "HONEST.BTC", type: "feeds", vol: 0.0029, drift: 0.00050, spread: 0.005 },
        { key: "HONEST.USD", type: "feeds", vol: 0.0046, drift: 0.00030, spread: 0.008 },
        { key: "BTS:HONEST", type: "pools", vol: 0.0024, drift: 0.00040, spread: 0.004 },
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

    function generateSeries(seed, spec) {
        const rand = mulberry32(seed * 977 + 13);
        const start = Date.UTC(2026, 10, 8, 0, 0, 0);
        const market = [0];

        for (let i = 1; i < BAR_COUNT; i += 1) {
            market.push(market[i - 1] + gaussian(rand) * 0.006);
        }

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
        const raw = source.inverted ? source.candles.map(invert) : source.candles;
        const base = raw[0].open;
        return raw.map((c) => ({
            t: c.t,
            open: (100 * c.open) / base,
            high: (100 * c.high) / base,
            low: (100 * c.low) / base,
            close: (100 * c.close) / base,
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
        sources: SOURCE_SPECS.map((spec, index) => ({ ...spec, candles: null })),
    };

    const plotArea = document.getElementById("plotArea");
    const emptyState = document.getElementById("emptyState");
    const chartTitle = document.getElementById("chartTitle");
    const sourceCount = document.querySelector(".sources-count");

    function regenerate() {
        state.sources.forEach((source, index) => {
            source.candles = generateSeries(state.seed + index * 101, source);
        });
    }

    function buildTraces() {
        return state.sources.map((source) => {
            const candles = candlesFor(source);
            const x = candles.map((c) => new Date(c.t));
            const hover = `${source.key}<br>%{x|%b %d, %H:%M}<br>`
                + "O %{open:.2f}  H %{high:.2f}  L %{low:.2f}  C %{close:.2f}<extra></extra>";

            if (state.style === "lines") {
                return {
                    type: "scatter",
                    mode: "lines",
                    x,
                    y: candles.map((c) => c.close),
                    name: source.key,
                    visible: source.muted ? false : true,
                    line: { color: source.color, width: 2 },
                    hovertemplate: `${source.key}<br>%{x|%b %d, %H:%M}<br>%{y:.2f}<extra></extra>`,
                };
            }

            return {
                type: "candlestick",
                x,
                open: candles.map((c) => c.open),
                high: candles.map((c) => c.high),
                low: candles.map((c) => c.low),
                close: candles.map((c) => c.close),
                name: source.key,
                visible: source.muted ? false : true,
                increasing: {
                    line: { color: source.color, width: 1 },
                    fillcolor: rgba(source.color, 0.34),
                },
                decreasing: {
                    line: { color: rgba(source.color, 0.95), width: 1 },
                    fillcolor: rgba(source.color, 0.1),
                },
                whiskerwidth: 0.35,
                hovertemplate: hover,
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

        Plotly.react(plotArea, buildTraces(), {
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

    function bindRow(source, row) {
        source.row = row;
        source.inverted = row.classList.contains("inverted");
        source.muted = row.classList.contains("muted");
        source.color = COLORS[source.type].shift() || "#d8bc27";
        row.querySelector(".source-icon").style.color = source.color;

        const invertBtn = row.querySelector(".icon-btn.invert");
        const muteBtn = row.querySelector(".icon-btn.mute");
        const removeBtn = row.querySelector(".icon-btn.remove");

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
            row.remove();
            render();
        });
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
