import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunCostGuard, costGuardReasons } from '../js/features/execution/run-cost-guard.js';

const model = { id: 'image', referencePrices: [{ providerId: 'p', currency: 'CNY', unit: 'request', amount: 1 }] };
const provider = { id: 'p' };
const estimate = { calls: 2, unknownCalls: 0, totals: { CNY: 2 }, rows: [{ unknown: [] }] };

test('a concurrent extra submission cannot exceed the explicitly confirmed amount without a new confirmation', async () => {
    const requests = [];
    const guard = createRunCostGuard({ estimate, limits: { maxCalls: 1 }, authorize: async next => { requests.push(next.calls); return requests.length === 1; } });
    await guard.start();
    await Promise.all([guard.beforeSubmission(model, provider), guard.beforeSubmission(model, provider)]);
    await assert.rejects(guard.beforeSubmission(model, provider), /取消/);
    await assert.rejects(guard.beforeSubmission(model, provider), /取消/);
    assert.deepEqual(requests, [2, 3]);
});

test('unknown cost only triggers an amount guard when a relevant limit exists', () => {
    const uncertain = { calls: 1, unknownCalls: 0, totals: {}, rows: [{ unknown: [{ currency: 'USD' }] }] };
    assert.equal(costGuardReasons(uncertain, { amounts: { CNY: 1 } }).length, 0);
    assert.equal(costGuardReasons(uncertain, { amounts: { USD: 1 } }).length, 1);
});
