/*
 * Left-sidebar search: synchronous lookups against the local asset and pool
 * index built by asset-index.js. Feeds and pools match every whitespace
 * separated query part against the words of the indexed string, where words
 * are split on ":" and ".". Feeds only list market-pegged assets, the ones
 * that can have settlement price feeds. Books stay exact-pair until their
 * matching rules are settled.
 */
if (typeof window === "undefined") {
    global.AssetIndex = global.AssetIndex || require("./asset-index.js");
}

const POOL_ID = /^1\.19\.\d+$/;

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

function wordsOf(text) {
    return String(text).toLowerCase().split(/[:.]+/).filter((word) => word !== "");
}

/*
 * Whitespace separates AND terms. A term that is a live asset id pins that
 * exact asset, so "1.3.5650" does not spill into sibling symbols. A live pool
 * id pins the pool. Every other term splits on ":" and "." into words.
 */
function queryParts(term) {
    const parts = [];
    for (const raw of term.trim().toLowerCase().split(/\s+/)) {
        if (!raw) continue;
        if (index().assets.has(raw)) {
            parts.push({ assetId: raw });
        } else if (POOL_ID.test(raw)) {
            parts.push({ poolId: raw });
        } else {
            for (const word of wordsOf(raw)) parts.push({ word });
        }
    }
    return parts;
}

function matchesParts(parts, entry) {
    for (const part of parts) {
        if (part.assetId) {
            if (!entry.assetIds.includes(part.assetId)) return false;
        } else if (part.poolId) {
            if (part.poolId !== entry.poolId) return false;
        } else if (!entry.words.some((word) => word.includes(part.word))) {
            return false;
        }
    }
    return true;
}

// 0: an exact id or whole word, 1: a part starts a word, 2: inside a word.
function matchTier(parts, entry) {
    let tier = 2;
    for (const part of parts) {
        if (part.assetId || part.poolId) return 0;
        for (const word of entry.words) {
            if (!word.includes(part.word)) continue;
            if (word === part.word) return 0;
            if (word.startsWith(part.word)) tier = 1;
        }
    }
    return tier;
}

function ranked(entries, queryLength) {
    return entries.sort((left, right) => {
        if (left.tier !== right.tier) return left.tier - right.tier;
        const leftGap = Math.abs(queryLength - left.text.length);
        const rightGap = Math.abs(queryLength - right.text.length);
        if (leftGap !== rightGap) return leftGap - rightGap;
        return left.text < right.text ? -1 : left.text > right.text ? 1 : 0;
    });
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
    const parts = queryParts(term);
    if (!parts.length) return [];
    const entries = [];
    for (const [id, asset] of index().assets) {
        if (!asset.isMpa) continue;
        const entry = {
            text: asset.symbol,
            words: wordsOf(asset.symbol),
            assetIds: [id],
        };
        if (!matchesParts(parts, entry)) continue;
        entries.push({
            text: entry.text,
            tier: matchTier(parts, entry),
            result: searchResult(asset.symbol, "feeds", {
                kind: "feeds",
                dataType: "feed",
                assetId: id,
                key: asset.symbol,
            }),
        });
    }
    return ranked(entries, term.trim().length).map((entry) => entry.result);
}

function symbolOf(assetId) {
    const asset = index().assets.get(assetId);
    return asset ? asset.symbol : assetId;
}

function poolText(poolId, pool) {
    return `${symbolOf(pool.a)}:${symbolOf(pool.b)}:${poolId}`;
}

function poolResult(poolId, pool) {
    const a = symbolOf(pool.a);
    const b = symbolOf(pool.b);
    const key = `${a}:${b}`;
    return searchResult(`${key} (${Number(poolId.split(".")[2])})`, "pools", {
        kind: "pools",
        dataType: "pool",
        poolId,
        assetA: pool.a,
        assetB: pool.b,
        key,
    });
}

function searchForPool(term) {
    const trimmed = term.trim();
    if (POOL_ID.test(trimmed)) {
        const pool = index().pools.get(trimmed);
        return pool ? [poolResult(trimmed, pool)] : [];
    }
    const parts = queryParts(trimmed);
    if (!parts.length) return [];
    const entries = [];
    for (const [poolId, pool] of index().pools) {
        const text = poolText(poolId, pool);
        const entry = {
            text,
            words: wordsOf(text),
            poolId,
            assetIds: [pool.a, pool.b],
        };
        if (!matchesParts(parts, entry)) continue;
        entries.push({
            text,
            tier: matchTier(parts, entry),
            result: poolResult(poolId, pool),
        });
    }
    return ranked(entries, trimmed.length).map((entry) => entry.result);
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
