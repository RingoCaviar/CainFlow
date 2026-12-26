import { aggregateMediaResult, measureModelStage, readModelJson, recordModelStage } from '../model-api/index.js';
import { seedreamResultMetadata } from './seedream.js';
import { orderedSeedreamLayers, seedreamLayerMetadata } from './seedream-layers.js';
import { publicImageText } from './image-recovery.js';

async function* streamEvents(response, signal) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('方舟没有返回事件流。');
    const decoder = new TextDecoder();
    let parseMs = 0, outcome;
    let buffer = '', eventName = '', lines = [];
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
        while (true) {
            signal?.throwIfAborted();
            const { value, done } = await reader.read();
            signal?.throwIfAborted();
            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
            let cut;
            while ((cut = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, cut).replace(/\r$/, '');
                buffer = buffer.slice(cut + 1);
                if (!line) {
                    if (lines.length) {
                        const data = lines.join('\n');
                        if (data !== '[DONE]') {
                            const start = performance.now();
                            let event;
                            try { event = JSON.parse(data); } finally { parseMs += performance.now() - start; }
                            const type = event.type || eventName || (event.error ? 'error' : '');
                            if (type === 'image_generation.completed') outcome = 'ok';
                            if (type === 'error') outcome = 'failed';
                            yield { ...event, type };
                        }
                    }
                    lines = [];
                    eventName = '';
                } else if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''));
            }
            if (done) {
                outcome ??= 'failed';
                break;
            }
        }
    } catch (error) {
        outcome = signal?.aborted ? 'cancelled' : 'failed';
        throw error;
    } finally {
        if (outcome) recordModelStage(response, 'parse', parseMs, outcome);
        signal?.removeEventListener('abort', cancel);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

// Indexes belong to one provider request. An interrupted stream can finish with a sparse set.
export function createSeedreamRunResults(store, publish) {
    const groups = [];
    return {
        beginRequest() {
            const requestIndex = groups.length;
            groups.push([]);
            const saved = new Map();
            return { requestIndex, onUpdate: async members => {
                const next = [];
                for (const member of members) {
                    const index = member.metadata.image_index;
                    if (!saved.has(index)) {
                        try { saved.set(index, await store(member.image, requestIndex)); }
                        catch (error) { throw Object.assign(error, { deliveryStage: 'save' }); }
                    }
                    next.push({ ...member, asset: saved.get(index) });
                }
                const result = next[0]?.metadata.group.result;
                if (result) {
                    const items = result.items.map(item => {
                        const asset = saved.get(item.index);
                        const assetId = typeof asset === 'string' ? asset : asset?.asset_key;
                        return assetId ? { ...item, assetId, persistence: 'saved' } : item;
                    });
                    next[0].metadata.group.result = { ...result, items };
                }
                groups[requestIndex] = next;
                try { await publish(groups.flat()); }
                catch (error) { throw Object.assign(error, { deliveryStage: 'publish' }); }
            } };
        }
    };
}

export async function consumeSeedreamResults(response, body, { signal, delivery = {}, resolveImage, onUpdate, onFailure, requestIndex = 0, modelId }) {
    const save = members => onUpdate && measureModelStage(response, 'save', () => onUpdate(members));
    const members = new Map();
    const errors = new Map();
    const refs = Array.isArray(body.image) ? body.image.length : body.image ? 1 : 0;
    const limit = body.layer_decomposition ? 100 : (body.sequential_image_generation === 'auto'
        ? body.sequential_image_generation_options?.max_images ?? 15 : 1);
    let summary = seedreamResultMetadata({}, response.headers), completed = false, failure = '', providerError = false;
    let published = [];
    const requestId = crypto.randomUUID();
    const aggregate = terminal => aggregateMediaResult({
        requestId, terminal, expected: delivery.expected, minimum: delivery.minimum,
        policy: body.layer_decomposition ? 'requireAll' : delivery.policy, requiredIndexes: delivery.requiredIndexes,
        members: [...Array.from(members, ([index, item]) => ({ index, status: 'success',
            width: item.metadata.width, height: item.metadata.height, format: item.metadata.output_format, seed: item.metadata.seed })),
            ...Array.from(errors, ([index, item]) => ({ index, status: 'failed', error: item.code }))]
    });
    const snapshot = () => {
        const group = { requestIndex, completed, status: failure ? (signal?.aborted ? 'cancelled' : providerError || completed ? 'failed' : 'interrupted')
            : completed ? 'completed' : 'receiving', errors: [...errors.values()].sort((a, b) => a.image_index - b.image_index),
            ...(failure ? { failure } : {}) };
        group.result = aggregate(group.status);
        return [...members.entries()].sort(([a], [b]) => a - b).map(([image_index, item]) => ({
            image: item.image, metadata: { ...item.metadata, ...summary, image_index, group }
        }));
    };
    async function accept(item, index, responseData) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= limit) throw new Error('方舟返回的图片序号超出本次请求范围。');
        if (members.has(index) || errors.has(index)) return;
        if (item?.error) {
            errors.set(index, { image_index: index, code: publicImageText(item.error.code, ''),
                message: publicImageText(item.error.message, '图片生成失败') });
            return;
        }
        if (!body.layer_decomposition && members.size + refs >= 15) throw new Error('方舟返回的图片与参考图合计超过 15 张。');
        let image;
        try {
            image = await resolveImage(item, index);
            if (!image) throw new Error('方舟返回的图片缺少 URL 或 Base64 数据。');
        } catch (error) {
            if (signal?.aborted || body.layer_decomposition) throw error;
            errors.set(index, { image_index: index, code: 'image_unavailable', message: publicImageText(error.message, '图片读取失败') });
            return;
        }
        const metadata = seedreamResultMetadata({ ...responseData, data: [item] }, response.headers);
        if (body.layer_decomposition) Object.assign(metadata, seedreamLayerMetadata(item, body));
        members.set(index, { image, metadata });
    }
    try {
        if (body.stream) {
            for await (const event of streamEvents(response, signal)) {
                if (event.type === 'error') {
                    providerError = true;
                    throw new Error([event.error?.code, event.error?.message || '图片生成失败'].filter(Boolean).join(' · '));
                }
                if (event.type === 'image_generation.completed') {
                    summary = seedreamResultMetadata(event, response.headers);
                    completed = true;
                    break;
                }
                if (['image_generation.partial_succeeded', 'image_generation.partial_failed'].includes(event.type)) {
                    const count = members.size + errors.size;
                    await accept(event, event.image_index, event);
                    if (count !== members.size + errors.size && members.size) {
                        const next = snapshot();
                        try { await save(next); }
                        catch (error) { throw Object.assign(error, { deliveryStage: error.deliveryStage || 'save' }); }
                        published = next.map(member => member.metadata.image_index);
                    }
                }
            }
            if (!completed) throw new Error('方舟事件流中断，未收到完成事件。');
        } else {
            const result = await readModelJson(response);
            if (result.error) {
                providerError = true;
                throw new Error([result.error.code, result.error.message].filter(Boolean).join(' · '));
            }
            const items = body.layer_decomposition ? orderedSeedreamLayers(result, body, modelId) : result.data;
            if (!Array.isArray(items)) throw new Error('方舟响应中缺少图片列表。');
            for (const [i, item] of items.entries()) {
                signal?.throwIfAborted();
                await accept(item, body.layer_decomposition ? i : item?.image_index ?? i, result);
            }
            summary = seedreamResultMetadata({ ...result, data: [] }, response.headers);
            completed = true;
        }
        if (!members.size) {
            const reasons = [...errors.values()].map(item => `成员 ${item.image_index + 1} · ${item.code} ${item.message}`);
            throw new Error(reasons.join('；') || '方舟没有返回成功图片。');
        }
        signal?.throwIfAborted();
        if (!aggregate('completed').publish) throw Error('组图未达到交付要求，已保留成功成员。');
    } catch (error) {
        failure = publicImageText(error.message, '组图交付未完成', 240);
        const report = { ...summary, requestIndex, completed, failure,
            status: signal?.aborted ? 'cancelled' : providerError || completed || !body.stream ? 'failed' : 'interrupted',
            errors: [...errors.values()].sort((a, b) => a.image_index - b.image_index) };
        report.result = aggregate(report.status);
        error.seedreamReport = report;
        // A split poster is only useful as a complete layer set. Unlike a
        // regular group, a non-streamed layer response must not persist its
        // already-downloaded layers when a later member fails validation or
        // download. Streamed layers that were already presented stay saved.
        if (published.length || (members.size && !body.layer_decomposition && !error.deliveryStage && !signal?.aborted && !providerError)) {
            const retained = snapshot().filter(member => !signal?.aborted || published.includes(member.metadata.image_index));
            if (retained.length) await save(retained);
        }
        onFailure?.(report);
        throw error;
    }
    const result = snapshot();
    await save(result);
    return result;
}
