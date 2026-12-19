export const REFERENCE_PRICE_UNITS = Object.freeze({
    request: '每次模型调用', image: '每张图片', videoSecond: '每秒视频',
    inputToken: '每百万输入 Token', outputToken: '每百万输出 Token'
});
export const REFERENCE_PRICE_CONDITIONS = Object.freeze({ resolution: '分辨率', quality: '质量', aspectRatio: '宽高比' });

export function normalizeReferencePrices(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error('参考单价必须是列表');
    const seen = new Set();
    return value.map(row => {
        const currency = String(row?.currency || '').trim().toUpperCase();
        if (!row || typeof row.providerId !== 'string' || !row.providerId || !/^[A-Z]{3}$/.test(currency) ||
            !Object.hasOwn(REFERENCE_PRICE_UNITS, row.unit) || typeof row.amount !== 'number' || !Number.isFinite(row.amount) || row.amount < 0) {
            throw new Error('供应商、币种、计价单位或参考单价无效');
        }
        const conditions = row.conditions ?? {};
        if (!conditions || typeof conditions !== 'object' || Array.isArray(conditions) || Object.entries(conditions).some(([key, setting]) =>
            !Object.hasOwn(REFERENCE_PRICE_CONDITIONS, key) || typeof setting !== 'string' || !setting.trim())) {
            throw new Error('参考单价的计价条件无效');
        }
        const orderedConditions = Object.fromEntries(Object.entries(conditions).sort(([left], [right]) => left.localeCompare(right)));
        const identity = JSON.stringify([row.providerId, currency, row.unit, orderedConditions]);
        if (seen.has(identity)) throw new Error('参考单价存在重复计价条件');
        seen.add(identity);
        return { providerId: row.providerId, currency, unit: row.unit, amount: row.amount, conditions: orderedConditions };
    });
}

export function roundReferenceCost(value) {
    return Number(value.toPrecision(12));
}

export function applicableReferencePrices(prices, providerId, settings) {
    const groups = new Map();
    for (const price of normalizeReferencePrices(prices).filter(row => row.providerId === providerId)) {
        const key = `${price.currency}:${price.unit}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(price);
    }
    return Array.from(groups.values(), group => {
        const matches = group.filter(price => Object.entries(price.conditions).every(([key, value]) => String(settings[key] ?? '') === value));
        matches.sort((left, right) => Object.keys(right.conditions).length - Object.keys(left.conditions).length);
        const selected = matches[0];
        const ambiguous = matches[1] && Object.keys(matches[1].conditions).length === Object.keys(selected.conditions).length;
        return { currency: group[0].currency, unit: group[0].unit, price: ambiguous ? null : selected || null,
            ...(ambiguous ? { reason: 'ambiguous-condition' } : !selected ? { reason: 'unmatched-condition' } : {}) };
    });
}

export function estimateReferenceCost(prices, providerId, settings, usage) {
    let rules;
    try { rules = applicableReferencePrices(prices, providerId, settings); }
    catch { return { totals: {}, unknown: [{ currency: null, unit: null, reason: 'invalid-price' }] }; }
    return estimateReferenceCostFromRules(rules, usage);
}

export function estimateReferenceCostFromRules(rules, usage) {
    const totals = {}, unknown = [];
    if (!rules.length) unknown.push({ currency: null, unit: null, reason: 'missing-price' });
    for (const { currency, unit, price, reason } of rules) {
        const quantity = usage[unit];
        if (!price || (!Number.isFinite(quantity) && price.amount !== 0)) {
            unknown.push({ currency, unit, reason: reason || 'unknown-quantity' });
            continue;
        }
        const divisor = unit === 'inputToken' || unit === 'outputToken' ? 1_000_000 : 1;
        const cost = price.amount === 0 ? 0 : price.amount * quantity / divisor;
        totals[currency] = roundReferenceCost((totals[currency] || 0) + cost);
    }
    return { totals, unknown };
}
