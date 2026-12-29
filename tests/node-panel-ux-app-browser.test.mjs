import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/model-browser.mjs';
import { parseColor, composite, contrastRatio } from './helpers/browser-theme-fixture.mjs';
import { configuration, openParameters, nativeClick, upload, key } from './helpers/image-first-integrated-fixture.mjs';

test('removing a parameter leaves other rows and their sources intact', async () => {
    const nodes = [
        { id: 'params', type: 'CustomParams', x: 320, y: 80, params: [{ key: 'seed', value: '42' }, { key: 'quality', value: 'high' }] },
        { id: 'source', type: 'Text', x: 60, y: 100, text: '314' }
    ];
    const connections = [{ id: 'seed-wire', type: 'text', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'params', port: 'param_seed' } }];
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes, connections }, async app => {
        const ports = () => app.evaluate("import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp()).then(a => a.state.connections.map(c => c.to.port))");
        assert.deepEqual(await ports(), ['param_seed']);
        await nativeClick(app, '#params .custom-param-remove');
        assert.deepEqual(await ports(), []);
        assert.equal(await app.evaluate("document.querySelector('#params .custom-param-value').value"), 'high');
        assert.match(await app.evaluate("document.querySelector('#params .custom-param-remove').getAttribute('aria-label')"), /quality/);
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor(() => ports().then(values => values[0] === 'param_seed'));
    });
});

test('split presets, custom editing and restored fragments agree with the visible and accessible selection', async () => {
    const nodes = [{ id: 'split', type: 'TextSplit', x: 80, y: 80, text: '甲\n乙\n\n丙', delimiter: '/', outputCount: 0, previewEnabled: true }];
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes, connections: [] }, async app => {
        const menu = '#split-delimiter-preset + .node-select';
        const choose = async value => {
            await nativeClick(app, menu + ' .node-select-trigger');
            await nativeClick(app, menu + ' [data-value="' + value + '"]');
        };
        const read = () => app.evaluate(`(() => {
            const node = document.getElementById('split');
            const trigger = node.querySelector('.node-select-trigger');
            const delimiter = document.getElementById('split-delimiter');
            return {
                label: trigger.querySelector('.node-select-trigger-label').textContent,
                accessible: trigger.getAttribute('aria-label'),
                selected: node.querySelector('[role=menuitemradio][aria-checked=true]').dataset.value,
                customVisible: delimiter.checkVisibility(), delimiter: delimiter.value,
                ports: [...node.querySelectorAll('.node-port.output')].map(port => port.dataset.port),
                parts: [...node.querySelectorAll('.text-split-preview-text')].map(part => part.textContent),
                summary: document.getElementById('split-split-summary').textContent
            };
        })()`);
        assert.equal((await read()).label, '自定义');
        await app.evaluate("const field = document.querySelector('#split-delimiter');field.focus();field.select()");
        await app.send('Input.insertText', { text: '\n' });
        assert.equal(await app.evaluate("document.activeElement.id"), 'split-delimiter');
        await app.send('Input.insertText', { text: '\n' });
        await app.evaluate("document.querySelector('#split-delimiter').blur()");
        const before = await read();
        assert.deepEqual(before, { label: '按空行', accessible: '分隔方式：按空行', selected: 'paragraph',
            customVisible: false, delimiter: '\n\n', ports: ['part_1', 'part_2'], parts: ['甲\n乙', '丙'],
            summary: '按空行拆分，自动生成 2 个输出端口' });
        await reloadAppBrowser(app);
        assert.deepEqual(await read(), before);
        await choose('line');
        const lines = await read();
        assert.deepEqual([lines.label, lines.selected, lines.customVisible, lines.parts, lines.ports.length],
            ['按行', 'line', false, ['甲', '乙', '', '丙'], 4]);
        await choose('custom');
        assert.equal(await app.evaluate("document.activeElement.id"), 'split-delimiter');
        await app.send('Input.insertText', { text: '乙' });
        assert.deepEqual((await read()).parts, ['甲\n', '\n\n丙']);
        await reloadAppBrowser(app);
        assert.deepEqual([(await read()).customVisible, (await read()).selected], [true, 'custom']);
        await choose('paragraph');
        assert.deepEqual(await read(), before);
        await app.evaluate(`(() => {
            document.getElementById('canvas-container').dispatchEvent(new MouseEvent('contextmenu', {
                bubbles: true, cancelable: true, clientX: 600, clientY: 160
            }));
            document.querySelector('#context-menu-text-nodes [data-type=TextSplit]').click();
        })()`);
        await app.waitFor("document.querySelector('.node-text-split:not(#split) .node-select-trigger')?.getAttribute('aria-label') === '分隔方式：按空行'");
    });
});

