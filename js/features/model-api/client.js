import { check, ModelContractError, snapshot } from './contracts/values.js';
import { createModelResolver } from './resolution/resolver.js';
import { createResponseAggregator } from './responses/aggregate.js';
import { createModelExecution } from './execution/execution.js';
import { recordStage } from './transport/diagnostics.js';
import { TransportError } from './transport/frames.js';
import { builtinAdapters, mappedAdapter } from './adapters/catalog.js';
import { protocolCatalog } from './protocols/catalog.js';
import { summarizeSearch } from './responses/search.js';
import { videoRejection, videoRejectionDetails } from './responses/video-rejection.js';
import { createWebMediaTransport } from './transport/web-media.js';

function publicVideoRejection(text) {
    const failure = videoRejection(text);
    const report = videoRejectionDetails(failure);
    if (!report) return;
    const { providerCode, parameter, requestId } = report;
    return { error: { message: failure.message, code: providerCode, param: parameter, request_id: requestId } };
}

export const webMediaTransport = createWebMediaTransport(plan => {
    if (['create', 'poll'].includes(plan.body.operation) && protocolCatalog.get(plan.protocolId)?.task === 'video') {
        return publicVideoRejection;
    }
});

export function publicRejection(body) {
    const message = body?.error?.message ?? body?.message;
    if (typeof message !== 'string' || /(?:https?:|data:|<|>|prompt|messages|input_text|base64|[A-Za-z0-9+/]{48})/i.test(message)) return;
    return message.replace(/[?&][^=?&\s]+=[^\s]*/g, '[已隐藏]')
        .replace(/(?:bearer\s+|(?:api[_-]?key|token|secret|signature|password|key|sig)\s*[:=]\s*|sk-)[^\s,;]+/gi, '[已隐藏]')
        .replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
}

export function mediaRejection(text, status, task, prompt) {
    if (task === 'video') {
        const failure = videoRejection(text, prompt) ?? new Error('供应商返回 HTTP ' + status + '，没有可显示的错误说明。');
        return Object.assign(failure, { modelApiFailure: true });
    }
    let body;
    try { body = JSON.parse(text); } catch { /* Ignore unstructured payloads. */ }
    return Object.assign(new Error(publicRejection(body) || '媒体请求失败，HTTP ' + status), { modelApiFailure: true });
}

async function refusalReason(response) {
    if (response.mode !== 'json' || response.status < 400) return;
    try { return publicRejection(await response.json()); }
    catch { return undefined; }
}


// One outstanding event at most. A slow consumer stops the next transport read.
async function* eventsFrom(start) {
    const controller = new AbortController();
    let next = Promise.withResolvers();
    let resume;
    const publish = event => {
        if (controller.signal.aborted) return;
        const wait = Promise.withResolvers();
        resume = wait.resolve;
        next.resolve({ event });
        return wait.promise;
    };
    const task = start(publish, controller.signal).then(
        () => next.resolve({ done: true }), error => next.resolve({ error }));
    try {
        while (true) {
            const item = await next.promise;
            if (item.error) throw item.error;
            if (item.done) return;
            yield item.event;
            next = Promise.withResolvers();
            resume();
        }
    } finally {
        controller.abort();
        resume?.();
        await task;
    }
}

