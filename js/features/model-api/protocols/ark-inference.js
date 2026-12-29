import { resolveArkProviderUrl } from './endpoints.js';
import { publicRejection } from '../responses/public-rejection.js';

export const ark3dOperation = {
    id: 'ark-3d',
    label: '火山方舟 · 3D 生成',
    helpText: '输入提示词，或在自定义参数的 content 中按方舟格式传入图片。运行结果包含 3D 文件下载链接。',
    path: '/contents/generations/tasks',
    inputField: 'content',
    mediaTypes: ['image'],
    asyncTask: true,
    validateResult(payload) {
        if (typeof payload?.content?.file_url !== 'string' || !payload.content.file_url.trim()) {
            throw Object.assign(new Error('方舟 3D 任务已完成，但未返回文件下载链接。'), { failureCategory: 'provider_request_failed' });
        }
    }
};

export const ARK_INFERENCE_OPERATIONS = Object.freeze({
    'ark-audio': Object.freeze({
        id: 'ark-audio',
        label: '火山方舟 · 音频生成',
        helpText: '支持文生音频、参考素材生音频、音频分轨与视频翻配。可在 JSON 参数中填写完整的 content。',
        path: '/contents/generations',
        inputField: 'content',
        mediaTypes: ['audio', 'image', 'video'],
        defaultMediaRole: (type) => `reference_${type}`
    }),
    'ark-text-embedding': Object.freeze({
        id: 'ark-text-embedding',
        label: '火山方舟 · 文本向量化',
        helpText: '输入一段文本，或在 JSON 参数的 input 中填写多段文本。',
        path: '/embeddings',
        inputField: 'input',
        buildInput: (input) => typeof input === 'string' ? [input] : input
    }),
    'ark-multimodal-embedding': Object.freeze({
        id: 'ark-multimodal-embedding',
        label: '火山方舟 · 多模态向量化',
        helpText: '支持文本、图片和视频。可在 JSON 参数中填写完整的 input 和向量输出选项。',
        path: '/embeddings/multimodal',
        inputField: 'input',
        mediaTypes: ['image', 'video']
    }),
    'ark-tokenization': Object.freeze({
        id: 'ark-tokenization',
        label: '火山方舟 · 分词',
        helpText: '输入一段文本，或在 JSON 参数的 text 中填写多段文本。',
        path: '/tokenization',
        inputField: 'text'
    }),
    'ark-3d': ark3dOperation
});

export function getArkInferenceOperation(protocol) {
    return Object.hasOwn(ARK_INFERENCE_OPERATIONS, protocol) ? ARK_INFERENCE_OPERATIONS[protocol] : null;
}

function inferenceError(message, failureCategory, status) {
    return Object.assign(new Error(message), { failureCategory, ...(status ? { status } : {}) });
}

export function parseArkInferenceParams(params) {
    let parsed = params;
    if (typeof params === 'string') {
        try { parsed = params.trim() ? JSON.parse(params) : {}; }
        catch { throw inferenceError('方舟请求参数需要填写有效的 JSON 对象', 'input'); }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw inferenceError('方舟请求参数需要填写有效的 JSON 对象', 'input');
    }
    return parsed;
}

function typedInput(input, media, operation) {
    const values = Array.isArray(input) ? input : [input];
    const parts = values.flatMap((value) => typeof value === 'string'
        ? (value.trim() ? [{ type: 'text', text: value }] : []) : (value ? [value] : []));
    for (const { type, url, role: customRole } of media) {
        if (!operation.mediaTypes.includes(type) || typeof url !== 'string' || !url.trim()) {
            throw inferenceError('当前方舟接口不支持此素材输入', 'input');
        }
        const mediaType = `${type}_url`;
        const role = customRole || operation.defaultMediaRole?.(type);
        parts.push({ type: mediaType, [mediaType]: { url }, ...(role ? { role } : {}) });
    }
    return parts;
}

function hasInput(value) {
    if (Array.isArray(value)) return value.length > 0;
    return typeof value === 'string' && !!value.trim();
}

