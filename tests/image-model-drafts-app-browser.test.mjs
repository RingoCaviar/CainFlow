import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser, reloadAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

async function fixture(t) {
    const calls = [];
    const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url), 'base64');
    const providers = await Promise.all(['prior', 'relay'].map(async id => {
        const server = createServer(async (request, response) => {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            calls.push({ site: id, path: request.url, body: JSON.parse(Buffer.concat(chunks)) });
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ data: [{ b64_json: png }] }));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => { server.closeAllConnections(); server.close(); });
        return { id, name: id, type: 'openai', endpoint: 'http://127.0.0.1:' + server.address().port, apikey: 'fixture-' + id };
    }));
    const models = providers.flatMap(({ id }) => (id === 'prior' ? ['shared', 'other'] : ['shared']).map(modelId => ({
        id: id + modelId, name: modelId, modelId, providerId: id, providerIds: [id], taskType: 'image',
        providerModelId: id + '-' + modelId, protocol: 'openai', protocolId: 'openai'
    })));
    const nodes = ['photo', 'second'].map((id, i) => ({
        id, type: 'ImageGenerate', x: 80 + 530 * i, y: 90, prompt: '草稿 ' + id,
        apiConfigId: 'priorshared', providerId: 'prior', generationCount: 1
    }));
    return { calls, session: { providers, models, nodes, connections: [], autoCheckUpdatesOnLoad: false } };
}

function controls(app, id) {
    const element = suffix => `document.getElementById('${id}-${suffix}')`;
    const click = selector => app.evaluate(`document.querySelector('${selector}').click()`);
    const picker = '#' + id + '-model-picker';
    const show = group => click('#image-parameter-panel [data-parameter-group-toggle=' + group + ']');
    const open = async () => {
        await app.evaluate(`document.getElementById('${id}').click()`);
        await app.waitFor(`document.getElementById('image-parameter-panel')?.dataset.nodeId === '${id}'`);
    };
    const switchSite = async site => {
        if (!await app.evaluate(element('model-picker') + '.checkVisibility()')) await show('model');
        await app.evaluate(`if (!${element('model-picker')}.open) ${element('model-picker')}.querySelector('summary').click()`);
        await click(picker + ' [data-site=' + site + ']');
    };
    const choose = async (site, model = 'shared') => {
        await switchSite(site);
        await click(picker + ' [data-choice=' + site + model + ']');
        assert.equal(await app.evaluate(element('apiconfig') + '.value'), site + model);
    };
    const edit = async (values) => {
        for (const [key, value] of Object.entries(values)) {
            await app.evaluate(`(() => {
                const input = ${element(key)};
                input.value = '${value}';
                input.dispatchEvent(new Event('change', { bubbles: true }));
            })()`);
            assert.equal(await app.evaluate(element(key) + '.value'), value);
        }
    };
    const read = () => app.evaluate(`[${element('resolution')}.value, ${element('aspect')}.value,
        ${element('quality')}.value, ${element('requested-resolution')}.textContent]`);
    return { open, switchSite, choose, read, edit, show };
}

