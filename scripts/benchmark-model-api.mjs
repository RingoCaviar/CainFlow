// Offline only. Run with node --expose-gc scripts/benchmark-model-api.mjs.
import assert from 'node:assert/strict';
import { cpus } from 'node:os';
import { getEventListeners } from 'node:events';
import { createModelRegistry, createResponseAggregator, createModelTransport } from '../js/features/model-api/index.js';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { fixture } from '../tests/fixtures/model-api/runtime.mjs';
import { event, harness } from '../tests/fixtures/model-api/harness.mjs';

const args = fixture();
const { catalog } = args.model.modelApi;
const registry = createModelRegistry(catalog);
const profiles = Array.from({ length: 1000 }, (_, index) => ({
    id: 'user/profile-' + index, revision: 1, parent: 'builtin/generic-chat',
    capabilities: { temperature: { status: 'supported', min: 0, max: 1 } }
}));
const ids = { executionId: 'run', requestId: 'request', attemptId: 'attempt' };
const stamp = { ...ids, timestamp: 1, candidateIndex: 0 };
const deltas = Array.from({ length: 10000 }, (_, i) => ({
    ...stamp, sequence: i + 1, type: 'text.delta', blockId: 'text', delta: '好'
}));
function aggregate() {
    const aggregator = createResponseAggregator(ids);
    aggregator.apply({ ...stamp, sequence: 0, type: 'response.started' });
    for (const part of deltas) aggregator.apply(part);
    const result = aggregator.apply({ ...stamp, sequence: 10001, type: 'response.completed', finishReason: 'stop' });
    assert.equal(result.text.length, deltas.length);
}
function measure(run, warmup, repetitions) {
    for (let i = 0; i < warmup; i++) run();
    const elapsed = [];
    for (let i = 0; i < repetitions; i++) {
        const start = performance.now();
        run();
        elapsed.push(performance.now() - start);
    }
    elapsed.sort((a, b) => a - b);
    return { warmup, repetitions, p50ms: elapsed[Math.ceil(repetitions / 2) - 1],
        p95ms: elapsed[Math.ceil(repetitions * .95) - 1], maxMs: elapsed.at(-1) };
}
async function refresh() {
    const delta = event({ choices: [{ delta: { content: '好' } }] });
    const { transport } = harness(delta.repeat(1000) + event({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + event('[DONE]'),
        { split: 16384 });
    const start = performance.now();
    const updates = [];
    const chunks = [];
    const result = await requestChatCompletion(createChatRequestPlan(args), { transport,
        onText: () => updates.push(performance.now() - start), onChunk: chunk => chunks.push(chunk) });
    assert.equal(result.text, '好'.repeat(1000));
    assert.equal(chunks.join(''), result.text);
    return { durationMs: performance.now() - start, updates };
}
async function cancellations() {
    const active = new Set();
    const heapBytes = [];
    const plan = { ...ids, deploymentId: 'd', endpointId: 'e', providerId: 'p', protocolId: 'openai-chat',
        method: 'POST', timeoutMs: 60000, generation: 1, authorizationVersion: 1, responseMode: 'events', body: {} };
    for (let batch = 0; batch < 6; batch++) {
        for (let i = 0; i < 500; i++) {
            const control = new AbortController();
            const transport = createModelTransport(async ({ action, data }) => {
                if (action === 'open') active.add(data.attemptId);
                else if (action === 'cancel') active.delete(data.attemptId);
                return { result: { status: 200, headers: { 'content-type': 'text/event-stream' } } };
            });
            const response = await transport.open(plan, { ...ids, attemptId: batch + '-' + i, signal: control.signal });
            control.abort();
            response.close();
            await Promise.resolve();
            assert.equal(getEventListeners(control.signal, 'abort').length, 0);
            assert.equal(active.size, 0);
        }
        await new Promise(resolve => setImmediate(resolve));
        globalThis.gc?.();
        heapBytes.push(process.memoryUsage().heapUsed);
    }
    return { batches: 6, perBatch: 500, active: active.size, listeners: 0, gc: !!globalThis.gc, heapBytes };
}

console.log(JSON.stringify({
    runtime: process.version, cpu: cpus()[0].model, platform: process.platform, concurrency: 1,
    plan: measure(() => createChatRequestPlan(args), 50, 500),
    capabilities: measure(() => registry.getCapabilities('d'), 50, 500),
    profiles1000: measure(() => createModelRegistry({ ...catalog, profiles }), 3, 20),
    events10000: measure(aggregate, 3, 20),
    refresh1000: await refresh(), cancellations: await cancellations()
}, null, 2));
