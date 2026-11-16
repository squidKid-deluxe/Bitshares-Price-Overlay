/*
 * Data layer: bucket grid, Elasticsearch query builders, async search runner,
 * and response parsers for pools, executed fills, and price feeds.
 *
 * No raw documents are downloaded. Every price series comes back from ES as
 * four numbers per bucket (open, high, low, close).
 */
const OverlayData = (function () {
    "use strict";

    const ES_BASE = "https://es.bitshares.dev";
    const ES_SEARCH = `${ES_BASE}/bitshares-*/_async_search`;
    const TARGET_POINTS = 2000;
    const POLL_LIMIT = 10;

    // Seconds per bucket, smallest first. All sources share one grid.
    const BUCKET_STEPS = [
        { label: "1m", seconds: 60 },
        { label: "5m", seconds: 300 },
        { label: "15m", seconds: 900 },
        { label: "30m", seconds: 1800 },
        { label: "1h", seconds: 3600 },
        { label: "2h", seconds: 7200 },
        { label: "4h", seconds: 14400 },
        { label: "6h", seconds: 21600 },
        { label: "12h", seconds: 43200 },
        { label: "1d", seconds: 86400 },
        { label: "7d", seconds: 604800 },
        { label: "30d", seconds: 2592000 },
    ];

    const PAID_AMOUNT = "operation_history.operation_result_object.data_object.paid.amount";
    const PAID_ASSET = "operation_history.operation_result_object.data_object.paid.asset_id.keyword";
    const RECEIVED_AMOUNT = "operation_history.operation_result_object.data_object.received.amount";
    const PAYS_AMOUNT = "operation_history.op_object.pays.amount";
    const PAYS_ASSET = "operation_history.op_object.pays.asset_id.keyword";
    const RECEIVES_AMOUNT = "operation_history.op_object.receives.amount";
    const FEED_BASE = "operation_history.op_object.feed.settlement_price.base.amount";
    const FEED_QUOTE = "operation_history.op_object.feed.settlement_price.quote.amount";
    const FEED_BASE_ASSET = "operation_history.op_object.feed.settlement_price.base.asset_id";
    const FEED_QUOTE_ASSET = "operation_history.op_object.feed.settlement_price.quote.asset_id";

    function priceFactor(precisionA, precisionB) {
        if (!Number.isInteger(precisionA) || !Number.isInteger(precisionB)) return 1;
        return 10 ** (precisionA - precisionB);
    }

    function priceScript(debitAmount, debitAsset, creditAmount) {
        return "if (doc['" + debitAmount + "'].size()>0 && doc['" + creditAmount + "'].size()>0)"
            + " { double p = doc['" + debitAmount + "'].value;"
            + " double r = doc['" + creditAmount + "'].value;"
            + " def a = doc['" + debitAsset + "'].value;"
            + " if (p > 0 && r > 0) {"
            + " if (a == params.a) { emit(r / p); } else { emit(p / r); }"
            + " } }";
    }

    const POOL_SCRIPT = priceScript(PAID_AMOUNT, PAID_ASSET, RECEIVED_AMOUNT);
    const FILL_SCRIPT = priceScript(PAYS_AMOUNT, PAYS_ASSET, RECEIVES_AMOUNT);

    const cache = new Map();

    async function request(url, body, signal, method) {
        const response = await fetch(url, {
            method: method || "POST",
            headers: { "Content-Type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
            signal,
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => "");
            const error = new Error(`Elasticsearch HTTP ${response.status}${detail ? `: ${detail.slice(0, 400)}` : ""}`);
            error.status = response.status;
            throw error;
        }
        return response.json();
    }

    async function fetchES(body) {
        const response = await request(`${ES_BASE}/bitshares-*/_search`, body, null, "POST");
        if (response && response._shards && response._shards.failed) {
            throw partialResultError(response);
        }
        return response;
    }

    function partialResultError(response) {
        const failure = response._shards && response._shards.failures && response._shards.failures[0];
        const reason = failure && failure.reason
            ? (failure.reason.reason || failure.reason.type || String(failure.reason))
            : "unknown shard failure";
        return new Error(`Elasticsearch returned partial results: ${reason}`);
    }

    function isRetryable(error) {
        return error.status === undefined || error.status === 429 || error.status >= 500;
    }

    async function requestWithRetry(url, body, signal, method) {
        try {
            return await request(url, body, signal, method);
        } catch (error) {
            if ((signal && signal.aborted) || !isRetryable(error)) throw error;
            await new Promise((resolve) => setTimeout(resolve, 400));
            return request(url, body, signal, method);
        }
    }

    async function execute(body, signal) {
        const url = `${ES_SEARCH}?wait_for_completion_timeout=30s&keep_alive=5m`;
        let wrapper = await requestWithRetry(url, body, signal);

        for (let poll = 0; wrapper && wrapper.is_running && poll < POLL_LIMIT; poll += 1) {
            wrapper = await requestWithRetry(
                `${ES_BASE}/_async_search/${encodeURIComponent(wrapper.id)}?wait_for_completion_timeout=60s`,
                null,
                signal,
                "GET",
            );
        }

        if (!wrapper || !wrapper.response) throw new Error("Elasticsearch returned no response");
        if (wrapper.is_running) throw new Error("Elasticsearch query is still running");
        if (wrapper.response.timed_out) throw new Error("Elasticsearch query timed out");

        const response = wrapper.response;
        if (wrapper.is_partial || (response._shards && response._shards.failed)) {
            throw partialResultError(response);
        }
        return response;
    }

    async function runSearch(body, options) {
        const opts = options || {};
        const key = JSON.stringify(body);
        if (!opts.bypassCache && cache.has(key)) return cache.get(key);
        const response = await execute(body, opts.signal);
        if (cache.size >= 40) cache.delete(cache.keys().next().value);
        cache.set(key, response);
        return response;
    }

    function clearCache() {
        cache.clear();
    }

    function bucketInterval(startMs, stopMs) {
        const span = Math.max(0, stopMs - startMs);
        for (const step of BUCKET_STEPS) {
            if (span / (step.seconds * 1000) <= TARGET_POINTS) return { ...step };
        }
        return { ...BUCKET_STEPS[BUCKET_STEPS.length - 1] };
    }

    function iso(ms) {
        return new Date(ms).toISOString();
    }

    function timeFilter(grid) {
        return {
            range: {
                "block_data.block_time": {
                    format: "strict_date_optional_time",
                    gte: iso(grid.startMs),
                    lte: iso(grid.endMs),
                },
            },
        };
    }

    function dateHistogram(grid) {
        return {
            date_histogram: {
                field: "block_data.block_time",
                fixed_interval: grid.label,
                min_doc_count: 0,
                extended_bounds: { min: iso(grid.startMs), max: iso(grid.endMs) },
            },
        };
    }

    function ohlcAggs() {
        return {
            open: {
                top_metrics: {
                    metrics: [{ field: "px" }],
                    sort: { "block_data.block_time": "asc" },
                    size: 1,
                },
            },
            close: {
                top_metrics: {
                    metrics: [{ field: "px" }],
                    sort: { "block_data.block_time": "desc" },
                    size: 1,
                },
            },
            lo: { min: { field: "px" } },
            hi: { max: { field: "px" } },
        };
    }

    function runtimePrice(script, assetA) {
        return {
            px: {
                type: "double",
                script: { source: script, params: { a: assetA } },
            },
        };
    }

    function buildPoolQuery(poolId, assetA, grid) {
        const histogram = dateHistogram(grid);
        histogram.aggs = ohlcAggs();
        return {
            size: 0,
            track_total_hits: false,
            runtime_mappings: runtimePrice(POOL_SCRIPT, assetA),
            query: {
                bool: {
                    filter: [
                        { match: { operation_type: "63" } },
                        { term: { "operation_history.op_object.pool.keyword": poolId } },
                        timeFilter(grid),
                    ],
                },
            },
            aggs: { d: histogram },
        };
    }

    function buildFillQuery(assetA, assetB, grid) {
        const histogram = dateHistogram(grid);
        histogram.aggs = ohlcAggs();
        return {
            size: 0,
            track_total_hits: false,
            runtime_mappings: runtimePrice(FILL_SCRIPT, assetA),
            query: {
                bool: {
                    filter: [
                        { match: { operation_type: "4" } },
                        {
                            bool: {
                                should: [
                                    { bool: { must: [
                                        { term: { "operation_history.op_object.pays.asset_id.keyword": assetA } },
                                        { term: { "operation_history.op_object.receives.asset_id.keyword": assetB } },
                                    ] } },
                                    { bool: { must: [
                                        { term: { "operation_history.op_object.pays.asset_id.keyword": assetB } },
                                        { term: { "operation_history.op_object.receives.asset_id.keyword": assetA } },
                                    ] } },
                                ],
                                minimum_should_match: 1,
                            },
                        },
                        timeFilter(grid),
                    ],
                },
            },
            aggs: { d: histogram },
        };
    }

    function buildFeedQuery(assetId, grid) {
        // Per-producer histograms stay sparse: expanding the full grid for up to
        // 50 producers would return up to 100k buckets. The median is assembled
        // on the shared grid after the response arrives.
        return {
            size: 0,
            _source: false,
            query: {
                bool: {
                    filter: [
                        { term: { "operation_history.op_object.feed.settlement_price.base.asset_id.keyword": assetId } },
                        timeFilter(grid),
                    ],
                },
            },
            aggs: {
                by_producer: {
                    terms: {
                        field: "operation_history.op_object.publisher.keyword",
                        size: 50,
                    },
                    aggs: {
                        d: {
                            date_histogram: {
                                field: "block_data.block_time",
                                fixed_interval: grid.label,
                                min_doc_count: 1,
                            },
                            aggs: {
                                last: {
                                    top_hits: {
                                        size: 1,
                                        sort: [{ "block_data.block_time": { order: "desc" } }],
                                        fields: [
                                            { field: FEED_BASE },
                                            { field: FEED_QUOTE },
                                            { field: FEED_BASE_ASSET },
                                            { field: FEED_QUOTE_ASSET },
                                        ],
                                        _source: false,
                                    },
                                },
                            },
                        },
                    },
                },
            },
        };
    }

    function buildPrecisionQuery(symbols) {
        const unique = [...new Set((symbols || []).filter(Boolean))];
        return {
            size: Math.max(1, unique.length),
            _source: [
                "operation_history.op_object.symbol",
                "operation_history.op_object.precision",
                "operation_history.operation_result_object.data_string",
            ],
            query: {
                bool: {
                    filter: [
                        { match: { operation_type: "10" } },
                        { terms: { "operation_history.op_object.symbol.keyword": unique } },
                    ],
                },
            },
        };
    }

    function parsePrecisions(response) {
        // The core asset has no asset_create operation; its precision is fixed.
        const precisions = { "1.3.0": 5 };
        const hits = (response && response.hits && response.hits.hits) || [];
        for (const hit of hits) {
            const history = hit && hit._source && hit._source.operation_history;
            const op = history && history.op_object;
            const result = history && history.operation_result_object;
            const id = result && result.data_string;
            const precision = op && op.precision;
            if (id && Number.isInteger(precision)) precisions[id] = precision;
        }
        return precisions;
    }

    async function fetchPrecisions(symbols, options) {
        const unique = [...new Set((symbols || []).filter(Boolean))];
        if (!unique.length) return { "1.3.0": 5 };
        const response = await runSearch(buildPrecisionQuery(unique), options);
        return parsePrecisions(response);
    }

    function firstField(hit, field) {
        const values = hit && hit.fields && hit.fields[field];
        return Array.isArray(values) && values.length ? values[0] : undefined;
    }

    function parseOhlc(response) {
        const buckets = (response && response.aggregations && response.aggregations.d
            && response.aggregations.d.buckets) || [];
        return buckets.map((bucket) => {
            if (!bucket.doc_count) return null;
            const open = bucket.open && bucket.open.top && bucket.open.top[0];
            const close = bucket.close && bucket.close.top && bucket.close.top[0];
            const o = open && open.metrics ? open.metrics.px : undefined;
            const c = close && close.metrics ? close.metrics.px : undefined;
            const h = bucket.hi ? bucket.hi.value : undefined;
            const l = bucket.lo ? bucket.lo.value : undefined;
            if (![o, h, l, c].every(Number.isFinite)) return null;
            return { t: bucket.key, o, h, l, c };
        });
    }

    function median(values) {
        const sorted = values.slice().sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    function gridKeys(grid) {
        const step = grid.seconds * 1000;
        const keys = [];
        for (let t = Math.floor(grid.startMs / step) * step; t <= grid.endMs; t += step) keys.push(t);
        return keys;
    }

    function parseFeed(response) {
        const buckets = (response && response.aggregations && response.aggregations.by_producer
            && response.aggregations.by_producer.buckets) || [];
        const producers = [];
        let quoteId = null;

        for (const producer of buckets) {
            const samples = [];
            const times = (producer.d && producer.d.buckets) || [];
            for (const bucket of times) {
                if (!bucket.doc_count) continue;
                const hit = bucket.last && bucket.last.hits && bucket.last.hits.hits
                    && bucket.last.hits.hits[0];
                const base = firstField(hit, FEED_BASE);
                const quote = firstField(hit, FEED_QUOTE);
                if (!(base > 0) || !(quote > 0)) continue;
                if (!quoteId) quoteId = firstField(hit, FEED_QUOTE_ASSET) || null;
                samples.push({ t: bucket.key, price: quote / base });
            }
            if (samples.length) producers.push({ name: producer.key, samples });
        }

        return { producers, quoteId };
    }

    function medianSeries(producers, grid) {
        const byTime = new Map();
        for (const producer of producers) {
            for (const sample of producer.samples) {
                if (!byTime.has(sample.t)) byTime.set(sample.t, []);
                byTime.get(sample.t).push(sample.price);
            }
        }

        return gridKeys(grid).map((t) => {
            const values = byTime.get(t);
            return { t, price: values ? median(values) : null };
        });
    }

    function computeMedianSeries(seriesByProducer, grid, lifetimeSec, minimumFeeds) {
        // Ported from feed-graph-js: upper median across producers whose last
        // publish is within lifetimeSec; requires minimumFeeds producers.
        const entries = Object.entries(seriesByProducer || {})
            .map(([producer, points]) => ({
                producer,
                points: (points || []).slice().sort((a, b) => a.t - b.t),
                ptr: -1,
            }));
        const life = Number.isFinite(lifetimeSec) ? lifetimeSec : Infinity;
        const min = Math.max(1, Number.isFinite(minimumFeeds) ? minimumFeeds : 1);

        return grid.map((t) => {
            const prices = [];
            for (const entry of entries) {
                while (entry.ptr + 1 < entry.points.length && entry.points[entry.ptr + 1].t <= t) {
                    entry.ptr += 1;
                }
                const point = entry.ptr >= 0 ? entry.points[entry.ptr] : null;
                if (point && t - point.t < life && Number.isFinite(point.price) && point.price > 0) {
                    prices.push(point.price);
                }
            }
            if (prices.length < min) return null;
            prices.sort((a, b) => a - b);
            return { t, price: prices[Math.floor(prices.length / 2)] };
        });
    }

    async function fetchSource(source, range, options) {
        const interval = bucketInterval(range.startMs, range.endMs);
        const step = interval.seconds * 1000;
        const grid = {
            startMs: Math.floor(range.startMs / step) * step,
            endMs: Math.floor(range.endMs / step) * step + step,
            label: interval.label,
            seconds: interval.seconds,
        };

        if (source.kind === "feed") {
            const response = await runSearch(buildFeedQuery(source.assetId, grid), options);
            const parsed = parseFeed(response);
            return { kind: "feed", grid, producers: parsed.producers, quoteId: parsed.quoteId, points: null, candles: null };
        }

        const response = source.kind === "pool"
            ? await runSearch(buildPoolQuery(source.poolId, source.assetA, grid), options)
            : await runSearch(buildFillQuery(source.assetA, source.assetB, grid), options);

        return { kind: source.kind, grid, candles: parseOhlc(response), points: null, producers: null };
    }

    return {
        TARGET_POINTS,
        BUCKET_STEPS,
        bucketInterval,
        buildPoolQuery,
        buildFillQuery,
        buildFeedQuery,
        runSearch,
        clearCache,
        fetchES,
        parseOhlc,
        parseFeed,
        medianSeries,
        fetchSource,
        priceFactor,
        buildPrecisionQuery,
        parsePrecisions,
        fetchPrecisions,
        gridKeys,
        median,
        computeMedianSeries,
    };
})();

if (typeof window !== "undefined") window.OverlayData = OverlayData;
if (typeof module !== "undefined" && module.exports) module.exports = OverlayData;
