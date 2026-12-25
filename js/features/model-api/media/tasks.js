import { check, nonBlank, snapshot } from '../contracts/values.js';

export function submitTask({ remoteTaskId, delivery, executionId = crypto.randomUUID(), providerId, deploymentId,
    endpointId, upstreamModelId, protocol, revision, modelId, binding, kind, index = 0 }, now = Date.now()) {
    const unknown = remoteTaskId == null && ['possibly_sent', 'response_received'].includes(delivery);
    check((unknown || nonBlank(remoteTaskId)) && [executionId, providerId, deploymentId, endpointId, upstreamModelId, protocol, modelId]
        .every(nonBlank) && ['image', 'video'].includes(kind), 'mediaTask');
    return {
        localTaskId: crypto.randomUUID(), taskId: remoteTaskId, remoteTaskId, executionId, providerId,
        deploymentId, endpointId, upstreamModelId, protocol, revision, modelId, kind, index, createdAt: now,
        binding: snapshot(binding), localStatus: unknown ? 'interrupted' : 'waiting', remoteStatus: unknown ? 'unknown' : 'submitted',
        delivery: unknown ? delivery : 'response_received', generation: unknown ? 'unknown' : 'submitted',
        acquisition: 'pending', persistence: 'pending', publication: 'pending',
        counts: { generation: 1, poll: 0, download: 0 }
    };
}

export function getTask(records, localTaskId) {
    const task = records.find(row => row.localTaskId === localTaskId);
    return task && snapshot(task);
}

export function stopMediaTask(task, { abandon = false } = {}) {
    if (!task || ['completed', 'cancelled', 'failed'].includes(task.localStatus)) return;
    task.localStatus = abandon ? 'abandoned' : 'interrupted';
    if (task.generation === 'unknown') return '任务提交结果未知，远程可能已开始计费。请先在原供应商处核实，避免重复提交。';
    if (task.generation === 'completed') return '远程生成已完成，本地交付中断。可使用原任务恢复。';
    return '已停止本地等待，远程任务可能仍在执行并计费。';
}

export async function cancelMediaTask(task, cancel) {
    if (!stopMediaTask(task) || !task.remoteTaskId || task.generation === 'completed' || !cancel) return false;
    const response = await cancel(snapshot(task));
    if (response?.confirmed !== true || response.remoteTaskId !== task.remoteTaskId) return false;
    task.remoteStatus = 'cancelled';
    task.localStatus = 'cancelled';
    return true;
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        function aborted() { clearTimeout(timer); reject(signal.reason); }
        const timer = setTimeout(() => { signal?.removeEventListener('abort', aborted); resolve(); }, ms);
        signal?.addEventListener('abort', aborted, { once: true });
    });
}

// One limiter per runtime. A delayed query releases its slot before backoff.
export function createMediaPoller({ concurrency = 4, now = Date.now, wait = sleep } = {}) {
    check(Number.isSafeInteger(concurrency) && concurrency > 0, 'concurrency');
    const queue = [];
    const blocked = new Map();
    let active = 0;
    async function slot(send, signal) {
        signal?.throwIfAborted();
        if (active >= concurrency) await new Promise((resolve, reject) => {
            const resume = () => { signal?.removeEventListener('abort', abort); resolve(); };
            function abort() { queue.splice(queue.indexOf(resume), 1); reject(signal.reason); }
            signal?.addEventListener('abort', abort, { once: true });
            queue.push(resume);
        });
        else active++;
        try { signal?.throwIfAborted(); return await send(); }
        finally { if (queue.length) queue.shift()(); else active--; }
    }
    function session({ task, providerId, signal, initialMs = 0, intervalMs, maxAttempts, timeoutMs, maxDownloads = 16 }) {
        check([initialMs, intervalMs].every(n => Number.isFinite(n) && n >= 0)
            && [maxAttempts, maxDownloads].every(n => Number.isSafeInteger(n) && n > 0)
            && Number.isFinite(timeoutMs) && timeoutMs > 0, 'polling');
        const deadline = now() + timeoutMs;
        const deadlineSignal = AbortSignal.timeout(Math.min(2147483647, Math.ceil(timeoutMs)));
        signal = signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal;
        let attempts = 0, downloads = 0, next = now() + initialMs;
        const timeout = () => Object.assign(Error('轮询超时，请使用原任务恢复进度。'), { failureCategory: 'timeout' });
        async function query(send) {
            while (attempts < maxAttempts) {
                signal?.throwIfAborted();
                const target = Math.max(next, blocked.get(providerId) || 0);
                if (Math.max(now(), target) >= deadline) throw timeout();
                if (target > now()) await wait(target - now(), signal);
                const response = await slot(async () => {
                    if (now() >= deadline) throw timeout();
                    if (blocked.get(providerId) > now()) return null;
                    blocked.delete(providerId);
                    attempts++;
                    if (task) {
                        task.counts.poll++;
                        task.localStatus = 'waiting';
                    }
                    return send({ signal, attempt: attempts, remainingMs: deadline - now() });
                }, signal);
                if (!response) continue;
                next = now() + intervalMs;
                if (response.status !== 429) return response;
                await response.body?.cancel();
                const retry = response.headers?.get('retry-after');
                const delay = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now()) : 0;
                const until = now() + Math.max(delay || 0, Math.min(30000, intervalMs * 2 ** Math.min(attempts - 1, 5)));
                blocked.set(providerId, Math.max(blocked.get(providerId) || 0, until));
            }
            throw timeout();
        }
        async function download(acquire) {
            if (++downloads > maxDownloads || now() >= deadline) throw timeout();
            signal?.throwIfAborted();
            if (task) { task.counts.download++; task.acquisition = 'running'; }
            try {
                const result = await slot(() => acquire(signal), signal);
                signal?.throwIfAborted();
                if (task) task.acquisition = 'completed';
                return result;
            } catch (error) {
                if (task) task.acquisition = 'failed';
                throw error;
            }
        }
        // The bridge also uses cancellation to stop an in-flight HTTP request.
        // Preserve the distinction between a user stop and an expired polling budget.
        const bounded = run => async action => {
            try {
                const value = await run(action);
                signal.throwIfAborted();
                return value;
            } catch (error) {
                if (deadlineSignal.aborted && signal.reason === deadlineSignal.reason) throw timeout();
                throw error;
            }
        };
        return { query: bounded(query), download: bounded(download) };
    }
    return { session };
}
