import { createLargeJsonBody } from './large-json-body.js';

const DIRECT_KEY_DOCUMENTS = new Map([
    ['nodeflow_ai_state', 'session'],
    ['nodeflow_ai_viewport_state', 'viewport_state'],
    ['cainflow_ui_bootstrap', 'ui_bootstrap'],
    ['cainflow_prompt_library', 'prompt_library'],
    ['cainflow_logs_state', 'logs_state'],
    ['cainflow_request_statistics', 'request_statistics']
]);

const GROUP_DOCUMENTS = [
    { name: 'update_state', prefix: 'cainflow_update_' },
    { name: 'network_detection', prefix: 'cainflow_network_' },
    { name: 'notice_state', prefix: 'cainflow_', fallback: true }
];

const KEEPALIVE_BODY_LIMIT = 60 * 1024;

class SerializedDocument {
    constructor(json) { this.json = json; }
}

function parseStoredJson(value, fallback = null) {
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

export class DocumentStorage {
    constructor(backend = null) {
        this.backend = backend;
        this.values = new Map();
        this.groups = new Map();
        this.pending = new Map();
        this.flushPromise = null;
        this.retryTimer = null;
        this.lastError = null;
        this.onError = null;
        this.hydrated = false;
        this.keepaliveBytes = 0;
        this.documentVersions = new Map();
        this.savedVersions = new Map();
        this.documentErrors = new Map();
        this.promptLibraryWrite = Promise.resolve();
    }

    async hydrate() {
        if (this.hydrated) return this;
        const names = [...new Set([...DIRECT_KEY_DOCUMENTS.values(), ...GROUP_DOCUMENTS.map((item) => item.name)])];
        const results = await Promise.all(names.map(async (name) => {
            if (this.backend) return [name, (await this.backend.read(name)).value];
            try {
                const response = await fetch(`/api/storage/documents/${encodeURIComponent(name)}`, { cache: 'no-store' });
                if (!response.ok) throw new Error('读取失败');
                const { value } = await response.json();
                if (name === 'session' && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
                    throw new Error('会话格式无效');
                }
                return [name, value];
            } catch {
                // Only a successful null session means a new installation.
                if (name === 'session') throw new Error('无法读取本机会话，已停止写入。请检查本机存储后重新加载。');
                return [name, null];
            }
        }));
        const documents = new Map(results);
        DIRECT_KEY_DOCUMENTS.forEach((documentName, key) => {
            const value = documents.get(documentName);
            if (value !== null && value !== undefined) this.values.set(key, JSON.stringify(value));
        });
        GROUP_DOCUMENTS.forEach(({ name }) => {
            const group = documents.get(name);
            const normalized = group && typeof group === 'object' && !Array.isArray(group) ? group : {};
            this.groups.set(name, normalized);
            Object.entries(normalized).forEach(([key, value]) => this.values.set(key, String(value)));
        });
        this.hydrated = true;
        return this;
    }

    get length() {
        return this.values.size;
    }

    key(index) {
        return Array.from(this.values.keys())[index] ?? null;
    }

    getItem(key) {
        key = String(key);
        return this.values.has(key) ? this.values.get(key) : null;
    }

    setItem(key, value) {
        key = String(key);
        value = String(value);
        this.values.set(key, value);
        const directDocument = DIRECT_KEY_DOCUMENTS.get(key);
        if (directDocument) {
            this.queueDocument(directDocument, parseStoredJson(value, value));
            return;
        }
        const groupDefinition = GROUP_DOCUMENTS.find((item) => key.startsWith(item.prefix) && !item.fallback)
            || GROUP_DOCUMENTS.find((item) => item.fallback);
        const group = { ...(this.groups.get(groupDefinition.name) || {}), [key]: value };
        this.groups.set(groupDefinition.name, group);
        this.queueDocument(groupDefinition.name, group);
    }

    // The session manager already produced valid JSON. Keep that immutable
    // snapshot for synchronous reads and transport without parsing/re-encoding
    // every reference image just to wrap it in the API's { value } envelope.
    setSerializedJSON(key, json) {
        const name = DIRECT_KEY_DOCUMENTS.get(key);
        if (!name || typeof json !== 'string') throw new TypeError('Expected a serialized storage document');
        this.values.set(key, json);
        this.queueDocument(name, new SerializedDocument(json));
    }

    removeItem(key) {
        key = String(key);
        this.values.delete(key);
        const directDocument = DIRECT_KEY_DOCUMENTS.get(key);
        if (directDocument) {
            this.queueDocument(directDocument, null);
            return;
        }
        const definition = GROUP_DOCUMENTS.find((item) => key.startsWith(item.prefix) && !item.fallback)
            || GROUP_DOCUMENTS.find((item) => item.fallback);
        const group = { ...(this.groups.get(definition.name) || {}) };
        delete group[key];
        this.groups.set(definition.name, group);
        this.queueDocument(definition.name, group);
    }

    async clear() {
        if (this.backend) throw new Error('网页端不支持重置本机数据');
        this.values.clear();
        this.groups.clear();
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        try { await this.flushPromise; } catch { /* reset below is authoritative */ }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.pending.clear();
        this.flushPromise = null;
        return fetch('/api/storage/maintenance', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'factory-reset' })
        }).catch(() => null);
    }

    queueDocument(name, value) {
        this.documentVersions.set(name, (this.documentVersions.get(name) || 0) + 1);
        this.pending.set(name, value);
        if (!this.flushPromise) {
            this.flushPromise = this.flush().catch((error) => {
                console.error('CainFlow 硬盘数据保存失败:', error);
                this.reportError(error);
            });
        }
    }

    reportError(error) {
        const shouldNotify = !this.lastError;
        this.lastError = error;
        if (shouldNotify) this.onError?.(error);
    }

    async waitForKey(key, { rollbackTo } = {}) {
        const name = DIRECT_KEY_DOCUMENTS.get(key);
        if (!name) throw new Error(`无法确认文档保存：${key}`);
        const version = this.documentVersions.get(name) || 0;
        await this.flushPromise;
        if ((this.savedVersions.get(name) || 0) < version) {
            const failure = this.documentErrors.get(name);
            // A rejected transaction must not become a successful deletion two seconds later.
            // Never discard a newer editor save that arrived while this one was in flight.
            if (failure && rollbackTo !== undefined && this.documentVersions.get(name) === version) {
                this.pending.delete(name);
                this.documentVersions.set(name, this.savedVersions.get(name) || 0);
                this.documentErrors.delete(name);
                if (rollbackTo === null) this.values.delete(key);
                else this.values.set(key, rollbackTo);
            }
            throw failure || new Error(`保存 ${name} 尚未完成，请重试`);
        }
    }

    async readCurrentDocument(key) {
        const name = DIRECT_KEY_DOCUMENTS.get(key);
        if (!name) throw new Error('未知硬盘存储文档');
        if ((this.savedVersions.get(name) || 0) < (this.documentVersions.get(name) || 0)) await this.waitForKey(key);
        if (this.backend) return this.backend.read(name);
        const response = await fetch(`/api/storage/documents/${encodeURIComponent(name)}`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`读取 ${name} 失败: HTTP ${response.status}`);
        return response.json();
    }

    async updateCurrentDocument(key, update, { isCurrent = () => true } = {}) {
        const name = DIRECT_KEY_DOCUMENTS.get(key);
        if (name !== 'prompt_library') throw new Error('此文档不支持按版本保存');
        const write = this.promptLibraryWrite.then(() => this.commitCurrentDocument(key, name, update, isCurrent));
        // A delayed reply must not replace the local view of a newer save.
        this.promptLibraryWrite = write.catch(() => {});
        return write;
    }

    async commitCurrentDocument(key, name, update, isCurrent) {
        for (let attempt = 0; attempt < 5; attempt++) {
            if (!isCurrent()) throw new Error('请求所属会话已变化');
            const { value, updatedAt } = await this.readCurrentDocument(key);
            if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error('读取到无效的文档版本');
            const next = update(value);
            if (!isCurrent()) throw new Error('请求所属会话已变化');
            const saved = await this.writeDocument(name, next, { expectedUpdatedAt: updatedAt, isCurrent });
            if (saved) {
                this.values.set(key, JSON.stringify(next));
                return next;
            }
        }
        throw new Error('文档在其他窗口更新过，请重试');
    }

    async writeDocument(name, value, { expectedUpdatedAt, isCurrent = () => true } = {}) {
        if (this.backend) {
            return this.backend.write(name, value instanceof SerializedDocument ? JSON.parse(value.json) : value,
                { expectedUpdatedAt, isCurrent });
        }
        const json = value instanceof SerializedDocument ? `{"value":${value.json}}` : JSON.stringify({ value, expectedUpdatedAt });
        // UTF-8 cannot be shorter than this string's UTF-16 code-unit count.
        // Only measure small bodies for the shared keepalive budget. Large
        // bodies use Blob transport, avoiding fetch's costly string conversion.
        const large = json.length > KEEPALIVE_BODY_LIMIT;
        const bytes = large ? 0 : new TextEncoder().encode(json).byteLength;
        const keepalive = !large && this.keepaliveBytes + bytes <= KEEPALIVE_BODY_LIMIT;
        const body = large || bytes > KEEPALIVE_BODY_LIMIT ? await createLargeJsonBody(json) : json;
        const options = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, keepalive };
        if (!isCurrent()) throw new Error('请求所属会话已变化');
        if (keepalive) this.keepaliveBytes += bytes;
        try {
            let response;
            try {
                response = await fetch(`/api/storage/documents/${encodeURIComponent(name)}`, options);
            } catch (error) {
                // Retry a dropped snapshot PUT once, including large polling logs.
                // Disable keepalive on retry in case the shared quota was exhausted.
                // For revision-checked writes keep only the existing quota fallback.
                if (!(error instanceof TypeError) || (!keepalive && expectedUpdatedAt !== undefined)) throw error;
                if (!isCurrent()) throw new Error('请求所属会话已变化');
                response = await fetch(`/api/storage/documents/${encodeURIComponent(name)}`, { ...options, keepalive: false });
            }
            if (expectedUpdatedAt !== undefined && response.status === 409) return false;
            if (!response.ok) throw new Error(`保存 ${name} 失败: HTTP ${response.status}`);
            return true;
        } finally {
            if (keepalive) this.keepaliveBytes -= bytes;
        }
    }

    async flush() {
        try {
            while (this.pending.size > 0) {
                const batch = Array.from(this.pending.entries()).map(([name, value]) => [name, value, this.documentVersions.get(name)]);
                this.pending.clear();
                // Settle the entire batch before retrying: an early rejection
                // must not let an older in-flight write overwrite a newer one.
                const results = await Promise.allSettled(batch.map(async ([name, value, version]) => {
                    await this.writeDocument(name, value);
                    this.savedVersions.set(name, version);
                    this.documentErrors.delete(name);
                }));
                let failure;
                results.forEach((result, index) => {
                    if (result.status !== 'rejected') return;
                    const [name, value] = batch[index];
                    this.documentErrors.set(name, result.reason);
                    if (!this.pending.has(name)) this.pending.set(name, value);
                    failure ||= result.reason;
                });
                if (failure) throw failure;
                this.lastError = null;
            }
        } finally {
            this.flushPromise = null;
            if (this.pending.size > 0 && !this.retryTimer) {
                this.retryTimer = setTimeout(() => {
                    this.retryTimer = null;
                    if (!this.flushPromise) this.flushPromise = Promise.resolve().then(() => this.flush()).catch((error) => {
                        console.error('CainFlow 硬盘数据重试保存失败:', error);
                        this.reportError(error);
                    });
                }, 2000);
            }
        }
    }
}

export const diskStorage = new DocumentStorage();

export async function hydrateDiskStorage() {
    return diskStorage.hydrate();
}
