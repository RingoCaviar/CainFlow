import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reloadAppBrowser } from './helpers/app-browser.mjs';
import { archivedMembers, editAndReopen, runWithoutProtocol, savedSession, withArchivedImages } from './helpers/archived-image-browser.mjs';
import { archivedSeedreamBody, seedreamDelivery } from './fixtures/model-api/seedream.mjs';

test('archived poster layers retain positioning, OCR, exports and source links when regeneration is unavailable', { timeout: 90000 }, async () => {
    const modelId = 'doubao-seedream-5-5-261028';
    const text_recognition = { text: '春日\n花展', lines: [
        { bounding_box: { absolute: [64, 32, 120, 64] }, runs: [{ text: '春', style: { similar_font_family: 'Arial', foreground_color: '#333333', bold: true } },
            { text: '日', style: { bold: false } }] },
        { bounding_box: { normalized: [125, 125, 250, 187] }, runs: [{ text: '花展', style: { italic: true } }] }
    ] };
    const source = (await readFile(new URL('./fixtures/seedream-poster.png', import.meta.url))).toString('base64');
    const layer = (await readFile(new URL('./fixtures/seedream-alpha.png', import.meta.url))).toString('base64');
    const petals = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    const model = { id: 'm', name: 'Seedream 5.5', modelId, protocol: 'seedream', taskType: 'image', providerIds: ['p'] };
    const params = { layer_decomposition: 'true', text_recognition: 'true', layer_max_images: '3' };
    const split = archivedSeedreamBody(model, params, ['data:image/png;base64,' + source], 'auto');
    assert.deepEqual(split.layer_decomposition_options, { max_images: 3, text_recognition: true });
    assert.ok(!('prompt' in split));
    assert.equal(split.size, 'auto');
    const data = [
        { z_index: 2, name: '标题', description: '两行标题', bounding_box: { absolute: [64, 32, 320, 128] }, text_recognition, b64_json: layer },
        { z_index: 0, name: '底图', b64_json: source, size: '512x512' },
        { z_index: 1, name: '花瓣', bounding_box: { normalized: [200, 100, 800, 700] }, b64_json: petals }
    ];
    const delivery = seedreamDelivery(model);
    await delivery.consume(Response.json({ model: modelId, data: data.map(x => ({ output_format: 'png', ...x })) }), split);
    await withArchivedImages(async baseUrl => {
        const result = await archivedMembers(baseUrl, delivery.members);
        return { models: [model], providers: [{ id: 'p', name: '方舟', endpoint: 'https://ark.invalid', apikey: 'test' }],
            nodes: [{ id: 'source', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: '海报', x: 0, y: 0,
                imageCount: 1, mediaAssetKeys: [result.mediaAssetKeys[0]] },
                { id: 'layers', type: 'ImageGenerate', apiConfigId: 'm', providerId: 'p', prompt: '', x: 420, y: 0,
                    protocolParams: params, resolution: 'auto', ...result }],
            connections: [{ id: 'art', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'layers', port: 'referenceImages' }, type: 'image', order: 0 }]
        };
    }, async app => {
        const saved = savedSession + ".then(doc=>doc.nodes.find(n=>n.id==='layers'))";
        const before = (await editAndReopen(app, 'source')).nodes.find(n => n.id === 'layers');
        const keys = before.mediaAssetKeys;
        assert.equal(keys.length, 3);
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
        await reloadAppBrowser(app);
        await runWithoutProtocol(app);
        const after = await app.evaluate(saved);
        assert.deepEqual(after.mediaAssetKeys, keys);
        assert.deepEqual(after.seedreamResults, before.seedreamResults);
        assert.equal((await app.evaluate(material)).mediaAssetKeys[0], keys[2]);
    });
});
