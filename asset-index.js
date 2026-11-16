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

    const CACHE_KEY = "bts-overlay-index-v2";
    const VERSION = 2;
    const BUILD_SIZE = 10000;
    const REFRESH_SIZE = 2000;
    const REWIND_MS = 24 * 3600 * 1000;

    const SOURCE_FIELDS = [
        "block_data.block_time",
        "operation_history.op_object.symbol",
        "operation_history.op_object.precision",
        "operation_history.op_object.bitasset_opts",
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
                    {
                        bool: {
                            must: [
                                { match: { operation_type: "11" } },
                                { exists: { field: "operation_history.op_object.extensions.new_precision" } },
                            ],
                        },
                    },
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
            state.assets.set(result.data_string, {
                symbol: op.symbol,
                precision: op.precision,
                isMpa: Boolean(op.bitasset_opts),
            });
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

    function create(deps) {
        const maps = emptyState();
        let state = "idle";
        let cursor = null;
        let savedAt = null;
        let gapFill = "pending";
        let error = null;
        let started = null;

        function readRaw() {
            try {
                return deps.storage.getItem(CACHE_KEY);
            } catch (e) {
                return null;
            }
        }

        function writeRaw(value) {
            try {
                deps.storage.setItem(CACHE_KEY, value);
            } catch (e) {
                /* private mode or quota: keep the index in memory */
            }
        }

        function readCache() {
            const raw = readRaw();
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw);
                if (!parsed || parsed.v !== VERSION) return null;
                if (typeof parsed.cursor !== "number") return null;
                if (!parsed.assets || typeof parsed.assets !== "object") return null;
                if (!parsed.pools || typeof parsed.pools !== "object") return null;
                return parsed;
            } catch (e) {
                return null;
            }
        }

        function restore(parsed) {
            maps.assets.clear();
            maps.pools.clear();
            maps.bySymbol.clear();
            for (const [id, tuple] of Object.entries(parsed.assets)) {
                if (!Array.isArray(tuple)) continue;
                maps.assets.set(id, { symbol: tuple[0], precision: tuple[1], isMpa: Boolean(tuple[2]) });
                if (tuple[0]) maps.bySymbol.set(String(tuple[0]).toLowerCase(), id);
            }
            for (const [id, tuple] of Object.entries(parsed.pools)) {
                if (!Array.isArray(tuple)) continue;
                maps.pools.set(id, { a: tuple[0], b: tuple[1] });
            }
            cursor = parsed.cursor;
            savedAt = typeof parsed.savedAt === "number" ? parsed.savedAt : null;
            gapFill = parsed.gapFill === "done" ? "done" : "pending";
        }

        function save() {
            const assets = {};
            for (const [id, asset] of maps.assets) assets[id] = [asset.symbol, asset.precision, asset.isMpa ? 1 : 0];
            const pools = {};
            for (const [id, pool] of maps.pools) pools[id] = [pool.a, pool.b];
            savedAt = deps.now();
            writeRaw(JSON.stringify({ v: VERSION, cursor, savedAt, gapFill, assets, pools }));
        }

        function seedBts() {
            maps.assets.set("1.3.0", { symbol: "BTS", precision: 5, isMpa: false });
            maps.bySymbol.set("bts", "1.3.0");
        }

        async function gapFillStep() {
            let maxNum = -1;
            for (const id of maps.assets.keys()) {
                if (!id.startsWith("1.3.")) continue;
                const num = Number(id.split(".")[2]);
                if (Number.isInteger(num) && num > maxNum) maxNum = num;
            }
            if (maxNum < 0) {
                gapFill = "done";
                return;
            }
            const missing = [];
            for (let i = 0; i <= maxNum; i += 1) {
                const id = `1.3.${i}`;
                if (!maps.assets.has(id)) missing.push(id);
            }
            if (!missing.length) {
                gapFill = "done";
                return;
            }
            try {
                const objects = await deps.getObjects(missing);
                for (const [id, value] of Object.entries(objects || {})) {
                    if (!value || !value.symbol) continue;
                    maps.assets.set(id, {
                        symbol: value.symbol,
                        precision: value.precision,
                        isMpa: Boolean(value.bitasset_data_id),
                    });
                    maps.bySymbol.set(String(value.symbol).toLowerCase(), id);
                }
                gapFill = "done";
            } catch (e) {
                gapFill = "failed";
                if (typeof console !== "undefined") {
                    console.warn("Asset index gap fill failed:", e.message);
                }
            }
        }

        function consumed(response) {
            const hits = (response && response.hits && response.hits.hits) || [];
            const total = response && response.hits && response.hits.total
                ? response.hits.total.value
                : hits.length;
            return { hits, total };
        }

        async function build() {
            const { hits, total } = consumed(await deps.fetchES(buildIndexQuery({ afterMs: null, size: BUILD_SIZE })));
            seedBts();
            const applied = applyDocs(maps, hits);
            if (applied.cursor !== null) cursor = applied.cursor;
            seedBts();
            if (total > hits.length) {
                console.warn(`Asset index build returned ${hits.length} of ${total} documents`);
            }
            await gapFillStep();
            save();
            state = "ready";
        }

        async function refresh(parsed) {
            restore(parsed);
            const afterMs = Math.max(0, (cursor || 0) - REWIND_MS);
            const { hits, total } = consumed(await deps.fetchES(buildIndexQuery({ afterMs, size: REFRESH_SIZE })));
            const applied = applyDocs(maps, hits);
            if (hits.length && applied.cursor !== null) {
                if (total <= hits.length) {
                    cursor = applied.cursor;
                } else {
                    console.warn(`Asset index refresh returned ${hits.length} of ${total} documents; keeping cursor`);
                }
            }
            if (gapFill !== "done") await gapFillStep();
            save();
            state = "ready";
        }

        async function load() {
            state = "loading";
            try {
                const parsed = readCache();
                if (parsed) await refresh(parsed);
                else await build();
                return { ok: true };
            } catch (e) {
                error = e;
                state = "error";
                if (maps.assets.size) return { ok: true };
                return { ok: false, error: e };
            }
        }

        function start() {
            if (!started) started = load();
            return started;
        }

        function status() {
            return {
                state,
                cursor,
                savedAt,
                assets: maps.assets.size,
                pools: maps.pools.size,
                gapFill,
                error,
            };
        }

        function precisionsFor() {
            const precisions = { "1.3.0": 5 };
            for (const [id, asset] of maps.assets) {
                if (Number.isInteger(asset.precision)) precisions[id] = asset.precision;
            }
            return precisions;
        }

        return {
            assets: maps.assets,
            pools: maps.pools,
            bySymbol: maps.bySymbol,
            start,
            ready: start,
            status,
            precisionsFor,
        };
    }

    let rpc = null;

    function memoryStorage() {
        const data = new Map();
        return {
            getItem: (key) => (data.has(key) ? data.get(key) : null),
            setItem: (key, value) => { data.set(key, String(value)); },
            removeItem: (key) => { data.delete(key); },
        };
    }

    // Reading window.localStorage throws in private mode, with site data
    // blocked, or with storage disabled. Fall back to memory for the session.
    function safeStorage() {
        try {
            return window.localStorage || memoryStorage();
        } catch (e) {
            return memoryStorage();
        }
    }

    function defaultDeps() {
        return {
            fetchES: (body) => window.OverlayData.fetchES(body),
            getObjects: (ids) => {
                rpc = rpc || new window.GrapheneRPCPool({
                    nodes: [
                        "wss://api.bitshares.dev/wss",
                        "wss://node.xbts.io/wss",
                        "wss://btsws.roelandp.nl/wss",
                    ],
                });
                return rpc.getObjects(ids, { strict: true });
            },
            storage: safeStorage(),
            now: () => Date.now(),
        };
    }

    let instance = null;

    function get() {
        if (!instance) instance = create(defaultDeps());
        return instance;
    }

    const assetIndex = {
        buildIndexQuery,
        emptyState,
        applyDocs,
        docTime,
        create,
        start: () => get().start(),
        ready: () => get().ready(),
        status: () => get().status(),
        precisionsFor: () => get().precisionsFor(),
    };
    Object.defineProperties(assetIndex, {
        assets: { get: () => get().assets },
        pools: { get: () => get().pools },
        bySymbol: { get: () => get().bySymbol },
    });

    return assetIndex;
})();

if (typeof window !== "undefined") {
    window.AssetIndex = AssetIndex;
    document.addEventListener("DOMContentLoaded", () => AssetIndex.start());
}
if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        buildIndexQuery: AssetIndex.buildIndexQuery,
        emptyState: AssetIndex.emptyState,
        applyDocs: AssetIndex.applyDocs,
        docTime: AssetIndex.docTime,
        create: AssetIndex.create,
    };
}