const graph = "import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp())";
const readViewport = app => app.evaluate(graph + ".then(({state:{canvas:{x,y,zoom}}})=>({x,y,zoom}))");
const node = (id, type, data = {}) => ({ id, type, x: 120, y: 80, ...data });
const edge = (id, from, to, port) => ({ id, type: 'image', from: { nodeId: from, port: 'image' }, to: { nodeId: to, port } });

test('short windows keep a live color result beside the usable adjustments', async () => {
    const nodes = [node('color', 'ColorReset', { x: 40, y: 40 }), node('source', 'ImageImport', { x: 920 })];
    await withAppBrowser({ ...configuration, nodes, connections: [edge('input', 'source', 'color', 'image')] }, async app => {
        await upload(app);
        await openParameters(app, 'color');
        await app.waitFor("document.querySelector('#color-color-preview img')?.naturalWidth > 0");
        for (const [width, height, mirrored, saturation] of [[1024, 600, false, -80], [740, 520, false, -30], [390, 400, true, 25]]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
            const mirror = "document.querySelector('.parameter-color-preview')";
            const preview = mirrored ? mirror : "document.querySelector('#color-color-preview img')";
            await app.waitFor(`${mirror}.checkVisibility() === ${mirrored} && ${preview}.naturalWidth > 0`);
            const oldSrc = await app.evaluate(preview + ".src");
            await app.evaluate("(()=>{const r=document.getElementById('color-saturation');r.value=" + saturation + ";r.dispatchEvent(new Event('input',{bubbles:true}));r.dispatchEvent(new Event('change',{bubbles:true}))})()");
            await app.waitFor(`${preview}.src !== ${JSON.stringify(oldSrc)} && ${preview}.src === document.querySelector('#color-color-preview img').src`);
            assert.ok(await app.evaluate(`(() => {
                const image = ${preview}, r = image.getBoundingClientRect();
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return r.height >= 60 && (image.parentElement === hit || image === hit);
            })()`), 'the live result can be seen and reached');
        }
        await app.evaluate("document.getElementById('color-white-balance-picker').scrollIntoView({block: 'nearest'})");
        await nativeClick(app, '#color-white-balance-picker');
        await nativeClick(app, '.parameter-color-preview');
        await app.waitFor("['applied', 'invalid-sample'].includes(document.getElementById('color-white-balance-status').dataset.status) || document.getElementById('color-white-balance').value === 'custom'");
    });
});

