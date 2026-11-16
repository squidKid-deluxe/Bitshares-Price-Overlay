/*
 * Client-side asset and liquidity-pool index.
 *
 * One Elasticsearch query returns every asset_create, asset_update,
 * liquidity_pool_create, and liquidity_pool_delete operation. The index is
 * stored in localStorage and refreshed through a block-time cursor on later
 * loads. Search then runs entirely against these maps.
 */
const AssetIndex = (function () {
    "use strict";

    const CACHE_KEY = "bts-overlay-index-v1";
    const VERSION = 1;
    const BUILD_SIZE = 10000;
    const REFRESH_SIZE = 2000;
    const REWIND_MS = 24 * 3600 * 1000;

    const SOURCE_FIELDS = [
        "block_data.block_time",
        "operation_history.op_object.symbol",
        "operation_history.op_object.precision",
        "operation_history.op_object.asset_a",
        "operation_history.op_object.asset_b",
        "operation_history.op_object.pool",
        "operation_history.op_object.asset_to_update",
        "operation_history.op_object.extensions.new_precision",
        "operation_history.operation_result_object.data_string",
        "operation_history.operation_result_object.data_object.new_objects",
    ];

    function buildIndexQuery(options) {
        const opts = options || {};
        const incremental = opts.afterMs !== null && opts.afterMs !== undefined;
        const filter = [{
            bool: {
                should: [
                    { match: { operation_type: "10" } },
                    { match: { operation_type: "11" } },
                    { match: { operation_type: "59" } },
                    { match: { operation_type: "60" } },
                ],
                minimum_should_match: 1,
            },
        }];
        if (incremental) {
            filter.push({ range: { "block_data.block_time": { gte: new Date(opts.afterMs).toISOString() } } });
        }
        const body = {
            track_total_hits: true,
            size: opts.size || BUILD_SIZE,
            _source: SOURCE_FIELDS,
            query: { bool: { filter } },
        };
        if (incremental) body.sort = [{ "block_data.block_time": { order: "asc" } }];
        return body;
    }

    function emptyState() {
        return { assets: new Map(), pools: new Map(), bySymbol: new Map() };
    }

    function docTime(doc) {
        const raw = doc && doc._source && doc._source.block_data && doc._source.block_data.block_time;
        if (!raw) return null;
        const text = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`;
        const ms = Date.parse(text);
        return Number.isFinite(ms) ? ms : null;
    }

    function history(doc) {
        return doc && doc._source && doc._source.operation_history;
    }

    function poolCreateId(oh) {
        const objects = oh.operation_result_object
            && oh.operation_result_object.data_object
            && oh.operation_result_object.data_object.new_objects;
        if (!Array.isArray(objects)) return null;
        return objects.find((id) => typeof id === "string" && id.startsWith("1.19.")) || null;
    }

    /*
     * Four passes, not document order: hits arrive in shard order, so a pool
     * delete can precede its create, and a precision update can precede the
     * create it modifies.
     */
    function applyDocs(state, docs) {
        const list = docs || [];
        let cursor = null;
        for (const doc of list) {
            const t = docTime(doc);
            if (t !== null && (cursor === null || t > cursor)) cursor = t;
        }

        for (const doc of list) {
            const oh = history(doc);
            const result = oh && oh.operation_result_object;
            const op = oh && oh.op_object;
            if (!result || !result.data_string || !op || !op.symbol) continue;
            state.assets.set(result.data_string, { symbol: op.symbol, precision: op.precision });
            state.bySymbol.set(String(op.symbol).toLowerCase(), result.data_string);
        }

        for (const doc of list) {
            const oh = history(doc);
            const op = oh && oh.op_object;
            const precision = op && op.extensions && op.extensions.new_precision;
            if (!op || !op.asset_to_update || !Number.isInteger(precision)) continue;
            const asset = state.assets.get(op.asset_to_update);
            if (asset) asset.precision = precision;
        }

        for (const doc of list) {
            const oh = history(doc);
            const op = oh && oh.op_object;
            if (!op || !oh.operation_result_object || !oh.operation_result_object.data_object) continue;
            if (op.pool) continue;
            const poolId = poolCreateId(oh);
            if (!poolId) continue;
            state.pools.set(poolId, { a: op.asset_a, b: op.asset_b });
        }

        for (const doc of list) {
            const oh = history(doc);
            const op = oh && oh.op_object;
            if (!op || !op.pool) continue;
            state.pools.delete(op.pool);
        }

        return { cursor };
    }

    return { buildIndexQuery, emptyState, applyDocs, docTime };
})();

if (typeof window !== "undefined") window.AssetIndex = AssetIndex;
if (typeof module !== "undefined" && module.exports) {
    module.exports = { buildIndexQuery: AssetIndex.buildIndexQuery, emptyState: AssetIndex.emptyState, applyDocs: AssetIndex.applyDocs, docTime: AssetIndex.docTime };
}
