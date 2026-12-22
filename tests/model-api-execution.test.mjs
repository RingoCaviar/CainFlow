import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelExecution, createMockTransport } from '../js/features/model-api/index.js';

const plan = { operation: 'chat', endpointId: 'e', timeoutMs: 2000, method: 'POST',
    body: {}, responseMode: 'json', idempotency: { operation: 'chat', ttlMs: 60000 } };

test('mock transport plus policy retries once; saving recovery never sends another request', async () => {
    const seen = [];
    const transport = createMockTransport(packet => {
        seen.push(packet);
        if (seen.length === 1) return { status: 429, headers: { 'retry-after': '2' }, chunks: [] };
        return { chunks: [new TextEncoder().encode('{"status":"completed","text":"你好"}')] };
    });
    let now = 0, offline = true;
    const execution = createModelExecution({ executionId: 'x',
        clock: { now: () => now, random: () => 0.5, sleep: async ms => { now += ms; } },
        save: () => { if (offline) throw new Error('disk unavailable'); }
    });
    const result = await execution.run(plan, async (packet, options) => {
        const response = await transport.open(packet, options);
        response.requireSuccess();
        return response.json();
    });
    assert.equal(result.text, '你好');
    assert.equal(execution.report().requests[0].checkpoint.text, '你好');
    assert.equal(now, 2000);
    assert.equal(seen[0].idempotencyKey, seen[1].idempotencyKey);
    assert.equal(execution.saveFailed, true);
    offline = false;
    await execution.retrySave();
    assert.equal(execution.saveFailed, false);
    assert.equal(seen.length, 2);
});

test('cancellation before commit wins; once committed late stop cannot overwrite the result', async () => {
    const first = createModelExecution({ executionId: 'first' });
    const branch = new AbortController();
    await assert.rejects(first.run(plan, () => {
        branch.abort();
        return { status: 'completed' };
    }, { signal: branch.signal }), { code: 'cancelled' });
    assert.equal(first.report().requests[0].status, 'cancelled');
    const second = createModelExecution({ executionId: 'second' });
    await second.run(plan, () => ({ status: 'completed' }));
    second.cancel();
    assert.equal(second.report().requests[0].status, 'completed');
});
