import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogPanelApi } from '../js/features/logs/log-panel.js';
import { DocumentStorage } from '../js/services/storage-documents.js';

test('video polling saves a large execution history after one dropped PUT without a disk error', async t => {
    const storage = new DocumentStorage();
    t.after(() => clearTimeout(storage.retryTimer));
    const notifications = [];
    storage.onError = error => notifications.push(error.message);
    const send = t.mock.method(globalThis, 'fetch', async () => ({ ok: true }));
    send.mock.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
    const logs = Array.from({ length: 100 }, () => ({
        timestamp: Date.now(), title: '视频轮询响应', details: { output: 'x'.repeat(650) }
    }));
    const panel = createLogPanelApi({ state: { logs }, elements: {}, localStorageRef: storage });
    const latest = panel.addLog('info', '视频轮询响应: demo (51/120)', '已收到服务器返回', { pollAttempt: 51 });
    await storage.flushPromise;

    assert.deepEqual(notifications, []);
    await storage.waitForKey('cainflow_logs_state');
    assert.equal(send.mock.callCount(), 2);
    const [first, retry] = send.mock.calls.map(call => call.arguments);
    assert.equal(first[0], '/api/storage/documents/logs_state');
    assert.equal(retry[0], first[0]);
    assert.equal(first[1].keepalive, false);
    assert.equal(retry[1].body, first[1].body);
    assert.equal(JSON.parse(await retry[1].body.text()).value.logs[0].id, latest.id);
    assert.equal(storage.retryTimer, null);
});

test('a dropped large revision-checked prompt save is not replayed', async t => {
    const storage = new DocumentStorage();
    const writes = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        if (options.method !== 'PUT') return { ok: true, json: async () => ({ value: [], updatedAt: 12 }) };
        writes.push(options);
        throw new TypeError('Failed to fetch');
    });
    await assert.rejects(storage.updateCurrentDocument('cainflow_prompt_library',
        () => [{ content: 'x'.repeat(70_000) }]), /Failed to fetch/);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].keepalive, false);
    assert.equal(JSON.parse(await writes[0].body.text()).expectedUpdatedAt, 12);
});

test('one continuous disk outage reports once and a later outage reports again', async () => {
    const originalFetch = globalThis.fetch;
    const originalSetTimeout = globalThis.setTimeout;
    const retries = [];
    let shouldFail = true;
    globalThis.fetch = async () => {
        if (shouldFail) throw new TypeError('disk unavailable');
        return { ok: true };
    };
    globalThis.setTimeout = (callback) => { retries.push(callback); return retries.length; };
    try {
        const { diskStorage } = await import(`../js/services/storage-documents.js?error-cycle=${Date.now()}`);
        let notifications = 0;
        diskStorage.onError = () => { notifications += 1; };

        diskStorage.setItem('nodeflow_ai_state', JSON.stringify({ activeWorkflowId: 'workflow-a' }));
        await diskStorage.flushPromise;
        assert.equal(notifications, 1);

        retries.shift()();
        await diskStorage.flushPromise;
        assert.equal(notifications, 1);

        shouldFail = false;
        retries.shift()();
        await diskStorage.flushPromise;

        shouldFail = true;
        diskStorage.setItem('nodeflow_ai_state', JSON.stringify({ activeWorkflowId: 'workflow-b' }));
        await diskStorage.flushPromise;
        assert.equal(notifications, 2);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.setTimeout = originalSetTimeout;
    }
});
