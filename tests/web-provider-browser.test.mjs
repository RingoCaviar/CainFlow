import test from 'node:test';
import assert from 'node:assert/strict';
import { webProviderSession } from '../js/features/model-api/index.js';
import { withSite } from './helpers/web-site.mjs';

test('uncommitted, cross-origin and revoked Web connections cannot publish a credential', () => {
    const endpoint = 'https://fixture.invalid';
    const provider = { id: 'site', endpoint, modelAccess: { revision: 'r1' } };
    const packet = (url = endpoint + '/v1/models') => ({
        action: 'stageMigration', data: { providerId: 'site', targets: [{ url }], strict: true, sessionId: 'r1' }
    });
    const key = 'fixture-only';
    const denied = webProviderSession.prepare(provider, key);
    assert.throws(() => denied.bridge(packet('https://another.invalid/v1/models')), /invalid_target/);
    assert.throws(() => webProviderSession.prepare({ ...provider, endpoint: endpoint + '/' + key }, key), /invalid_target/);
    const first = webProviderSession.prepare(provider, key);
    assert.ok(first.bridge(packet()).result[0].version > 0);
    assert.equal(webProviderSession.active(provider), false);
    first.commit();
    assert.equal(webProviderSession.active(provider), true);
    assert.throws(() => webProviderSession.prepare({ ...provider, endpoint: endpoint + '/other' }), /reauthorization_required/);
    const late = webProviderSession.prepare(provider);
    late.bridge(packet());
    webProviderSession.revoke(provider.id);
    late.commit();
    assert.equal(webProviderSession.active(provider), false);
});

test('static provider setup shares protocols, commits offline and requires fresh page authorization', async () => {
    await withSite('/preview/', async ({ evaluate, waitFor, send, click }) => {
        const sentinel = 'fixture-page-only-6f38';
        await evaluate(`(async () => {
            window.audit = [];
            window.calls = [];
            const original = window.fetch;
            window.fetch = (...args) => {
                calls.push(String(args[0]));
                if (new URL(args[0], location.href).origin !== location.origin) throw Error('unexpected cross-origin');
                return original(...args);
            };
            for (const level of ['log','warn','error','info','debug']) {
                const previous = console[level];
                console[level] = (...args) => { audit.push(args); previous(...args); };
            }
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(window.__cainflowRuntime.siteId);
            window.session = async () => (await db.read('session')).value;
            window.auth = (await import('./js/features/model-api/index.js')).webProviderSession;
            window.fill = (field, value) => {
                const input = document.querySelector('#provider-connection [data-field='+field+']');
                input.value = value;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                input.dispatchEvent(new Event('blur'));
            };
        })()`);
        await click('#canvas-configure-models');
        await waitFor('!document.querySelector("#settings-modal").classList.contains("hidden")');
        await click('#btn-add-provider');
        await evaluate(`fill('name', 'offline'); fill('endpoint', 'https://one.invalid'); fill('apikey', '${sentinel}')`);
        const connected = 'document.querySelector("[data-field=apikey]")?.readOnly';
        await waitFor(connected);
        assert.equal(await evaluate('document.querySelector(".key-reveal, .key-copy, .card-btn-fetch-models")'), null);
        await click('#btn-add-model');
        await waitFor('!!document.querySelector("#manual-model-id")');
        await evaluate(`const input=document.querySelector('#manual-model-id');
            input.value='Model.Example'; input.dispatchEvent(new Event('blur'))`);
        const ready = 'document.querySelector("#models-list").getAttribute("aria-busy")==="false"';
        await waitFor(ready);
        for (const [task, protocol] of [['chat', 'openai-chat'], ['image', 'openai'], ['video', 'veo-openai']]) {
            await click('input[data-task=' + task + ']');
            await waitFor(ready);
            await evaluate(`(() => {
                const control = document.querySelector('select[data-task=${task}]');
                control.value = '${protocol}';
                control.dispatchEvent(new Event('change'));
            })()`);
            await waitFor(ready);
        }
        const report = await evaluate(`(async () => {
            const state = await session();
            const [provider] = state.providers;
            const { planBoundChat } = await import('./js/features/execution/model-runtime.js');
            const { webProviderConfiguration } = await import('./js/features/settings/provider-import.js');
            const { preview } = planBoundChat({ model: state.models.find(m => m.taskType === 'chat'),
                provider, messages: [{ role:'user', content:'test' }] });
            const imported = webProviderConfiguration({ ...provider, apikey:'${sentinel}' }, 0);
            const db = await new Promise(resolve => {
                const open = indexedDB.open('cainflow:' + window.__cainflowRuntime.siteId);
                open.onsuccess = () => resolve(open.result);
            });
            const records = await new Promise(resolve => {
                const read = db.transaction('documents').objectStore('documents').getAll();
                read.onsuccess = () => resolve(read.result);
            });
            db.close();
            return {
                protocols: state.models.map(row => [row.taskType, row.protocolId]),
                models: new Set(state.models.map(row => row.providerModelId)).size,
                active: auth.active(provider), imported: auth.active(imported),
                clean: !JSON.stringify([records, localStorage, sessionStorage, audit, imported, preview, calls]).includes('${sentinel}'),
                url: preview.url, calls
            };
        })()`);
        assert.deepEqual(report, {
            protocols: [['chat','openai-chat'], ['image','openai'], ['video','veo-openai']],
            models: 1, active: true, imported: false, clean: true, url: 'https://one.invalid/v1/chat/completions', calls: []
        });
        await click('.key-replace');
        await evaluate("fill('endpoint', 'https://two.invalid')");
        assert.equal(await evaluate('session().then(data => auth.active(data.providers[0]))'), false);
        assert.match(await evaluate("document.querySelector('#provider-connection output').textContent"), /密钥/);
        await evaluate("fill('apikey', 'replacement-fixture')");
        await waitFor(connected);
        assert.equal(await evaluate('session().then(data => data.providers[0].endpoint)'), 'https://two.invalid');
        assert.deepEqual(await evaluate('calls'), []);
        await send('Page.reload');
        await waitFor('!window.audit && window.__cainflowAppReady');
        await click('#btn-settings');
        await waitFor('document.querySelector("[data-field=endpoint]")?.value === "https://two.invalid"');
        assert.equal(await evaluate(connected), false);
        assert.equal(await evaluate('document.querySelector("[data-field=apikey]").value'), '');
        assert.match(await evaluate('document.querySelector(".provider-model small").textContent'), /待补充连接或密钥/);
        await click('.provider-model .card-header');
        assert.deepEqual(await evaluate('[...document.querySelectorAll("select[data-task]")].map(s=>s.value)'),
            ['openai-chat', 'openai', 'veo-openai']);
    });
});

