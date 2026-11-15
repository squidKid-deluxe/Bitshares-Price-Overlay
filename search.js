/*
 * Left-sidebar search: one-time asset/pool index load, then client-side
 * filtering. The index is built from Elasticsearch (op type 59 pools,
 * op type 10 assets) plus RPC getObjects for the full object data, and
 * cached in localStorage. Search itself never touches ES or RPC again.
 */
const OverlayData = require("./data.js");
const { GrapheneRPCPool } = require("./graphene-rpc.js");

const RPC_NODES = [
    "wss://api.bitshares.dev/wss",
    "wss://newyork.bitshares.im/wss",
    "wss://api.bts.mobi/wss",
];

let assetList = [];
let assetBySymbol = {};
let poolList = {};
let ready = null;
let rpc = null;

function hasLocalStorage() {
    return typeof localStorage !== "undefined" && localStorage !== null;
}

function getCached() {
    if (!hasLocalStorage()) return null;
    try {
        const raw = localStorage.getItem("objectCache");
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function setCached(cache) {
    if (!hasLocalStorage()) return;
    try {
        localStorage.setItem("objectCache", JSON.stringify(cache));
    } catch (e) {
        // ignore quota errors
    }
}

async function getNewestIndex(type) {
    const field = type === "pool"
        ? "operation_history.operation_result_object.data_object.new_objects"
        : "operation_history.operation_result_object.data_string";
    const opType = type === "pool" ? "59" : "10";
    const response = await OverlayData.fetchES({
        track_total_hits: true,
        sort: [{ "block_data.block_time": { order: "desc" } }],
        fields: [{ field: field }],
        size: 1,
        _source: false,
        query: {
            bool: {
                filter: [
                    {
                        bool: {
                            should: [{ match: { operation_type: opType } }],
                            minimum_should_match: 1,
                        },
                    },
                    { exists: { field: "operation_history.operation_result" } },
                ],
            },
        },
    });
    const latest = response.hits.hits[0].fields[field][0];
    return parseInt(latest.split(".")[2], 10);
}

async function rpcGetObjects(ids) {
    if (!ids.length) return {};
    if (!rpc) rpc = new GrapheneRPCPool({ nodes: RPC_NODES });
    return rpc.getObjects(ids);
}

async function maxKnownIndex(cache, prefix) {
    const keys = Object.keys(cache).filter((k) => k.startsWith(prefix));
    if (!keys.length) return 0;
    return Math.max(...keys.map((k) => parseInt(k.split(".")[2], 10)));
}

async function loadIndex() {
    const latestPoolIndex = await getNewestIndex("pool");
    const latestAssetIndex = await getNewestIndex("asset");

    let cache = getCached() || {};

    const knownPoolIndex = await maxKnownIndex(cache, "1.19.");
    const allPoolIds = Array.from(
        { length: latestPoolIndex + 2 - knownPoolIndex },
        (_, i) => `1.19.${i + knownPoolIndex}`
    );
    const validIds = await rpcGetObjects(allPoolIds);

    const knownAssetIndex = await maxKnownIndex(cache, "1.3.");
    const allAssetIds = Array.from(
        { length: latestAssetIndex + 2 - knownAssetIndex },
        (_, i) => `1.3.${i + knownAssetIndex}`
    );
    const fetchedIds = { ...validIds, ...(await rpcGetObjects(allAssetIds)) };

    const newCache = Object.fromEntries(
        Object.entries(fetchedIds).map(([key, value]) => {
            if (key.startsWith("1.3.")) {
                return [key, { id: value.id, precision: value.precision, symbol: value.symbol }];
            }
            return [key, { id: value.id, asset_a: value.asset_a, asset_b: value.asset_b }];
        })
    );

    const merged = { ...cache, ...newCache };
    setCached(merged);

    assetList = [];
    assetBySymbol = {};
    poolList = {};

    for (const object of Object.values(merged)) {
        if (object.id && object.id.startsWith("1.3.") && object.symbol) {
            assetList.push(object.symbol);
            assetBySymbol[object.symbol] = { id: object.id, precision: object.precision };
        }
    }
    for (const [poolId, pool] of Object.entries(merged)) {
        if (pool.id && pool.id.startsWith("1.19.") && pool.asset_a && pool.asset_b) {
            const a = merged[pool.asset_a];
            const b = merged[pool.asset_b];
            if (a && a.symbol && b && b.symbol) {
                poolList[poolId] = [a.symbol, b.symbol];
            }
        }
    }
}

function indexReady() {
    if (ready) return ready;
    ready = (async () => {
        await loadIndex();
    })();
    return ready;
}

function searchForAsset(term) {
    const terms = term.includes(" ") ? term.split(" ") : [term];
    const results = [];
    for (const asset of assetList) {
        if (terms.every((t) => asset.includes(t))) results.push(asset);
    }
    results.sort();
    return results;
}

function searchForBook(term) {
    const usesColon = term.includes(":");
    const terms = term.split(/[: ]+/).map((t) => t.replace(/\.+$/, "")).filter((t) => t !== "");
    const results = [];
    if (terms.length === 2) {
        const [a, b] = terms;
        const assetA = assetBySymbol[a];
        const assetB = assetBySymbol[b];
        if (assetA && assetB) {
            results.push({
                label: `${a}:${b}`,
                kind: "books",
                descriptor: {
                    kind: "books",
                    dataType: "fills",
                    assetA: assetA.id,
                    assetB: assetB.id,
                    key: `${a}:${b}`,
                },
            });
        }
    }
    return results;
}

function searchForFeed(term) {
    const results = [];
    for (const asset of assetList) {
        if (asset.includes(term)) {
            const info = assetBySymbol[asset];
            results.push({
                label: asset,
                kind: "feeds",
                descriptor: {
                    kind: "feeds",
                    dataType: "feed",
                    assetId: info.id,
                    key: asset,
                },
            });
        }
    }
    results.sort();
    return results;
}

function searchForPool(term) {
    const usesColon = term.includes(":");
    const terms = term.split(/[: ]+/).map((t) => t.replace(/\.+$/, "")).filter((t) => t !== "");
    const results = [];
    if (terms.length > 1) {
        if (usesColon) {
            const [left, right] = terms;
            for (const [poolId, pool] of Object.entries(poolList)) {
                if (pool[0].includes(left) && pool[1].includes(right)) {
                    results.push(makePoolResult(poolId, pool));
                }
            }
        } else {
            const [term1, term2] = terms;
            for (const [poolId, pool] of Object.entries(poolList)) {
                if (
                    (pool[0].includes(term1) && pool[1].includes(term2)) ||
                    (pool[0].includes(term2) && pool[1].includes(term1))
                ) {
                    results.push(makePoolResult(poolId, pool));
                }
            }
        }
    } else if (terms.length === 1) {
        for (const [poolId, pool] of Object.entries(poolList)) {
            if (pool[0].includes(terms[0]) || pool[1].includes(terms[0])) {
                results.push(makePoolResult(poolId, pool));
            }
        }
    }
    results.sort((a, b) => a.label.localeCompare(b.label));
    return results;
}

function makePoolResult(poolId, pool) {
    const aInfo = assetBySymbol[pool[0]];
    const bInfo = assetBySymbol[pool[1]];
    return {
        label: poolId,
        kind: "pools",
        descriptor: {
            kind: "pools",
            dataType: "pool",
            poolId,
            assetA: aInfo ? aInfo.id : null,
            assetB: bInfo ? bInfo.id : null,
            key: `${pool[0]}:${pool[1]}`,
        },
    };
}

module.exports = {
    indexReady,
    searchForAsset,
    searchForBook,
    searchForFeed,
    searchForPool,
    get assetList() { return assetList; },
    get assetBySymbol() { return assetBySymbol; },
    get poolList() { return poolList; },
};
