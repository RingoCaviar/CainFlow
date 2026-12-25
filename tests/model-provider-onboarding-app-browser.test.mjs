import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { startRelay, alias, prompt, answer, route } from './fixtures/model-api/relay.mjs';

test('node waits for a provider and model, then delivers once using the saved connection', {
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
}, async () => {
    await withAppBrowser({ providers: [], models: [], autoCheckUpdatesOnLoad: false }, async app => {
        const { click } = controls(app);
        await click('#btn-settings');
        assert.equal(await app.evaluate("document.querySelector('#settings-tab-button-api').textContent"), '供应商与模型');
        await click('#btn-add-provider');
        await fillConnection(app, { name: '本机', endpoint: 'http://127.0.0.1:30111', apikey: 'fixture-key' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        await reloadAppBrowser(app);
        await click('#btn-settings');
        const value = "document.querySelector('#provider-connection [data-field=apikey]').value";
        assert.doesNotMatch(await app.evaluate(value), /fixture-key/);
        await click('.key-reveal');
        await app.waitFor(value + " === 'fixture-key'");
        await app.evaluate("Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copied=text}})");
        await click('.key-copy');
        await app.waitFor("window.copied==='fixture-key'");
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: false });
        assert.ok(await app.evaluate("document.querySelector('#provider-connection').scrollWidth<=document.querySelector('#provider-connection').clientWidth"));
        await click('.key-replace');
        await fillConnection(app, { endpoint: 'http://127.0.0.1:30112' });
        assert.match(await app.evaluate("document.querySelector('#provider-connection output').textContent"), /密钥/);
        await fillConnection(app, { apikey: 'fixture-new' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        assert.doesNotMatch(JSON.stringify(saved), /fixture-key|fixture-new/);
        assert.equal(saved.providers[0].endpoint, 'http://127.0.0.1:30112');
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
    session.nodes = [{ id: 'chat', type: 'TextChat', apiConfigId: 'text', providerId: 'prior', prompt, x: 300, y: 150 }];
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
        assert.match(await preview(), /当前画布受影响节点 1 个/);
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