test('same-name sites and another image model restore separate aspect, size, quality and output drafts', {
    timeout: 60000
}, async t => {
    const { session, calls } = await fixture(t);
    session.connections.push({ id: 'reference', from: { nodeId: 'photo', port: 'image' },
        to: { nodeId: 'second', port: 'referenceImages' }, type: 'image', order: 0 });
    await withAppBrowser(session, async app => {
        const first = controls(app, 'photo');
        await first.open();
        await first.edit({ resolution: '1K', aspect: '16:9', quality: 'medium', 'param-output_format': 'webp' });
        const wide = ['1K', '16:9', 'medium', '1536 × 864 px'];
        assert.deepEqual(await first.read(), wide);
        await first.show('size');
        await app.waitFor("document.getElementById('photo-requested-resolution').checkVisibility()");
        assert.equal(await app.evaluate("document.getElementById('photo-requested-resolution').innerText"), wide[3]);
        await first.show('more');
        await app.waitFor("document.querySelector('#photo-quality + .node-select .node-select-trigger').checkVisibility()");
        assert.match(await app.evaluate("document.querySelector('#photo-quality + .node-select .node-select-trigger').textContent"), /中/);
        await first.choose('relay');
        assert.notEqual(await app.evaluate("document.getElementById('photo-param-output_format').value"), 'webp');
        await first.edit({ resolution: '1K', aspect: '2:3', quality: 'high', 'param-output_format': 'png' });
        const tall = ['1K', '2:3', 'high', '1024 × 1536 px'];
        assert.deepEqual(await first.read(), tall);
        await first.choose('prior');
        assert.deepEqual(await first.read(), wide);
        await first.choose('relay');
        assert.deepEqual(await first.read(), tall);
        await first.choose('prior', 'other');
        assert.equal((await first.read())[3], '自动（由模型决定）');
        await first.edit({ resolution: '2K', aspect: '4:3', quality: 'low' });
        await first.choose('prior');
        assert.deepEqual(await first.read(), wide);
        const second = controls(app, 'second');
        await second.open();
        await second.edit({ resolution: '2K', aspect: '1:1', quality: 'low' });
        await first.open();
        assert.deepEqual(await first.read(), wide);
        await first.show('model');
        await app.evaluate("document.querySelector('#photo-model-picker summary').click()");
        await app.evaluate("document.querySelector('#photo-model-picker summary').click()");
        assert.deepEqual(await first.read(), wide);
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').click()");
        await first.choose('relay');
        assert.deepEqual(await first.read(), tall);
        const agent = await app.evaluate(`(async () => {
            const { state } = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
            const { createPromptAgentNodeAdapter } = await import('/js/features/prompt-agent/prompt-agent-node-adapter.js');
            const adapter = createPromptAgentNodeAdapter({ state, documentRef: document });
            const active = adapter.getContext('photo');
            const restored = [];
            for (const providerId of ['prior', 'relay']) {
                adapter.ensureTarget({ targetNodeId: 'photo' }, { modelId: providerId + 'shared', providerId });
                const current = adapter.getContext('photo').parameters;
                restored.push([adapter.getTargetConfiguration('photo').providerId, current.aspectRatio, current.quality]);
            }
            return [restored, active.parameters.resolution, active.parameters.aspectRatio, active.parameters.quality,
                adapter.getContext('second').parameters.aspectRatio, active.parameterSchema.quality.enum.includes('high')];
        })()`);
        assert.deepEqual(agent, [[['prior', '16:9', 'medium'], ['relay', '2:3', 'high']], '1K', '2:3', 'high', '1:1', true]);
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').dataset.mode"), 'expanded');
        await waitForAutosave(app);
        await reloadAppBrowser(app);
        await first.open();
        assert.deepEqual(await first.read(), tall);
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').dataset.mode"), 'normal');
        await first.switchSite('prior');
        assert.equal(await app.evaluate("document.getElementById('photo-apiconfig').value"), 'priorshared',
            'returning to a saved provider restores the model last chosen on this node');
        assert.deepEqual(await first.read(), wide);
        await first.choose('prior');
        assert.deepEqual(await first.read(), wide);
        assert.deepEqual(await second.read(), ['2K', '1:1', 'low', '2048 × 2048 px']);
        assert.equal(await app.evaluate("document.getElementById('second-prompt').value"), '草稿 second');

        await app.evaluate("document.getElementById('photo').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:320,clientY:180}))");
        await app.evaluate("document.getElementById('context-menu-preview-request-body').click()");
        const code = "document.querySelector('.node-request-body-preview-code code')";
        await app.waitFor(code + '?.checkVisibility()');
        const plan = await app.evaluate('JSON.parse(' + code + '.textContent)');
        assert.equal(plan.requestBody.size, '1536x864');
        assert.equal(plan.requestBody.quality, 'medium');
        assert.equal(plan.requestBody.output_format, 'webp');
        assert.equal(calls.length, 0);
        await app.evaluate("document.querySelector('button[data-close-request-body-preview]').click()");
        await first.open();
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').click()");
        const saved = "fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value)";
        const photo = saved + ".then(s => s.nodes.find(n => n.id==='photo'))";
        await app.waitFor(photo + ".then(node => node.mediaAssetKeys?.length===1)");
        assert.equal(calls.length, 1);
        assert.equal(calls[0].site, 'prior');
        assert.equal(calls[0].body.model, 'shared');
        assert.equal(calls[0].path, new URL(plan.url).pathname);
        assert.equal(calls[0].body.size, plan.requestBody.size);
        assert.equal(calls[0].body.quality, plan.requestBody.quality);
        assert.equal(calls[0].body.output_format, plan.requestBody.output_format);

        const result = await app.evaluate(photo);
        await app.evaluate("document.querySelector('#photo .node-mode-freeze-btn').click()");
        await app.waitFor(photo + ".then(n => n.executionMode === 'freeze')");
        await first.choose('relay');
        await first.choose('prior');
        await waitForAutosave(app);
        const retained = await app.evaluate(photo);
        assert.equal(retained.executionMode, 'freeze');
        assert.deepEqual(retained.mediaAssetKeys, result.mediaAssetKeys);
        assert.deepEqual(retained.mediaTaskBinding, result.mediaTaskBinding);
        assert.deepEqual(await app.evaluate(saved + '.then(s => s.connections.map(({from, to}) => [from, to]))'),
            [[session.connections[0].from, session.connections[0].to]]);
        assert.deepEqual(await second.read(), ['2K', '1:1', 'low', '2048 × 2048 px']);
        assert.equal(calls.length, 1);
    });
});

