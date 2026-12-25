import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildProductRetouchPrompt } from '../js/features/product-retouch/product-retouch-settings.js';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';
import { withAppBrowser, waitForAutosave, reloadAppBrowser } from './helpers/app-browser.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';
import { openParameters } from './helpers/image-first-integrated-fixture.mjs';

const [red, blue] = await Promise.all(['red', 'blue'].map(async color =>
    (await readFile(new URL('./fixtures/reference-' + color + '.png', import.meta.url))).toString('base64')));
const saved = "fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value)";
const image = base64 => 'data:image/png;base64,' + base64;
const style = '暖棕色，柔和自然光，细腻质感。';
const analysis = { adjustments: [{ area: '杯身', edit: '减弱反光' }] };

async function site(t, id, calls) {
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const call = { id, path: req.url, authorized: req.headers.authorization === 'Bearer fixture-' + id };
        const reply = (value, status = 200) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(value));
        };
        if (req.url.endsWith('/edits')) {
            const form = await new Response(bytes, { headers: { 'content-type': req.headers['content-type'] } }).formData();
            const files = form.getAll(form.has('image') ? 'image' : 'image[]');
            const refs = await Promise.all(files.map(async file => Buffer.from(await file.arrayBuffer()).toString('base64')));
            const prompt = form.get('prompt').replaceAll('\r\n', '\n');
            calls.push({ ...call, model: form.get('model'), size: form.get('size'), prompt, refs });
            if (prompt.includes('方案-detail')) return reply({ error: { message: 'detail rejected' } }, 400);
            return reply({ data: [{ b64_json: blue }] });
        }
        const { model, messages } = JSON.parse(bytes);
        const content = messages.at(-1).content;
        const refs = content.filter(item => item.image_url).map(item => item.image_url.url.split(',')[1]);
        const instruction = messages[0].content;
        const text = content.find(item => item.type === 'text').text;
        calls.push({ ...call, model, instruction, text, refs });
        let value;
        if (instruction.includes('adjustments')) {
            if (calls.filter(c => c.instruction?.includes('adjustments')).length > 1) {
                return reply({ error: { message: 'analysis rejected' } }, 400);
            }
            value = analysis;
        } else if (instruction.startsWith('只分析参考图片')) {
            if (calls.filter(c => c.instruction?.startsWith('只分析参考图片')).length > 1) return; // held until local cancellation
            value = { description: style };
        } else {
            const { shots } = JSON.parse(text);
            value = { productInfo: { name: '随行杯', sellingPoints: ['带盖'] },
                shots: shots.map(({ id }) => ({ id, prompt: '方案-' + id + ' 杯盖位于右侧，采用近景构图和柔和侧光。',
                    headline: '握持方便', body: '杯盖可拆卸' })) };
        }
        reply({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { id, type: 'openai', name: 'Site ' + id, endpoint: 'http://127.0.0.1:' + server.address().port + '/' + id,
        apikey: 'fixture-' + id };
}

const button = selector => `document.querySelector('#image-parameter-panel ${selector}')`;
async function pick(app, id, site, task) {
    const selector = '#' + id + '-picker';
    await app.evaluate(`(() => {
        let picker = ${button(selector)};
        for (let p = picker; p; p = p.parentElement) if (p.tagName === 'DETAILS') p.open = true;
    })()`);
    await app.waitFor(`${button(selector + ' [data-site=' + site + ']')}?.checkVisibility()`);
    assert.equal(await app.evaluate(`[...${button(selector)}.parentElement.querySelectorAll('select')].some(s => s.checkVisibility())`), false);
    await app.evaluate(`${button(selector + ' [data-site=' + site + ']')}.click()`);
    assert.deepEqual(await app.evaluate(`[...${button(selector)}.querySelectorAll('[data-choice]')].map(b => b.dataset.choice)`), [site + task]);
    await app.evaluate(`${button(selector + ' [data-choice=' + site + task + ']')}.click()`);
    assert.equal(await app.evaluate(`${button(selector + ' summary')}.textContent.endsWith('Site ${site} · Shared')`), true);
}

test('creative tools keep same-name selections per stage through cancellation, partial delivery and reload', {
    skip: process.platform !== 'win32', timeout: 90000
}, async t => {
    const calls = [];
    const providers = await Promise.all(['a', 'b'].map(id => site(t, id, calls)));
    const models = providers.flatMap(({ id }) => ['image', 'chat'].map(taskType => ({
        id: id + taskType, taskType, name: 'Shared', protocol: 'openai', modelId: 'Shared', providerIds: [id]
    })));
    const nodes = [
        { id: 'red', type: 'ImageImport', x: 50, y: 80 },
        { id: 'blue', type: 'ImageImport', x: 50, y: 340 },
        { id: 'style', type: 'VisualStyle', x: 360, y: 70, styleDetailLevel: 'high', styleModelId: 'achat', styleProviderId: 'missing' },
        { id: 'retouch', type: 'ProductRetouch', x: 360, y: 270, productRetouch: { background: 'black' } },
        { id: 'set', type: 'ECommerceImageSet', x: 730, y: 70, commerceImageSet: {
            platformId: 'amazon', selectedShotIds: ['detail', 'feature'], productNotes: '随行杯', galleryAspect: '1:1' } }
    ];
    const connections = [['red', 'style'], ['red', 'retouch'], ['red', 'set', 1], ['blue', 'set', 0]]
        .map(([source, target, order = 0]) => ({ id: source + target, type: 'image', order,
            from: { nodeId: source, port: 'image' }, to: { nodeId: target, port: target === 'set' ? 'referenceImages' : 'image' } }));
    const workflowId = 'creative-018';
    await withAppBrowser({ providers, models, nodes, connections, autoCheckUpdatesOnLoad: false,
        activeWorkflowId: workflowId, activeWorkflowName: '创作测试',
        workflowTabs: [{ workflowId, name: '创作测试', data: { workflowId, nodes, connections } }],
        autoRetry: true, maxRetries: 2 }, async app => {
        await uploadImageOriginal(app, 'red', image(red));
        await uploadImageOriginal(app, 'blue', image(blue));
        await openParameters(app, 'style');
        const extract = button('[data-parameter-action=generate]');
        await app.evaluate(extract + '.click()');
        await app.waitFor(`${button('[data-style-status]')}.textContent.includes('请选择')`);
        assert.equal(calls.length, 0);
        await pick(app, 'style-style', 'b', 'chat');
        await app.evaluate(extract + '.click()');
        await app.waitFor(`document.querySelector('#style [data-style-preview]').textContent === '${style}'`);
        assert.match(calls[0].instruction, /详细档/);
        await app.waitFor("document.getElementById('btn-stop').disabled");
        await app.evaluate(extract + '.click()');
        await app.waitFor(() => calls.length === 2);
        await app.evaluate("document.getElementById('btn-stop').click()");
        await app.waitFor("document.getElementById('btn-stop').disabled");
        await openParameters(app, 'retouch');
        await pick(app, 'retouch-chat', 'a', 'chat');
        await pick(app, 'retouch-image', 'b', 'image');
        const switchAnalysis = site => app.evaluate(button('#retouch-chat-picker [data-site=' + site + ']') + '.click()');
        await switchAnalysis('b');
        assert.equal(await app.evaluate(button('#retouch-chat-picker [aria-pressed=true][data-choice]') + ' === null'), true);
        await switchAnalysis('a');
        assert.equal(await app.evaluate(button('#retouch-chat-picker [aria-pressed=true][data-choice]') + '.dataset.choice'), 'achat');
        await app.evaluate(button('[data-retouch-action=run]') + '.click()');
        await app.waitFor(saved + ".then(s => s.nodes.find(n => n.id === 'retouch').productRetouchComparison?.resultAssetKey)", 15000);
        await openParameters(app, 'set');
        await pick(app, 'set-planner', 'b', 'chat');
        await pick(app, 'set-image', 'a', 'image');
        const plan = button('[data-commerce-action=plan]');
        const generate = button('[data-commerce-action=generate]');
        await app.evaluate(plan + '.click()');
        await app.waitFor(`${generate}.checkVisibility() && !${generate}.disabled`);
        await app.evaluate(generate + '.click()');
        await app.waitFor(saved + ".then(s => s.nodes.find(n => n.id === 'set').commerceImageSet.results?.some(r => r.status === 'failed'))", 15000);
        await waitForAutosave(app);
        const session = await app.evaluate(saved);
        assert.doesNotMatch(JSON.stringify(session), /fixture-[ab]/);
        const retouch = session.nodes.find(n => n.id === 'retouch');
        const preview = (modelId, providerId, prompt, refs, settings = {}) => createImageRequestPlan({
            model: session.models.find(m => m.id === modelId), provider: session.providers.find(p => p.id === providerId),
            prompt, inputs: { referenceImages: refs.map(image) }, settings: { generationCount: 1, ...settings }
        }).preview();
        assert.equal(retouch.productRetouchAnalysis.prompt, '杯身：减弱反光');
        const editPreview = preview(retouch.productRetouch.modelId, retouch.productRetouch.providerId,
            buildProductRetouchPrompt(retouch.productRetouch, retouch.productRetouchAnalysis), [red]);
        assert.equal(calls[3].prompt, editPreview.requestBody.prompt);
        assert.equal(calls[3].path, new URL(editPreview.url).pathname);
        const set = session.nodes.find(n => n.id === 'set').commerceImageSet;
        assert.deepEqual(set.results.map(r => [r.shotId, r.status]), [['detail', 'failed'], ['feature', 'completed']]);
        assert.ok(set.results[1].assetKey);
        assert.deepEqual(JSON.parse(calls[4].text).shots.map(s => s.id), ['detail', 'feature']);
        for (const shot of set.plan.shots) {
            const edit = calls.slice(5).find(c => c.prompt.includes('方案-' + shot.id));
            assert.ok(edit.prompt.includes(shot.prompt));
            const planned = preview(set.imageModelId, set.imageProviderId, edit.prompt, [blue, red], { aspect: shot.aspect, resolution: '1K' });
            assert.equal(edit.path, new URL(planned.url).pathname);
            assert.equal(edit.size, planned.requestBody.size);
            assert.equal(edit.size, '1024x1024');
        }
        await reloadAppBrowser(app);
        const after = await app.evaluate(saved);
        for (const [id, fields] of [['retouch', ['productRetouch', 'productRetouchComparison']],
            ['style', ['visualStyle', 'styleProviderId', 'styleModelId', 'styleDetailLevel']], ['set', ['commerceImageSet']]]) {
            for (const key of fields) assert.deepEqual(after.nodes.find(n => n.id === id)[key], session.nodes.find(n => n.id === id)[key]);
        }
        assert.equal(after.nodes.find(n => n.id === 'style').visualStyle.description, style);
        assert.equal(calls.length, 7);
        await openParameters(app, 'retouch');
        await app.evaluate(button('[data-retouch-action=run]') + '.click()');
        await app.waitFor(button('.product-retouch-footer [role=status]') + ".textContent.includes('已保留上次结果')");
        await waitForAutosave(app);
        const failed = (await app.evaluate(saved)).nodes.find(n => n.id === 'retouch');
        assert.deepEqual(failed.productRetouchComparison, retouch.productRetouchComparison);
        assert.deepEqual(failed.productRetouchAnalysis, retouch.productRetouchAnalysis);
        assert.deepEqual(failed.productRetouch, retouch.productRetouch);
        assert.deepEqual(calls.map(c => c.path), ['/b/v1/chat/completions', '/b/v1/chat/completions', '/a/v1/chat/completions',
            '/b/v1/images/edits', '/b/v1/chat/completions', '/a/v1/images/edits', '/a/v1/images/edits', '/a/v1/chat/completions']);
        assert.ok(calls.every(c => c.authorized && c.model === 'Shared'));
        for (const [index, call] of calls.entries()) assert.deepEqual(call.refs, index >= 4 && index < 7 ? [blue, red] : [red]);
    });
});
