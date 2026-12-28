import { createUndoMediaProtection } from '../features/persistence/undo-media-protection.js';

// The page owns the stack. Each stack slot holds shared locks until that
// particular record leaves the stack. Closing the page releases only its locks.
// Browsers without Web Locks can edit, but never physically prune this cache.
export function createWebUndo(siteId) {
    const records = new Map();
    const name = key => 'cainflow:' + siteId + ':session-undo:' + key;
    function release(id) {
        records.get(id)?.finish();
        records.delete(id);
    }
    const protection = createUndoMediaProtection({
        requestSync({ recordId, assetKeys }) {
            let finish;
            const retained = new Promise(resolve => { finish = resolve; });
            const record = { assetKeys, finish };
            records.set(recordId, record);
            if (!navigator.locks) return;
            try {
                for (const asset of assetKeys) {
                    navigator.locks.request(name(asset), { mode: 'shared' }, () => retained)
                        .catch(() => { record.unavailable = true; });
                }
            } catch (error) {
                release(recordId);
                throw error;
            }
        },
        async request({ action, recordIds }) {
            for (const id of action === 'end' ? records.keys() : recordIds) release(id);
        }
    });
    return {
        protection: { ...protection, hasMedia: snapshot => records.has(snapshot.historyId) },
        async whenUnprotected(asset, action) {
            if (!navigator.locks || [...records.values()].some(row => row.unavailable || row.assetKeys.includes(asset))) return false;
            return navigator.locks.request(name(asset), { ifAvailable: true }, lock => lock ? action() : false);
        }
    };
}
