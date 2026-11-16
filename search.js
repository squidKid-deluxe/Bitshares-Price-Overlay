/*
 * Left-sidebar search: synchronous lookups against the local asset and pool
 * index built by asset-index.js. No network calls, no symbol→asset-ID cache.
 * Uses window.AssetIndex in the browser and global.AssetIndex in Node.
 */
if (typeof window === "undefined") {
    global.AssetIndex = global.AssetIndex || require("./asset-index.js");
}

function index() {
    return typeof window !== "undefined" ? window.AssetIndex : global.AssetIndex;
}

function splitTerm(term) {
    return term.split(/[: ]+/).map((t) => t.replace(/\.+$/, "")).filter((t) => t !== "");
}

function searchResult(label, kind, descriptor) {
    return { label, kind, descriptor };
}

function resolveSymbol(term) {
    const trimmed = term.trim();
    if (!trimmed) return null;
    const byId = index().assets.get(trimmed);
    if (byId) return { id: trimmed, symbol: byId.symbol, precision: byId.precision };
    const id = index().bySymbol.get(trimmed.toLowerCase());
    if (!id) return null;
    const asset = index().assets.get(id);
    if (!asset) return null;
    return { id, symbol: asset.symbol, precision: asset.precision };
}

function resolveSymbolById(id) {
    if (!id) return null;
    const asset = index().assets.get(id);
    if (!asset) return null;
    return { id, symbol: asset.symbol, precision: asset.precision };
}

function searchForBook(term) {
    const terms = splitTerm(term);
    if (terms.length !== 2) return [];
    const a = resolveSymbol(terms[0]);
    const b = resolveSymbol(terms[1]);
    if (!a || !b || a.id === b.id) return [];
    const key = `${a.symbol}:${b.symbol}`;
    return [searchResult(key, "books", {
        kind: "books",
        dataType: "fills",
        assetA: a.id,
        assetB: b.id,
        key,
    })];
}

function searchForFeed(term) {
    const entry = resolveSymbol(term);
    if (!entry) return [];
    return [searchResult(entry.symbol, "feeds", {
        kind: "feeds",
        dataType: "feed",
        assetId: entry.id,
        key: entry.symbol,
    })];
}

function symbolOf(assetId) {
    const asset = index().assets.get(assetId);
    return asset ? asset.symbol : assetId;
}

function poolNumber(poolId) {
    return Number(poolId.split(".")[2]);
}

function poolResult(poolId, pool) {
    const a = symbolOf(pool.a);
    const b = symbolOf(pool.b);
    const key = `${a}:${b}`;
    return searchResult(`${key} (${poolNumber(poolId)})`, "pools", {
        kind: "pools",
        dataType: "pool",
        poolId,
        assetA: pool.a,
        assetB: pool.b,
        key,
    });
}

function searchForPool(term) {
    const terms = splitTerm(term);
    if (terms.length !== 1 && terms.length !== 2) return [];

    const results = [];
    if (terms.length === 1) {
        const maybePoolId = terms[0];
        if (/^1\.19\.\d+$/.test(maybePoolId)) {
            const pool = index().pools.get(maybePoolId);
            if (pool) results.push(poolResult(maybePoolId, pool));
        } else {
            const entry = resolveSymbol(maybePoolId);
            if (!entry) return [];
            for (const [poolId, pool] of index().pools) {
                if (pool.a === entry.id || pool.b === entry.id) {
                    results.push(poolResult(poolId, pool));
                }
            }
        }
    } else {
        const a = resolveSymbol(terms[0]);
        const b = resolveSymbol(terms[1]);
        if (!a || !b) return [];
        for (const [poolId, pool] of index().pools) {
            const forward = pool.a === a.id && pool.b === b.id;
            const reverse = pool.a === b.id && pool.b === a.id;
            if (forward || reverse) results.push(poolResult(poolId, pool));
        }
    }

    results.sort((left, right) => {
        const leftKey = left.descriptor.key;
        const rightKey = right.descriptor.key;
        if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
        return poolNumber(left.descriptor.poolId) - poolNumber(right.descriptor.poolId);
    });
    return results.slice(0, 50);
}

function searchAll(term) {
    const buckets = {};
    for (const [name, fn] of [["books", searchForBook], ["feeds", searchForFeed], ["pools", searchForPool]]) {
        try {
            buckets[name] = fn(term);
        } catch (e) {
            buckets[name] = [];
        }
    }
    return buckets;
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
