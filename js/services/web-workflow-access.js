// Locks only establish whether a document is still alive after a reload.
// The IndexedDB lease and graph must agree in the transaction that publishes.
const leaseKey = id => 'editor:' + id;
const draftKey = (id, owner) => 'recovery:' + id + ':' + owner;
const lifetime = 90000;

function conflict(message) {
    throw Object.assign(new Error(message), { status: 409 });
}

export function createWebWorkflowAccess({ inspect, transact, read, readGraph, documents }) {
    const owner = crypto.randomUUID();
    const held = new Set();
    const recovery = [];
    let witness = false;
    let release;
    let notify = () => {};

    async function observe() {
        if (!navigator.locks?.request) return;
        await new Promise(resolve => {
            navigator.locks.request('cainflow:' + owner, () => {
                witness = true;
                resolve();
                return new Promise(done => { release = done; });
            }).catch(resolve);
        });
    }

    // Only check previously observed owners. A lock taken between query() and
    // the write transaction must never be mistaken for an abandoned page.
    async function abandoned(ids) {
        const gone = new Set();
        if (!ids.length || !navigator.locks?.query) return gone;
        const leases = await inspect((_, store) => Promise.all(ids.map(id => read(store, leaseKey(id)))));
        if (!leases.some(lease => lease?.witness && lease.owner !== owner)) return gone;
        const locks = await navigator.locks.query().catch(() => null);
        for (const lease of leases) {
            if (lease?.witness && locks && !locks.held.some(item => item.name === 'cainflow:' + lease.owner)) {
                gone.add(lease.owner);
            }
        }
        return gone;
    }

    function grant(store, id, revision, storageEpoch) {
        store.put({ owner, witness, revision, storageEpoch, expires: Date.now() + lifetime }, leaseKey(id));
    }

    async function sync(tabs, claim) {
        const requested = new Map(tabs.filter(tab => tab.workflowId).map(tab => [tab.workflowId, tab]));
        const gone = claim ? await abandoned([...requested.keys()]) : new Set();
        const active = await transact('readwrite', async ({ entries, storageEpoch }, store) => {
            const granted = new Set();
            for (const id of new Set([...requested.keys(), ...held])) {
                const lease = await read(store, leaseKey(id));
                const tab = requested.get(id);
                if (!tab) {
                    if (lease?.owner === owner) store.delete(leaseKey(id));
                    continue;
                }
                const entry = entries.find(item => item.workflowId === id);
                const revision = entry?.revision || 0;
                const current = lease?.owner === owner && lease.expires > Date.now();
                if (current) {
                    if (lease.revision !== revision || lease.storageEpoch !== storageEpoch) continue;
                } else {
                    if (!claim && (lease || !tab.identityPendingSave)) continue;
                    if (lease && lease.expires > Date.now() && !gone.has(lease.owner)) continue;
                    if (tab.data && ((tab.data.mediaOwnershipRevision || 0) !== revision
                        || (revision && tab.data.mediaOwnershipStorageEpoch !== storageEpoch))) continue;
                }
                grant(store, id, revision, storageEpoch);
                granted.add(id);
            }
            return granted;
        });
        held.clear();
        active.forEach(id => held.add(id));
        notify();
    }

    // Deleting an occupied workflow must not invalidate another
    // editor's save path. Unopened documents need no lease to be managed.
    async function guardRemoval(store, id) {
        const lease = await read(store, leaseKey(id));
        if (lease && lease.owner !== owner && lease.expires > Date.now()) {
            conflict('其他页面正在编辑此工作流，请关闭后再删除');
        }
        store.delete(leaseKey(id));
    }

    function deny(id) {
        held.delete(id);
        notify();
        conflict('编辑资格已失效，保留当前修改后请另存副本或重新打开');
    }

    async function guardWrite(store, entry, epoch) {
        const lease = await read(store, leaseKey(entry.workflowId));
        if (lease?.owner !== owner || !(lease.expires > Date.now())
            || lease.revision !== entry.revision || lease.storageEpoch !== epoch) deny(entry.workflowId);
    }

    function publish(store, graph) {
        const { workflowId, mediaOwnershipRevision, mediaOwnershipStorageEpoch } = graph;
        grant(store, workflowId, mediaOwnershipRevision, mediaOwnershipStorageEpoch);
        store.delete(draftKey(workflowId, owner));
        store.transaction.addEventListener('complete', () => held.add(workflowId));
    }

    // A legacy session may be the only copy of an edit. Give it a durable
    // recovery record before replacing the tab with its published graph.
    async function preserveDraft(store, tab, updatedAt, owner) {
        if (tab.data?.workflowId !== tab.workflowId || typeof tab.name !== 'string') {
            // Never persist an incompatible legacy tab as a broken recovery record.
            recovery.push({ ...tab, updatedAt });
            return;
        }
        const key = draftKey(tab.workflowId, owner);
        if (!await read(store, key)) {
            store.add({ ...tab, version: 1, owner, key, updatedAt }, key);
        }
    }

    async function restore(record) {
        // Session tabs hold the workspace layout, not the canonical documents.
        // Never queue a previous page's uncommitted edits for automatic saving.
        const session = record.value;
        const tabs = session?.workflowTabs || [];
        const mode = tabs.some(tab => tab.dirty) ? 'readwrite' : 'readonly';
        const { drafts, entries, storageEpoch } = await transact(mode, async ({ entries, storageEpoch }, store) => {
            for (const tab of tabs) {
                let entry = entries.find(item => item.workflowId === tab.workflowId);
                // Older first runs cached an unpublished ID under the saved name.
                // Reconcile only at startup, before the user selects a delete target.
                if (!entry && tab.workflowId && tab.data?.workflowId === tab.workflowId) {
                    entry = entries.find(item => item.name === tab.name);
                    if (!entry || tabs.some(other => other.workflowId === entry.workflowId)) continue;
                    if (tab.dirty) await preserveDraft(store, tab, record.updatedAt, tab.recoveryOwner || 'session');
                    if (session.activeWorkflowId === tab.workflowId) session.activeWorkflowId = entry.workflowId;
                    tab.workflowId = entry.workflowId;
                    tab.dirty = false;
                    delete tab.recoveryOwner;
                }
                if (!entry) continue;
                const saved = await readGraph(store, entry, storageEpoch);
                if (tab.dirty && !tab.recoveryOwner) {
                    await preserveDraft(store, tab, record.updatedAt, 'session-' + record.updatedAt);
                }
                if (session.activeWorkflowId === tab.workflowId) {
                    session.activeWorkflowName = entry.name;
                    for (const field of ['nodes', 'connections', 'groups', 'notes']) {
                        session[field] = saved[field] || [];
                    }
                }
                tab.name = entry.name;
                tab.data = { ...saved, canvas: tab.data?.canvas || saved.canvas };
                tab.dirty = false;
                tab.identityPendingSave = false;
            }
            return new Promise((resolve, reject) => {
                const request = store.getAll(IDBKeyRange.bound('recovery:', 'recovery;', false, true));
                request.onerror = () => reject(request.error);
                request.onsuccess = () => resolve({ drafts: request.result, entries, storageEpoch });
            });
        });
        for (const draft of drafts) {
            if (draft?.version !== 1 || !draft.owner || !draft.workflowId
                || draft.key !== draftKey(draft.workflowId, draft.owner)
                || draft.workflowId !== draft.data?.workflowId || typeof draft.name !== 'string') {
                throw new Error('草稿记录损坏或版本过新，未覆盖原始数据');
            }
            // An interrupted first run could leave an unpublished draft without
            // an epoch. Bind only its in-memory copy to the site we just read.
            if (!draft.data.mediaOwnershipRevision && !draft.data.mediaOwnershipStorageEpoch
                && !entries.some(entry => entry.workflowId === draft.workflowId)) {
                draft.data.mediaOwnershipStorageEpoch = storageEpoch;
            }
            recovery.push(draft);
        }
        return record;
    }

    const sessionDocuments = {
        read: async name => {
            const record = await documents.read(name);
            return name === 'session' ? restore(record) : record;
        },
        write(name, value, options) {
            if (name !== 'session') return documents.write(name, value, options);
            return documents.write(name, value, { ...options, async stage(store) {
                for (const tab of value.workflowTabs || []) {
                    if (!tab.dirty) continue;
                    tab.recoveryOwner = owner;
                    const key = draftKey(tab.workflowId, owner);
                    store.put({ ...tab, version: 1, key, owner, updatedAt: Date.now() }, key);
                }
                // Keep stale drafts independently without replacing the active
                // workspace in the session shared with a newer editor.
                if (!value.activeWorkflowId) return true;
                const lease = await read(store, leaseKey(value.activeWorkflowId));
                return lease?.owner === owner && lease.expires > Date.now();
            } });
        }
    };

    function updateDraft(draft, action) {
        return transact('readwrite', async (_, store) => {
            if (draft.key !== draftKey(draft.workflowId, draft.owner)) return;
            const current = await read(store, draft.key);
            if (current?.version === 1 && current.updatedAt === draft.updatedAt) action(store, current);
        });
    }

    return {
        sessionDocuments, sync, guardWrite, guardRemoval, publish, observe,
        stop: () => release?.(),
        suspend: () => { held.clear(); notify(); },
        canEdit: id => held.has(id),
        onChange: listener => { notify = listener; },
        async availableDrafts() {
            const gone = await abandoned(recovery.map(draft => draft.workflowId));
            return inspect(async (_, store) => {
                const available = [];
                for (const draft of recovery) {
                    const lease = await read(store, leaseKey(draft.workflowId));
                    if (draft.owner && lease?.owner === draft.owner && lease.expires > Date.now()
                        && !gone.has(draft.owner)) continue;
                    if (!draft.key || await read(store, draft.key)) available.push(draft);
                }
                return available;
            });
        },
        defer: draft => updateDraft(draft, (store, current) => store.put({ ...current, deferred: true }, draft.key)),
        discard: draft => updateDraft(draft, store => store.delete(draft.key))
    };
}
