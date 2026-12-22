import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelExecution, recoverModelExecution, TransportError } from '../js/features/model-api/index.js';

const plan = { endpointId: 'e', operation: 'chat', body: { model: 'alias' } };
const protectedPlan = { ...plan, idempotency: { operation: 'chat', ttlMs: 60000 } };
function context(options = {}) {
    let now = 0, id = 0;
    const waits = [];
    const clock = { now: () => now, random: () => 0.5, sleep: async ms => { waits.push(ms); now += ms; } };
    return { clock, waits, execution: createModelExecution({ executionId: 'x', clock, makeId: () => 'id-' + ++id, ...options }) };
}
const http = (status, retryAfter) => new TransportError('http', { delivery: 'response_received', status, retryAfter });
const transient = () => new TransportError('dns_temporary', { delivery: 'not_sent' });

test('guarded 429 observes Retry-After, request and key stay fixed, attempt identity changes', async () => {
    const { execution, waits } = context();
    const calls = [];
    await execution.run(protectedPlan, async (frozen, ids) => {
        assert.ok(Object.isFrozen(frozen.body));
        calls.push(ids);
        if (calls.length === 1) throw http(429, '3');
        return { status: 'completed', usage: { totalTokens: 2 }, cost: { currency: 'USD', kind: 'confirmed', amount: 1 } };
    });
    assert.deepEqual(waits, [3000]);
    assert.equal(calls[0].requestId, calls[1].requestId);
    assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
    assert.notEqual(calls[0].attemptId, calls[1].attemptId);
    const report = execution.report();
    assert.equal(report.costs.unknown.unknown, 1);
    assert.equal(report.costs.USD.confirmed, 1);
    assert.equal(report.attempts[0].httpStatus, 429);
    assert.equal(report.attempts[0].retryReason, 'http');
});

test('status alone, possibly sent, partial output, expired keys and excessive waits prohibit replay', async () => {
    for (const [packet, error, partial] of [
        [plan, http(429)], [protectedPlan, new TransportError('first_byte_timeout')],
        [protectedPlan, http(503), true], [protectedPlan, http(403)], [protectedPlan, http(429, '31')],
        [{ ...plan, idempotency: { operation: 'chat', ttlMs: 999 } }, http(502)],
        [{ ...plan, idempotency: { operation: 'upload', ttlMs: 60000 } }, http(504)]
    ]) {
        const { execution, waits } = context();
        await assert.rejects(execution.run(packet, (_, { checkpoint }) => {
            if (partial) checkpoint({ text: 'partial' });
            throw error;
        }));
        assert.deepEqual(waits, []);
        assert.equal(execution.report().attempts.length, 1);
    }
});

test('shared counters cap attempts, corrections, upload and concurrent work', async () => {
    const { execution, waits } = context({ limits: { attempts: 2, upload: 1, concurrency: 1 } });
    await assert.rejects(execution.run(plan, () => { throw transient(); }), { code: 'budget_exhausted' });
    assert.equal(execution.report().counters.attempts, 2);
    assert.deepEqual(waits, [1000]);
    const wait = Promise.withResolvers();
    const upload = execution.run(plan, () => wait.promise, { kind: 'upload' });
    await assert.rejects(execution.run(plan, () => {}, { kind: 'poll' }), { code: 'budget_exhausted' });
    wait.resolve({ status: 'completed' });
    await upload;
    await assert.rejects(execution.run(plan, () => {}, { kind: 'upload' }), { code: 'budget_exhausted' });
    const other = context().execution;
    await other.run(plan, () => ({}), { requestId: 'original' });
    const correction = { correctionOf: 'original', authorized: true };
    await other.run(plan, () => ({}), correction);
    await assert.rejects(other.run(plan, () => ({}), correction), { code: 'unauthorized' });
    assert.equal(other.report().counters.requests, 2);
    assert.equal(other.report().counters.corrections, 1);
});

test('cancellation interrupts backoff, disabling retries and deadline prevent extra attempts', async () => {
    const { execution, clock } = context();
    clock.sleep = async (_, signal) => {
        execution.cancel();
        assert.ok(signal.aborted);
    };
    await assert.rejects(execution.run(plan, () => { throw transient(); }), { code: 'cancelled' });
    assert.equal(execution.report().requests[0].status, 'cancelled');
    assert.equal(execution.report().attempts.length, 1);
    for (const options of [{ retries: 0 }, { timeoutMs: 900 }]) {
        const { execution: single, waits } = context(options);
        await assert.rejects(single.run(plan, () => { throw transient(); }));
        assert.deepEqual(waits, []);
    }
});

test('checkpoint recovery is passive and completed tool identity is reusable without replay', async () => {
    const saved = [];
    const { execution } = context({ save: state => saved.push(state) });
    await execution.run(plan, (_, { checkpoint }) => {
        checkpoint({ text: 'a', arguments: 'private' });
        checkpoint({ text: 'ab' });
        return { status: 'completed' };
    });
    assert.equal(saved.length, 2);
    assert.equal(recoverModelExecution(saved[0]).requests[0].status, 'interrupted');
    assert.equal(saved[1].requests[0].checkpoint.text, 'ab');
    assert.ok(!JSON.stringify(saved).includes('private'));
    const tool = { operationId: 'o', callId: 'c', kind: 'paid', authorized: true };
    assert.equal((await execution.beginOperation(tool)).execute, true);
    assert.equal(recoverModelExecution(saved.at(-1)).operations[0].status, 'unverified');
    assert.equal((await execution.beginOperation(tool)).execute, false);
    await execution.completeOperation('o', 'ref');
    assert.equal((await execution.beginOperation(tool)).resultRef, 'ref');
    await assert.rejects(execution.beginOperation({ ...tool, callId: 'other' }), { code: 'identity_mismatch' });
});

test('cost approval gates every retry, estimates and unknown charges never merge currencies', async () => {
    const { execution } = context({ allowAttempt: ({ retry }) => !retry });
    await assert.rejects(execution.run(plan, () => { throw transient(); }), { code: 'confirmation_required' });
    assert.equal(execution.report().attempts.length, 1);
    for (const currency of ['USD', 'CNY']) {
        await execution.run(plan, () => ({ cost: { currency, kind: 'estimated', amount: 2 } }));
    }
    assert.equal(execution.report().costs.USD.estimated, 2);
    assert.equal(execution.report().costs.CNY.estimated, 2);
});
