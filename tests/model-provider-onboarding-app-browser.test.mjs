import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadAppBrowser, waitForAutosave, withAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { startRelay, alias, prompt, answer, route } from './fixtures/model-api/relay.mjs';

test('empty settings to node and Agent delivery uses the chosen connection once per entry', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { calls, originalOrigin } = await startRelay(t);
    const nodes = [{ id: 'chat', type: 'TextChat', prompt, x: 300, y: 150 }];
    await withAppBrowser({ nodes, providers: [], models: [], autoCheckUpdatesOnLoad: false }, async app => {
        const { click } = controls(app);
        await click('#btn-settings');
        await click('#btn-add-provider');
        await fillConnection(app, { name: 'Original', endpoint: originalOrigin, apikey: 'fixture-prior' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        await click('#btn-add-model');
        await app.waitFor("document.querySelector('#manual-model-id')");
        await app.evaluate("const input=document.querySelector('#manual-model-id');input.value='Cedar.Spring-07';input.dispatchEvent(new FocusEvent('blur'))");
        await app.waitFor("document.querySelector('input[data-task=chat]')");
        await click('input[data-task=chat]');
        await app.evaluate("const s=document.querySelector('select[data-task=chat]');s.value='openai-chat';s.dispatchEvent(new Event('change'))");
        await app.waitFor("document.querySelector('#models-list').getAttribute('aria-busy')==='false'");
        await click('input[data-task=image]');
        await app.waitFor("document.querySelector('#models-list').getAttribute('aria-busy')==='false'");
        await app.evaluate("const query=document.querySelector('#provider-search');query.value='cedar.spring-07';query.dispatchEvent(new Event('input'))");
        await click('#provider-matches button');
        assert.equal(await app.evaluate("document.querySelector('select[data-task=chat]').value"), 'openai-chat');
        assert.equal(await app.evaluate("document.querySelector('select[data-task=image]').value"), '');
        assert.equal(calls.length, 0);
        await click('#settings-close');
        await reloadAppBrowser(app);
        assert.equal(await app.evaluate("document.querySelector('#chat-apiconfig').value"), '');
        await click('#chat-model-picker summary');
        await click('#chat-model-picker [data-site]');
        assert.equal(await app.evaluate("document.querySelector('#chat-apiconfig').value"), '');
        await click('#chat-model-picker [data-choice]');
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(`document.querySelector('#chat-response')?.textContent.includes('${answer}')`);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].path, '/v1/chat/completions');
        assert.equal(calls[0].body.model, alias);
        assert.ok(calls[0].authorized);
        await app.waitFor("!document.querySelector('#chat-response .chat-response-placeholder')");
        await click('#btn-settings');
        assert.match(await app.evaluate("document.querySelector('#models-list').innerText"), /调用成功/);
        assert.match(await app.evaluate("document.querySelector('#models-list').innerText"), /生图 · 待补充/);
        await click('#settings-close');
        const selected = await app.evaluate("document.querySelector('#chat-apiconfig').value");
        await click('#btn-prompt-agent');
        await app.evaluate("document.querySelector('#prompt-agent-model').nextElementSibling.click()");
        await click('#prompt-agent-model-menu [data-model-id="' + selected + '"]');
        await app.evaluate(`(() => {
            const field = document.querySelector('#prompt-agent-input');
            field.value = ${JSON.stringify(prompt)};
            field.dispatchEvent(new Event('input', { bubbles: true }));
            document.querySelector('#prompt-agent-send').click();
        })()`);
        await app.waitFor(`document.querySelector('#prompt-agent-messages').textContent.includes('${answer}') && document.querySelector('#prompt-agent-cancel').hidden`);
        assert.deepEqual(calls.map(c => [c.path, c.authorized, c.body.model]),
            Array(2).fill(['/v1/chat/completions', true, alias]));
    });
});