export function createModelClient({ registry, transport, adapters = {}, protocols = protocolCatalog }) {
    const families = new Map(Object.entries(builtinAdapters));
    for (const def of protocols.list('chat')) {
        families.set(def.id, Object.keys(def.request).length || Object.keys(def.output).length
            ? mappedAdapter(def) : builtinAdapters[def.adapter]);
    }
    for (const [id, adapter] of Object.entries(adapters)) {
        check(!families.has(id) && typeof adapter.encode === 'function' && typeof adapter.decode === 'function', 'adapter');
        families.set(id, adapter);
    }
    const resolver = createModelResolver(registry, Object.fromEntries([...families].map(([id, a]) => [id, a.encode])));

    async function execute(input, context, options, publish, signal) {
        const { plan, diagnostics } = resolver.resolve(input, context);
        if (!plan) {
            const first = diagnostics.find(item => item.severity === 'error');
            throw new ModelContractError(first.code, first.parameter);
        }
        const execution = options.execution ?? createModelExecution({
            executionId: options.executionId ?? crypto.randomUUID(), signal: options.signal
        });
        const adapter = families.get(plan.protocolId);
        let terminal, lastAttempt, rejection;
        const send = async (_, attempt) => {
            const { executionId, requestId, attemptId } = attempt;
            const { tools, output, delivery } = plan.request;
            const ids = { executionId, requestId, attemptId };
            const aggregate = createResponseAggregator({ ...ids, tools, output });
            let sequence = 0;
            let text = '';
            function normalize(part) {
                return snapshot({ ...part, ...ids, timestamp: Date.now(), sequence: ++sequence,
                    candidateIndex: part.candidateIndex ?? 0 });
            }
            lastAttempt = { normalize, aggregate };
            let decodeStart, publishMs = 0;
            async function emit(part) {
                const event = normalize(part);
                aggregate.apply(event);
                if (aggregate.result) {
                    const { status, error, finishReason } = aggregate.result;
                    terminal = snapshot({ ...ids, sequence, timestamp: event.timestamp, candidateIndex: 0,
                        type: 'response.' + status, error, finishReason });
                    return;
                }
                if (event.type === 'text.delta' && event.candidateIndex === 0) {
                    if (!text && event.delta) response.firstText?.();
                    text += event.delta;
                    attempt.checkpoint({ text });
                }
                if (publish) {
                    const start = performance.now();
                    await publish(event);
                    publishMs += performance.now() - start;
                }
            }
            const bound = resolver.bind(plan, context, options.files);
            const response = await transport.open(bound, attempt);
            try {
                rejection = await refusalReason(response);
                response.requireSuccess();
                decodeStart = performance.now();
                await emit({ type: 'response.started' });
                if (delivery === 'stream' && response.mode !== 'events') {
                    await emit({ type: 'response.failed', error: { code: 'stream_required' } });
                } else {
                    for await (const part of adapter.decode(response, bound, ids)) {
                        if (attempt.signal.aborted) throw new TransportError('cancelled');
                        await emit(part);
                        if (aggregate.result) break;
                    }
                }
                if (!aggregate.result) await emit({ type: 'response.interrupted', error: { code: 'missing_terminal' } });
            } catch (error) {
                if (!sequence || attempt.signal.aborted) throw error;
                const code = error instanceof TransportError || error instanceof ModelContractError ? error.code : 'invalid_response';
                const interrupted = ['idle_timeout', 'total_timeout', 'disconnected', 'bridge_lost', 'incomplete_event'].includes(code);
                await emit({ type: interrupted ? 'response.interrupted' : 'response.failed', error: { code } });
            } finally {
                if (decodeStart !== undefined) {
                    const outcome = attempt.signal.aborted ? 'cancelled'
                        : aggregate.result?.status === 'completed' ? 'ok' : 'failed';
                    recordStage(response, 'parse', performance.now() - decodeStart - publishMs, outcome,
                        aggregate.result?.error?.code);
                }
                response.close();
            }
            const result = aggregate.finish();
            return snapshot({ ...result, ...summarizeSearch(result, plan.request.search), httpStatus: response.status });
        };
        let result;
        try {
            result = await execution.run(plan, send, { requestId: options.requestId, signal });
        } catch (error) {
            // Preserve delivery evidence until the execution policy has exhausted safe retries.
            if (!lastAttempt || (!(error instanceof TransportError) && error.code !== 'cancelled')) throw error;
            const cancelled = error.code === 'cancelled' || signal?.aborted;
            terminal = lastAttempt.normalize({ type: cancelled ? 'response.cancelled' : 'response.failed',
                error: { code: cancelled ? 'cancelled' : error.code } });
            const aggregate = lastAttempt.aggregate;
            if (aggregate.result) throw error;
            aggregate.apply(terminal);
            result = snapshot({ ...aggregate.result, ...summarizeSearch(aggregate.result, plan.request.search),
                httpStatus: error.status, ...(rejection && error.code === 'http' ? { rejection } : {}) });
        }
        if (publish) await publish(snapshot({ ...terminal, result }));
        return result;
    }
    return Object.freeze({
        resolve: resolver.resolve, validate: resolver.validate, preview: resolver.preview,
        complete: (input, context, options = {}) => execute(input, context, options, null, options.signal),
        stream: (input, context, options = {}) => eventsFrom((publish, signal) =>
            execute(input, context, options, publish, options.signal ? AbortSignal.any([signal, options.signal]) : signal))
    });
}
