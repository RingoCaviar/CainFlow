import { check, nonBlank } from '../contracts/values.js';
import { eventFrames, TransportError } from './frames.js';
import { recordRead, recordStage, traceResponse } from './diagnostics.js';

export function createHttpBridge(fetchImpl = globalThis.fetch) {
    return async (frame, signal) => {
        const response = await fetchImpl('/api/model/bridge', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            redirect: 'error', body: JSON.stringify(frame), signal
        });
        if (!response.ok) throw new TransportError('bridge_http');
        return response.json();
    };
}

export function createRpcBridge(rpc) {
    return frame => rpc('modelBridge', frame);
}

function packetFor(plan, { executionId, requestId, attemptId, remainingMs, idempotencyKey }) {
    const { deploymentId, providerId, endpointId, protocolId, generation, authorizationVersion,
        method, responseMode, body, timeoutMs } = plan;
    check([executionId, requestId, attemptId].every(nonBlank), 'identity');
    const budget = Math.floor(Math.min(remainingMs ?? timeoutMs, timeoutMs));
    check(Number.isSafeInteger(budget) && budget > 0, 'timeoutMs');
    const first = plan.firstByteTimeoutMs;
    if (first !== undefined) check(responseMode === 'bytes' && body?.operation === 'create' &&
        Number.isSafeInteger(first) && first > 0 && first <= 180_000, 'firstByteTimeoutMs');
    return { executionId, requestId, attemptId, deploymentId, providerId, endpointId, protocolId,
        generation, authorizationVersion, method, responseMode, body, timeoutMs: budget,
        ...(first !== undefined ? { firstByteTimeoutMs: Math.min(first, budget) } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}) };
}

