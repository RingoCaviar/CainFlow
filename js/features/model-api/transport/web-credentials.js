// Kept outside documents, backups and configuration exports. The key is
// non-extractable, but code running on this origin can still use it.
const encoder = new TextEncoder();
let database;
let writes = Promise.resolve();

// Finish writes in UI order, including revocation during encryption.
function enqueue(action) {
    const result = writes.then(action);
    writes = result.catch(() => {});
    return result;
}

function openStore() {
    if (!database) database = new Promise((resolve, reject) => {
        const request = indexedDB.open('cainflow:' + window.__cainflowRuntime.siteId + ':credentials', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('grants');
        request.onblocked = () => reject(new Error('credential_store_blocked'));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { db.close(); database = undefined; };
            resolve(db);
        };
    }).catch(error => { database = undefined; throw error; });
    return database;
}

async function transact(mode, action) {
    const db = await openStore();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('grants', mode);
        const request = action(tx.objectStore('grants'));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
    });
}

function context(id, grant, iv) {
    return { name: 'AES-GCM', iv, additionalData: encoder.encode(JSON.stringify([id, grant.endpoint, grant.revision])) };
}

export function rememberGrant(id, grant) {
    return enqueue(() => encryptAndStore(id, grant));
}

async function encryptAndStore(id, grant) {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(context(id, grant, iv), key, encoder.encode(JSON.stringify(grant)));
    await transact('readwrite', store => store.put({ key, iv, data }, id));
}

export async function readGrant(id, endpoint, revision) {
    await writes;
    const saved = await transact('readonly', store => store.get(id));
    if (saved?.remember === false) return saved;
    if (!saved || !revision) return;
    const bytes = await crypto.subtle.decrypt(context(id, { endpoint, revision }, saved.iv), saved.key, saved.data);
    return JSON.parse(new TextDecoder().decode(bytes));
}

export function forgetGrant(id, optOut = false) {
    return enqueue(() => transact('readwrite', store => optOut ? store.put({ remember: false }, id) : store.delete(id)));
}
