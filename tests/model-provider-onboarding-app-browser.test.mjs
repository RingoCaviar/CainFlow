import test from 'node:test';
import { openNodeFailure } from './helpers/node-failure.mjs';
import assert from 'node:assert/strict';
import { reloadAppBrowser, waitForAutosave, withAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { key, nativeClick } from './helpers/image-first-integrated-fixture.mjs';
import { startRelay, alias, prompt, answer, route } from './fixtures/model-api/relay.mjs';

test('empty settings to node and Agent delivery uses the chosen connection once per entry', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { calls, originalOrigin } = await startRelay(t);
    const nodes = [{ id: 'chat', type: 'TextChat', prompt, x: 300, y: 150 }];
    await withAppBrowser({ nodes, providers: [], models: [], autoCheckUpdatesOnLoad: false }, async app => {
        const { click } = controls(app);
        await click('#btn-settings');
        const modelWidth = 'document.querySelector("#models-list").offsetWidth';
        const emptyWidth = await app.evaluate(modelWidth);
        await click('#btn-add-provider');
        await fillConnection(app, { name: 'Original', endpoint: originalOrigin, apikey: 'fixture-prior' });
        await app.waitFor("document.querySelector('.key-reveal')?.checkVisibility()");
        await click('#btn-add-model');
        await app.waitFor("document.querySelector('#manual-model-id')");
        assert.ok(Math.abs(await app.evaluate(modelWidth) - emptyWidth) <= 10, "only scrollbar width may change");
        assert.equal(await app.evaluate("document.querySelectorAll('#models-list input[data-task]').length"), 3);
        await app.evaluate("const input=document.querySelector('#manual-model-id');input.value='Cedar.Spring-07';input.dispatchEvent(new FocusEvent('blur'))");
        await app.waitFor("document.querySelector('input[data-task=chat]')");
        await click('.provider-tasks label:has(input[data-task=chat])');
        await app.evaluate("const s=document.querySelector('select[data-task=chat]');s.value='openai-chat';s.dispatchEvent(new Event('change'))");
        await app.waitFor("document.querySelector('#models-list').getAttribute('aria-busy')==='false'");
        await click('.provider-tasks label:has(input[data-task=image])');
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('.provider-tasks input:checked')].map(box=>box.dataset.task)"),
            ['chat', 'image']);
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
        assert.doesNotMatch(await app.evaluate(notice), /供应商缺失/);
        assert.match(await app.evaluate(notice), /协议/);
        assert.match(await app.evaluate("document.querySelector('#models-list').innerText"), /待补充协议/);
        await click('#providers-list [data-provider-id=stale]');
        assert.match(await app.evaluate(notice), /无法读取.*密钥.*重新填写/);
        assert.equal(await app.evaluate(field + '.readOnly'), false);
        assert.equal(await app.evaluate(field + '.value'), '');
        const first = await saved();
        assert.ok(first.models.every(model => model.providerId && ['prior', 'stale'].includes(model.providerId)));
        assert.ok(first.modelMigration.providerImport.mapping.every(entry => entry.providerId !== 'gone'));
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
        await click('#settings-tab-button-general');
        assert.equal(await app.evaluate(value), '••••••••');
        await click('#settings-tab-button-api');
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
        assert.ok(await app.evaluate("document.querySelector('#settings-modal').inert"));
        await app.waitFor("!document.querySelector('#settings-modal').checkVisibility()");
    });
});

