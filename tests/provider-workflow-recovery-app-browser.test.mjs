import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
import { runNode } from './helpers/image-first-integrated-fixture.mjs';
import { startRelay, alias, prompt, answer } from './fixtures/model-api/relay.mjs';

test('old snapshot restores exact sites and keeps bad selections local through repair and reload', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { session, calls, origin } = await startRelay(t);
    session.providers.push({ ...session.providers[0], id: 'relay', name: 'Other', endpoint: origin, apikey: 'fixture-relay' });
    session.models[0].providerIds.push('relay');
    session.models.push({ ...session.models[0], id: 'photo', taskType: 'image', protocol: 'google', providerIds: ['prior'] });
    const graph = { workflowId: 'old-sites', nodes: [], connections: [] };
    const name = 'Legacy choices';
    const chat = { id: 'chat', type: 'TextChat', x: 100, y: 100, prompt, apiConfigId: 'text', providerId: 'prior',
        temperature: 0, lastText: '旧结果' };
    const image = { id: 'explicit', type: 'ImageGenerate', x: 450, y: 100, prompt, apiConfigId: 'photo', providerId: 'prior' };
    const document = { ...graph, nodes: [chat, { ...chat, id: 'unknown', x: 100, y: 520, providerId: '' },
        { ...image, quality: 'hd' }, { ...image, id: 'defaulted', x: 810, quality: 'auto' },
        { ...image, id: 'lost', y: 520, providerId: 'removed' }] };
    await withAppBrowser({ ...session, ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        const snapshot = async (action, args) => {
            const response = await fetch(app.server.baseUrl + '/api/workflow-snapshots', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, workflowId: graph.workflowId, ...args })
            });
            assert.equal(response.status, 200, await response.clone().text());
            return (await response.json()).result;
        };
        const { id: snapshotId } = await snapshot('create', { name: 'Before upgrade', document });
        const before = (await snapshot('get', { snapshotId })).document;
        const click = selector => app.evaluate(`document.querySelector('${selector}').click()`);
        const value = id => app.evaluate(`document.getElementById('${id}').value`);
        const summary = id => app.evaluate(`document.querySelector('#${id}-model-picker summary').textContent`);
        await click('#btn-workflow-snapshots');
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('原地恢复')");
        await app.evaluate("[...document.querySelectorAll('#workflow-snapshot-list button')].find(b=>b.textContent==='原地恢复').click()");
        await app.waitFor("document.querySelector('#app-action-dialog [data-dialog-style-1-action=confirm]')");
        await click('#app-action-dialog [data-dialog-style-1-action=confirm]');
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('自动保护')");
        await app.waitFor("document.querySelector('#chat-response')?.textContent.includes('旧结果')");
        await click('#btn-close-workflow-snapshots');
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        const mapped = saved.modelMigration.providerImport.mapping.find(m => m.from === 'text' && m.providerId === 'prior');
        assert.equal(await value('chat-apiconfig'), mapped.to);
        assert.equal(await value('chat-provider'), 'prior');
        assert.equal(await value('unknown-apiconfig'), 'text');
        assert.match(await summary('unknown'), /失效/);
        assert.match(await summary('lost'), /失效.*重新选择/);
        assert.equal(await app.evaluate("document.querySelector('#unknown-model-picker [data-choice][aria-pressed=true]')"), null);
        assert.equal(await value('lost-provider'), 'removed');
        assert.equal(await value('explicit-quality'), 'hd');
        assert.match(await app.evaluate("document.getElementById('explicit-quality').selectedOptions[0].textContent"), /高清.*不可用/);
        assert.doesNotMatch(await app.evaluate("document.getElementById('defaulted-quality').textContent"), /不可用/);
        assert.deepEqual(calls, []);
        await runNode(app, 'explicit', true);
        await app.waitFor("document.body.innerText.includes('质量原值') && document.getElementById('btn-stop').disabled");
        await app.evaluate("const q=document.getElementById('explicit-quality'); q.value=''; q.dispatchEvent(new Event('change',{bubbles:true}))");
        await click('#unknown-model-picker summary');
        await click('#unknown-model-picker [data-site=relay]');
        await click('#unknown-model-picker [data-choice]');
        await reloadAppBrowser(app);
        assert.equal(await value('unknown-provider'), 'relay');
        assert.match(await summary('unknown'), /Other/);
        assert.equal(await value('explicit-quality'), '');
        assert.equal(await value('lost-provider'), 'removed');
        assert.deepEqual((await snapshot('get', { snapshotId })).document, before);
        assert.deepEqual(calls, []);
        await runNode(app, 'chat', true);
        await app.waitFor(`document.getElementById('chat-response').textContent.includes('${answer}')`);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].body.model, alias);
        assert.equal(calls[0].body.temperature, 0);
        assert.equal(calls[0].authorized, true);
    });
});