export function createModelTransport(bridge, limits = {}) {
    const { maxBytes = 16 * 1024 * 1024, eventLimit = 1024 * 1024, bridgeTimeoutMs = 95000 } = limits;
    const binaryLimit = limits.maxBytes ?? 256 * 1024 * 1024;
    check([maxBytes, eventLimit, bridgeTimeoutMs].every(n => Number.isSafeInteger(n) && n > 0), 'limits');

    async function open(plan, options) {
        const packet = packetFor(plan, options);
        // Only open includes connection setup and the wait for upstream headers.
        const openTimeoutMs = limits.bridgeTimeoutMs ?? Math.max(bridgeTimeoutMs, (packet.firstByteTimeoutMs ?? 0) + 30_000);
        const bodyLimit = packet.responseMode === 'bytes' ? binaryLimit : maxBytes;
        const { signal } = options;
        if (signal?.aborted) throw new TransportError('cancelled', { delivery: 'not_sent' });
        const ref = { attemptId: packet.attemptId };
        const receipt = {};
        let stopped = false, claimed = false, total = 0, status, headers;
        const control = new AbortController();
        const facts = () => ({ delivery: status ? 'response_received' : 'possibly_sent',
            headers: !!status, partial: total > 0, status, retryAfter: headers?.['retry-after'] });
        const notify = () => Promise.resolve().then(() => bridge({ action: 'cancel', data: ref })).catch(() => {});
        function close() {
            if (stopped) return;
            stopped = true;
            signal?.removeEventListener('abort', close);
            control.abort();
            void notify();
        }
        signal?.addEventListener('abort', close, { once: true });
        async function call(action, data) {
            if (stopped) throw new TransportError('cancelled', facts());
            let timer, abort;
            try {
                const work = Promise.resolve(bridge({ action, data }, control.signal));
                if (action === 'open') work.then(() => { if (stopped) void notify(); }, () => {});
                const response = await Promise.race([work, new Promise((_, reject) => {
                    abort = () => reject(new TransportError('cancelled', facts()));
                    control.signal.addEventListener('abort', abort, { once: true });
                    timer = setTimeout(() => reject(new TransportError('bridge_timeout', facts())),
                        Math.min(action === 'open' ? openTimeoutMs : bridgeTimeoutMs, packet.timeoutMs + 1000));
                })]);
                if (stopped) throw new TransportError('cancelled', facts());
                if (response.error) throw new TransportError(response.error.code, { ...facts(), ...response.error });
                return response.result;
            } catch (error) {
                if (stopped) throw new TransportError('cancelled', facts());
                if (error instanceof TransportError) throw error;
                throw new TransportError('bridge_lost', facts());
            } finally {
                clearTimeout(timer);
                control.signal.removeEventListener('abort', abort);
            }
        }
        async function* bytes() {
            if (claimed) throw new TransportError('already_consumed', facts());
            claimed = true;
            try {
                while (true) {
                    const start = performance.now();
                    const part = await call('read', ref);
                    if (packet.responseMode !== 'bytes') recordRead(receipt, performance.now() - start);
                    if (part?.done === true) {
                        stopped = true;
                        signal?.removeEventListener('abort', close);
                        return;
                    }
                    if (!nonBlank(part?.chunk) || part.chunk.length > 43692) throw new TransportError('invalid_chunk', facts());
                    let raw;
                    try { raw = atob(part.chunk); } catch { throw new TransportError('invalid_chunk', facts()); }
                    total += raw.length;
                    if (total > bodyLimit || raw.length > 32768) throw new TransportError('body_limit', facts());
                    yield Uint8Array.from(raw, c => c.charCodeAt(0));
                }
            } finally { close(); }
        }
        async function json() {
            const decoder = new TextDecoder('utf-8', { fatal: true });
            let text = '';
            try {
                for await (const block of bytes()) text += decoder.decode(block, { stream: true });
                return JSON.parse(text + decoder.decode());
            } catch (error) {
                if (error instanceof TransportError) throw error;
                throw new TransportError('invalid_json', facts());
            }
        }
        try {
            const opened = await call('open', packet);
            ({ status, headers } = opened);
            traceResponse(receipt, bridge, opened.diagnosticId);
            if (!Number.isInteger(status) || !headers) throw new TransportError('invalid_response', facts());
            const mime = headers['content-type']?.split(';')[0].trim().toLowerCase() ?? '';
            const mode = packet.responseMode === 'bytes' ? 'bytes' : mime === 'text/event-stream' ? 'events'
                : mime === 'application/json' || mime.endsWith('+json') ? 'json' : null;
            if (!mode && status >= 200 && status < 300) throw new TransportError('unknown_format', facts());
            async function* events() {
                for await (const frame of eventFrames(bytes(), eventLimit)) {
                    if (stopped) throw new TransportError('cancelled', facts());
                    yield frame;
                }
            }
            function requireSuccess() {
                if (status < 200 || status >= 300) {
                    close();
                    throw new TransportError('http', facts());
                }
            }
            return Object.assign(receipt, { status, headers, mode, bytes, json, events, close, requireSuccess });
        } catch (error) {
            if (error?.code === 'unknown_format') recordStage(receipt, 'parse', 0, 'failed', error.code);
            close();
            throw error;
        }
    }
    return Object.freeze({ open });
}

export function createMockTransport(reply, limits) {
    const streams = new Map();
    return createModelTransport(async ({ action, data }) => {
        const id = data.attemptId;
        if (action === 'open') {
            const { chunks, status = 200, headers = { 'content-type': 'application/json' } } = await reply(data);
            streams.set(id, chunks[Symbol.asyncIterator]?.() ?? chunks[Symbol.iterator]());
            return { result: { status, headers } };
        }
        const iterator = streams.get(id);
        if (action === 'cancel') {
            streams.delete(id);
            await iterator?.return?.();
            return { result: {} };
        }
        const { value, done } = await iterator.next();
        if (done) streams.delete(id);
        return { result: done ? { done } : { chunk: btoa(String.fromCharCode(...value)) } };
    }, limits);
}
