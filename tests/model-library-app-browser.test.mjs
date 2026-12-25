import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';

test('desktop migration persists a verified reference with no legacy secret and blocks stale workflow provider', {
    skip: process.platform !== 'win32'
}, async () => {
    const provider = { id: 'p', endpoint: 'https://relay.invalid', type: 'openai', name: 'provider', apikey: 'local-demo-secret' };
    const model = { id: 'm', providerIds: ['p'], taskType: 'chat', protocol: 'openai', modelId: 'Alias', name: 'example' };
    await withAppBrowser({ providers: [provider], models: [model],
        nodes: [{ id: 'source', type: 'Text', x: 20, y: 20, text: 'source' }] }, async app => {
        const original = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.text())");
        assert.doesNotMatch(original, /local-demo-secret/);
        await app.evaluate("document.getElementById('btn-settings').click()");
        assert.equal(await app.evaluate("document.querySelector('#model-cutover,#btn-open-protocol-dev,#protocol-developer-panel,#library-template,#model-library:not([hidden]),.model-allow,.provider-multiselect-trigger')"), null);
        assert.equal(await app.evaluate("document.querySelector('#provider-connection [data-field=apikey]').type"), 'password');
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        assert.doesNotMatch(JSON.stringify(saved), /local-demo-secret/);
        assert.ok(saved.models[0].modelApi.bindings.p.authorization.targets[0].version > 0);
        assert.equal(saved.modelMigration.schemaVersion, 1);
        await reloadAppBrowser(app);
        assert.equal(await app.evaluate(`Promise.all([import('/js/app/bootstrap.js'), import('/js/features/execution/model-runtime.js')])
            .then(async ([entry, runtime]) => {
                const { state } = await entry.bootstrapCainFlowApp();
                return state.modelMigration?.schemaVersion === 1 && !state.providers[0].apikey &&
                    runtime.canUseBoundModel(state.models[0], state.providers[0]);
            })`), true);
        const selected = await app.evaluate(`import('/js/app/bootstrap.js').then(m=>m.bootstrapCainFlowApp()).then(app=>{
            const restored = { id: 'stale-text', type: 'TextChat', apiConfigId: 'm', providerId: 'gone', prompt:'hello' };
            app.registry.nodeLifecycleApi.addNode('TextChat', 300, 300, restored, true);
            return document.getElementById('stale-text-provider').value;
        })`);
        assert.equal(selected, 'gone');
    });
});

test('offline library keeps JSON rules across visual edits, applies and undoes', async () => {
    await withAppBrowser({ modelLibrary: { resources: { profiles: [], templates: [], protocols: [] } } }, async app => {
        await app.evaluate("document.getElementById('btn-settings').click();document.getElementById('model-library').open=true");
        await app.waitFor("document.getElementById('library-json').value.length>0");
        const result = await app.evaluate(`(() => {
            const el = id => document.getElementById('library-'+id);
            el('new').click();
            const data = JSON.parse(el('json').value);
            data.resources.profiles[0].rules=[{when:{temperature:0},forbid:['topP']}];
            el('json').value=JSON.stringify(data);
            el('json').dispatchEvent(new Event('change'));
            el('stream').value='supported';
            el('stream').dispatchEvent(new Event('change'));
            el('temperature').value = '0';
            el('temperature').dispatchEvent(new Event('change'));
            el('preview').click();
            return el('report').textContent;
        })()`);
        assert.match(result,/user\/my-chat/);
        await app.evaluate("document.getElementById('library-apply').click()");
        await app.waitFor("!document.getElementById('library-undo').disabled");
        assert.equal(await app.evaluate("JSON.parse(document.getElementById('library-json').value).resources.profiles[0].rules[0].when.temperature"), 0);
        assert.equal(await app.evaluate("JSON.parse(document.getElementById('library-json').value).resources.profiles[0].capabilities.temperature.default"), 0);
        await app.evaluate("document.getElementById('library-undo').click()");
        await app.waitFor("document.getElementById('library-report').textContent==='已撤销'");
    });
});
