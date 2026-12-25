import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHttpBridge } from '../js/features/model-api/index.js';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { commitCutover, previewCutover } from '../js/features/settings/model-cutover.js';
import { createDiagnosticClient } from '../js/services/diagnostic-client.js';
import { startCainflowServer } from './helpers/browser-theme-fixture.mjs';

const asset = 'https://media.invalid/private-frame?X-Amz-Signature=private-signature';
const privateContent = /fixture-key-|private-|media\.invalid|127\.0\.0\.1/;

async function site(t, id, calls) {
    const replies = [];
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        calls.push({ id, authorized: req.headers.authorization === 'Bearer fixture-key-' + id,
            hasAsset: Buffer.concat(chunks).toString().includes(asset) });
        const reply = replies.shift();
        if (!reply) return res.writeHead(500).end();
        await reply(res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return { id, endpoint: 'http://127.0.0.1:' + server.address().port, replies };
}

test('two provider connections export scoped, content-free attempts and clear the report on restart', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const calls = [];
    const a = await site(t, 'a', calls), b = await site(t, 'b', calls);
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const session = app.baseUrl + '/api/storage/documents/session';
    const opens = [], marks = [];
    const fetchRef = (path, init) => {
        assert.equal(path, '/api/model/bridge');
        const { action, data } = JSON.parse(init.body);
        if (action === 'open') opens.push(data);
        const reply = fetch(app.baseUrl + path, { ...init, headers: { ...init.headers, Origin: app.baseUrl } });
        if (action === 'diagnosticStage' || action === 'cancel') marks.push(reply);
        return reply;
    };
    const bridge = createHttpBridge(fetchRef);
    const client = createDiagnosticClient({ fetchImpl: fetchRef, localStorageRef: null });
    let state = { providers: [], models: [] };
    const save = async () => (await fetch(session, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: state }) })).ok;
    for (const { id, endpoint } of [a, b]) {
        state.providers.push({ id, endpoint, name: id, type: 'openai', connectionVersion: 1 });
        state.models.push({ id: 'chat-' + id, modelId: 'same-model', name: 'Chat', taskType: 'chat',
            protocol: 'openai', protocolId: 'openai-chat', providerId: id, providerIds: [id], providerModelId: 'local-' + id });
        const plan = previewCutover(state, p => p.endpoint + '/v1/models', id);
        await commitCutover(state, plan, bridge, save, 'fixture-key-' + id, { guided: true, atomic: true });
    }
    await app.restart();
    state = (await (await fetch(session)).json()).value;
    assert.doesNotMatch(JSON.stringify(state), /fixture-key/);
    assert.deepEqual(calls, []);
    const send = (providerId, delivery = 'complete') => {
        const plan = createChatRequestPlan({ ...state, selection: { providerId, providerModelId: 'local-' + providerId,
            taskType: 'chat' }, delivery, messages: [{ role: 'user', content: 'private-question' }], media: [{ url: asset }] });
        assert.doesNotMatch(JSON.stringify(plan.preview), /fixture-key|private-frame|private-signature/);
        return requestChatCompletion(plan, { fetchRef });
    };
    a.replies.push(res => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: 'private-answer' }, finish_reason: 'stop' }]
    })));
    assert.equal((await send('a')).text, 'private-answer');
    b.replies.push(res => res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({
        error: { message: 'Quota exhausted ?key=private-key&access_token=private-token&X-Amz-Signature=private-signature' }
    })));
    await assert.rejects(send('b'), error => {
        assert.match(error.message, /Quota exhausted/);
        assert.doesNotMatch(error.message, privateContent);
        return true;
    });
    a.replies.push(res => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
        'data: {"choices":[{"index":0,"delta":{"content":"private-piece"}}]}\n\n'));
    await assert.rejects(send('a', 'stream'), { code: 'missing_terminal' });
    b.replies.push(async res => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"secret":"fixture-');
        await delay(20);
        res.end('key-b"}');
    });
    await assert.rejects(send('b'), { code: 'sensitive_response' });
    a.replies.push(res => res.writeHead(307, { location: b.endpoint + '/other?key=private-redirect' }).end());
    await assert.rejects(send('a'), { code: 'redirect_denied' });
    await Promise.all(marks);
    const report = await client.modelReport();
    assert.deepEqual(await client.modelReport(), report);
    const rows = report.attempts;
    assert.deepEqual(rows.map(row => row.result), ['ok', 'rate_limited', 'parse_failed', 'sensitive_response', 'redirect_denied']);
    assert.equal(rows[2].parse.code, 'missing_terminal');
    assert.deepEqual(rows.map(row => row.errorSource), [null, 'upstream', 'parse', 'gateway', 'gateway']);
    assert.equal(rows[0].providerId, rows[2].providerId);
    assert.notEqual(rows[0].providerId, rows[1].providerId);
    for (const key of ['executionId', 'requestId', 'attemptId']) {
        assert.equal(new Set(rows.map(row => row[key])).size, 5);
        assert.ok(opens.every(packet => !JSON.stringify(report).includes(packet[key])));
    }
    assert.ok(rows.every(row => row.attemptNumber === 1 && row.delivery === 'response_received' &&
        Object.values(row.durationsMs).every(Number.isInteger)));
    assert.equal(opens.length, 5);
    assert.deepEqual(calls.map(call => call.id), ['a', 'b', 'a', 'b', 'a']);
    assert.ok(calls.every(call => call.authorized && call.hasAsset));
    assert.doesNotMatch(JSON.stringify(report), privateContent);
    assert.doesNotMatch(app.getDiagnostics().log, /fixture-key-|private-|media\.invalid/);
    await app.restart();
    assert.deepEqual((await client.modelReport()).attempts, []);
    assert.equal(calls.length, 5);
});