test('reopened image nodes leave deleted and foreign choices unbound even when a matching name remains', async t => {
    const { session, calls } = await fixture(t);
    session.nodes.forEach((node, index) => {
        node.imageSizeDrafts = { lastModelByProvider: { relay: index ? 'priorshared' : 'deleted' } };
    });
    await withAppBrowser(session, async app => {
        for (const { id } of session.nodes) {
            const editor = controls(app, id);
            await editor.open();
            await editor.switchSite('relay');
            const field = suffix => 'document.getElementById(' + JSON.stringify(id + '-' + suffix) + ')';
            assert.equal(await app.evaluate(field('provider') + '.value'), 'relay');
            assert.equal(await app.evaluate(field('apiconfig') + '.value'), '', 'choosing a site requires a valid saved model');
            assert.equal(await app.evaluate(field('model-picker') + '.querySelector("[data-choice=relayshared]").getAttribute("aria-pressed")'), 'false');
        }
        assert.equal(calls.length, 0);
    });
});

test('an old workflow preserves the missing binding and unsupported explicit ratio until confirmed', {
    timeout: 30000
}, async t => {
    const { session, calls } = await fixture(t);
    session.nodes[0] = { ...session.nodes[0], apiConfigId: 'gone', providerId: 'removed', resolution: '512',
        aspect: '1:8', quality: 'legacy' };
    session.nodes[1] = { ...session.nodes[1], resolution: '1K', aspect: '1:8', quality: 'medium' };
    await withAppBrowser(session, async app => {
        const first = controls(app, 'photo');
        const second = controls(app, 'second');
        const owner = () => app.evaluate("document.querySelector('#photo-model-picker summary').textContent");
        for (let attempt = 0; attempt < 2; attempt++) {
            await first.open();
            assert.match(await owner(), /失效|不可用|缺失/);
            assert.equal(await app.evaluate("document.getElementById('photo-provider').value"), 'removed');
            assert.deepEqual((await first.read()).slice(0, 3), ['512', '1:8', 'legacy']);
            await second.open();
            assert.deepEqual((await second.read()).slice(0, 3), ['1K', '1:8', 'medium']);
            assert.match((await second.read())[3], /画幅比例.*1:8/);
            if (!attempt) {
                await second.edit({ quality: 'high' });
                await second.edit({ quality: 'medium' });
                await reloadAppBrowser(app);
            }
        }
        assert.equal(calls.length, 0);
    });
});

test('updating a deployment rechecks a legacy draft without replacing explicit incompatible values', {
    timeout: 45000
}, async t => {
    const { calls, session } = await fixture(t);
    session.models = [session.models[0]];
    session.providers = [session.providers[0]];
    session.nodes = [{ ...session.nodes[0], resolution: 'custom', customWidth: '1536', customHeight: '1024', quality: 'medium' }];
    await withAppBrowser(session, async app => {
        const first = controls(app, 'photo');
        const protocol = async value => {
            await app.evaluate("document.getElementById('btn-settings').click()");
            await app.evaluate("document.querySelector('.model-config-card button').click()");
            await app.evaluate(`(() => {
                const field = document.querySelector('select[data-task=image]');
                field.value = '${value}';
                field.dispatchEvent(new Event('change'));
            })()`);
            await app.waitFor("document.querySelector('#models-list').getAttribute('aria-busy')==='false'");
            await app.evaluate("document.getElementById('settings-close').click()");
        };
        await first.open();
        assert.equal((await first.read())[0], 'custom');
        await protocol('google');
        await first.open();
        const conflicts = () => app.evaluate("document.getElementById('photo-requested-resolution').textContent");
        assert.match(await conflicts(), /分辨率.*质量/);
        assert.equal((await first.read())[0], 'custom');
        assert.equal((await first.read())[2], 'medium');
        const validOptions = await app.evaluate(`(async () => {
            const { state } = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
            const { createPromptAgentNodeAdapter } = await import('/js/features/prompt-agent/prompt-agent-node-adapter.js');
            const { parameterSchema } = createPromptAgentNodeAdapter({ state, documentRef: document }).getContext('photo');
            return [parameterSchema.quality?.enum || [], parameterSchema.resolution.enum];
        })()`);
        assert.ok(!validOptions[0].includes('medium') && !validOptions[1].includes('custom'));
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.body.innerText.includes('原值') && document.getElementById('btn-stop').disabled");
        assert.equal(calls.length, 0);
        await first.edit({ resolution: '2K', aspect: '1:1', quality: '' });
        assert.doesNotMatch(await conflicts(), /质量|不可用/);
        await protocol('openai');
        assert.equal((await first.read())[0], 'custom');
        assert.equal((await first.read())[2], 'medium');
        assert.deepEqual(await app.evaluate("['width','height'].map(axis => document.getElementById('photo-custom-resolution-'+axis).value)"),
            ['1536', '1024']);
        assert.equal(calls.length, 0);
    });
});
