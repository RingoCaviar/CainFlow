import { check } from '../contracts/values.js';
import { TransportError } from '../transport/frames.js';

export const systemClock = {
    now: () => Date.now(),
    random: () => Math.random(),
    sleep(ms, signal) {
        return new Promise((resolve, reject) => {
            const abort = () => {
                clearTimeout(timer);
                reject(new TransportError('cancelled'));
            };
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', abort);
                resolve();
            }, ms);
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
        });
    }
};

function retryAfter(value, now) {
    if (!value || typeof value !== 'string') return 0;
    if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

export function retryDelay(error, record, retry, clock, deadline, expires) {
    if (!(error instanceof TransportError) || record.partial || error.code === 'cancelled') return;
    const safe = error.delivery === 'not_sent' &&
        ['dns_temporary', 'connection', 'connect_timeout'].includes(error.code);
    const guarded = error.delivery === 'response_received' && error.code === 'http' &&
        [429, 502, 503, 504].includes(error.status) && expires !== undefined;
    if (!safe && !guarded) return;
    const now = clock.now();
    const backoff = Math.round(1000 * 2 ** retry * (0.8 + clock.random() * 0.4));
    const delay = Math.max(backoff, retryAfter(error.retryAfter, now));
    if (delay > 30000 || now + delay >= deadline || (expires !== undefined && now + delay >= expires)) return;
    return delay;
}

export function createBudget(options) {
    const limits = { requests: 16, attempts: 48, corrections: 1, upload: 16, poll: 120, download: 16,
        concurrency: 4, ...options };
    const counters = { requests: 0, attempts: 0, corrections: 0, upload: 0, poll: 0, download: 0 };
    for (const key of [...Object.keys(counters), 'concurrency']) {
        check(Number.isSafeInteger(limits[key]) && limits[key] >= 0, key, 'invalid_limit');
    }
    let active = 0;
    function reserve(...keys) {
        for (const key of keys) check(counters[key] < limits[key], key, 'budget_exhausted');
        for (const key of keys) counters[key]++;
    }
    async function slot(work) {
        check(active < limits.concurrency, 'concurrency', 'budget_exhausted');
        active++;
        try { return await work(); }
        finally { active--; }
    }
    return { counters, reserve, slot, available: key => counters[key] < limits[key] };
}

export function account(record, usage, cost) {
    record.usage = usage;
    if (record.delivery === 'not_sent') return;
    const currency = typeof cost?.currency === 'string' && /^[A-Z]{3}$/.test(cost.currency) ? cost.currency : 'unknown';
    const known = currency !== 'unknown' && Number.isFinite(cost?.amount) && cost.amount >= 0 &&
        ['confirmed', 'estimated'].includes(cost.kind);
    record.cost = known ? { currency, kind: cost.kind, amount: cost.amount } : { currency, kind: 'unknown' };
}

export function totals(attempts) {
    const result = {};
    for (const { cost } of attempts) {
        if (!cost) continue;
        const row = result[cost.currency] ??= { confirmed: 0, estimated: 0, unknown: 0 };
        row[cost.kind] += cost.amount ?? 1;
    }
    return result;
}