export function createArkInferenceRequestPlan({ model, provider, input, media = [], params = {}, protocol = model?.protocol } = {}) {
    const operation = getArkInferenceOperation(protocol);
    if (!operation) throw inferenceError('请选择方舟推理兼容格式', 'provider_model_mismatch');
    const modelId = String(model?.modelId ?? '').trim();
    if (!modelId) throw inferenceError('请输入方舟模型 ID 或推理接入点 ID', 'provider_model_mismatch');
    let url;
    try { url = resolveArkProviderUrl(provider, operation.path); }
    catch { throw inferenceError('请输入有效的方舟 Provider 地址', 'provider_model_mismatch'); }
    if (!url) throw inferenceError('请输入有效的方舟 Provider 地址', 'provider_model_mismatch');
    const requestBody = { ...parseArkInferenceParams(params), model: modelId };
    if (!Object.hasOwn(requestBody, operation.inputField)) {
        if (operation.mediaTypes) {
            requestBody[operation.inputField] = typedInput(input, media, operation);
        } else {
            if (media.length) throw inferenceError('当前方舟接口只接受文本输入', 'input');
            requestBody[operation.inputField] = operation.buildInput ? operation.buildInput(input) : input;
        }
    }
    if (!hasInput(requestBody[operation.inputField])) throw inferenceError('请输入方舟推理内容', 'input');
    return { operation, url, method: 'POST', requestBody };
}

const failureCategoryForStatus = {
    400: 'input',
    401: 'invalid_api_key',
    403: 'forbidden',
    404: 'model_not_found',
    408: 'timeout',
    429: 'rate_limit',
    504: 'timeout'
};

async function requestJson(requestProvider, request) {
    const { signal } = request;
    signal?.throwIfAborted();
    let response;
    try { response = await requestProvider(request); }
    catch (error) {
        signal?.throwIfAborted();
        if (error?.failureCategory) throw error;
        throw inferenceError('连接方舟接口失败', 'connection_interrupted');
    }
    const payload = await response?.json().catch(() => null);
    signal?.throwIfAborted();
    if (!response?.ok) {
        const status = response?.status;
        const message = publicRejection(payload) || (status ? `方舟接口请求失败 (${status})` : '方舟接口请求失败');
        throw inferenceError(message, failureCategoryForStatus[status] || 'provider_request_failed', status);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw inferenceError('方舟接口未返回有效 JSON 对象', 'provider_request_failed');
    }
    return payload;
}

function waitForPoll(intervalMs, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, intervalMs);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export async function executeArkPlan(plan, { provider, requestProvider, signal, pollIntervalMs = 10_000, maxPollAttempts = 180 }) {
    const { url: submitUrl, operation } = plan;
    if (provider && resolveArkProviderUrl(provider, operation.path) !== submitUrl) {
        throw inferenceError('方舟站点已变化，请重新确认模型。', 'provider_model_mismatch');
    }
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const payload = await requestJson(requestProvider, {
        url: submitUrl, method: plan.method, headers, body: JSON.stringify(plan.requestBody), signal
    });
    if (!operation.asyncTask) return payload;
    if (typeof payload.id !== 'string' || !payload.id.trim()) throw inferenceError('方舟接口未返回任务 ID', 'provider_request_failed');

    // The submitted URL already contains the complete task path, including any custom gateway prefix.
    const url = resolveArkProviderUrl({ endpoint: submitUrl, autoComplete: false }, operation.path, { taskId: payload.id });
    for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
        if (attempt > 0) await waitForPoll(pollIntervalMs, signal);
        const task = await requestJson(requestProvider, { url, operation: 'poll', method: 'GET', headers, signal });
        if (Object.hasOwn(task, 'id') && task.id !== payload.id) {
            throw inferenceError('方舟查询返回的任务 ID 与原任务不匹配。', 'provider_request_failed');
        }
        if (task.status === 'succeeded') {
            operation.validateResult?.(task);
            return task;
        }
        if (['failed', 'cancelled', 'expired'].includes(task.status)) {
            throw inferenceError(publicRejection(task) || `方舟推理任务已结束 (${task.status})`, 'provider_request_failed');
        }
    }
    throw inferenceError('等待方舟推理任务超时', 'timeout');
}
