import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { key, nativeClick, openParameters, originals, graphEdge, persist } from './helpers/image-first-integrated-fixture.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const trigger = '#image-parameter-panel .image-parameter-model-entry';
const picker = '#photo-model-picker';
const generate = '#image-parameter-panel [data-parameter-action=generate]';
const group = id => picker + ' [data-site=' + id + ']';
const choice = id => picker + ' [data-choice=' + id + ']';
const button = selector => `document.querySelector('${selector}')`;
const frame = app => app.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
async function isolatePreview(app) {
    // The development preview captures native clicks on summary elements.
    if (await app.evaluate(`!!document.querySelector('script[src*="/live.js?"]')`)) {
        await app.send('Network.setBlockedURLs', { urls: ['http://localhost:*/live.js*'] });
        await reloadAppBrowser(app);
    }
}
const menuPosition = app => app.evaluate(`(() => {
    const trigger = ${button(trigger)}.getBoundingClientRect();
    const popup = ${button('#photo-parameter-settings')}.getBoundingClientRect();
    const site = ${button(group('b'))}.getBoundingClientRect();
    return { trigger: [trigger.x, trigger.y], side: popup.top >= trigger.bottom ? 'below' : 'above',
        anchor: [popup.left, popup.top, site.left, site.top] };
})()`);

