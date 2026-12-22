import { check, nonBlank, snapshot } from '../contracts/values.js';
import { totals } from './policy.js';

export function recoverModelExecution(saved) {
    check(nonBlank(saved?.executionId) && Array.isArray(saved.requests) && Array.isArray(saved.operations), 'saved');
    const requests = saved.requests.map(request => ['running', 'waiting'].includes(request.status)
        ? { ...request, status: 'interrupted' } : request);
    const operations = saved.operations.map(op => op.status === 'started'
        ? { ...op, status: 'unverified' } : op);
    return snapshot({ ...saved, requests, operations });
}

export function createJournal(executionId, budget, clock, save) {
    const requests = new Map();
    const operations = new Map();
    const attempts = [];
    let last = -Infinity;
    let tail = Promise.resolve();
    let dirty = false;
    let revision = 0;

    function report() {
        return snapshot({ executionId, requests: [...requests.values()], attempts, operations: [...operations.values()],
            counters: budget.counters, costs: totals(attempts), revision });
    }
    function persist(force = false) {
        if (!save || (!force && clock.now() - last < 1000)) return tail;
        last = clock.now();
        revision++;
        const state = report();
        tail = tail.then(() => save(state)).then(() => { dirty = false; }, () => { dirty = true; });
        return tail;
    }

    // Reserve the operation identity before the caller may perform a side effect.
    async function beginOperation({ operationId, callId, authorized, kind }) {
        check(authorized === true && nonBlank(operationId) && nonBlank(callId) &&
            ['read', 'write', 'paid', 'destructive'].includes(kind), 'operation', 'unauthorized');
        const old = operations.get(operationId);
        if (old) {
            check(old.callId === callId && old.kind === kind, 'operationId', 'identity_mismatch');
            return snapshot({ execute: false, ...old });
        }
        const entry = { operationId, executionId, callId, kind, status: 'started' };
        operations.set(operationId, entry);
        await persist(true);
        if (dirty) {
            entry.status = 'unverified';
            return snapshot({ execute: false, ...entry });
        }
        return snapshot({ execute: true, ...entry });
    }
    async function completeOperation(operationId, resultRef) {
        const entry = operations.get(operationId);
        check(entry?.status === 'started' && nonBlank(resultRef), 'operation', 'invalid_operation');
        Object.assign(entry, { status: 'completed', resultRef });
        await persist(true);
        return snapshot(entry);
    }
    return { requests, attempts, persist, report, beginOperation, completeOperation,
        get dirty() { return dirty; } };
}