test('empty processing nodes offer an input and comparison can promote a single A or connect B directly', async () => {
    const nodes = [node('source', 'ImageImport'), node('resize', 'ImageResize'), node('color', 'ColorReset'),
        node('preview', 'ImagePreview'), node('compare', 'ImageCompare'), node('single', 'ImageCompare')];
    await withAppBrowser({ ...configuration, nodes, connections: [edge('a-wire', 'source', 'single', 'imageA')] }, async app => {
        for (const id of ['resize', 'color', 'preview', 'compare']) {
            await openParameters(app, id);
            assert.equal(await app.evaluate("document.querySelector('[data-parameter-action=generate]').hidden"), true);
            assert.equal(await app.evaluate("document.querySelector('[data-parameter-action=connect-input]').checkVisibility()"), true);
        }
        await nativeClick(app, '[data-parameter-action=connect-input]');
        await app.waitFor("document.querySelector('.canvas-connection-choice [role=menuitem]')");
        const menu = '.canvas-connection-choice [role=menuitem]';
        const sourceIndex = await app.evaluate(`[...document.querySelectorAll('${menu}')].findIndex(button => button.textContent.includes('导入'))`);
        assert.ok(sourceIndex >= 0);
        await nativeClick(app, `.canvas-connection-choice [role=menuitem]:nth-of-type(${sourceIndex + 1})`);
        const target = id => graph + ".then(({state})=>state.connections.find(c=>c.to.nodeId==='" + id + "')?.to.port)";
        await app.waitFor(() => app.evaluate(target('compare')).then(port => port === 'imageB'));
        await app.waitFor("!document.querySelector('[data-parameter-action=generate]').disabled");
        await openParameters(app, 'single');
        const swap = "document.querySelector('#image-parameter-panel [data-input-action=swap]')";
        assert.equal(await app.evaluate(swap + ".textContent"), '将此图用作 B');
        await app.evaluate(swap + ".click()");
        await app.waitFor(() => app.evaluate(target('single')).then(port => port === 'imageB'));
        assert.equal(await app.evaluate(graph + ".then(({state})=>state.connections.find(c=>c.to.nodeId==='single').id)"), 'a-wire');
    });
});

test('video opens its run preview and compact inline forms can edit at 100% and return', async () => {
    const nodes = [node('video', 'VideoGenerate', { apiConfigId:'video', providerId:'p' }),
        node('split','TextSplit'), node('split-custom','TextSplit', { delimiter: '|' }), node('params','CustomParams')];
    await withAppBrowser({ ...configuration, nodes, connections: [] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width:740, height:520, deviceScaleFactor:1, mobile:false });
        await openParameters(app, 'video', 'more');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-video-run-scope]').click()");
        await app.waitFor("document.querySelector('#canvas-run-scope').matches(':popover-open')");
        assert.deepEqual(await app.evaluate(graph + ".then(({state})=>[[...state.selectedNodes],state.runningNodeIds.size])"), [['video'],0]);
        assert.match(await app.evaluate("document.querySelector('.canvas-run-scope-summary').textContent"), /视频生成/);
        await app.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await app.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
        await app.waitFor("!document.querySelector('#canvas-run-scope').matches(':popover-open')");
        await app.evaluate("document.querySelector('[data-zoom=\"0.5\"]').click()");
        const edit = "document.querySelector('.canvas-inline-edit-size')";
        for(const id of ['split','split-custom','params']){
            await app.evaluate("(()=>{const h=document.querySelector('#"+id+" .node-header');h.dispatchEvent(new MouseEvent('mousedown',{button:0,bubbles:true}));document.dispatchEvent(new MouseEvent('mouseup',{button:0,bubbles:true}))})()");
            await app.waitFor(edit + ".checkVisibility()");
            const initial = await readViewport(app);
            assert.equal(initial.zoom,0.5);
            await app.evaluate(edit + ".click()");
            assert.equal((await readViewport(app)).zoom,1);
            assert.equal(await app.evaluate(edit + ".textContent"),'返回原视野');
            assert.equal(await app.evaluate("document.activeElement.closest('.node')?.id"), id);
            if (id === 'split') assert.equal(await app.evaluate("document.activeElement.getAttribute('aria-label')"), '分隔方式：按空行');
            if (id === 'split-custom') assert.equal(await app.evaluate("document.activeElement.id"), 'split-custom-delimiter');
            await app.evaluate(edit + ".click()");
            assert.deepEqual(await readViewport(app),initial);
        }
    });
});

