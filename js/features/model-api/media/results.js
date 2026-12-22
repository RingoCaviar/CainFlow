import { check, snapshot } from '../contracts/values.js';

// Provider indexes survive sorting, deduplication, a sparse stream and dense local asset storage.
export function aggregateMediaResult({ requestId, members, terminal, expected, minimum = 1, policy, requiredIndexes = [] }) {
    check(typeof requestId === 'string' && requestId && Array.isArray(members), 'mediaResult');
    check(['receiving', 'completed', 'failed', 'interrupted', 'cancelled'].includes(terminal), 'terminal');
    check(expected == null || Number.isSafeInteger(expected) && expected > 0 && expected <= 10000, 'expected');
    check(Number.isSafeInteger(minimum) && minimum > 0, 'minimum');
    policy ??= expected != null || requiredIndexes.length ? 'requireAll' : 'allowPartial';
    check(['requireAll', 'allowPartial'].includes(policy), 'policy');
    const slots = new Map();
    function add(item) {
        const { index, status, type = 'image', assetId, error, remoteId, width, height, duration, format, seed } = item;
        check(Number.isSafeInteger(index) && index >= 0 && (expected == null || index < expected), 'index');
        check(['success', 'failed', 'unknown', 'cancelled'].includes(status), 'member.status');
        if (slots.has(index)) return;
        slots.set(index, { id: requestId + '/' + index, type, index, status, assetId, remoteId, error,
            persistence: assetId ? 'saved' : item.persistence ?? 'pending', width, height, duration, format, seed });
    }
    members.forEach(add);
    for (let index = 0; index < (expected ?? 0); index++) add({ index, status: 'unknown' });
    for (const index of requiredIndexes) add({ index, status: 'unknown' });
    const items = [...slots.values()].sort((a,b) => a.index - b.index);
    const success = items.filter(i => i.status === 'success');
    const publish = terminal === 'completed' && success.length >= minimum &&
        (policy === 'allowPartial' || success.length === items.length) &&
        requiredIndexes.every(index => slots.get(index).status === 'success');
    return snapshot({ requestId, terminal, policy, minimum, publish, items,
        partial: success.length > 0 && (success.length !== items.length || terminal !== 'completed') });
}

// Generation is deliberately absent. Retry starts at the first unfinished delivery step.
export function createMediaDelivery({ acquire, save, publish }) {
    let stage = 'acquire', value, asset, result, pending;
    async function advance(signal) {
        try {
            signal?.throwIfAborted();
            if (stage === 'acquire') {
                value = await acquire(signal);
                stage = 'save';
            }
            signal?.throwIfAborted();
            if (stage === 'save') {
                asset = await save(value, signal);
                stage = 'publish';
            }
            signal?.throwIfAborted();
            if (stage === 'publish') {
                result = await publish(asset, value, signal);
                stage = 'completed';
            }
            return result;
        } catch (cause) {
            if (signal?.aborted) throw cause;
            throw Object.assign(new Error(cause.message, { cause }), {
                deliveryStage: stage, failureCategory: cause.failureCategory ?? 'media_delivery_failed'
            });
        }
    }
    return {
        get stage() { return stage; },
        resume(signal) {
            pending ??= advance(signal).finally(() => { pending = null; });
            return pending;
        }
    };
}
