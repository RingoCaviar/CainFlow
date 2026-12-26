import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';

const session = "fetch('/api/storage/documents/session').then(r=>r.json()).then(d=>d.value)";
const edge = (from, to) => ({ id: from + '-ref', from: { nodeId: from, port: 'image' }, to: { nodeId: to, port: 'referenceImages' }, type: 'image', order: 0 });
async function openReference(app, id) {
    const tile = `#${id}-reference-sources .image-reference-thumbnail[data-source-image-index]:not(:disabled)`;
    await app.waitFor(`document.querySelector(${JSON.stringify(tile)})`);
    await app.evaluate(`document.querySelector(${JSON.stringify(tile)}).click()`);
    await app.waitFor("document.querySelector('.fullscreen-overlay .fullscreen-download-btn')");
}

test('5.5 saves painted reference copies at original coordinates and preserves half-transparent output through export and reuse', { timeout: 90000 }, async t => {
    const png = await readFile(new URL('./fixtures/seedream-alpha.png', import.meta.url));
    const original = 'data:image/png;base64,' + png.toString('base64');
    const requests = [];
    const ark = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push(JSON.parse(Buffer.concat(chunks)));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64'), output_format: 'png', background: 'transparent', size: '64x64' }] }));
    });
    await new Promise(resolve => ark.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => ark.close(resolve)));
    await withAppBrowser(bindFixtureModels({ models: [{ id: 'm', modelId: 'doubao-seedream-5-5-261028', name: 'Seedream', protocol: 'seedream', taskType: 'image', providerIds: ['p'] }],
        providers: [{ id:'p', name: '方舟', endpoint: 'http://127.0.0.1:' + ark.address().port, apikey: 'test' }],
        nodes: [{ id: 'source', type: 'ImageImport', x: 80, y: 60 }, ...['target','next'].map((id, index) => ({
            id, type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: index ? '保留上一轮半透明边缘' : '将 <bbox>125 125 375 375</bbox> 中的内容改蓝，遵循箭头和手绘线',
            x: 450 + index * 360, y: 60, protocolParams: { response_format: 'b64_json' } }))],
        connections: [edge('source', 'target'), edge('target', 'next')] }), async app => {
        await app.evaluate(`(async()=>{const dt=new DataTransfer();dt.items.add(new File([await (await fetch(${JSON.stringify(original)})).blob()],'原素材.png',{type:'image/png'}));
            const input=document.getElementById('source-file');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await openReference(app, 'target');
        await app.evaluate("document.querySelector('[aria-label=标记参考图副本]').click()");
        await app.waitFor("document.querySelector('#painter-canvas')?.width===64 && document.querySelector('#painter-canvas').style.transform");
        await app.evaluate(`(() => {
            const canvas = document.getElementById('painter-canvas'), container = canvas.parentNode;
            container.dispatchEvent(new WheelEvent('wheel', {deltaY:-120,clientX:400,clientY:200,cancelable:true}));
            const rect = canvas.getBoundingClientRect();
            for (const [tool, x1, y1, x2, y2] of [['rect', 8,8,24,24], ['arrow',28,28,48,28], ['pen',8,48,36,48]]) {
                document.querySelector('[data-tool='+tool+']').click();
                const send = (target, name, x, y) => target.dispatchEvent(new MouseEvent(name, {bubbles:true,button:0,
                    clientX:rect.left+x*rect.width/64,clientY:rect.top+y*rect.height/64}));
                send(canvas,'mousedown',x1,y1);send(window,'mousemove',x2,y2);send(window,'mouseup',x2,y2);
            }
            document.getElementById('painter-save').click();
        })()`);
        await app.waitFor(`${session}.then(d=>d.connections.find(c=>c.to.nodeId==='target')?.from.nodeId!=='source' && d.nodes.some(n=>n.customTitle==='标记参考图'))`);
        await app.evaluate("const b=document.getElementById('target-param-background');b.value='transparent';b.dispatchEvent(new Event('change',{bubbles:true}))");
        assert.equal(requests.length, 0);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(() => requests.length === 2);
        assert.equal(requests[0].background, 'transparent');
        assert.ok(requests[0].prompt.includes('<bbox>125 125 375 375</bbox>'));
        assert.equal(requests[1].image, original);
        assert.notEqual(requests[0].image, original);
        const pixels = await app.evaluate(`(async()=>{const im=new Image();im.src=${JSON.stringify(requests[0].image)};await im.decode();
            const c=document.createElement('canvas');c.width=64;c.height=64;const ctx=c.getContext('2d');ctx.drawImage(im,0,0);
            return [[2,2],[8,16],[37,28],[20,48]].map(([x,y])=>Array.from(ctx.getImageData(x,y,1,1).data));})()`);
        assert.deepEqual(pixels, [[255,0,0,128], [34,211,238,255], [34,211,238,255], [34,211,238,255]]);
        await app.waitFor(`${session}.then(d=>d.nodes.find(n=>n.id==='next')?.mediaAssetKeys?.length===1)`);
        await reloadAppBrowser(app);
        const doc = await app.evaluate(session);
        assert.ok(doc.nodes.some(n=>n.id==='source' && n.type==='ImageImport'));
        assert.equal(doc.nodes.find(n=>n.id==='target').seedreamResults[0].background, 'transparent');
        const markedId = doc.connections.find(c=>c.to.nodeId==='target').from.nodeId;
        assert.equal(doc.nodes.find(n=>n.id===markedId).customTitle, '标记参考图');
        await openReference(app, 'next');
        await app.evaluate("window.showSaveFilePicker=undefined;document.querySelector('.fullscreen-download-btn').click()");
        let file;
        await app.waitFor(async () => Boolean(file = (await readdir(app.downloadDirectory)).find(name => name.endsWith('.png'))));
        assert.deepEqual(await readFile(join(app.downloadDirectory, file)), png);
    });
});