test('Web config import drops legacy and saved credentials before the first provider is set up', async () => {
    await withSite('/', async ({ evaluate, waitFor, click }) => {
        await click('#btn-import-config');
        await evaluate(`(() => {
            for (const key of ['models','prompts','workflows','settings']) {
                document.getElementById('config-export-' + key).checked = false;
            }
            const file = document.getElementById('input-config-file');
            file.click = () => {};
            document.getElementById('config-modal-action').click();
            const transfer = new DataTransfer();
            const providers = [
                { id: 'old', name: 'Legacy', endpoint: 'https://one.invalid', apikey: 'import-sentinel' },
                { id: 'new', name: 'New', endpoint: 'https://two.invalid?key=import-sentinel',
                    modelAccess: { revision: 'import-sentinel', targets: [{ version: 1 }] } }
            ];
            transfer.items.add(new File([JSON.stringify({ providers })], 'config.json', { type: 'application/json' }));
            file.files = transfer.files;
            file.dispatchEvent(new Event('change'));
        })()`);
        await waitFor('document.querySelectorAll(".provider-config-card").length === 2');
        await evaluate(`(async () => {
            const { openWebDocuments } = await import('./js/services/web-documents.js');
            const db = await openWebDocuments(window.__cainflowRuntime.siteId);
            window.saved = async () => (await db.read('session')).value;
        })()`);
        await waitFor('saved().then(data => data?.providers?.length === 2)');
        assert.equal(await evaluate("saved().then(data => JSON.stringify(data).includes('import-sentinel'))"), false);
        assert.deepEqual(await evaluate("saved().then(data => data.providers.map(p => p.endpoint))"), ['https://one.invalid', '']);
    });
});
