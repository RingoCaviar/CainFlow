// Retain only a short burst of local raster work. Never key on node IDs or
// mutable URLs, which can point at different pixels after a workflow switch.
const MAX_BYTES = 96 * 1024 * 1024;
const MAX_ENTRIES = 8;
const IDLE_MS = 5000;

export function createImageResizeCache() {
    const ready = [];
    const pending = [];
    let timer;

    function touch(entry) {
        ready.push(entry);
        clearTimeout(timer);
        timer = setTimeout(() => { ready.length = 0; }, IDLE_MS);
        timer.unref?.();
        return entry.value;
    }

    function lookup(source, key) {
        const index = ready.findIndex(item => item.key === key && item.source === source);
        if (index >= 0) return touch(ready.splice(index, 1)[0]);
    }

    function remember(source, key, value) {
        // Count both string keys and results conservatively, even when shared.
        const bytes = source.length * 2 + (value.dataUrl
            ? value.dataUrl.length * 2
            : value.width * value.height * 4);
        if (bytes > MAX_BYTES) return;
        const index = ready.findIndex(item => item.key === key && item.source === source);
        if (index >= 0) ready.splice(index, 1);
        touch({ source, key, value, bytes });
        let total = ready.reduce((sum, item) => sum + item.bytes, 0);
        while (total > MAX_BYTES || ready.length > MAX_ENTRIES) total -= ready.shift().bytes;
    }

    async function reuse(source, key, create) {
        if (!/^data:image\/(?:png|jpe?g|webp)[;,]/i.test(source)) return create();
        const cached = lookup(source, key);
        if (cached) return cached;
        const current = pending.find(item => item.key === key && item.source === source);
        if (current) return current.promise;
        const job = { source, key, promise: create() };
        pending.push(job);
        try {
            const result = await job.promise;
            if (result) remember(source, key, result);
            return result;
        } finally {
            pending.splice(pending.indexOf(job), 1);
        }
    }

    return { reuse };
}
