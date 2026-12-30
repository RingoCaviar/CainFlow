import test from 'node:test';
import { openNodeFailure } from './helpers/node-failure.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { withSite } from './helpers/web-site.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { webChatTransport, webProviderSession } from '../js/features/model-api/index.js';

const key = 'fixture-chat-123';

test('Web checks the exact chat grant before sending, including after revocation', async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
    const provider = { id: 'site', endpoint: 'https://site.invalid' };
    assert.throws(() => webProviderSession.prepare({ ...provider, endpoint: 'http://site.invalid' }, key), /insecure_target/);
    const target = { url: provider.endpoint + '/chat', operation: 'chat', authMethod: 'bearer',
        deploymentId: 'deployment', endpointId: 'endpoint', protocolId: 'openai-chat' };
    const handle = webProviderSession.prepare(provider, key);
    const grant = handle.bridge({ action: 'stageMigration', data: { providerId: provider.id, strict: true,
        sessionId: 'test', targets: [target] } });
    handle.commit();
    const plan = { ...target, providerId: provider.id, authorizationVersion: grant.result[0].version,
        method: 'POST', timeoutMs: 1000, body: {}, responseMode: 'events' };
    const denied = partial => assert.rejects(webChatTransport.open({ ...plan, ...partial }, {
        attemptId: 'a', executionId: 'e', requestId: 'r'
    }), { code: 'web_authorization', delivery: 'not_sent' });
    for (const name of ['providerId', 'operation', 'url', 'deploymentId', 'endpointId', 'protocolId', 'authorizationVersion']) {
        await denied({ [name]: 'different' });
    }
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    let closed = false;
    globalThis.fetch.mock.mockImplementation((_url, options) => {
        assert.equal(options.redirect, 'error');
        return new Response(new ReadableStream({ cancel() { closed = true; } }),
            { status: 401, headers: { 'content-type': 'application/json' } });
    });
    const refused = await webChatTransport.open(plan, { attemptId: 'b', executionId: 'e', requestId: 'r' });
    assert.equal(closed, true);
    assert.throws(() => refused.requireSuccess(), { status: 401 });
    webProviderSession.revoke(provider.id);
    await denied({});
    assert.equal(globalThis.fetch.mock.callCount(), 1);
});

async function setup({ evaluate, waitFor, click, send }, endpoint) {
    await click('#btn-settings');
    await click('#btn-add-provider');
    await evaluate(`(() => {
        for (const [field, value] of Object.entries({name: 'Test', endpoint: '${endpoint}', apikey: '${key}'})) {
            const input = document.querySelector('#provider-connection [data-field='+field+']');
            input.value=value;
            input.dispatchEvent(new Event('input', { bubbles:true }));
            input.dispatchEvent(new Event('blur'));
        }
    })()`);
    await waitFor('document.querySelector("[data-field=apikey]")?.readOnly');
    await click('#btn-add-model');
    await waitFor('!!document.querySelector("#manual-model-id")');
    await evaluate(`const input=document.querySelector('#manual-model-id');
        input.value='Model.Example'; input.dispatchEvent(new Event('input'))`);
    const ready = 'document.querySelector("#models-list").getAttribute("aria-busy")==="false"';
    await click('.provider-manual input[data-task=chat]');
    await evaluate(`const control = document.querySelector('select[data-task=chat]');
        control.value='openai-chat'; control.dispatchEvent(new Event('change'))`);
    await click('.provider-manual button.btn-accent');
    await waitFor(ready);
    await evaluate('window.beforeReload = true');
    await send('Page.reload');
    await waitFor('!window.beforeReload && window.__cainflowAppReady');
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = 'Stream';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent === "Stream" && document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
    await evaluate(`(() => {
        const source = document.querySelector('#import-file');
        const files = new DataTransfer();
        const nodes = [{id:'chat',type:'TextChat',prompt:'Example',x:200,y:100}];
        files.items.add(new File([JSON.stringify({nodes,connections:[]})], 'chat.json', { type: 'application/json' }));
        source.files = files.files;
        source.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const confirm = 'document.querySelector("#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]")';
    await waitFor(confirm + ' !== null');
    await evaluate(confirm + '.click()');
    await waitFor('document.body.innerText.includes("导入成功")');
    await click('#chat-model-picker summary');
    await click('#chat-model-picker [data-site]');
    await click('#chat-model-picker [data-choice]');
}

const delta = (content, finish_reason = null) => 'data: ' + JSON.stringify({
    choices: [{index: 0, delta: {content}, finish_reason}]
}) + '\n\n';

test('Web streams through the selected provider once and never replays an uncertain submission', async t => {
    let mode = 'success', pending;
    const calls = [];
    const server = createServer(async (request, response) => {
        calls.push([request.method, request.url]);
        if (mode === 'deny') return response.writeHead(403).end();
        response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
        response.setHeader('Access-Control-Allow-Methods', 'POST');
        response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
        response.setHeader('Access-Control-Max-Age', '0');
        if (request.method === 'OPTIONS') return response.writeHead(204).end();
        let body = '';
        for await (const chunk of request) body += chunk;
        assert.equal(request.headers.authorization, 'Bearer ' + key);
        assert.equal(request.headers.cookie, undefined);
        assert.equal(JSON.parse(body).model, 'Model.Example');
        assert.equal(JSON.parse(body).stream, true);
        pending = response;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(mode === 'timeout' ? ': keepalive\n\n' : delta('临时文本'));
        if (mode === 'interrupted') response.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    await withSite('/preview/', async app => {
        const { evaluate, waitFor } = app;
        await setup(app, 'http://127.0.0.1:' + server.address().port);
        await evaluate(runWorkflowShortcut);
        await waitFor('document.querySelector(".model-text-draft")?.textContent==="临时文本"');
        pending.end(delta('完成', 'stop') + 'data: [DONE]\n\n');
        await waitFor('document.querySelector("#chat-response").innerText.includes("临时文本完成")');
        const stopped = 'document.querySelector("#btn-stop").hidden';
        await waitFor(stopped);
        assert.deepEqual(calls.map(([method]) => method), ['OPTIONS', 'POST']);
        for (mode of ['cancel', 'interrupted', 'deny', 'timeout']) {
            const before = calls.length;
            await evaluate(runWorkflowShortcut);
            if (mode === 'cancel') {
                await waitFor('!!document.querySelector(".model-text-draft")');
                await app.click('#btn-stop');
                await waitFor('/已停止等待|已手动停止运行/.test(document.body.innerText)');
            } else {
                if (mode === 'timeout') await pause(25000);
                const reason = { interrupted: '中断', deny: '跨源预检', timeout: '首字超时' }[mode];
                await waitFor(stopped);
                await openNodeFailure(app, 'chat');
                assert.ok(await evaluate(`(() => {
                    const badge = document.querySelector('#chat .node-failure-indicator').getBoundingClientRect();
                    const title = document.querySelector('#chat-response-label').getBoundingClientRect();
                    return badge.right <= title.left || badge.bottom <= title.top;
                })()`), 'failure badge leaves the reply title visible');
                assert.match(await evaluate('document.querySelector("#error-modal-msg").textContent'), new RegExp(reason));
                await app.click('#modal-error .modal-footer button:last-child');
            }
            await waitFor(stopped);
            assert.deepEqual(calls.slice(before).map(([method]) => method), mode === 'deny' ? ['OPTIONS'] : ['OPTIONS', 'POST']);
        }
        assert.ok(calls.every(([, url]) => url === '/v1/chat/completions'));
    });
});
