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
const LOG_RANKING = false; // the dev branch turns this on

let sourceAssets = [];

function setSourceAssets(ids) {
    sourceAssets = Array.isArray(ids) ? [...new Set(ids)] : [];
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
        if ((left.score || 0) !== (right.score || 0)) return (right.score || 0) - (left.score || 0);
        if (left.tier !== right.tier) return left.tier - right.tier;
        const leftGap = Math.abs(queryLength - left.text.length);
        const rightGap = Math.abs(queryLength - right.text.length);
        if (leftGap !== rightGap) return leftGap - rightGap;
        return left.text < right.text ? -1 : left.text > right.text ? 1 : 0;
    });
}

/*
 * Sort keys, in order: score (2 exact source asset, 1 shared symbol word,
 * 0 none), tier (0 whole word, 1 word prefix, 2 inside a word), the gap
 * between the query length and the result length, then the result text.
 * Logged for browser debugging so a surprising order can be explained.
 */
function logRanking(kind, term, queryLength, entries, sources) {
    if (!LOG_RANKING || typeof window === "undefined" || typeof console === "undefined") return;
    const payload = {
        kind,
        query: term,
        queryLength,
        sortedBy: "score desc, tier asc, length gap asc, text asc",
        rows: entries.map((entry, i) => ({
            rank: i + 1,
            label: entry.result.label,
            score: entry.score || 0,
            tier: entry.tier,
            length: entry.text.length,
            gap: Math.abs(queryLength - entry.text.length),
        })),
    };
    if (sources) payload.sources = sources;
    console.log(`[search:${kind}]`, payload);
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
    const length = term.trim().length;
    const sorted = ranked(entries, length);
    logRanking("feeds", term.trim(), length, sorted);
    return sorted.map((entry) => entry.result);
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

/*
 * Pools whose base is already in the sources rank above the rest: an exact
 * source asset (score 2), then a base that shares a symbol word with one
 * (score 1). A feed's quote is BTS, so the app adds 1.3.0 for feed sources.
 */
function sourceContext() {
    const ids = new Set(sourceAssets);
    const words = new Set();
    for (const id of ids) {
        const asset = index().assets.get(id);
        if (asset) for (const word of wordsOf(asset.symbol)) words.add(word);
    }
    return { ids, words };
}

function baseScore(pool, context) {
    if (context.ids.has(pool.a)) return 2;
    if (wordsOf(symbolOf(pool.a)).some((word) => context.words.has(word))) return 1;
    return 0;
}

function searchForPool(term) {
    const trimmed = term.trim();
    if (POOL_ID.test(trimmed)) {
        const pool = index().pools.get(trimmed);
        return pool ? [poolResult(trimmed, pool)] : [];
    }
    const parts = queryParts(trimmed);
    if (!parts.length) return [];
    const context = sourceContext();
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
            score: baseScore(pool, context),
            result: poolResult(poolId, pool),
        });
    }
    const sorted = ranked(entries, trimmed.length);
    logRanking("pools", trimmed, trimmed.length, sorted, sourceAssets.map((id) => `${symbolOf(id)} (${id})`));
    return sorted.map((entry) => entry.result);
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
        setSourceAssets,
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
        setSourceAssets,
        resolveSymbol,
        resolveSymbolById,
        searchForBook,
        searchForFeed,
        searchForPool,
        searchAll,
    };
}
