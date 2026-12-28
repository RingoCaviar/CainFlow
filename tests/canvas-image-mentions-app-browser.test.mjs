import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { delay, withAppBrowser, reloadAppBrowser } from './helpers/model-browser.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';

const image = async file => (await readFile(new URL(file, import.meta.url))).toString('base64');
const product = await image('../artifacts/prototype-image-first-canvas/assets/product.png');
const detail = await image('../artifacts/prototype-image-first-canvas/assets/scene-detail.png');
const background = await image('../artifacts/prototype-image-first-canvas/assets/scene-snow.png');
const workflowId = 'image-mention-workflow';
const generate = (id, title, x, y) => ({ id, type: 'ImageGenerate', apiConfigId: 'image-model', providerId: 'p', customTitle: title,
    x, y, prompt: id === 'target' ? '' : '目录样图' });
const session = {
    autoCheckUpdatesOnLoad: false, activeWorkflowId: workflowId, activeWorkflowName: '参考图试验',
    models: [{ id: 'image-model', modelId: 'gemini-image', name: '受控生图', taskType: 'image', protocol: 'google', providerIds: ['p'] }],
    providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'product', type: 'ImageImport', customTitle: '户外灯正面', x: 50, y: 120 },
        { id: 'detail', type: 'ImageImport', customTitle: '灯罩细节', x: 820, y: 120 },
        generate('background', '背景样图', 50, 520), generate('target', '海报制作', 420, 140)
    ],
    connections: [{ id: 'product-to-target', type: 'image', from: { nodeId: 'product', port: 'image' },
        to: { nodeId: 'target', port: 'referenceImages' }, order: 0 }]
};
session.workflowTabs = [{ workflowId, name: session.activeWorkflowName, data: { workflowId, nodes: session.nodes, connections: session.connections } }];
const picker = '.image-mention-picker';
const options = picker + ' [data-mention-id]';

async function openParameters(app, id) {
    await app.evaluate(`document.getElementById('${id}').click()`);
    await app.waitFor(`!document.getElementById('image-parameter-panel').hidden && document.getElementById('image-parameter-panel').dataset.nodeId==='${id}'`);
}

async function type(app, text) {
    await app.evaluate("document.getElementById('target-prompt').focus()");
    await app.send('Input.insertText', { text });
}

async function centerOf(app, selector) {
    return app.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}),r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
}