test('model summaries, accessible video controls and dock recovery name their actions', async () => {
    const nodes = [node('video','VideoGenerate',{apiConfigId:'video',providerId:'p'}),node('image','ImageGenerate',{apiConfigId:'image',providerId:'p'}),
        node('chat','TextChat',{apiConfigId:'chat',providerId:'p'}),node('commerce','ECommerceImageSet'),node('retouch','ProductRetouch'),node('merge','TextMerge')];
    await withAppBrowser({...configuration,nodes,connections:[]}, async app => {
        await openParameters(app, 'video');
        assert.equal(await app.evaluate("document.querySelector('#video-generation-count').labels[0].textContent"),'次数');
        assert.ok(await app.evaluate("document.querySelector('#video.image-first-card .image-first-placeholder').checkVisibility()"));
        await app.evaluate(graph + ".then(({registry}) => registry.themeControllerApi.applyTheme('light'))");
        const colors = await app.evaluate(`(() => {
            const field = [...document.querySelectorAll('#image-parameter-panel .node-video-content-section textarea')].find(el => el.checkVisibility());
            const backgrounds = [];
            for (let el = field; el; el = el.parentElement) backgrounds.push(getComputedStyle(el).backgroundColor);
            return { placeholder: getComputedStyle(field, '::placeholder').color, backgrounds };
        })()`);
        const background = colors.backgrounds.reverse().reduce((base, color) => composite(parseColor(color), base), [255, 255, 255, 1]);
        const contrast = contrastRatio(composite(parseColor(colors.placeholder), background), background);
        assert.ok(contrast >= 4.5, String(contrast));
        assert.match(await app.evaluate("document.querySelector('#merge-merge-summary').textContent"), /输入端口顺序.*多条文本/);
        assert.ok(await app.evaluate("parseFloat(getComputedStyle(document.querySelector('.text-merge-panel')).paddingLeft) >= 8"));
        await openParameters(app,'image');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-settings-entry').textContent"),'尺寸 · 自动');
        await openParameters(app,'chat');
        const model = "document.querySelector('#image-parameter-panel [data-parameter-group-toggle=model]')";
        assert.match(await app.evaluate(model + ".textContent"),/受控对话/);
        assert.match(await app.evaluate(model + ".title"),/受控供应商/);
        await openParameters(app,'retouch');
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#image-parameter-panel [data-retouch-configure-task]')].map(b=>[b.dataset.retouchConfigureTask,b.getBoundingClientRect().height>=32])"),[['chat',true],['image',true]]);
        const rowIds = await app.evaluate(`import('/js/app/bootstrap.js').then(m=>m.bootstrapCainFlowApp()).then(({state}) => Object.fromEntries(state.models.map(model=>[model.id, model.providerModelId || model.id])))`);
        for (const [task, modelId] of [['chat','chat'], ['image','image']]) {
            await app.evaluate(`document.querySelector('[data-retouch-configure-task="${task}"]').focus()`);
            await key(app, 'Enter');
            await app.waitFor(`document.activeElement.closest('[data-model-id]')?.dataset.modelId === ${JSON.stringify(rowIds[modelId])}`);
            await key(app, 'Escape');
            await app.waitFor("document.querySelector('#settings-modal').classList.contains('hidden')");
        }
        await openParameters(app,'commerce');
        const connect = "document.querySelector('[data-commerce-action=connect-product]')";
        assert.equal(await app.evaluate(connect + ".checkVisibility()"),true);
        await app.evaluate(connect + ".click()");
        await app.waitFor("document.querySelector('.canvas-connection-choice')");
    });
});

