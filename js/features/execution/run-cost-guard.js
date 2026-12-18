import { estimateReferenceCost, roundReferenceCost } from './reference-pricing.js';

export function normalizeRunCostLimits(value = {}) {
    const maxCalls = Number.isSafeInteger(value?.maxCalls) && value.maxCalls >= 0 ? value.maxCalls : null;
    const amounts = Object.fromEntries(Object.entries(value?.amounts || {}).filter(([currency, amount]) =>
        /^[A-Z]{3}$/.test(currency) && typeof amount === 'number' && Number.isFinite(amount) && amount >= 0));
    return { maxCalls, amounts };
}

export function costGuardReasons(estimate, limits, { batch = false } = {}) {
    if (!estimate) return [];
    const { maxCalls, amounts } = normalizeRunCostLimits(limits);
    const reasons = batch ? ['批量矩阵实验需确认'] : [];
    if (maxCalls !== null && (estimate.calls > maxCalls || estimate.unknownCalls)) reasons.push('调用次数超出阈值或有未知部分');
    for (const [currency, threshold] of Object.entries(amounts)) {
        const unknown = estimate.rows.some(row => row.unknown.some(cost => cost.currency === null || cost.currency === currency));
        if ((estimate.totals[currency] ?? 0) > threshold || unknown) reasons.push(`${currency} 费用超出阈值或有未知部分`);
    }
    return reasons;
}

export function createRunCostGuard({ estimate, limits, authorize, batch = false }) {
    const config = normalizeRunCostLimits(limits);
    const rows = [];
    const totals = {};
    const confirmed = { calls: 0, totals: {}, unknownCurrencies: new Set() };
    let explicitlyConfirmed = false, stopped = false, calls = 0, queue = Promise.resolve();
    const aggregate = () => ({ calls, totals: { ...totals }, rows: rows.slice(), unknownCalls: 0, unknownCosts: rows.filter(row => row.unknown.length).length });
    const acceptRange = approved => {
        explicitlyConfirmed = true;
        confirmed.calls = Math.max(confirmed.calls, approved.calls);
        for (const [currency, amount] of Object.entries(approved.totals)) confirmed.totals[currency] = Math.max(confirmed.totals[currency] || 0, amount);
        for (const row of approved.rows) for (const cost of row.unknown) confirmed.unknownCurrencies.add(cost.currency);
    };
    const ask = async (next, reasons) => {
        if (!await authorize(next, reasons)) {
            stopped = true;
            throw new Error('用户取消超出运行成本确认范围的调用');
        }
        acceptRange(next);
    };
    return {
        async start() {
            const reasons = costGuardReasons(estimate, config, { batch });
            if (reasons.length) await ask(estimate, reasons);
        },
        beforeSubmission(model, provider, settings = {}, usage = { request: 1 }) {
            const reservation = queue.then(async () => {
                if (stopped) throw new Error('运行成本确认已取消');
                const cost = estimateReferenceCost(model?.referencePrices, provider?.id, settings, usage);
                const row = { modelId: model?.id, providerId: provider?.id, calls: 1, ...cost };
                const next = aggregate(); next.calls++;
                next.rows.push(row);
                for (const [currency, amount] of Object.entries(cost.totals)) next.totals[currency] = roundReferenceCost((next.totals[currency] || 0) + amount);
                const reasons = costGuardReasons(next, config).filter(() => !explicitlyConfirmed);
                if (explicitlyConfirmed) {
                    if (next.calls > confirmed.calls) reasons.push('新增调用超出已确认范围');
                    for (const [currency, amount] of Object.entries(next.totals)) if (amount > (confirmed.totals[currency] || 0)) reasons.push(`${currency} 费用超出已确认范围`);
                    if (cost.unknown.some(item => !confirmed.unknownCurrencies.has(item.currency))) reasons.push('新增未知费用超出已确认范围');
                }
                if (reasons.length) await ask(next, reasons);
                calls = next.calls;
                Object.assign(totals, next.totals);
                rows.push(row);
            });
            queue = reservation.catch(() => {});
            return reservation;
        }
    };
}

export function requestCostUsage(node, model) {
    const data = { ...node?.data, ...node };
    const task = model?.taskType;
    const duration = Number(data.protocolParams?.duration ?? data.doubaoDuration ?? data.duration);
    return { settings: { resolution: data.protocolParams?.resolution ?? data.resolution, aspectRatio: data.protocolParams?.size ?? data.aspectRatio ?? data.aspect, quality: data.quality },
        usage: { request: 1, ...(task === 'image' ? { image: 1 } : {}), ...(task === 'video' && duration > 0 ? { videoSecond: duration } : {}) } };
}
