/*
 * Left-sidebar search: per-search Elasticsearch queries with a small
 * symbol→asset-ID cache. No RPC, no one-time index load.
 * Uses OverlayData (from data.js; in shared scope in browser, injected in Node).
 */
if (typeof window === "undefined") {
    global.OverlayData = require("./data.js");
}

const SYMBOL_CACHE = new Map(); // symbol -> { id, precision }

async function resolveSymbol(symbol) {
    // The core asset BTS has no asset_create operation; hard-code it.
    if (symbol === "BTS") {
        const entry = { id: "1.3.0", precision: 5 };
        SYMBOL_CACHE.set(symbol, entry);
        return entry;
    }
    if (SYMBOL_CACHE.has(symbol)) return SYMBOL_CACHE.get(symbol);
    const response = await OverlayData.fetchES({
        size: 1,
        _source: ["operation_history.op_object.symbol", "operation_history.op_object.precision",
            "operation_history.operation_result_object.data_string"],
        query: {
            bool: {
                filter: [
                    { match: { operation_type: "10" } },
                    { term: { "operation_history.op_object.symbol.keyword": symbol } },
                ],
            },
        },
    });
    const hit = response.hits.hits[0];
    if (!hit) return null;
    const op = hit._source.operation_history.op_object;
    const result = hit._source.operation_history.operation_result_object;
    const entry = { id: result && result.data_string ? result.data_string : null, precision: op.precision };
    SYMBOL_CACHE.set(symbol, entry);
    return entry;
}

async function resolveSymbols(symbols) {
    const entries = await Promise.all(symbols.map((s) => resolveSymbol(s)));
    return Object.fromEntries(symbols.map((s, i) => [s, entries[i]]));
}

function splitTerm(term) {
    return term.split(/[: ]+/).map((t) => t.replace(/\.+$/, "")).filter((t) => t !== "");
}

function searchResult(label, kind, descriptor) {
    return { label, kind, descriptor };
}

async function searchForBook(term) {
    const terms = splitTerm(term);
    if (terms.length !== 2) return [];
    const [a, b] = terms;
    const resolved = await resolveSymbols([a, b]);
    if (!resolved[a] || !resolved[b] || !resolved[a].id || !resolved[b].id) return [];
    return [searchResult(`${a}:${b}`, "books", {
        kind: "books",
        dataType: "fills",
        assetA: resolved[a].id,
        assetB: resolved[b].id,
        key: `${a}:${b}`,
    })];
}

async function searchForFeed(term) {
    const entry = await resolveSymbol(term);
    if (!entry || !entry.id) return [];
    return [searchResult(term, "feeds", {
        kind: "feeds",
        dataType: "feed",
        assetId: entry.id,
        key: term,
    })];
}

function poolMustClause(assetAId, assetBId) {
    return {
        bool: {
            must: [
                { term: { "operation_history.operation_result_object.data_object.paid.asset_id.keyword": assetAId } },
                { term: { "operation_history.operation_result_object.data_object.received.asset_id.keyword": assetBId } },
            ],
        },
    };
}

async function searchForPoolByAssets(assetAId, assetBId) {
    const response = await OverlayData.fetchES({
        size: 50,
        _source: ["operation_history.op_object", "operation_history.operation_result_object"],
        query: {
            bool: {
                filter: [
                    { match: { operation_type: "63" } },
                    {
                        bool: {
                            should: [
                                poolMustClause(assetAId, assetBId),
                                poolMustClause(assetBId, assetAId),
                            ],
                            minimum_should_match: 1,
                        },
                    },
                ],
            },
        },
    });
    const results = [];
    const seen = new Set();
    for (const hit of response.hits.hits) {
        const op = hit._source.operation_history.op_object;
        const dob = hit._source.operation_history.operation_result_object?.data_object;
        if (seen.has(op.pool)) continue;
        seen.add(op.pool);
        const aEntry = await resolveSymbolById(dob?.paid?.[0]?.asset_id);
        const bEntry = await resolveSymbolById(dob?.received?.[0]?.asset_id);
        const key = `${aEntry?.symbol ?? dob?.paid?.[0]?.asset_id}:${bEntry?.symbol ?? dob?.received?.[0]?.asset_id}`;
        results.push(searchResult(`${key} (${op.pool.split('.').pop()})`, "pools", {
            kind: "pools",
            dataType: "pool",
            poolId: op.pool,
            assetA: dob?.paid?.[0]?.asset_id,
            assetB: dob?.received?.[0]?.asset_id,
            key,
        }));
    }
    return results;
}