test('startup imports an unambiguous legacy connection once without sending a request', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { session, calls } = await startRelay(t);
    session.nodes = [{ id: 'chat', type: 'TextChat', apiConfigId: 'text', providerId: 'prior', prompt, x: 300, y: 150 }];
    await withAppBrowser(session, async app => {
        const saved = () => app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        const first = await saved();
        assert.ok(first.models[0].providerModelId);
        assert.equal(first.models[0].protocolId, 'openai-chat');
        assert.doesNotMatch(JSON.stringify(first), /fixture-prior/);
        await reloadAppBrowser(app);
        assert.deepEqual((await saved()).models, first.models);
        assert.deepEqual(calls, []);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(`document.querySelector('#chat-response')?.textContent.includes('${answer}')`);
        assert.equal(calls.length, 1);
        assert.ok(calls[0].authorized);
    });
});

test('startup shows a local repair for a stale grant, keeps other keys masked and never probes the sites', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { session, calls, origin } = await startRelay(t);
    session.providers.push({ id: 'stale', name: 'Stale', type: 'openai', endpoint: origin,
        modelAccess: { targets: [{ operation: 'models', version: 123 }] } });
    session.models[0].providerIds.push('stale', 'gone');
    session.models.push({ ...session.models[0], id: 'custom', modelId: 'custom', name: 'custom',
        protocolVariant: 'custom-wire', providerIds: ['prior'] });
    await withAppBrowser(session, async app => {
        const { click } = controls(app);
        const field = "document.querySelector('#provider-connection [data-field=apikey]')";
        const notice = "document.querySelector('#provider-connection output').textContent";
        const saved = () => app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        await click('#btn-settings');
        assert.equal(await app.evaluate(field + '.value'), '••••••••');
        assert.match(await app.evaluate(notice), /供应商缺失/);
        assert.match(await app.evaluate(notice), /协议/);
        assert.match(await app.evaluate("document.querySelector('#models-list').innerText"), /待补充协议/);
        await click('#providers-list [data-provider-id=stale]');
        assert.match(await app.evaluate(notice), /无法读取.*密钥.*重新填写/);
        assert.equal(await app.evaluate(field + '.readOnly'), false);
        assert.equal(await app.evaluate(field + '.value'), '');
        const first = await saved();
        await fillConnection(app, { apikey: 'fixture-repaired' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        await reloadAppBrowser(app);
        await click('#btn-settings');
        await click('#providers-list [data-provider-id=stale]');
        assert.equal(await app.evaluate(field + '.value'), '••••••••');
        assert.doesNotMatch(await app.evaluate(notice), /无法读取/);
        const after = await saved();
        assert.deepEqual(after.modelMigration.providerImport, first.modelMigration.providerImport);
        assert.deepEqual(after.providers[0].modelAccess, first.providers[0].modelAccess);
        assert.doesNotMatch(JSON.stringify(after), /fixture-prior|fixture-repaired/);
        assert.deepEqual(calls, []);
    });
});

async function fillConnection(app, values) {
    await app.evaluate(`(() => {
        for (const [field, value] of Object.entries(${JSON.stringify(values)})) {
            const input = document.querySelector('#provider-connection [data-field='+field+']');
            input.focus();
            input.value = value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new FocusEvent('blur'));
        }
    })()`);
}

test('provider connection autosaves locally and only explicit actions expose a key', {
    skip: process.platform !== 'win32', timeout: 45000
}, async t => {
    const { origin, originalOrigin, calls } = await startRelay(t);
    await withAppBrowser({ providers: [], models: [], autoCheckUpdatesOnLoad: false }, async app => {
        const { click } = controls(app);
        await click('#btn-settings');
        assert.equal(await app.evaluate("document.querySelector('#settings-tab-button-api').textContent"), '供应商与模型');
        await click('#btn-add-provider');
        await fillConnection(app, { name: '本机', endpoint: originalOrigin, apikey: 'fixture-prior' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        await reloadAppBrowser(app);
        await click('#btn-settings');
        const value = "document.querySelector('#provider-connection [data-field=apikey]').value";
        assert.doesNotMatch(await app.evaluate(value), /fixture-prior/);
        await click('.key-reveal');
        await app.waitFor(value + " === 'fixture-prior'");
        await app.evaluate("Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copied=text}})");
        await click('.key-copy');
        await app.waitFor("window.copied==='fixture-prior'");
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: false });
        assert.ok(await app.evaluate("document.querySelector('#provider-connection').scrollWidth<=document.querySelector('#provider-connection').clientWidth"));
        await click('.key-replace');
        await fillConnection(app, { endpoint: origin });
        await click('.card-btn-fetch-models');
        assert.match(await app.evaluate("document.querySelector('#provider-connection output').textContent"), /密钥/);
        assert.deepEqual(calls, []);
        await fillConnection(app, { apikey: 'fixture-relay' });
        await click('.card-btn-fetch-models');
        await app.waitFor("document.querySelectorAll('.catalog-check').length === 1");
        assert.deepEqual(calls, [{ site: 'relay', path: '/v1/models', method: 'GET', authorized: true }]);
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        assert.doesNotMatch(JSON.stringify(saved), /fixture-prior|fixture-relay/);
        assert.equal(saved.providers[0].endpoint, origin);
    });
});

test('manual model keeps independent capabilities and exact identity across reload', {
    skip: process.platform !== 'win32', timeout: 45000
}, async () => {
    await withAppBrowser({ providers: [], models: [], autoCheckUpdatesOnLoad: false }, async app => {
        const { click } = controls(app);
        await click('#btn-settings');
        await click('#btn-add-provider');
        await fillConnection(app, { name: 'A', endpoint: 'http://127.0.0.1:30111', apikey: 'fake' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        async function manual() {
            await click('#btn-add-model');
            await app.waitFor("document.querySelector('#manual-model-id')");
            await app.evaluate(`(() => {
                const input = document.querySelector('#manual-model-id');
                input.value = 'Cedar.Spring-07';
                input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter'}));
                input.blur();
            })()`);
            await app.waitFor("document.querySelector('.model-config-card [data-task=chat]')");
        }
        await manual();
        assert.match(await app.evaluate("document.querySelector('#models-list').innerText"), /待补充/);
        await click('input[data-task=chat]');
        await app.evaluate(`(() => {
            for (const id of ['openai-responses', 'openai-chat']) {
                const input = document.querySelector('select[data-task=chat]');
                input.value = id;
                input.dispatchEvent(new Event('change'));
            }
        })()`);
        const idle = "document.querySelector('#models-list').getAttribute('aria-busy')==='false'";
        await app.waitFor(idle);
        assert.match(await app.evaluate("document.querySelector('#models-list').innerText"), /对话 · 可选用/);
        for (const id of ['openai-responses', 'openai-chat']) {
            await app.evaluate(`(() => {
                const input = document.querySelector('select[data-task=chat]');
                input.value = '${id}';
                input.dispatchEvent(new Event('change'));
            })()`);
            await app.waitFor(idle);
        }
        await click('input[data-task=image]');
        await app.waitFor("document.querySelector('#models-list').getAttribute('aria-busy')==='false'");
        await manual();
        assert.equal(await app.evaluate("document.querySelectorAll('.model-config-card').length"), 1);
        await reloadAppBrowser(app);
        await click('#btn-settings');
        await click('.model-config-card button');
        assert.equal(await app.evaluate("document.querySelector('select[data-task=chat]').value"), 'openai-chat');
        assert.equal(await app.evaluate("document.querySelector('select[data-task=image]').value"), '');
        await click('#settings-close');
        assert.equal(await app.evaluate("document.querySelector('#settings-modal').checkVisibility()"), false);
    });
});

function controls(app) {
    const click = selector => app.evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
    const accept = () => click('#app-action-dialog [data-dialog-style-1-action=confirm]');
    const cancel = () => click('#app-action-dialog .dialog-style-1-footer [data-dialog-style-1-action=cancel]');
    const preview = () => app.evaluate("document.querySelector('#app-action-dialog').innerText");
    return { click, accept, cancel, preview };
}

test('a failed batch deletion can be retried without moving a node to the same ID on another site', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { session, calls, origin } = await startRelay(t);
    session.providers.push({ ...session.providers[0], id: 'relay', name: 'Other', endpoint: origin, apikey: 'fixture-relay' });
    session.models[0].providerIds.push('relay');
    session.nodes = [
        { id: 'chat', type: 'TextChat', apiConfigId: 'text', providerId: 'prior', prompt, x: 300, y: 150 },
        { id: 'retouch', type: 'ProductRetouch', productRetouch: { analysisModelId: 'text', analysisProviderId: 'prior' }, x: 600, y: 150 },
        { id: 'style', type: 'VisualStyle', styleModelId: 'text', styleProviderId: 'prior', x: 900, y: 150 },
        { id: 'set', type: 'ECommerceImageSet', commerceImageSet: { plannerModelId: 'text', plannerProviderId: 'prior' }, x: 1200, y: 150 },
        { id: 'other', type: 'VisualStyle', styleModelId: 'text', styleProviderId: 'relay', x: 900, y: 450 }
    ];
    await withAppBrowser(session, async app => {
        const { click, accept, cancel, preview } = controls(app);
        const saved = () => app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        const initial = await saved();
        const prior = initial.models.find(m => m.providerId === 'prior');
        await click('#btn-settings');
        await app.evaluate(`(() => {
            const send = window.fetch;
            window.removals = 0;
            window.fetch = (path, init) => {
                if (path === '/api/storage/documents/session' && init?.method === 'PUT' &&
                    String(init.body).includes('"removed"') && ++window.removals === 1) {
                    return Promise.resolve(new Response('', { status: 503 }));
                }
                return send(path, init);
            };
            const menu = document.querySelector('#provider-manage');
            menu.value='provider';
            menu.dispatchEvent(new Event('change'));
        })()`);
        await click('#providers-list .bulk-pick');
        const remove = () => click('#provider-batch .btn-danger');
        await remove();
        assert.match(await preview(), /当前画布受影响节点 4 个/);
        await cancel();
        assert.equal(await app.evaluate('window.removals'), 0);
        await remove();
        await accept();
        await app.waitFor("window.removals === 1 && !document.querySelector('#provider-manage').disabled");
        assert.deepEqual((await saved()).models, initial.models);
        await remove();
        await accept();
        await app.waitFor("document.querySelectorAll('.provider-config-card').length === 1");
        await reloadAppBrowser(app);
        const after = await saved();
        assert.deepEqual(after.models, initial.models.filter(m => m.providerId === 'relay'));
        assert.equal(after.providers[0].id, 'relay');
        assert.ok(after.modelMigration.removed.includes('prior'));
        assert.equal(await app.evaluate("document.querySelector('#chat-apiconfig').value"), prior.id);
        assert.match(await app.evaluate("document.querySelector('#chat-model-picker summary').textContent"), /失效/);

        // A subsequent protocol upgrade must preserve the deletion, even if the
        // first session commit fails. Restart both processes on the same data.
        await waitForAutosave(app);
        const before = await saved();
        const previousVersion = before.models[0].protocolVersion;
        before.models[0].protocolVersion = 0;
        await app.send('Page.navigate', { url: 'about:blank' });
        await app.waitFor("location.href === 'about:blank'");
        const url = app.server.baseUrl + '/api/storage/documents/session';
        assert.ok((await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: before }) })).ok);
        const { pid } = app.server;
        await app.server.restart();
        assert.notEqual(app.server.pid, pid);
        const fault = await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `
            window.sessionWrites = 0;
            const realFetch = window.fetch;
            window.fetch = (url, options) => {
                if (url === '/api/storage/documents/session' && options?.method === 'PUT') {
                    window.sessionWrites++;
                    return Promise.resolve(new Response('', {status: 503}));
                }
                return realFetch(url, options);
            };` });
        await app.send('Page.navigate', { url: app.server.baseUrl });
        await app.waitFor("window.__cainflowAppReady === false && document.querySelector('#startup-recovery')?.checkVisibility()");
        assert.equal(await app.evaluate('window.sessionWrites'), 1);
        assert.deepEqual(await saved(), before);
        await app.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: fault.identifier });
        await click('#startup-recovery > button');
        await click('#startup-reload-dialog .btn-danger');
        await app.waitFor("window.__cainflowAppReady === true");
        const recovered = await saved();
        assert.deepEqual(recovered.modelMigration.removed, before.modelMigration.removed);
        assert.deepEqual(recovered.modelMigration.providerImport, before.modelMigration.providerImport);
        assert.deepEqual(recovered.models.map(m => [m.id, m.providerId, m.protocolVersion]),
            [[before.models[0].id, 'relay', previousVersion]]);
        assert.deepEqual(recovered.providers.map(p => p.id), ['relay']);
        assert.equal(await app.evaluate("document.querySelector('#chat-apiconfig').value"), prior.id);
        assert.deepEqual(calls, []);
    });
});

