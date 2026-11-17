/*
 * Auto-invert: a market can be quoted as a price or its reciprocal, and both
 * are valid. Prices plot on a log axis, so inverting a price flips the sign
 * of log10(price). A newly added source that sits entirely outside the
 * chart's current price range is probably quoted the other way round when its
 * reciprocal lands inside that range.
 */
function rangeLog10(values) {
    let min = Infinity;
    let max = -Infinity;
    for (const value of values) {
        if (!Number.isFinite(value) || value <= 0) continue;
        const log = Math.log10(value);
        if (log < min) min = log;
        if (log > max) max = log;
    }
    return min <= max ? { min, max } : null;
}

function overlaps(a, b) {
    return a.min <= b.max && b.min <= a.max;
}

/*
 * Keep the source as-is when its range already intersects the chart.
 * Otherwise invert when the flipped range does. If neither orientation fits,
 * an inversion would not help, so leave the source alone.
 */
function shouldInvert(chart, source) {
    if (!chart || !source) return false;
    if (overlaps(chart, source)) return false;
    return overlaps(chart, { min: -source.max, max: -source.min });
}

if (typeof window !== "undefined") {
    window.AutoInvert = { rangeLog10, shouldInvert };
}
if (typeof module !== "undefined" && module.exports) {
    module.exports = { rangeLog10, shouldInvert };
}
