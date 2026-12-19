import { applicableReferencePrices, estimateReferenceCostFromRules } from '../execution/reference-pricing.js';
import { requestCostUsage } from '../execution/run-cost-guard.js';

export function captureRequestPrices(node, model, provider, overrides = {}) {
    const { settings } = requestCostUsage(node, model, overrides);
    try { return applicableReferencePrices(model?.referencePrices, provider?.id, settings); }
    catch { return [{ currency: null, unit: null, price: null, reason: 'invalid-price' }]; }
}

export function readObservedRequestUsage(result, model) {
    const payload = result?.payload ?? result?.createResult ?? (result?.data?.usage ? result.data : result);
    const reported = payload?.usage ?? payload?.usageMetadata ?? {};
    const usage = { request: 1 };
    const assign = (unit, value) => { if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[unit] = value; };
    assign('inputToken', reported.input_tokens ?? reported.prompt_tokens ?? reported.promptTokenCount);
    assign('outputToken', reported.output_tokens ?? reported.completion_tokens ?? reported.candidatesTokenCount);
    assign('image', reported.images ?? reported.image_count ?? reported.generated_images);
    assign('videoSecond', reported.video_seconds ?? reported.duration_seconds ?? payload?.duration_seconds ?? payload?.duration);
    if (model?.taskType === 'image' && usage.image === undefined) {
        const images = payload?.data ?? payload?.images;
        if (Array.isArray(images)) {
            const count = images.filter(item => typeof item === 'string' || item?.b64_json || item?.url || item?.dataUrl).length;
            if (count || images.length === 0) assign('image', count);
        }
        else if (typeof result?.dataUrl === 'string' || typeof result?.image === 'string' || typeof result?.imageData === 'string' || typeof result === 'string' && result.startsWith('data:image/')) usage.image = 1;
        else if (Array.isArray(result) && result.every(item => typeof item === 'string' && item.startsWith('data:image/'))) usage.image = result.length;
    }
    return usage;
}

export function providerRequestTaskId(result) {
    const payload = result?.payload ?? result?.createResult ?? result;
    const id = result?.imageTaskId ?? result?.videoId ?? payload?.task_id ?? payload?.taskId ?? payload?.data?.task_id ?? payload?.data?.taskId ?? payload?.id;
    return typeof id === 'string' ? id : '';
}

export function historicalRequestCost(priceSnapshot, usage = {}) {
    try { return estimateReferenceCostFromRules(Array.isArray(priceSnapshot) ? priceSnapshot : [], usage); }
    catch { return { totals: {}, unknown: [{ currency: null, unit: null, reason: 'invalid-price' }] }; }
}

export function createHistoricalRequestRecorder({ node, model, provider, source, workflowId, purpose, overrides, url, recordRequest }) {
    const id = globalThis.crypto?.randomUUID?.() ?? `req_${Date.now()}_${Math.random()}`;
    const timestamp = Date.now();
    const priceSnapshot = captureRequestPrices(node, model, provider, overrides);
    let recorded = false;
    const finish = (success, result, status, outcome) => {
        if (recorded || !recordRequest) return;
        recorded = true;
        const usage = readObservedRequestUsage(result, model);
        const taskId = providerRequestTaskId(result);
        try { return Promise.resolve(recordRequest({ id, timestamp, source, workflowId, purpose, nodeId: node?.id, nodeType: node?.type, url,
            modelId: model?.id, modelName: model?.name || model?.modelId, providerId: provider?.id, providerName: provider?.name,
            status, success, priceSnapshot, usage, taskId, outcome: outcome || (success ? 'succeeded' : 'failed') })).catch(() => {}); } catch { /* Statistics cannot invalidate a provider response. */ }
    };
    finish.id = id;
    return finish;
}