test('provider protocol stays visible above the settings footer at the end of the list', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { calls, origin, session } = await startRelay(t);
    session.providers.push({ ...session.providers[0], id: 'relay', name: 'Second', endpoint: origin, apikey: 'fixture-relay' });
    session.models = Array.from({ length: 12 }, (_, index) => ({
        ...session.models[0], id: 'existing-' + index, name: 'Existing ' + index,
        modelId: 'Existing-' + index, providerIds: ['prior', 'relay']
    }));
    session.nodes = [{ id: 'sample', type: 'ImageGenerate', x: 180, y: 120, prompt }];
    await withAppBrowser({ ...session, autoCheckUpdatesOnLoad: false }, async app => {
        const { send, evaluate, waitFor } = app;
        const { click } = controls(app);
        const idle = "document.querySelector('#models-list').getAttribute('aria-busy')==='false'";
        const image = 'select[data-task=image]';
        const focused = `document.activeElement.matches('${image}')`;
        const open = `document.querySelector('${image}').matches(':open')`;
        const last = '.provider-model:last-child';
        const query = selector => `document.querySelector('${selector}')`;
        await send('Network.setBlockedURLs', { urls: ['*://localhost:*/live.js*'] });
        // Serve the catalog from memory so even listing models makes zero requests to the relay.
        await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const fetch = window.fetch;
            let catalogAttempt, chunk;
            window.fetch = (url, init) => {
                if (url !== '/api/model/bridge') return fetch(url, init);
                const { action, data } = JSON.parse(init.body);
                if (action === 'open' && data.body?.operation === 'models') {
                    catalogAttempt = data.attemptId;
                    chunk = btoa(JSON.stringify({ data: [{ id: ${JSON.stringify(alias)} }] }));
                    return Response.json({ result: { status: 200, headers: {} } });
                }
                if (action !== 'read' || data.attemptId !== catalogAttempt) return fetch(url, init);
                const result = chunk ? { chunk } : { done: true };
                chunk = undefined;
                return Response.json({ result });
            };
        })()` });
        await reloadAppBrowser(app);
        await viewport(1366, 720, 'dark');
        await click('#btn-settings');
        await click('#btn-add-model');
        await waitFor("document.activeElement.id === 'manual-model-id'");
        await send('Input.insertText', { text: alias });
        await press('Enter', 13);
        await waitFor(query(last + ' .provider-tasks'));
        await enable('image');
        assert.match(await evaluate(query(last + ' small') + '.innerText'), /待补充协议/);
        await openImage();
        await press('Escape', 27);
        assert.ok(await evaluate(`!${open} && ${focused} && document.querySelector('#settings-modal').checkVisibility()`));
        await click('#settings-close');
        await click('#sample-model-picker summary');
        await click('#sample-model-picker [data-site=prior]');
        assert.ok(!await evaluate("document.querySelector('#sample-model-picker [data-choice]')"));
        await click('#btn-settings');
        await click(last + ' .card-header');
        await evaluate(`${query('input[data-task=video]')}.focus()`);
        await press('Tab', 9);
        await visible('image');
        await press('Enter', 13);
        await waitFor(open);
        await press('ArrowDown', 40);
        await press('Enter', 13);
        await waitFor(idle);
        assert.equal(await evaluate(query(image) + '.value'), 'openai');
        assert.ok(await evaluate(focused));

        await viewport(1920, 855, 'light');
        await click('[data-provider-id=relay]');
        await click('.card-btn-fetch-models');
        await waitFor(query('.catalog-check'));
        await click('.catalog-check');
        await click('#catalog-add');
        await waitFor(query(last + ' .card-header') + ".textContent.includes('" + alias + "')");
        await click(last + ' .card-header');
        await enable('image');
        await openImage();
        await point(image + ' option[value=google]');
        await waitFor(idle);
        assert.equal(await evaluate(query(image) + '.value'), 'google');
        assert.ok(await evaluate(focused));

        await viewport(420, 625, 'dark');
        await click('[data-provider-id=prior]');
        const header = last + ' .card-header';
        await evaluate(query(header) + ".scrollIntoView({ block: 'end' })");
        await point(header);
        await visible('image', false);
        assert.equal(await evaluate(query(image) + '.value'), 'openai');
        await enable('chat');
        await enable('video');
        await point('select[data-task=video]');
        await waitFor("document.querySelector('select[data-task=video]').matches(':open')");
        await press('Escape', 27);
        await visible('video');
        await reloadAppBrowser(app);
        await click('#btn-settings');
        for (const [provider, protocol] of [['relay', 'google'], ['prior', 'openai']]) {
            await click(`[data-provider-id=${provider}]`);
            await click(last + ' .card-header');
            assert.equal(await evaluate(query(image) + '.value'), protocol);
        }
        await viewport(1920, 855, 'light');
        await evaluate(query('#provider-search') + '.focus()');
        await send('Input.insertText', { text: 'Existing-0' });
        await click('#provider-matches button');
        await evaluate(query('.provider-model-editor') + ".scrollIntoView({ block: 'center' })");
        const position = await evaluate(query('#settings-body') + '.scrollTop');
        await point('.provider-tasks label:has(input[data-task=image])');
        await waitFor(idle);
        await visible('image');
        assert.equal(await evaluate(query('#settings-body') + '.scrollTop'), position);
        assert.equal(await evaluate(query('#provider-search') + '.value'), 'Existing-0');
        assert.equal(await evaluate(query('.provider-model-editor input') + '.value'), 'Existing 0');
        assert.deepEqual(calls, []);

        async function openImage() {
            await point(image);
            await waitFor(open);
            const menu = await evaluate(`(() => {
                const field = document.querySelector('select[data-task=image]');
                const rect = field.getBoundingClientRect();
                const first = field.options[0].getBoundingClientRect();
                const last = field.options[field.options.length - 1].getBoundingClientRect();
                return first.height > 0 && first.top >= 0 && last.bottom <= innerHeight &&
                    (last.bottom <= rect.top || first.top >= rect.bottom);
            })()`);
            assert.ok(menu, 'the whole option list fits above or below the field');
        }

        async function viewport(width, height, theme) {
            await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
            await click(`.theme-menu-item[data-theme-id=${theme}]`);
            assert.equal(await evaluate("document.documentElement.getAttribute('data-app-theme')"), theme);
        }

        async function enable(task) {
            const toggle = `.provider-tasks label:has(input[data-task=${task}])`;
            await evaluate(query(toggle) + ".scrollIntoView({ block: 'end' })");
            await point(toggle);
            await waitFor(idle + ' && ' + query(`select[data-task=${task}]`));
            await visible(task);
        }

        async function visible(task, expectFocus = true) {
            const bounds = await evaluate(`(() => {
                const field = document.querySelector('select[data-task=${task}]');
                const row = field.closest('label').getBoundingClientRect();
                const body = document.querySelector('#settings-body').getBoundingClientRect();
                const footer = document.querySelector('#settings-modal .modal-footer').getBoundingClientRect();
                return { top: row.top, bottom: row.bottom, start: body.top, end: Math.min(body.bottom, footer.top),
                    left: row.left, right: row.right, min: Math.max(0, body.left), max: Math.min(body.right, innerWidth) };
            })()`);
            assert.ok(bounds.top >= bounds.start && bounds.bottom <= bounds.end &&
                bounds.left >= bounds.min && bounds.right <= bounds.max, JSON.stringify(bounds));
            if (expectFocus) assert.ok(await evaluate(`document.activeElement.matches('select[data-task=${task}]')`));
        }

        async function point(selector) {
            const { x, y } = await evaluate(`(() => {
                const rect = document.querySelector('${selector}').getBoundingClientRect();
                return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
            })()`);
            for (const type of ['mousePressed', 'mouseReleased']) {
                await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
            }
        }

        async function press(key, windowsVirtualKeyCode) {
            for (const type of ['keyDown', 'keyUp']) {
                const text = type === 'keyDown' && key === 'Enter' ? '\r' : '';
                await send('Input.dispatchKeyEvent', { key, type, text, windowsVirtualKeyCode });
            }
        }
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
        const all = '#provider-batch input';
        const first = '#providers-list .provider-bulk-row';
        await click(first);
        assert.equal(await app.evaluate("document.querySelector('#provider-batch input').indeterminate"), true);
        assert.equal(await app.evaluate("document.querySelector('#provider-batch span').textContent"), '已选 1 / 2');
        await click(all);
        assert.equal(await app.evaluate("document.querySelectorAll('#providers-list .bulk-pick:checked').length"), 2);
        await click(all);
        assert.equal(await app.evaluate("document.querySelector('#provider-batch .btn-danger').disabled"), true);
        await app.evaluate("document.querySelector('#providers-list .bulk-pick').focus()");
        for (const type of ['keyDown', 'keyUp']) await app.send('Input.dispatchKeyEvent', {
            type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
        assert.equal(await app.evaluate("document.querySelector('#providers-list .bulk-pick').checked"), true);
        const remove = () => click('#provider-batch .btn-danger');
        await remove();
        const single = await preview();
        assert.match(single, /当前画布受影响节点 4 个/);
        assert.match(single, /1 家供应商、1 个密钥和 1 个模型/);
        assert.match(single, /Original.*\nCedar.*对话/);
        assert.ok(single.includes(alias));
        assert.doesNotMatch(single, /Other|fixture-|127\.0\.0\.1|\\n/);
        await cancel();
        assert.equal(await app.evaluate('window.removals'), 0);
        await click(all);
        await remove();
        const batch = await preview();
        assert.match(batch, /2 家供应商、2 个密钥和 2 个模型/);
        assert.match(batch, /Original.*\nCedar.*对话\s+供应商 Other.*\nCedar.*对话/);
        assert.equal(batch.split(alias).length - 1, 2);
        await cancel();
        await click('#providers-list .provider-bulk-row:last-child');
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

test('model deletion identifies the selected provider and preserves other bindings across reload', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { session, calls, origin } = await startRelay(t);
    session.providers[0].autoComplete = true;
    session.providers.push({ ...session.providers[0], id: 'relay', name: 'Other', endpoint: origin, apikey: 'fixture-relay' });
    session.models[0].name = '雪松 <em>春</em> & 松' + 'A'.repeat(180);
    session.models[0].providerIds.push('relay');
    session.models.push(
        { ...session.models[0], id: 'photo', taskType: 'image', protocol: 'google', providerIds: ['prior'] },
        { ...session.models[0], id: 'keep', name: '保留', modelId: 'Keep-08', providerIds: ['prior'] },
        { ...session.models[0], id: 'illustration', name: '保留', modelId: 'Keep-08', providerIds: ['prior'],
            taskType: 'image', protocol: 'google' }
    );
    session.nodes = [
        { id: 'chat', type: 'TextChat', apiConfigId: 'text', providerId: 'prior', prompt, lastText: '既有成果',
            customTitle: '片头文案', x: 200, y: 150 },
        { id: 'other', type: 'TextChat', apiConfigId: 'keep', providerId: 'prior', prompt, x: 600, y: 150 },
        { id: 'still', type: 'ImageGenerate', apiConfigId: 'illustration', providerId: 'prior', prompt, x: 900, y: 150 }
    ];
    await withAppBrowser(session, async app => {
        const { click, accept, cancel, preview } = controls(app);
        // The development overlay captures focus when the same dialog reopens.
        if (await app.evaluate(`!!document.querySelector('script[src*="/live.js?"]')`)) {
            await app.send('Network.setBlockedURLs', { urls: ['http://localhost:*/live.js*'] });
            await reloadAppBrowser(app);
        }
        const saved = () => app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        // Capture the persisted model list after startup has normalized the imported session.
        await waitForAutosave(app);
        const initial = await saved();
        const target = initial.models.find(m => m.providerId === 'prior' && m.modelId === alias && m.taskType === 'chat');
        const other = initial.models.find(m => m.modelId === 'Keep-08' && m.taskType === 'chat');
        const illustration = initial.models.find(m => m.modelId === 'Keep-08' && m.taskType === 'image');
        await click('#btn-settings');
        await app.evaluate("const menu=document.querySelector('#provider-manage');menu.value='model';menu.dispatchEvent(new Event('change'))");
        const remove = '#provider-batch .btn-danger';
        assert.ok(await app.evaluate("document.querySelector('#provider-batch .btn-danger').disabled"));
        const pick = model => click('#models-list .provider-bulk-row:has([data-model-id="' + model.providerModelId + '"])');
        await pick(target);
        await nativeClick(app, remove);
        const text = await preview();
        assert.match(text, /Original/);
        assert.ok(text.includes(session.models[0].name) && text.includes(alias));
        assert.match(text, /对话.*生图/);
        assert.match(text, /1 个模型/);
        assert.match(text, /当前画布受影响节点 1 个.*片头文案/);
        assert.match(text, /保留.*连接/);
        assert.match(text, /保留节点、连线与历史成果.*重新选择/);
        assert.match(text, /无法撤销/);
        assert.doesNotMatch(text, /\\n|Other|Keep-08|fixture-|127\.0\.0\.1/);
        assert.equal(await app.evaluate("document.querySelector('#app-action-dialog em')"), null);
        assert.equal(await app.evaluate("document.activeElement.textContent"), '取消');
        await key(app, 'Escape');
        assert.ok(await app.evaluate("document.querySelector('#app-action-dialog').classList.contains('hidden')"));
        assert.ok(await app.evaluate("document.activeElement.matches('#provider-batch .btn-danger')"));
        assert.equal(await app.evaluate("document.querySelectorAll('#models-list .bulk-pick:checked').length"), 1);
        await click(remove);
        assert.equal(await preview(), text);
        // Simulate a concurrent selection update after the user has read the first list.
        await pick(other);
        await accept();
        assert.match(await preview(), /2 个模型/);
        assert.match(await preview(), /Keep-08/);
        assert.match(await preview(), /当前画布受影响节点 3 个/);
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 300, deviceScaleFactor: 1, mobile: false });
        assert.ok(await app.evaluate(`(() => {
            const body = document.querySelector('#app-action-dialog .dialog-style-1-body');
            body.scrollTop = body.scrollHeight;
            return body.scrollTop > 0 && body.scrollWidth <= body.clientWidth &&
                [...document.querySelectorAll('#app-action-dialog .dialog-style-1-footer button')].every(button => {
                    const rect = button.getBoundingClientRect();
                    return rect.top >= 0 && rect.bottom <= innerHeight &&
                        document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2) === button;
                });
        })()`));
        await nativeClick(app, '#app-action-dialog .dialog-style-1-footer [data-dialog-style-1-action=cancel]');
        await pick(other);
        await click(remove);
        assert.equal(await preview(), text);
        // A live binding can change the impact even when the batch itself stays the same.
        await app.evaluate(`document.getElementById('other-apiconfig').value=${JSON.stringify(target.id)}`);
        await accept();
        assert.match(await preview(), /当前画布受影响节点 2 个/);
        assert.equal(await app.evaluate("document.activeElement.textContent"), '取消');
        await cancel();
        await app.evaluate(`document.getElementById('other-apiconfig').value=${JSON.stringify(other.id)}`);
        assert.deepEqual((await saved()).models, initial.models);
        await click(remove);
        assert.equal(await preview(), text);
        await nativeClick(app, '#app-action-dialog [data-dialog-style-1-action=confirm]');
        await app.waitFor("document.querySelectorAll('#models-list .model-config-card').length === 1");
        await reloadAppBrowser(app);
        const after = await saved();
        assert.deepEqual(after.providers, initial.providers);
        assert.deepEqual(after.models, initial.models.filter(m => m.providerModelId !== target.providerModelId || m.providerId !== 'prior'));
        assert.equal(await app.evaluate("document.getElementById('chat-provider').value"), 'prior');
        assert.equal(await app.evaluate("document.getElementById('chat-apiconfig').value"), target.id);
        assert.match(await app.evaluate("document.querySelector('#chat-model-picker summary').textContent"), /失效/);
        assert.match(await app.evaluate("document.getElementById('chat-response').textContent"), /既有成果/);
        assert.equal(await app.evaluate("document.getElementById('other-apiconfig').value"), other.id);
        assert.equal(await app.evaluate("document.getElementById('still-apiconfig').value"), illustration.id);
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
        await click('.provider-models-row:has([data-model-id="gpt-4o"]) .provider-models-row-id');
        assert.equal(await app.evaluate("document.querySelector('#catalog-all').indeterminate"), true);
        await app.evaluate("const search=document.querySelector('#provider-models-search');search.value='mini';search.dispatchEvent(new Event('input'))");
        await click('#catalog-all');
        assert.equal(await app.evaluate("document.querySelector('.catalog-check[data-model-id=\"gpt-4o-mini\"]').checked"), true);
        await click('#catalog-all');
        assert.match(await app.evaluate("document.querySelector('.catalog-actions').innerText"), /已选择 1/);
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
        assert.equal(await app.evaluate("document.querySelector('#catalog-all').disabled"), true);
        assert.deepEqual(calls[2], ['GET', '/v1/models', 'Bearer fixture-updated']);
        await click('.provider-models-close');
        await app.evaluate("const manage=document.querySelector('#provider-manage');manage.value='model';manage.dispatchEvent(new Event('change'))");
        await click('#models-list .provider-bulk-row');
        assert.equal(await app.evaluate("document.querySelector('#provider-batch input').indeterminate"), true);
        await click('#provider-batch .btn-secondary');
        assert.equal(await app.evaluate("document.querySelector('.provider-bulk-row')"), null);
        assert.ok(await app.evaluate("document.querySelector('.model-config-card .card-header:enabled:not([inert])') !== null"));
        await app.evaluate("manage.value='model';manage.dispatchEvent(new Event('change'))");
        await click('#provider-batch input');
        await click('#provider-batch .btn-danger');
        const selection = await preview();
        assert.match(selection, /20 个模型/);
        assert.match(selection, /gpt-4o-mini.*对话/);
        assert.match(selection, /Unknown.*待补充用途/);
        assert.doesNotMatch(selection, /fixture-updated|\\n/);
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
        await openNodeFailure(app, 'movie');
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
        await openNodeFailure(app, 'photo');
        await app.waitFor("document.body.innerText.includes('质量原值') && document.getElementById('btn-stop').disabled");
        await app.evaluate("document.querySelector('#modal-error .modal-close').click()");
        assert.equal(calls.length, 0);
        await app.evaluate(`${quality}.value='';${quality}.dispatchEvent(new Event('change',{bubbles:true}))`);
        assert.equal(await app.evaluate(quality + '.value'), '');
        assert.equal(calls.length, 0);
    });
});