async function fixture(t, calls) {
    const server = createServer(async (request, response) => {
        const data = [];
        for await (const chunk of request) data.push(chunk);
        const body = new Response(Buffer.concat(data), { headers: { 'content-type': request.headers['content-type'] } });
        const form = request.url.endsWith('/images/edits') && await body.formData();
        calls.push({ path: request.url, method: request.method, key: request.headers.authorization, model: form && form.get('model'),
            prompt: form && form.get('prompt'), references: form && form.getAll('image').length });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ b64_json: originals[1].split(',')[1] }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const providers = ['a', 'b', 'empty', 'other'].map(id => ({
        id, name: 'Site ' + id, type: 'openai', endpoint: 'http://127.0.0.1:' + server.address().port + '/' + id, apikey: 'fixture-' + id
    }));
    const image = (site, name = 'Shared') => ({ id: site + name, taskType: 'image', name, modelId: name,
        protocol: 'openai', providerIds: [site] });
    const models = [image('a'), ...Array.from({ length: 3 }, (_, n) => image('a', 'Alt' + n)),
        image('b'), ...Array.from({ length: 11 }, (_, n) => image('b', 'Extra' + n)),
        { ...image('other'), taskType: 'chat' }];
    const nodes = [
        { id: 'source', type: 'ImageImport', x: 1440, y: 680 },
        { id: 'photo', type: 'ImageGenerate', x: 2070, y: 680, apiConfigId: 'aShared', providerId: 'a',
            generationCount: 2, prompt: '茶杯' }
    ];
    return { providers, models, nodes, canvas: { x: 0, y: 0, zoom: 0.75 },
        connections: [graphEdge('ref', 'source', 'image', 'photo', 'referenceImages')],
        globalAnimationEnabled: false, autoCheckUpdatesOnLoad: false, autoRetry: false };
}

test('switching image providers only submits the explicitly selected site, even with identical model names', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const calls = [];
    await withAppBrowser(await fixture(t, calls), async app => {
        await isolatePreview(app);
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 855, deviceScaleFactor: 1, mobile: false });
        await uploadImageOriginal(app, 'source', originals[0]);
        await nativeClick(app, '#photo');
        await app.waitFor(button(trigger) + '?.checkVisibility()');
        await frame(app);
        if (!await app.evaluate(button(picker + ' summary') + '.checkVisibility()')) await nativeClick(app, trigger);
        await frame(app);
        assert.ok(await app.evaluate(button(picker + ' summary') + '.checkVisibility()'));
        const side = (await menuPosition(app)).side;
        await nativeClick(app, picker + ' summary');
        await frame(app);
        assert.ok(await app.evaluate(button(group('b')) + '.checkVisibility()'));
        const origin = await menuPosition(app);
        assert.equal(origin.side, side, 'opening the model list leaves the summary on the same side');
        assert.equal(await app.evaluate(`document.querySelectorAll('${picker} [data-choice]').length`), 4);
        for (const selected of [group('a'), choice('aShared')]) {
            assert.match(await app.evaluate(`getComputedStyle(${button(selected)}, '::after').content`), /✓/);
        }
        const selectGroup = async id => {
            await nativeClick(app, group(id));
            await frame(app);
            assert.deepEqual(await menuPosition(app), origin, 'provider and trigger keep their hit coordinates');
            assert.equal(await app.evaluate('document.activeElement.dataset.site'), id);
        };
        await selectGroup('b');
        assert.equal(await app.evaluate(`document.querySelectorAll('${picker} [data-choice]').length`), 12);
        assert.equal(await app.evaluate(button('.image-parameter-configuration span') + '.textContent'), '请选择这家供应商的模型');
        assert.match(await app.evaluate(button(picker) + '.innerText'), /请选择这家供应商的模型/);
        assert.equal(await app.evaluate(button('.image-parameter-configuration button') + '.textContent'), '选择模型');
        assert.ok(await app.evaluate(button('#photo') + '.innerText.includes("请选择这家供应商的模型")'));
        assert.equal(await app.evaluate(button(choice('bShared')) + '.getAttribute("aria-pressed")'), 'false');
        assert.equal(await app.evaluate(button(choice('bShared')) + '.getAttribute("aria-label")'), 'Site b · Shared');
        assert.equal(await app.evaluate(button('#photo-apiconfig') + '.value'), '');
        assert.ok(await app.evaluate(button(generate) + '.disabled'));
        await key(app, 'Escape');
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor('document.body.innerText.includes("请选择这家供应商的模型") && document.getElementById("btn-stop").disabled');
        assert.doesNotMatch(await app.evaluate('document.body.innerText'), /请在设置中完成配置后重试/);
        await nativeClick(app, '.image-parameter-configuration button');
        await frame(app);
        assert.equal(await app.evaluate('document.activeElement.dataset.choice'), 'bShared');
        assert.deepEqual(await menuPosition(app), origin, 'the repair menu keeps its anchor during the warning');
        assert.ok(await app.evaluate(`${button('#photo-parameter-settings')}.getBoundingClientRect().bottom
            <= document.getElementById('toast-container').getBoundingClientRect().top`));
        assert.equal(await app.evaluate(button('#photo-apiconfig') + '.value'), '');
        assert.deepEqual(calls, []);
        await selectGroup('empty');
        assert.match(await app.evaluate(button(picker + ' .picker-status') + '.textContent'), /添加生图模型/);
        assert.ok(await app.evaluate(button(generate) + '.disabled'));
        await selectGroup('other');
        assert.match(await app.evaluate(button(picker + ' .picker-status') + '.textContent'), /生图协议/);
        assert.equal(await app.evaluate(button(picker + ' [data-choice]')), null);
        await selectGroup('a');
        assert.equal(await app.evaluate(button('#photo-apiconfig') + '.value'), 'aShared');
        await selectGroup('b');
        await key(app, 'ArrowRight');
        assert.equal(await app.evaluate('document.activeElement.dataset.choice'), 'bShared');
        await key(app, 'End');
        assert.equal(await app.evaluate('document.activeElement.dataset.choice'), 'bExtra10');
        assert.ok(await app.evaluate(button(picker + ' .picker-models') + '.scrollTop > 0'));
        await key(app, 'Home');
        assert.equal(await app.evaluate('document.activeElement.dataset.choice'), 'bShared');
        await key(app, 'Enter');
        await frame(app);
        assert.equal(await app.evaluate(button('#photo-apiconfig') + '.value'), 'bShared');
        assert.equal(await app.evaluate(button('#photo-provider') + '.value'), 'b');
        assert.equal(await app.evaluate(button(picker + ' summary') + ' === document.activeElement'), true);
        assert.equal(await app.evaluate(button(picker + ' summary') + '.textContent'), 'Site b · Shared');
        assert.equal(await app.evaluate(button(generate) + '.disabled'), false);
        assert.match(await app.evaluate(button(trigger) + '.textContent'), /Shared · Site b/);
        await nativeClick(app, picker + ' summary');
        await selectGroup('a');
        assert.equal(await app.evaluate(button('#photo-apiconfig') + '.value'), 'aShared');
        await selectGroup('b');
        assert.equal(await app.evaluate(button('#photo-apiconfig') + '.value'), 'bShared');
        await nativeClick(app, choice('bShared'));
        await nativeClick(app, trigger);
        const draft = await persist(app);
        const photo = draft.nodes.find(node => node.id === 'photo');
        assert.deepEqual([photo.apiConfigId, photo.providerId, photo.generationCount, photo.prompt], ['bShared', 'b', 2, '茶杯']);
        assert.equal(draft.connections[0].from.nodeId, 'source');
        const legacy = { nodes: [{ ...photo, id: 'historical', providerId: 'retired' }], connections: [] };
        await app.evaluate(`(() => {
            const input = document.getElementById('import-file');
            const files = new DataTransfer();
            files.items.add(new File([${JSON.stringify(JSON.stringify(legacy))}], 'legacy.json', { type: 'application/json' }));
            input.files = files.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const dialog = '#app-action-dialog:not(.hidden)';
        await app.waitFor(button(dialog) + '?.innerText.includes("覆盖画布")');
        await nativeClick(app, dialog + ' [data-dialog-style-1-action=confirm]');
        await app.waitFor(button(dialog) + '?.innerText.includes("继续导入")');
        assert.match(await app.evaluate(button(dialog) + '.innerText'), /historical/);
        await key(app, 'Escape');
        await app.waitFor('!' + button(dialog));
        await frame(app);
        assert.equal(await app.evaluate(button('#historical')), null);
        assert.equal(await app.evaluate(button('#photo-apiconfig') + '.value'), 'bShared');
        assert.equal(await app.evaluate(button('#photo-provider') + '.value'), 'b');
        assert.equal(await app.evaluate(button(picker + ' summary') + '.textContent'), 'Site b · Shared');
        await openParameters(app, 'photo');
        assert.deepEqual(calls, []);
        await nativeClick(app, generate);
        await app.waitFor(() => calls.length >= 2, 15000);
        assert.deepEqual(calls, Array(2).fill({ path: '/b/v1/images/edits', method: 'POST', key: 'Bearer fixture-b',
            model: 'Shared', prompt: '茶杯', references: 1 }));
    });
});

test('a provider with no models, a missing image protocol and a revoked connection offer distinct local repairs', {
    skip: process.platform !== 'win32', timeout: 60000
}, async () => {
    const providers = ['empty', 'pending', 'expired'].map(id => ({
        id, name: id, type: 'openai', endpoint: 'http://127.0.0.1:9/' + id
    }));
    const models = providers.slice(1).map(({ id }) => ({
        id, name: 'Shared', modelId: 'Shared', taskType: 'image', protocolId: id === 'pending' ? '' : 'openai',
        providerId: id, providerIds: [id], providerModelId: id
    }));
    const nodes = [{ id: 'photo', type: 'ImageGenerate', x: 250, y: 180, prompt: '茶杯' }];
    await withAppBrowser({ providers, models, nodes, autoCheckUpdatesOnLoad: false }, async app => {
        await isolatePreview(app);
        for (const [site, message, destination] of [
            ['empty', /添加生图模型/, '#btn-add-model'],
            ['pending', /生图协议/, '.provider-model-editor [data-task=image]'],
            ['expired', /授权/, '#provider-connection [data-field=apikey]']
        ]) {
            await openParameters(app, 'photo', 'model');
            if (!await app.evaluate(button(picker) + '.open')) await nativeClick(app, picker + ' summary');
            for (let attempt = 0; attempt < 3; attempt++) {
                await nativeClick(app, group(site));
                await frame(app);
                if (await app.evaluate(button(group(site)) + '?.getAttribute("aria-pressed") === "true"')) break;
            }
            assert.match(await app.evaluate(button(picker + ' .picker-status') + '.textContent'), message);
            assert.ok(await app.evaluate(button(generate) + '.disabled'));
            assert.equal(await app.evaluate(button(picker + ' [data-choice]')), null);
            await nativeClick(app, picker + ' .picker-status button');
            await app.waitFor(button('#settings-modal') + '?.checkVisibility()');
            assert.equal(await app.evaluate('document.querySelector(".provider-config-card[aria-current=true]")?.dataset.providerId'), site);
            assert.ok(await app.evaluate(`document.activeElement.matches('${destination}')`), site);
            await nativeClick(app, '#settings-close');
            await app.waitFor('!' + button('#settings-modal') + '.checkVisibility()');
        }
    });
});

test('the shared picker keeps its target in expanded, docked and inline layouts across themes', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const calls = [];
    const session = await fixture(t, calls);
    session.canvas = { x: 0, y: 0, zoom: 1 };
    session.nodes = [
        { ...session.nodes[1], x: 210, y: 185 },
        { id: 'movie', type: 'VideoGenerate', x: 55, y: 110 },
        { id: 'retouch', type: 'ProductRetouch', x: 360, y: 110 }
    ];
    session.connections = [];
    await withAppBrowser(session, async app => {
        await isolatePreview(app);
        await openParameters(app, 'photo');
        await app.evaluate(button('#image-parameter-panel [data-parameter-action=expand]') + '.click()');
        await app.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 540, deviceScaleFactor: 1, mobile: false });
        await frame(app);
        assert.equal(await app.evaluate(button('#image-parameter-panel') + '.dataset.mode'), 'expanded');
        const themes = await app.evaluate("[...document.querySelectorAll('.theme-menu-item[data-theme-id]')].map(b => b.dataset.themeId)");
        assert.ok(themes.length >= 7);
        for (const theme of themes) {
            await app.evaluate(button('.theme-menu-item[data-theme-id="' + theme + '"]') + '.click()');
            await openParameters(app, 'photo', 'model');
            if (!await app.evaluate(button(picker) + '.open')) await nativeClick(app, picker + ' summary');
            await frame(app);
            const origin = await menuPosition(app);
            for (const id of ['b', 'a']) {
                await nativeClick(app, group(id));
                await frame(app);
                assert.deepEqual(await menuPosition(app), origin, theme);
                assert.ok(await app.evaluate(`(() => {
                    const popup = ${button('#photo-parameter-settings')};
                    const box = popup.getBoundingClientRect();
                    return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
                        && popup.scrollWidth <= popup.clientWidth && document.activeElement.dataset.site === '${id}';
                })()`), theme);
            }
            await key(app, 'Escape');
        }
        const closePanel = () => app.evaluate(button('#image-parameter-panel [data-parameter-action=close]') + '.click()');
        await closePanel();
        await app.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 380, deviceScaleFactor: 1, mobile: false });
        await openParameters(app, 'photo', 'model');
        if (!await app.evaluate(button(picker) + '.open')) await nativeClick(app, picker + ' summary');
        await frame(app);
        const shortPosition = await menuPosition(app);
        await nativeClick(app, group('b'));
        await frame(app);
        assert.deepEqual(await menuPosition(app), shortPosition);
        assert.equal(await app.evaluate('document.activeElement.dataset.site'), 'b');
        await key(app, 'Escape');
        await closePanel();
        await app.send('Emulation.setDeviceMetricsOverride', { width: 960, height: 760, deviceScaleFactor: 1, mobile: false });
        await openParameters(app, 'retouch');
        for (const stage of ['chat', 'image']) {
            const section = '#retouch-' + stage + '-picker';
            await app.evaluate(`(() => {
                for (let el = ${button(section)}; el; el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true;
                ${button(section)}.scrollIntoView({block:'center'});
            })()`);
            await frame(app);
            await nativeClick(app, section + ' [data-site=empty]');
            assert.equal(await app.evaluate('document.activeElement.dataset.site'), 'empty');
            assert.match(await app.evaluate(button(section + ' .picker-status') + '.textContent'), /添加.*模型/);
        }
        await closePanel();
        for (const [mode, selector] of [['inline', '#movie #movie-model-picker'],
            ['docked', '#image-parameter-panel[data-mode=docked] #movie-model-picker'],
            ['normal', '#image-parameter-panel[data-mode=normal] #movie-model-picker']]) {
            await app.evaluate(button('#movie') + '.click()');
            if (mode !== 'inline') await app.evaluate(button('[data-video-editor=' + mode + ']') + '.click()');
            await app.waitFor(button(selector) + '?.isConnected');
            await app.evaluate(`(() => {
                for (let el = ${button(selector)}; el; el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true;
                ${button(selector)}.scrollIntoView({block:'center'});
            })()`);
            await frame(app);
            await nativeClick(app, selector + ' [data-site=b]');
            assert.equal(await app.evaluate('document.activeElement.dataset.site'), 'b');
            assert.match(await app.evaluate(button(selector + ' .picker-status') + '.textContent'), /视频.*协议/);
            if (mode !== 'inline') await closePanel();
        }
        assert.deepEqual(calls, []);
    });
});

test('a provider without any imported models still offers model setup', {
    timeout: 30000, skip: process.platform !== 'win32'
}, async () => {
    const nodes = [{ id: 'photo', type: 'ImageGenerate', x: 130, y: 90 }];
    const providers = [{ id: 'empty', name: '空站点', endpoint: 'http://127.0.0.1:9' }];
    await withAppBrowser({ nodes, providers, models: [], autoCheckUpdatesOnLoad: false }, async app => {
        await isolatePreview(app);
        await openParameters(app, 'photo', 'model');
        assert.ok(await app.evaluate(button(picker) + '?.checkVisibility()'));
        await nativeClick(app, picker + ' summary');
        await nativeClick(app, group('empty'));
        assert.match(await app.evaluate(button(picker + ' .picker-status') + '.textContent'), /添加生图模型/);
        assert.ok(await app.evaluate(button(generate) + '.disabled'));
    });
});