async function resolveSymbolById(assetId) {
    if (!assetId) return null;
    if (assetId === "1.3.0") {
        return { id: "1.3.0", precision: 5, symbol: "BTS" };
    }
    try {
        const response = await OverlayData.fetchES({
            size: 1,
            _source: ["operation_history.op_object.symbol", "operation_history.op_object.precision", "operation_history.operation_result_object.data_string"],
            query: {
                bool: {
                    filter: [
                        { match: { operation_type: "10" } },
                        { term: { "operation_history.operation_result_object.data_string": assetId } },
                    ],
                },
            },
        });
        const hit = response.hits.hits[0];
        if (!hit) return null;
        const op = hit._source.operation_history.op_object;
        const result = hit._source.operation_history.operation_result_object;
        const entry = { id: result.data_string, precision: op.precision, symbol: op.symbol };
        return entry;
    } catch (e) {
        return null;
    }
}

async function searchForPool(term) {
    const terms = splitTerm(term);
    const results = [];

    if (terms.length === 1) {
        const maybePoolId = terms[0];
        if (/^\d+\.\d+\.\d+$/.test(maybePoolId)) {
            // Resolve the pool's asset pair from its swap history.
            const response = await OverlayData.fetchES({
                size: 1,
                _source: ["operation_history.op_object", "operation_history.operation_result_object"],
                query: {
                    bool: {
                        filter: [
                            { match: { operation_type: "63" } },
                            { term: { "operation_history.op_object.pool.keyword": maybePoolId } },
                        ],
                    },
                },
            });
            const hit = response.hits.hits[0];
            let assetAId = null;
            let assetBId = null;
            if (hit) {
                const dob = hit._source.operation_history.operation_result_object?.data_object;
                assetAId = dob?.paid?.[0]?.asset_id;
                assetBId = dob?.received?.[0]?.asset_id;
            }
            const aEntry = assetAId ? await resolveSymbolById(assetAId) : null;
            const bEntry = assetBId ? await resolveSymbolById(assetBId) : null;
            const key = `${aEntry?.symbol ?? assetAId}:${bEntry?.symbol ?? assetBId}`;
            results.push(searchResult(`${key} (${maybePoolId.split('.').pop()})`, "pools", {
                kind: "pools",
                dataType: "pool",
                poolId: maybePoolId,
                assetA: assetAId,
                assetB: assetBId,
                key,
            }));
        } else {
            const entry = await resolveSymbol(terms[0]);
            if (!entry || !entry.id) return [];
            const response = await OverlayData.fetchES({
                size: 50,
                _source: ["operation_history.op_object", "operation_history.operation_result_object"],
                query: {
                    bool: {
                        filter: [
                            { match: { operation_type: "63" } },
                            {
                                bool: {
                                    should: [
                                        { term: { "operation_history.operation_result_object.data_object.paid.asset_id.keyword": entry.id } },
                                        { term: { "operation_history.operation_result_object.data_object.received.asset_id.keyword": entry.id } },
                                    ],
                                    minimum_should_match: 1,
                                },
                            },
                        ],
                    },
                },
            });
            const seen = new Set();
            for (const hit of response.hits.hits) {
                const op = hit._source.operation_history.op_object;
                const dob = hit._source.operation_history.operation_result_object?.data_object;
                if (seen.has(op.pool)) continue;
                seen.add(op.pool);
                const aEntry = await resolveSymbolById(dob?.paid?.[0]?.asset_id);
                const bEntry = await resolveSymbolById(dob?.received?.[0]?.asset_id);
                const key = `${aEntry?.symbol ?? dob?.paid?.[0]?.asset_id}:${bEntry?.symbol ?? dob?.received?.[0]?.asset_id}`;
                results.push(searchResult(`${key} (${op.pool.split('.').pop()})`, "pools", {
                    kind: "pools",
                    dataType: "pool",
                    poolId: op.pool,
                    assetA: dob?.paid?.[0]?.asset_id,
                    assetB: dob?.received?.[0]?.asset_id,
                    key,
                }));
            }
        }
    } else if (terms.length === 2) {
        const [a, b] = terms;
        const resolved = await resolveSymbols([a, b]);
        if (!resolved[a] || !resolved[b] || !resolved[a].id || !resolved[b].id) return [];
        return searchForPoolByAssets(resolved[a].id, resolved[b].id);
    }
    return results;
}

async function searchAll(term) {
    const [books, feeds, pools] = await Promise.all([
        searchForBook(term).catch(() => []),
        searchForFeed(term).catch(() => []),
        searchForPool(term).catch(() => []),
    ]);
    return { books, feeds, pools };
}

if (typeof window !== "undefined") {
    window.Search = {
        resolveSymbol,
        resolveSymbolById,
        searchForBook,
        searchForFeed,
        searchForPool,
        searchAll,
    };
}
if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        resolveSymbol,
        resolveSymbolById,
        searchForBook,
        searchForFeed,
        searchForPool,
        searchAll,
    };
}
