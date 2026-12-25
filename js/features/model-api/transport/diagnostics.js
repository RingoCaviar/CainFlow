// Keep bridge handles out of domain objects, structured clones and saved canvases.
const traces = new WeakMap();

export function traceResponse(response, bridge, diagnosticId) {
    if (typeof diagnosticId === 'string' && diagnosticId) traces.set(response, { bridge, diagnosticId, readMs: 0 });
    return response;
}

export function linkModelDiagnostics(target, source) {
    const trace = traces.get(source);
    if (trace) traces.set(target, trace);
    return target;
}

export function recordRead(response, elapsed) {
    const trace = traces.get(response);
    if (trace) trace.readMs += elapsed;
}

const parseErrors = new Set(['missing_terminal', 'incomplete_event', 'invalid_json', 'invalid_response',
    'stream_required', 'provider_error', 'unknown_format']);

export function recordStage(subject, stage, elapsed, outcome, code) {
    const trace = traces.get(subject);
    if (!trace) return;
    const { bridge, diagnosticId } = trace;
    const ms = Math.max(0, Math.round(elapsed - (stage === 'parse' ? trace.readMs : 0)));
    const data = { diagnosticId, stage, ms, outcome };
    if (stage === 'parse' && outcome === 'failed' && parseErrors.has(code)) data.code = code;
    // Independent of the generation signal and the retry policy. Never send errors or content.
    void Promise.resolve().then(() => bridge({ action: 'diagnosticStage', data })).catch(() => {});
}

export async function measureModelStage(subject, stage, work) {
    const subjects = Array.isArray(subject) ? subject : [subject];
    const start = performance.now();
    let outcome = 'ok';
    try {
        return await work();
    } catch (error) {
        outcome = error?.name === 'AbortError' || error?.code === 'cancelled' ? 'cancelled' : 'failed';
        throw error;
    } finally {
        const elapsed = performance.now() - start;
        for (const item of subjects) recordStage(item, stage, elapsed, outcome);
    }
}

export async function readModelJson(response) {
    if (!traces.has(response)) return response.json();
    const text = await response.text();
    return measureModelStage(response, 'parse', () => JSON.parse(text));
}