test('adding a missing retouch model starts with the task chosen in the dock', async () => {
    await withAppBrowser({ ...configuration, models: [], nodes: [node('retouch', 'ProductRetouch')], connections: [] }, async app => {
        await openParameters(app, 'retouch');
        await app.evaluate("document.querySelector('[data-retouch-configure-task=image]').focus()");
        await key(app, 'Enter');
        await app.waitFor("document.activeElement.id === 'btn-add-model'");
        assert.equal(await app.evaluate(graph + ".then(({state}) => state.models.length)"), 0);
        await key(app, 'Enter');
        await app.waitFor("document.activeElement.id === 'manual-model-id'");
        await app.send('Input.insertText', { text: 'gpt-image-2' });
        await key(app, 'Enter');
        await app.waitFor(() => app.evaluate(graph + ".then(({state}) => state.models[0]?.taskType === 'image')"));
    });
});

test('legacy workflow offers explicit keep and remove actions', async () => {
    for (const keep of [true,false]) {
        await withAppBrowser({autoCheckUpdatesOnLoad:false,nodes:[node('legacy','ImageSave')],connections:[]},async app=>{
            const dialog = "document.querySelector('#app-action-dialog:not(.hidden)')";
            await app.waitFor(dialog + "?.querySelector('h3')?.textContent==='保存节点已弃用'");
            const action = role => dialog + ".querySelector('button.btn[data-dialog-style-1-action=" + role + "]')";
            assert.equal(await app.evaluate(action('cancel')+".textContent"),'保留节点');
            assert.equal(await app.evaluate(action('confirm')+".textContent"),'移除旧保存节点');
            await app.evaluate(action(keep?'cancel':'confirm')+".click()");
            await app.waitFor("!"+dialog);
            await app.waitFor("Boolean(document.getElementById('legacy'))==="+keep);
        },{preserveRetiredSaveNodes:false});
    }
});

test('compact panels retain their actions across input, settings and output modes', async () => {
    const nodes = [node('source', 'ImageImport'), node('resize', 'ImageResize'), node('color', 'ColorReset'),
        node('split', 'TextSplit', {x:680,y:60}), node('compare', 'ImageCompare'), node('preview', 'ImagePreview')];
    const panel = '#image-parameter-panel';
    await withAppBrowser({ ...configuration, nodes, connections: [edge('r', 'source', 'resize', 'image'), edge('c', 'source', 'color', 'image')] }, async app => {
        await upload(app);
        for (const id of ['preview', 'compare']) {
            await openParameters(app, id);
            await app.waitFor("document.querySelector('#image-parameter-panel').offsetWidth === 320");
            assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel').offsetHeight < 65"));
            assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel footer [data-parameter-action=connect-input]').checkVisibility()"));
        }
        await openParameters(app, 'resize');
        const input = panel + ' footer [data-parameter-group-toggle=input]';
        await nativeClick(app, input);
        await app.waitFor("document.querySelector('#image-parameter-panel .image-input-row').checkVisibility()");
        await nativeClick(app, input);
        assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel .image-resize-scale-section').checkVisibility()"));
        await openParameters(app, 'color');
        const saturation = "document.getElementById('color-saturation')";
        await app.evaluate(saturation + ".value=20;" + saturation + ".dispatchEvent(new Event('input',{bubbles:true}))");
        await nativeClick(app, panel + ' footer .color-reset-reset-all');
        await app.waitFor(saturation + ".value==='0'");
        await app.waitFor("!document.getElementById('color-white-balance-status').checkVisibility()");
        await app.evaluate("document.getElementById('split').click()");
        const toggle = "#split label:has(> #split-merge-output-enabled)";
        await app.evaluate("document.getElementById('split-merge-output-enabled').closest('label').scrollIntoView({block:'center'})");
        await nativeClick(app, toggle);
        assert.ok(await app.evaluate("document.querySelector('#split .text-split-merged-hint').checkVisibility() && !document.getElementById('split-output-count').checkVisibility()"));
        await nativeClick(app, toggle);
        assert.ok(await app.evaluate("document.getElementById('split-output-count').checkVisibility() && !document.getElementById('split-output-count').disabled"));
    });
});