async function click(app, selector) {
    const point = await centerOf(app, selector);
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

test('canvas prompt mentions use the reference gallery numbers even when selected out of order', { timeout: 45000 }, async () => {
    const sources = ['first', 'second', 'third', 'fourth', 'external'];
    const titles = ['主体', '细节', '背景', '配色', '额外图片'];
    const nodes = [generate('target', '海报制作', 420, 140), ...sources.map((id, index) => ({
        id, type: 'ImageImport', customTitle: titles[index], x: 50, y: 120 + 220 * index
    }))];
    const connections = [3, 0, 2, 1].map(order => ({
        id: `${sources[order]}-to-target`, type: 'image', order,
        from: { nodeId: sources[order], port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }
    }));
    const orderedSession = { ...session, nodes, connections,
        workflowTabs: [{ workflowId, name: session.activeWorkflowName, data: { workflowId, nodes, connections } }] };
    await withAppBrowser(orderedSession, async app => {
        for (const [index, original] of [product, detail, background, product, detail].entries()) {
            await uploadImageOriginal(app, sources[index], `data:image/png;base64,${original}`);
        }
        await openParameters(app, 'target');
        assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('#target-reference-sources [data-reference-number]')]
            .map(tile=>[tile.closest('[data-reference-connection]').dataset.referenceConnection,tile.dataset.referenceNumber])`),
        [['first-to-target', '1'], ['second-to-target', '2'], ['third-to-target', '3'], ['fourth-to-target', '4']]);

        async function choose(name, referenceNumber) {
            await type(app, '@');
            if (referenceNumber === undefined) await click(app, `${picker} [data-mention-mode=scene]`);
            const choice = `[...document.querySelectorAll('${options}')].find(row=>row.querySelector('.image-mention-name').textContent===${JSON.stringify(name)})`;
            await app.waitFor(`Boolean(${choice})`);
            if (referenceNumber !== undefined) {
                assert.match(await app.evaluate(`${choice}.querySelector('.image-mention-source').textContent`), new RegExp(`^参考图 ${referenceNumber} ·`));
            }
            await app.evaluate(`${choice}.click()`);
        }
        await choose('额外图片');
        await choose('配色', 4);
        await choose('主体', 1);
        const prompt = "document.getElementById('target-prompt').value";
        assert.equal(await app.evaluate(prompt), '@图片5 @图片4 @图片1 ');

        const third = '#target-reference-sources [data-reference-connection=third-to-target] .image-reference-thumbnail';
        await app.evaluate(`document.querySelector('${third}').focus({preventScroll:true})`);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', modifiers: 1 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', modifiers: 1 });
        await app.waitFor(`document.querySelector('${third}')?.dataset.referenceNumber==='4'`);
        await choose('背景', 4);
        assert.equal(await app.evaluate(prompt), '@图片5 @图片4 @图片1 @图片(4#2) ');

        for (const [token, name] of [['@图片4', '配色'], ['@图片(4#2)', '背景']]) {
            const mention = `.image-mention-token[data-mention-token="${token}"]`;
            await app.waitFor(`Boolean(document.querySelector('${mention}'))`);
            let shown = false;
            for (let attempt = 0; attempt < 3 && !shown; attempt++) {
                await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
                await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await centerOf(app, mention) });
                try {
                    await app.waitFor(`document.querySelector('.image-mention-preview')?.textContent.includes(${JSON.stringify(name)})`, 2500);
                    shown = true;
                } catch (error) { if (attempt === 2) throw error; }
            }
        }
    });
});

async function prepareReferences(app) {
    await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.referenceRequests=[];const originalFetch=fetch;
        window.fetch=async(url, options={})=>{
            if(String(url)==='/proxy'&&options.body){
                const body=JSON.parse(options.body);
                if(body.contents){
                    referenceRequests.push(body.contents.at(-1).parts);
                    return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:'image/png',data:${JSON.stringify(background)}}}]}}]});
                }
            }
            return originalFetch(url, options);
        };` });
    await reloadAppBrowser(app);
    await uploadImageOriginal(app, 'product', 'data:image/png;base64,' + product);
    await uploadImageOriginal(app, 'detail', 'data:image/png;base64,' + detail);
}

test('two numbered references stay above fixed actions as a long mentioned prompt grows', { timeout: 45000 }, async () => {
    const canvas = { x: 0, y: 0, zoom: 0.58 };
    const connections = [...session.connections, { ...session.connections[0], id: 'detail-to-target', order: 1,
        from: { nodeId: 'detail', port: 'image' } }];
    const tab = session.workflowTabs[0];
    await withAppBrowser({ ...session, canvas, connections, workflowTabs: [{ ...tab, data: { ...tab.data, canvas, connections } }] }, async app => {
        await prepareReferences(app);
        await openParameters(app, 'target');
        // Constrain the available space independently of the card placement algorithm.
        await app.evaluate(`const size = document.createElement('style');
            size.textContent='#image-parameter-panel[data-mode=normal]{width:514px!important;height:var(--test-height,286px)!important;max-height:none!important;top:120px!important;left:450px!important}';
            document.head.append(size);`);
        for (const index of [0, 1]) {
            await type(app, '@');
            const choice = `document.querySelectorAll('${options}')[${index}]`;
            await app.waitFor(`Boolean(${choice})`);
            await app.evaluate(`${choice}.click()`);
        }
        await type(app, '保留脸部细节和光线。'.repeat(22));
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await type(app, '结束');
        assert.match(await app.evaluate("document.getElementById('target-prompt').value"), /^@图片1 @图片2 .*结束$/);
        const measure = async () => {
            await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            return app.evaluate(`(()=>{
                const panel=document.getElementById('image-parameter-panel'), p=document.getElementById('target-prompt');
                const footer=panel.querySelector('.image-parameter-footer').getBoundingClientRect();
                const run=panel.querySelector('[data-parameter-action=generate]'), r=run.getBoundingClientRect();
                const strip=[...panel.querySelectorAll('.image-reference-thumbnail')];
                const style=getComputedStyle(p);
                const leading=(parseFloat(style.lineHeight)-parseFloat(style.fontSize))/2;
                return { height:panel.offsetHeight, prompt:p.getBoundingClientRect().bottom,
                    scroll:panel.querySelector('.image-parameter-scroll').scrollTop,
                    caret:document.activeElement===p && p.selectionStart===p.value.length
                        && p.scrollHeight-p.scrollTop-p.clientHeight<=parseFloat(style.paddingBottom)+leading,
                    refs:strip.map(tile=>[tile.closest('[data-reference-connection]').dataset.referenceConnection,tile.dataset.referenceNumber]),
                    first:strip[0].getBoundingClientRect().top, last:strip.at(-1).getBoundingClientRect().bottom,
                    numbers:strip.map(tile=>tile.querySelector('.image-reference-number').getBoundingClientRect().bottom),
                    footer:footer.top, run:run.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) };
            })()`);
        };
        const expected = [['product-to-target', '1'], ['detail-to-target', '2']];
        const layout = await measure();
        assert.equal(layout.height, 286);
        assert.deepEqual(layout.refs, expected);
        assert.ok(layout.prompt <= layout.first && layout.last <= layout.footer && layout.numbers.every(y => y <= layout.footer)
            && layout.caret && layout.run, JSON.stringify(layout));
        for (const mode of ['expanded', 'normal']) {
            await app.evaluate("document.querySelector('[data-parameter-action=expand]').click()");
            await app.waitFor(`document.getElementById('image-parameter-panel').dataset.mode==='${mode}'`);
            assert.deepEqual((await measure()).refs, expected);
        }
        await app.evaluate(`document.documentElement.style.setProperty('--test-height','212px');
            const scroll=document.querySelector('#image-parameter-panel .image-parameter-scroll');scroll.scrollTop=scroll.scrollHeight`);
        const small = await measure();
        assert.ok(small.scroll > 0 && small.last <= small.footer && small.run, JSON.stringify(small));
        assert.equal(await app.evaluate('referenceRequests.length'), 0);
        await app.evaluate("document.querySelector('[data-parameter-action=generate]').click()");
        await app.waitFor("document.getElementById('target-run-status').dataset.status==='completed'");
        assert.deepEqual((await measure()).refs, expected);
        assert.equal(await app.evaluate('referenceRequests.length'), 1);
    });
});

test('canvas @ mentions preview and replace one occurrence after reopening, preserving the other originals', { timeout: 55000 }, async () => {
    await withAppBrowser(session, async app => {
        await prepareReferences(app);
        await openParameters(app, 'background');
        await app.evaluate("document.querySelector('[data-parameter-action=generate]').click()");
        await app.waitFor("document.getElementById('background-run-status').dataset.status==='completed' && fetch('/api/storage/library').then(r=>r.json()).then(l=>l.count===1)");
        await openParameters(app, 'target');
        await type(app, '保留 @');
        assert.equal(await app.evaluate("document.getElementById('target-prompt').value"), '保留 @');
        assert.equal(await app.evaluate(`document.querySelector('${picker}')?.getAttribute('aria-label')`), '提及图片');
        await app.waitFor(`document.querySelectorAll('${options} .has-image img').length===1`);
        assert.equal(await app.evaluate(`document.querySelector('${options} .image-mention-name').textContent`), '户外灯正面');
        assert.equal(await app.evaluate(`document.querySelector('${picker} [data-mention-mode=upstream]').getAttribute('aria-pressed')`), 'true');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
        await type(app, '融合 @');
        await click(app, `${picker} [data-mention-mode=scene]`);
        await app.waitFor(`document.querySelectorAll('${options} .has-image img').length===4`);
        if (process.env.CAINFLOW_MENTION_APP_SCREENSHOT) {
            const { data } = await app.send('Page.captureScreenshot', { format: 'png' });
            await writeFile(process.env.CAINFLOW_MENTION_APP_SCREENSHOT, Buffer.from(data, 'base64'));
        }
        assert.match(await app.evaluate(`document.querySelector('${picker}').innerText`), /导入图片[\s\S]*节点输出[\s\S]*目录历史/);
        await app.evaluate(`[...document.querySelectorAll('${options}')].find(row=>row.querySelector('.image-mention-name').textContent==='灯罩细节').click()`);
        await type(app, '背景参考 @');
        await click(app, `${picker} [data-mention-mode=scene]`);
        await app.waitFor(`[...document.querySelectorAll('${options}')].some(row=>row.querySelector('.image-mention-source').textContent==='目录历史')`);
        await app.evaluate(`[...document.querySelectorAll('${options}')].find(row=>row.querySelector('.image-mention-source').textContent==='目录历史').click()`);
        await type(app, '二次融合 @图片2。');
        const prompt = "document.getElementById('target-prompt').value";
        const originalPrompt = '保留 @图片1 融合 @图片2 背景参考 @图片3 二次融合 @图片2。';
        const replacedPrompt = '保留 @图片1 融合 @图片3 背景参考 @图片3 二次融合 @图片2。';
        assert.equal(await app.evaluate(prompt), originalPrompt);
        await reloadAppBrowser(app);
        await openParameters(app, 'target');
        const mention = '.image-mention-token[data-mention-token="@图片2"]';
        await app.waitFor(`document.querySelectorAll('${mention}').length===2`);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await centerOf(app, mention) });
        await delay(400);
        assert.equal(await app.evaluate("Boolean(document.querySelector('.image-mention-preview img'))"), false);
        await app.waitFor("document.querySelector('.image-mention-preview img')?.naturalWidth > 0");
        assert.match(await app.evaluate("document.querySelector('.image-mention-preview').textContent"), /灯罩细节/);
        if (process.env.CAINFLOW_MENTION_HOVER_SCREENSHOT) {
            const { data } = await app.send('Page.captureScreenshot', { format: 'png' });
            await writeFile(process.env.CAINFLOW_MENTION_HOVER_SCREENSHOT, Buffer.from(data, 'base64'));
        }
        await click(app, mention);
        assert.equal(await app.evaluate(prompt), originalPrompt);
        await app.waitFor(`[...document.querySelectorAll('${options}')].some(row=>row.querySelector('.image-mention-source').textContent==='目录历史')`);
        await app.evaluate(`[...document.querySelectorAll('${options}')].find(row=>row.querySelector('.image-mention-source').textContent==='目录历史').click()`);
        assert.equal(await app.evaluate(prompt), replacedPrompt);
        await app.evaluate("document.execCommand('undo')");
        assert.equal(await app.evaluate(prompt), originalPrompt);
        await app.evaluate("document.execCommand('redo')");
        assert.equal(await app.evaluate(prompt), replacedPrompt);
        await app.evaluate("document.querySelector('[data-parameter-action=generate]').click()");
        await app.waitFor("referenceRequests.length===1 && document.getElementById('target-run-status').dataset.status==='completed'");
        const request = await app.evaluate('referenceRequests[0]');
        assert.equal(request.find(part => part.text).text, '保留 参考图 1 融合 参考图 2 背景参考 参考图 2 二次融合 参考图 3。');
        assert.deepEqual(request.flatMap(part => part.inlineData ? [part.inlineData.data] : []), [product, background, detail]);
    });
});
