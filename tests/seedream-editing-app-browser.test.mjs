import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { reloadAppBrowser } from './helpers/app-browser.mjs';
import { savedSession, storePng, withArchivedImages } from './helpers/archived-image-browser.mjs';
import { seedreamResultMetadata } from '../js/features/execution/seedream.js';

const edge = (from, to) => ({ id: from + '-ref', from: { nodeId: from, port: 'image' }, to: { nodeId: to, port: 'referenceImages' }, type: 'image', order: 0 });
async function openReference(app, id) {
    const tile = `#${id}-reference-sources .image-reference-thumbnail[data-source-image-index]:not(:disabled)`;
    await app.waitFor(`document.querySelector(${JSON.stringify(tile)})`);
    await app.evaluate(`document.querySelector(${JSON.stringify(tile)}).click()`);
    await app.waitFor("document.querySelector('.fullscreen-overlay .fullscreen-download-btn')");
}
test('editing an archived reference copy preserves its coordinates, the original and the half-transparent downstream export', { timeout: 90000 }, async () => {
    const png = await readFile(new URL('./fixtures/seedream-alpha.png', import.meta.url));
    const modelId = 'doubao-seedream-5-5-261028';
    const metadata = seedreamResultMetadata({ model: modelId, data: [{ output_format: 'png', background: 'transparent', size: '64x64' }] });
    await withArchivedImages(async baseUrl => {
        const key = await storePng(baseUrl, 'original', png);
        const original = { mediaAssetKeys: [key], imageCount: 1 };
        return { models: [{ id: 'm', modelId, name: 'Seedream', protocol: 'seedream', taskType: 'image', providerIds: ['p'] }],
            providers: [{ id: 'p', name: '方舟', endpoint: 'https://ark.invalid', apikey: 'test' }],
            nodes: [{ id: 'source', type: 'ImageImport', x: 80, y: 400, ...original },
                { id: 'marked', type: 'ImageImport', customTitle: '标记参考图', x: 80, y: 60, ...original },
                { id: 'target', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', x: 450, y: 60,
                    prompt: '将 <bbox>125 125 375 375</bbox> 中的内容改蓝，遵循箭头和手绘线',
                    protocolParams: { response_format: 'b64_json', background: 'transparent' }, seedreamResults: [metadata], ...original },
                { id: 'next', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', x: 810, y: 60, prompt: '保留上一轮半透明边缘' }],
            connections: [edge('marked', 'target'), edge('target', 'next')] };
    }, async app => {
        const sourceKey = (await app.evaluate(savedSession)).nodes.find(n => n.id === 'source').mediaAssetKeys[0];
        await app.waitFor("document.querySelector('#marked-drop img[src]')");
        await app.evaluate("document.querySelector('#marked-drop img').dispatchEvent(new MouseEvent('click',{bubbles:true,button:0,detail:2}))");
        await app.waitFor("document.querySelector('.fullscreen-overlay.active .fullscreen-paint-btn')");
        await app.evaluate("document.querySelector('.fullscreen-paint-btn').click()");
        await app.waitFor("document.querySelector('#painter-canvas')?.width===64 && document.querySelector('#painter-canvas').style.transform");
        await app.evaluate(`(() => {
            const canvas = document.getElementById('painter-canvas'), container = canvas.parentNode;
            container.dispatchEvent(new WheelEvent('wheel', {deltaY:-120,clientX:400,clientY:200,cancelable:true}));
            const rect = canvas.getBoundingClientRect();
            for (const [tool, x1, y1, x2, y2] of [['rect', 8,8,24,24], ['arrow',28,28,48,28], ['pen',8,48,36,48]]) {
                document.querySelector('[data-tool='+tool+']').click();
                const send = (target, name, x, y) => target.dispatchEvent(new MouseEvent(name, {bubbles:true,button:0,
                    clientX:rect.left+x*rect.width/64,clientY:rect.top+y*rect.height/64}));
                send(document.querySelector('.painter-draft'),'mousedown',x1,y1);send(window,'mousemove',x2,y2);send(window,'mouseup',x2,y2);
            }
            document.getElementById('painter-save').click();
        })()`);
        await app.waitFor(`${savedSession}.then(d=>d.nodes.find(n=>n.id==='marked')?.mediaAssetKeys?.some(key=>key!==${JSON.stringify(sourceKey)}))`);
        await reloadAppBrowser(app);
        const doc = await app.evaluate(savedSession);
        assert.deepEqual(doc.nodes.find(n=>n.id==='source').mediaAssetKeys, [sourceKey]);
        const target = doc.nodes.find(n=>n.id==='target');
        assert.deepEqual(target.seedreamResults, [metadata]);
        assert.deepEqual(target.mediaAssetKeys, [sourceKey]);
        assert.match(target.prompt, /<bbox>125 125 375 375<\/bbox>/);
        const markedId = doc.connections.find(c=>c.to.nodeId==='target').from.nodeId;
        assert.equal(doc.nodes.find(n=>n.id===markedId).customTitle, '标记参考图');
        assert.equal(markedId, 'marked');
        const key = doc.nodes.find(n=>n.id===markedId).mediaAssetKeys[0];
        assert.notEqual(key, sourceKey);
        const pixels = await app.evaluate(`(async()=>{const im=new Image();im.src='/api/storage/assets/'+encodeURIComponent(${JSON.stringify(key)});await im.decode();
            const c=document.createElement('canvas');c.width=64;c.height=64;const ctx=c.getContext('2d');ctx.drawImage(im,0,0);
            return [[2,2],[8,16],[37,28],[20,48]].map(([x,y])=>Array.from(ctx.getImageData(x,y,1,1).data));})()`);
        assert.deepEqual(pixels, [[255,0,0,128], [34,211,238,255], [34,211,238,255], [34,211,238,255]]);
        await openReference(app, 'next');
        await app.evaluate("window.showSaveFilePicker=undefined;document.querySelector('.fullscreen-download-btn').click()");
        let file;
        await app.waitFor(async () => Boolean(file = (await readdir(app.downloadDirectory)).find(name => name.endsWith('.png'))));
        assert.deepEqual(await readFile(join(app.downloadDirectory, file)), png);
    });
});
