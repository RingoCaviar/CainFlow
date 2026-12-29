import { createHttpBridge, createModelTransport, linkModelDiagnostics, measureModelStage,
    createModelExecution, mediaRejection, protocolCatalog } from '../model-api/index.js';

// The media seam owns the link between a gateway response and its local delivery.
export { linkModelDiagnostics };

export async function parseMediaResponse(response, parse, model) {
    try {
        const text = await response.text();
        return await measureModelStage(response, 'parse', async () => {
            let result;
            try {
                result = await parse(text);
            } catch (error) {
                if (error instanceof Error && model?.providerModelId) {
                    const html = response.headers?.get('content-type')?.includes('text/html') || /^\s*<(?:!doctype html|html)/i.test(text);
                    error.code = !text.trim() ? 'empty_response' : html ? 'html_response' : 'invalid_json';
                }
                throw error;
            }
            return model?.providerModelId ? protocolCatalog.decodeMedia(model, result) : result;
        });
    } catch (error) {
        if (model?.providerModelId && error instanceof Error) {
            error.delivery = 'response_received';
            error.status ??= response.status;
        }
        throw error;
    }
}

export function mediaResponseFailure(error, status) {
    return Object.assign(error, {
        delivery: 'response_received', status,
        rejected: status >= 400 && status < 500 && status !== 408
    });
}

export function checkMediaRejection(model, response, text, prompt) {
    if (model?.providerModelId && !response.ok) {
        throw mediaResponseFailure(mediaRejection(text, response.status, model.taskType, prompt), response.status);
    }
}

export function saveMediaResponse(source, save) {
    return measureModelStage(source, 'save', save);
}

const methods = { models: 'GET', create: 'POST', upload: 'POST', poll: 'GET', download: 'GET' };

export function isUncertainDelivery(error) {
    return error?.delivery === 'possibly_sent' || (error?.delivery === 'response_received' && !error.rejected);
}

export function providerConnection(provider) {
    return JSON.stringify([provider.endpoint, provider.autoComplete !== false, provider.responsesEndpoint ?? '', provider.type]);
}

export function checkProviderConnection(provider) {
    if (provider?.modelAccess?.connection && provider.modelAccess.connection !== providerConnection(provider)) {
        throw new Error('连接目标已变化，请在「供应商与模型」中核对服务地址并重新填写密钥。');
    }
}

function targetFor(provider, url, operation, selectedProtocol) {
    checkProviderConnection(provider);
    const matches = [];
    for (const target of provider.modelAccess?.targets || []) {
        if (selectedProtocol && target.protocolId !== selectedProtocol) continue;
        if (target.operation !== operation || !target.url || !target.version) continue;
        if (target.url === url) matches.push({ target });
        else if (target.url.includes('{taskId}')) {
            const [prefix, suffix] = target.url.split('{taskId}');
            const taskId = url.slice(prefix.length, url.length - suffix.length);
            if (/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(taskId) && prefix + taskId + suffix === url) {
                matches.push({ target, taskId });
            }
        }
    }
    if (matches.length !== 1) throw new Error('请检查供应商的端点授权（' + operation + '）。');
    return matches[0];
}

async function encodeBody(operation, url, body) {
    const args = { operation };
    if (operation === 'models') {
        const parsed = new URL(url);
        const token = parsed.searchParams.get('pageToken');
        if (token) {
            args.pageToken = token;
            parsed.searchParams.delete('pageToken');
            url = parsed.href;
        }
    }
    if (operation === 'create' || operation === 'upload') {
        if (body instanceof FormData) {
            const request = new Response(body);
            args.contentType = request.headers.get('content-type');
            const bytes = new Uint8Array(await request.arrayBuffer());
            if (bytes.length > 12 * 1024 * 1024) throw new Error('上传数据超过网关限制。');
            args.multipart = '';
            for (let i = 0; i < bytes.length; i += 24576) {
                args.multipart += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
            }
        } else args.json = typeof body === 'string' ? JSON.parse(body) : body;
    }
    return { args, url };
}

