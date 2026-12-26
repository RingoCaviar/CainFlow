import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';

test('canvas decomposes a poster, reopens positioned layers, copies and exports OCR, and retains all layers on failure', { timeout: 90000 }, async t => {
    const modelId = 'doubao-seedream-5-5-261028';
    const text_recognition = { text: '春日\n花展', lines: [
        { bounding_box: { absolute: [64, 32, 120, 64] }, runs: [{ text: '春', style: { similar_font_family: 'Arial', foreground_color: '#333333', bold: true } },
            { text: '日', style: { bold: false } }] },
        { bounding_box: { normalized: [125, 125, 250, 187] }, runs: [{ text: '花展', style: { italic: true } }] }
    ] };
    let source, layer, fail = false;
    const bodies = [];
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks)); bodies.push(body);
        const data = body.layer_decomposition ? [
            { z_index: 2, name: '标题', description: '两行标题', bounding_box: { absolute: [64, 32, 320, 128] }, text_recognition, b64_json: layer },
            { z_index: 0, name: '底图', b64_json: source, size: '512x512' },
            fail ? { z_index: 1, error: { message: '单层生成失败' } } :
                { z_index: 1, name: '花瓣', bounding_box: { normalized: [200, 100, 800, 700] }, b64_json: layer }
        ] : [{ b64_json: source }];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: modelId, data: data.map(x => ({ output_format: 'png', ...x })) }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    await withAppBrowser(bindFixtureModels({ models: [{ id: 'm', name: 'Seedream 5.5', modelId, protocol: 'seedream', taskType: 'image', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '方舟替身', endpoint: 'http://127.0.0.1:' + server.address().port, apikey: 'test' }],
        nodes: [{ id: 'source', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: '海报', x: 0, y: 0 },
            { id: 'layers', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: '', x: 420, y: 0 }],
        connections: [{ id: 'art', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'layers', port: 'referenceImages' }, type: 'image', order: 0 }]
    }), async app => {
        [source, layer] = await app.evaluate(`['white', 'rgba(255,0,0,.5)'].map(fill => {
            const el=document.createElement('canvas');el.width=el.height=512;const ctx=el.getContext('2d');
            ctx.fillStyle=fill;ctx.fillRect(0,0,512,512);return el.toDataURL().split(',')[1];
        })`);
        const change = (id, value) => app.evaluate(`(() => { const e=document.getElementById('layers-' + ${JSON.stringify(id)});
            e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('change',{bubbles:true})); })()`);
        await change('param-layer_decomposition', 'true');
        await change('param-text_recognition', 'true');
        await change('param-layer_max_images', '3');
        await change('resolution', 'auto');
        await app.evaluate(runWorkflowShortcut);
        const saved = "fetch('/api/storage/documents/session').then(r=>r.json()).then(doc=>doc.value.nodes.find(n=>n.id==='layers'))";
        await app.waitFor(`${saved}.then(n=>n?.mediaAssetKeys?.length===3)`, 15000);
        assert.equal(bodies.filter(body => body.layer_decomposition).length, 1);
        const split = bodies.find(body => body.layer_decomposition);
        assert.deepEqual(split.layer_decomposition_options, { max_images: 3, text_recognition: true });
        assert.ok(!('prompt' in split));
        assert.equal(split.size, 'auto');
        const keys = (await app.evaluate(saved)).mediaAssetKeys;
        await reloadAppBrowser(app);
        const open = () => app.evaluate("document.querySelector('#layers-image-results .seedream-layer-open').click()");
        await open();
        await app.waitFor("document.querySelectorAll('.seedream-layer-composite img').length === 3");
        const boxes = await app.evaluate("Array.from(document.querySelectorAll('.seedream-layer-composite img'),i=>[i.alt,i.style.left,i.style.top,i.style.width])");
        assert.deepEqual(boxes.slice(1), [['图层 1 · 花瓣', '20%', '10%', '60%'], ['图层 2 · 标题', '12.5%', '6.25%', '50%']]);
        await app.evaluate("(()=>{const el=document.querySelector('.seedream-layer-dialog select');el.value='2';el.dispatchEvent(new Event('change'));})()");
        assert.equal(await app.evaluate("document.querySelector('.seedream-ocr-text').textContent"), text_recognition.text);
        await app.evaluate("Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText: async value=>{window.copiedOcr=value}}})");
        const click = label => app.evaluate(`Array.from(document.querySelectorAll('.seedream-layer-dialog button')).find(el=>el.textContent===${JSON.stringify(label)}).click()`);
        await click('复制文字');
        assert.equal(await app.evaluate('window.copiedOcr'), text_recognition.text);
        await click('导出 OCR JSON');
        const path = join(app.downloadDirectory, 'layer-2-ocr.json');
        await app.waitFor(async () => { try { return JSON.parse(await readFile(path)).text === text_recognition.text; } catch { return false; } });
        assert.deepEqual(JSON.parse(await readFile(path)), text_recognition);
        await click('导出此图');
        const pngPath = join(app.downloadDirectory, 'layer-2.png');
        await app.waitFor(async () => { try { return (await readFile(pngPath)).toString('base64') === layer; } catch { return false; } });
        await click('选为节点结果');
        await app.waitFor("document.querySelector('#layers-image-results .image-node-result-count').textContent === '3 / 3'");
        await open();
        await click('作为独立素材');
        const material = "fetch('/api/storage/documents/session').then(r=>r.json()).then(doc=>doc.value.nodes.find(n=>n.type==='ImageImport' && n.customTitle?.includes('标题')))";
        await app.waitFor(`${material}.then(n=>n?.mediaAssetKeys?.[0] === ${JSON.stringify(keys[2])})`);
        fail = true;
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.body.innerText.includes('执行失败')", 15000);
        await reloadAppBrowser(app);
        assert.deepEqual((await app.evaluate(saved)).mediaAssetKeys, keys);
    });
});
