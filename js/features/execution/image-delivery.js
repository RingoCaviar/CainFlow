import { createMediaDelivery } from '../model-api/index.js';

// Keep temporary bytes and signed links out of serialized nodes and diagnostic messages.
const pending = new Map();
const keyFor = node => node.deliveryBatchId ? JSON.stringify([node.id, node.deliveryBatchId]) : node;

export function resetImageDeliveries(node) { pending.delete(keyFor(node)); }

function retain(node, index, delivery) {
    const key = keyFor(node);
    if (!pending.has(key)) {
        if (pending.size >= 16) pending.delete(pending.keys().next().value);
        pending.set(key, new Map());
    }
    pending.get(key).set(index, delivery);
}

export function retainImageSave(node, index, result) {
    retain(node, index, { resume: async () => result });
}

export async function deliverImage(node, index, steps, signal) {
    const key = keyFor(node);
    const delivery = createMediaDelivery(steps);
    try { return await delivery.resume(signal); }
    catch (error) {
        if (!signal?.aborted && key === keyFor(node)) retain(node, index, delivery);
        throw error;
    }
}

export async function resumeImageDelivery(node, index, signal) {
    const key = keyFor(node);
    const slots = pending.get(key);
    const delivery = slots?.get(index);
    if (!delivery) throw Error('本次生成的临时结果已失效，请检查历史记录，重新生成可能再次收费。');
    const result = await delivery.resume(signal);
    if (key !== keyFor(node)) throw Error('本次生成的临时结果已失效，请检查历史记录，重新生成可能再次收费。');
    if (slots.get(index) === delivery) slots.delete(index);
    if (!slots.size && pending.get(key) === slots) pending.delete(key);
    return result;
}
