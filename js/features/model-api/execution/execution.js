import { check, nonBlank, snapshot } from '../contracts/values.js';
import { TransportError } from '../transport/frames.js';
import { account, createBudget, retryDelay, systemClock } from './policy.js';
import { createJournal } from './journal.js';

export function createModelExecution({
    executionId, timeoutMs = 300000, retries = 2, limits, signal, clock = systemClock,
    makeId = () => crypto.randomUUID(), save, allowAttempt = () => true
}) {
    check(nonBlank(executionId) && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 &&
        timeoutMs <= 2147483647, 'execution');
    check(Number.isInteger(retries) && retries >= 0 && retries <= 5, 'retries');
    const deadline = clock.now() + timeoutMs;
    const cancel = new AbortController();
    const signals = [cancel.signal, AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    const shared = AbortSignal.any(signals);
    const budget = createBudget(limits);
    const journal = createJournal(executionId, budget, clock, save);
    const corrected = new Set();
    const attemptIds = new Set();

    function guard(active) {
        check(!active.aborted, 'execution', 'cancelled');
        check(clock.now() < deadline, 'execution', 'deadline');
    }

    async function run(plan, send, { requestId = makeId(), signal: branch, correctionOf,
        authorized = false, kind = 'generation' } = {}) {
        const active = branch ? AbortSignal.any([shared, branch]) : shared;
        guard(active);
        check(nonBlank(requestId) && !journal.requests.has(requestId), 'requestId', 'duplicate_request');
        check(['generation', 'upload', 'poll', 'download'].includes(kind), 'kind');
        const frozen = snapshot(plan);
        const correcting = correctionOf !== undefined;
        if (correcting) {
            const original = journal.requests.get(correctionOf);
            check(authorized && kind === 'generation' && original?.kind === 'generation' &&
                !original.correctionOf && original.status === 'completed' && !corrected.has(correctionOf),
                'correction', 'unauthorized');
            budget.reserve('requests', 'corrections');
            corrected.add(correctionOf);
        } else if (kind === 'generation') budget.reserve('requests');
        const request = { requestId, kind, correctionOf, status: 'running' };
        journal.requests.set(requestId, request);
        const guarantee = frozen.idempotency;
        const idempotent = guarantee && guarantee.operation === frozen.operation && Number.isSafeInteger(guarantee.ttlMs)
            && guarantee.ttlMs > 0;
        const expires = idempotent ? clock.now() + guarantee.ttlMs : undefined;
        const idempotencyKey = idempotent ? makeId() : undefined;

        async function attempt(retry) {
            guard(active);
            check(await allowAttempt({ executionId, requestId, kind, retry, plan: frozen }) === true,
                'cost', 'confirmation_required');
            guard(active);
            check(expires === undefined || clock.now() < expires, 'idempotency', 'expired');
            budget.reserve(kind === 'generation' ? 'attempts' : kind);
            const attemptId = makeId();
            check(nonBlank(attemptId) && !attemptIds.has(attemptId), 'attemptId', 'duplicate_attempt');
            attemptIds.add(attemptId);
            const record = { requestId, attemptId, endpointId: frozen.endpointId, start: clock.now(),
                delivery: 'possibly_sent', partial: false };
            journal.attempts.push(record);
            let live = true;
            function checkpoint({ text, citations = [] }) {
                if (!live || active.aborted || request.status !== 'running') return;
                check(typeof text === 'string' && Array.isArray(citations), 'checkpoint');
                request.checkpoint = snapshot({ text, citations });
                if (text || citations.length) record.partial = true;
                record.delivery = 'response_received';
                void journal.persist();
            }
            try {
                const result = await send(frozen, { executionId, requestId, attemptId, idempotencyKey,
                    remainingMs: deadline - clock.now(), signal: active, checkpoint });
                live = false;
                record.delivery = 'response_received';
                record.httpStatus = result?.httpStatus;
                account(record, result?.usage, result?.cost);
                if (typeof result?.text === 'string') {
                    request.checkpoint = snapshot({ text: result.text, citations: result.citations ?? [] });
                }
                guard(active);
                if (result?.status && result.status !== 'completed') {
                    request.status = result.status;
                    record.code = result.error?.code;
                } else request.status = 'completed';
                return { result };
            } catch (error) {
                live = false;
                if (!record.partial && record.delivery !== 'response_received') {
                    record.delivery = error instanceof TransportError ? error.delivery : 'possibly_sent';
                }
                record.httpStatus ??= error.status;
                record.partial ||= !!error.partial;
                if (!record.cost) account(record, error.usage, error.cost);
                record.code = error.code ?? 'failed';
                if (retry < retries && !active.aborted) {
                    const wait = retryDelay(error, record, retry, clock, deadline, expires);
                    const counter = kind === 'generation' ? 'attempts' : kind;
                    if (wait !== undefined) {
                        check(budget.available(counter), counter, 'budget_exhausted');
                        record.waitMs = wait;
                        record.retryReason = record.code;
                        return { wait };
                    }
                }
                throw error;
            } finally {
                record.end = clock.now();
            }
        }

        try {
            for (let retry = 0; ; retry++) {
                const step = await budget.slot(() => attempt(retry));
                if (step.wait === undefined) return step.result;
                request.status = 'waiting';
                await journal.persist(true);
                guard(active);
                await clock.sleep(step.wait, active);
                request.status = 'running';
            }
        } catch (error) {
            request.status = active.aborted ? 'cancelled' : 'failed';
            request.code = active.aborted ? 'cancelled' : error.code ?? 'failed';
            throw error;
        } finally {
            await journal.persist(true);
        }
    }

    return Object.freeze({
        run, cancel: () => cancel.abort(), report: journal.report,
        beginOperation: async input => {
            guard(shared);
            const entry = await journal.beginOperation(input);
            guard(shared);
            return entry;
        },
        completeOperation: journal.completeOperation,
        retrySave: () => journal.persist(true),
        get saveFailed() { return journal.dirty; }
    });
}