test('catalog keeps cross-filter selection and persists 18 ready and 2 pending models', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { createServer } = await import('node:http');
    const calls = [];
    const server = createServer((req, res) => {
        calls.push([req.method, req.url, req.headers.authorization]);
        res.writeHead(200, { 'content-type': 'application/json' });
        const data = Array.from({length: 16}, (_, i) => ({ id: 'gpt-4o-' + i }));
        data.push({ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }, { id: 'Unknown' }, { id: 'unknown' });
        res.end(JSON.stringify({ data }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, providers: [], models: [] }, async app => {
        const { click, accept, cancel, preview } = controls(app);
        await click('#btn-settings');
        await click('#btn-add-provider');
        assert.equal(await app.evaluate("document.querySelector('[data-field=endpoint]').value"), '');
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#provider-connection input')].map(i=>[i.labels[0].textContent.trim(),i.type])"),
            [['供应商名称', 'text'], ['服务地址', 'url'], ['API 密钥', 'password']]);
        const data = {name:'本机测试', endpoint, apikey:'fixture-guide'};
        await fillConnection(app, data);
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: false });
        assert.equal(await app.evaluate("document.querySelector('.card-btn-fetch-models').checkVisibility()"), true);
        assert.deepEqual(calls, []);
        await click('.card-btn-fetch-models');
        await app.waitFor("document.querySelectorAll('.catalog-check').length === 20");
        assert.equal(await app.evaluate("document.querySelector('.provider-models-panel').scrollWidth <= document.querySelector('.provider-models-panel').clientWidth"), true);
        await click('.catalog-check[data-model-id="gpt-4o"]');
        await app.evaluate("const search=document.querySelector('#provider-models-search');search.value='mini';search.dispatchEvent(new Event('input'))");
        await click('.catalog-check[data-model-id="gpt-4o-mini"]');
        assert.match(await app.evaluate("document.querySelector('.catalog-actions').innerText"), /已选择 2/);
        await click('.provider-models-close');
        assert.equal(await app.evaluate("document.querySelectorAll('.model-config-card').length"), 0);
        await click('.card-btn-fetch-models');
        await app.waitFor("document.querySelectorAll('.catalog-check').length===20");
        await app.evaluate("document.querySelectorAll('.catalog-check').forEach(box=>box.click())");
        await click('#catalog-add');
        await app.waitFor("document.querySelectorAll('.model-config-card').length===20");
        assert.deepEqual(calls, Array(2).fill(['GET', '/v1/models', 'Bearer fixture-guide']));
        await reloadAppBrowser(app);
        await click('#btn-settings');
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        assert.doesNotMatch(JSON.stringify(saved), /fixture-guide/);
        assert.equal(saved.models.length, 20);
        assert.equal(saved.providers[0].modelAccess.targets.some(t => t.operation === 'protocol-test'), false);
        const models = "#models-list .provider-model";
        await click(models + ' button');
        assert.equal(await app.evaluate("document.querySelector('.provider-model button').getAttribute('aria-expanded')"), 'true');
        assert.doesNotMatch(await app.evaluate("document.getElementById('models-list').innerHTML"),
            /data-field="(?:agentSearch|autoCompactTokenLimit)"|思考兼容方式|默认思考设置|provider-multiselect|model-allow/);
        await app.evaluate("document.querySelector('.provider-model input').select()");
        assert.equal(await app.evaluate("document.querySelectorAll('.provider-model [aria-expanded=true]').length"), 1);
        await click(models + ' button');
        assert.equal(await app.evaluate("document.querySelector('.provider-model button').getAttribute('aria-expanded')"), 'false');
        assert.equal(saved.models.filter(m=>m.modelApi?.bindings[saved.providers[0].id].authorization.targets.length).length, 18);
        assert.equal(await app.evaluate("document.querySelector('#models-list').innerText.match(/待补充/g)?.length"), 2);
        await click('.key-replace');
        await fillConnection(app, { apikey: 'fixture-updated' });
        await click('.card-btn-fetch-models');
        await app.waitFor("document.querySelectorAll('.catalog-check:disabled').length === 20");
        assert.deepEqual(calls[2], ['GET', '/v1/models', 'Bearer fixture-updated']);
        await click('.provider-models-close');
        await app.evaluate("const manage=document.querySelector('#provider-manage');manage.value='model';manage.dispatchEvent(new Event('change'))");
        await click('#provider-batch input');
        await click('#provider-batch .btn-danger');
        assert.match(await preview(), /gpt-4o-mini/);
        await cancel();
        assert.equal(await app.evaluate("document.querySelectorAll('.model-config-card').length"), 20);
        await click('#provider-batch .btn-danger');
        await accept();
        await app.waitFor("document.querySelectorAll('.model-config-card').length === 0");
        assert.equal(await app.evaluate("document.querySelectorAll('.provider-config-card').length"), 1);
        await app.evaluate("manage.value='provider';manage.dispatchEvent(new Event('change'))");
        await click('#provider-batch input');
        await click('#provider-batch .btn-danger');
        assert.match(await preview(), /1 个密钥/);
        await accept();
        await app.waitFor("!document.querySelector('.provider-config-card')");
        await reloadAppBrowser(app);
        await click('#btn-settings');
        assert.equal(await app.evaluate("document.querySelectorAll('.provider-config-card').length"), 0);
        const target = saved.providers[0].modelAccess.targets.find(t => t.operation==='models');
        const grant = await app.evaluate(`fetch('/api/model/bridge',{method:'POST',headers:{'Content-Type':'application/json'},
            body: JSON.stringify({action:'status',data:${JSON.stringify(target)}})}).then(r=>r.json())`);
        assert.equal(grant.result.authorized, false);
    });
});

