/** Debounce durable writes by workflow identity, retaining edits made during a write. */
export function createWorkflowAutosave({ save, onFailure = () => {}, onSaved = () => {},
    canSave = () => true, isBlocked = () => false, delay = 3000, setTimer = setTimeout, clearTimer = clearTimeout }) {
    const pending = new Map();
    const running = new Map();
    const timers = new Map();
    const retries = new Map();
    let revision = 0;

    function cancelTimer(id) {
        clearTimer(timers.get(id));
        timers.delete(id);
    }

    function schedule(id, after = delay) {
        cancelTimer(id);
        const timer = setTimer(() => { timers.delete(id); void flush(id); }, after);
        timer?.unref?.();
        timers.set(id, timer);
    }

    function change(id) {
        if (!id) return;
        retries.delete(id);
        pending.set(id, ++revision);
        schedule(id);
    }

    async function flush(id, force = false) {
        cancelTimer(id);
        if (running.has(id)) {
            if (!await running.get(id)) return false;
            return pending.has(id) ? flush(id, force) : true;
        }
        if (!pending.has(id)) return true;
        if (isBlocked(id) || (!force && !canSave(id))) { schedule(id); return false; }
        const version = pending.get(id);
        const task = (async () => {
            try {
                if (!await save(id)) throw new Error('工作流保存失败');
                retries.delete(id);
                if (pending.get(id) === version) pending.delete(id);
                onSaved(id, pending.has(id));
                return true;
            } catch (error) {
                onFailure(id, error, version);
                const outcome = error?.outcome;
                const retryable = outcome?.documentPersisted || outcome?.publicationUnknown || outcome?.status >= 500;
                const attempts = retries.get(id) || 0;
                if (pending.has(id) && pending.get(id) !== version && !timers.has(id)) {
                    schedule(id);
                } else if (pending.get(id) === version && retryable && attempts < 3) {
                    retries.set(id, attempts + 1);
                    schedule(id, delay * 2 ** attempts);
                }
                return false;
            }
        })();
        running.set(id, task);
        try { return await task; }
        finally { running.delete(id); }
    }

    async function drain(ids = [...pending.keys()], { force = false } = {}) {
        const results = [];
        for (const id of ids) {
            let ok;
            do { ok = await flush(id, force); } while (ok && pending.has(id));
            results.push({ workflowId: id, status: ok ? 'committed' : 'failed' });
        }
        return { status: 'completed', results };
    }

    return { change, flush: drain, hasPending: () => pending.size > 0,
        isPending: id => pending.has(id),
        pendingVersion: id => pending.get(id),
        forget(id) { cancelTimer(id); pending.delete(id); retries.delete(id); } };
}