// No caller headers, URL or credentials cross this bridge. Only the backend grant selects the target.
export async function requestAccess(provider, url, operation, { body, signal, attempt, executionId, firstByteTimeoutMs, selectedProtocol, retries } = {}, fetchRef, transport) {
    signal?.throwIfAborted();
    if (!Object.hasOwn(methods, operation)) throw new Error('不支持的供应商操作。');
    const encoded = await encodeBody(operation, url, body);
    const { target, taskId } = targetFor(provider, encoded.url, operation, selectedProtocol);
    if (taskId) encoded.args.taskId = taskId;
    const { deploymentId, endpointId, protocolId, version } = target;
    const client = transport ?? createModelTransport(createHttpBridge(fetchRef));
    const plan = { deploymentId, providerId: provider.id, endpointId, protocolId,
        generation: 1, authorizationVersion: version, method: methods[operation], responseMode: 'bytes',
        body: encoded.args, firstByteTimeoutMs, timeoutMs: operation === 'models' ? 30000 : attempt?.remainingMs ?? 1800000 };
    let response;
    if (!client.direct && operation === 'create' && !attempt && retries > 0) {
        const policy = createModelExecution({ executionId: executionId ?? crypto.randomUUID(),
            timeoutMs: plan.timeoutMs, signal, retries: Math.min(5, retries) });
        try {
            response = await policy.run(plan, (snapshot, context) => client.open(snapshot, context));
        } catch (error) {
            error.attempts = policy.report().attempts.length;
            throw error;
        }
    } else {
        response = await client.open(plan, attempt ?? {
            executionId: executionId ?? crypto.randomUUID(), requestId: crypto.randomUUID(), attemptId: crypto.randomUUID(), signal
        });
    }
    const { status, headers } = response;
    const iterator = response.bytes();
    if (status === 204 || status === 205) {
        response.close();
        return linkModelDiagnostics(new Response(null, { status, headers }), response);
    }
    const stream = new ReadableStream({
        async pull(controller) {
            try {
                const { value, done } = await iterator.next();
                signal?.throwIfAborted();
                if (done) controller.close();
                else controller.enqueue(value);
            } catch (error) { response.close(); controller.error(error); }
        },
        cancel() { response.close(); }
    });
    return linkModelDiagnostics(new Response(stream, { status, headers }), response);
}

// A node attempt has its own signal. Count only creation, after local validation and encoding.
// Sending to the bridge does not guarantee that the provider accepted the request.
const generationDispatches = new WeakSet();
export const wasGenerationSent = signal => generationDispatches.has(signal);

export function requestMedia(fetchRef, provider, url, operation, options, transport) {
    if (!provider?.modelAccess) throw new Error('请在设置中检查供应商连接和协议。');
    const signal = options?.signal;
    if (transport) {
        const tracked = operation === 'create' && signal ? {
            direct: transport.direct,
            open(plan, attempt) {
                if (!signal.aborted) generationDispatches.add(signal);
                return transport.open(plan, attempt);
            }
        } : transport;
        return requestAccess(provider, url, operation, options, fetchRef, tracked);
    }
    if (operation !== 'create' || !signal) return requestAccess(provider, url, operation, options, fetchRef);
    return requestAccess(provider, url, operation, options, (...args) => {
        const response = (fetchRef ?? globalThis.fetch)(...args);
        if (!signal.aborted) generationDispatches.add(signal);
        return response;
    });
}

export function savedMediaRequester(provider, requestProvider, transport, model, executionId = crypto.randomUUID()) {
    const selectedProtocol = model?.protocolId;
    if (!model?.providerModelId || provider?.id !== model.providerId || !selectedProtocol || !provider.modelAccess) {
        throw new Error('请在设置中检查供应商连接和协议。');
    }
    if (!transport) throw new Error('缺少模型网关。');
    return request => requestAccess(provider, request.url,
        request.method === 'POST' ? 'create' : request.operation === 'poll' ? 'poll' : 'download',
        { ...request, executionId, selectedProtocol }, undefined, transport);
}