test('search distinguishes matching model IDs across providers and supports keyboard selection', async () => {
    const providers = ['甲', '乙'].map(id => ({ id, name: id, type: 'openai', endpoint: 'https://example.test' }));
    const models = providers.map(({id})=>({ id, providerModelId: id, providerId: id, providerIds:[id],
        name: '同名', modelId: 'ID.Match', taskType:'pending', protocolId:'' }));
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, providers, models }, async app => {
        const { click } = controls(app);
        await click('#btn-settings');
        await app.evaluate("const q=document.querySelector('#provider-search');q.value='id.match';q.dispatchEvent(new Event('input'))");
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#provider-matches button')].map(b=>b.textContent)"),
            ['同名 · ID.Match · 甲', '同名 · ID.Match · 乙']);
        await app.evaluate("for(const key of ['ArrowDown','ArrowDown','Enter'])q.dispatchEvent(new KeyboardEvent('keydown',{key}))");
        assert.equal(await app.evaluate("document.querySelector('#providers-list [aria-current=true]').textContent"), '乙');
        assert.equal(await app.evaluate("document.querySelector('.model-config-card button').getAttribute('aria-expanded')"), 'true');
        await app.evaluate("q.value='missing';q.dispatchEvent(new Event('input'))");
        assert.match(await app.evaluate("document.querySelector('#provider-matches').innerText"), /无匹配/);
    });
});
test('published video durations stay selectable after a single refused generation', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { calls, originalOrigin } = await startRelay(t);
    await withAppBrowser({ nodes: [{ id: 'movie', type: 'VideoGenerate', prompt, x: 200, y: 150 }],
        providers: [], models: [], autoRetry: true, maxRetries: 2, autoCheckUpdatesOnLoad: false }, async app => {
        const { click } = controls(app);
        await click('#btn-settings');
        await click('#btn-add-provider');
        await fillConnection(app, { name: 'Original', endpoint: originalOrigin, apikey: 'fixture-prior' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        await click('#btn-add-model');
        await app.waitFor("document.querySelector('#manual-model-id')");
        await app.evaluate("const input=document.querySelector('#manual-model-id');input.value='Cedar.Spring-07';input.dispatchEvent(new FocusEvent('blur'))");
        await app.waitFor("document.querySelector('input[data-task=video]')");
        await click('input[data-task=video]');
        await app.evaluate("const s=document.querySelector('select[data-task=video]');s.value='veo-openai';s.dispatchEvent(new Event('change'))");
        await app.waitFor("document.querySelector('#models-list').getAttribute('aria-busy')==='false'");
        await click('#settings-close');
        await reloadAppBrowser(app);
        await click('#movie-model-picker summary');
        await click('#movie-model-picker [data-site]');
        await click('#movie-model-picker [data-choice]');
        const duration = "document.querySelector('#movie-param-duration')";
        const choices = () => app.evaluate(`[...${duration}.options].map(o=>o.value)`);
        assert.deepEqual(await choices(), ['5s','10s']);
        await app.evaluate(`${duration}.value='10s';${duration}.dispatchEvent(new Event('change',{bubbles:true}))`);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.body.innerText.includes('duration 10s unavailable') && document.getElementById('btn-stop').disabled");
        const message = await app.evaluate("document.body.innerText");
        assert.match(message, /duration 10s unavailable/);
        assert.doesNotMatch(message, /token=demo/);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].body.duration, '10s');
        assert.deepEqual(await choices(), ['5s','10s']);
        assert.equal(await app.evaluate(duration + '.value'), '10s');
    });
});
test('an explicit retired image quality remains visible until the owner clears it, including on reload', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { calls, session } = await startRelay(t);
    Object.assign(session.models[0], { taskType: 'image', protocol: 'google' });
    session.nodes = [{ id: 'photo', type: 'ImageGenerate', prompt, x: 260, y: 180, apiConfigId: 'text',
        providerId: 'prior', quality: 'hd' }];
    await withAppBrowser(session, async app => {
        const quality = "document.getElementById('photo-quality')";
        for (let i = 0; i < 2; i++) {
            assert.equal(await app.evaluate(quality + '.value'), 'hd');
            assert.match(await app.evaluate(quality + '.selectedOptions[0].textContent'), /Original.*Cedar.*高清.*不可用/);
            if (!i) await reloadAppBrowser(app);
        }
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.body.innerText.includes('质量原值') && document.getElementById('btn-stop').disabled");
        assert.equal(calls.length, 0);
        await app.evaluate(`${quality}.value='';${quality}.dispatchEvent(new Event('change',{bubbles:true}))`);
        assert.equal(await app.evaluate(quality + '.value'), '');
        assert.equal(calls.length, 0);
    });
});
