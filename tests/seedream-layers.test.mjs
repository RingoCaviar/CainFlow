import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';

const pro = 'doubao-seedream-5-0-pro-260628';
const flash = 'doubao-seedream-5-0-flash-260915';
const latest = 'doubao-seedream-5-5-261028';
function plan(modelId, values = {}, images = ['https://example.test/poster.png'], resolution = '') {
    return createImageRequestPlan({ model: { modelId, protocol: 'seedream' },
        provider: { endpoint: 'https://ark.example.test' }, settings: { resolution, protocolParams: values },
        prompt: '', inputs: { referenceImages: images } });
}

test('poster decomposition permits an empty prompt and forwards version-specific nested options in preview and execution', () => {
    const request = plan(latest, { layer_decomposition: 'true', text_recognition: 'true', layer_max_images: '2' }, undefined, 'auto');
    assert.deepEqual(request.preview().requestBody, { model: latest, size: 'auto', image: 'https://example.test/poster.png',
        layer_decomposition: true, layer_decomposition_options: { max_images: 2, text_recognition: true } });
    assert.deepEqual(request.buildBody(), request.preview().requestBody);
});
test('layer inputs, dimensions and option bounds are checked before a request is produced', () => {
    const opts = { layer_decomposition: 'true' };
    for (const model of [latest, pro, flash]) {
        for (const size of ['auto','1K','1.5K','2K']) assert.equal(plan(model, opts, undefined, size).buildBody().size, size);
        assert.throws(() => plan(model, opts, undefined, 'custom'), /拆分/);
        assert.throws(() => plan(model, opts, []), /一张/);
        assert.throws(() => plan(model, opts, ['https://x.test/1.jpg','https://x.test/2.jpg']), /一张/);
        assert.throws(() => plan(model, opts, ['https://x.test/p.gif']), /PNG/);
        assert.throws(() => plan(model, opts, ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAA=']), /262144/);
        assert.ok(!Object.hasOwn(plan(model, { ...opts, background: 'transparent' }).buildBody(), 'background'));
    }
    for (const max of [2,100]) assert.equal(plan(latest, { ...opts, layer_max_images: max }).buildBody().layer_decomposition_options.max_images,max);
    for (const max of [1,101,4.5,'bad']) assert.throws(() => plan(latest,{ ...opts, layer_max_images: max }),/2 至 100/);
    assert.ok(!Object.hasOwn(plan(latest, opts).buildBody(),'layer_decomposition_options'));
    for (const model of [pro, flash]) assert.ok(!Object.hasOwn(plan(model, { ...opts, text_recognition: true, layer_max_images: 100 }).buildBody(),'layer_decomposition_options'));
    assert.ok(!Object.hasOwn(plan(latest, { text_recognition: true }).buildBody(),'layer_decomposition_options'));
    assert.equal(plan(latest, { ...opts, text_recognition: false }).buildBody().layer_decomposition_options.text_recognition, false);
});

test('saved canvas and Agent expose valid layer options on a dedicated 5.5 endpoint', async () => {
    const { imageParameterCapabilities } = await import('../js/features/prompt-agent/prompt-agent-model.js');
    const { resolveAgentSize, resolveDraftImageSize } = await import('../js/features/prompt-agent/prompt-agent-size.js');
    const { executeSavedWorkflow } = await import('../js/features/canvas-mcp/saved-canvas-execution.js');
    const { readFile } = await import('node:fs/promises');
    const model = { id: 'm', modelId: 'ep-poster', seedreamModelId: latest, protocol: 'seedream', taskType: 'image', providerIds: ['p'] };
    const provider = { id: 'p', endpoint: 'https://ark.example.test', apikey: 'test' };
    const params = { layer_decomposition: 'true', text_recognition: 'true' };
    const properties = imageParameterCapabilities(model, provider).parameters.protocolParams.properties;
    assert.equal(properties.layer_max_images.maximum, 100);
    assert.ok(properties.text_recognition);
    for (const resolve of [resolveAgentSize, resolveDraftImageSize]) {
        assert.equal(resolve({ protocol:'seedream', modelId:latest, parameters:{resolution:'auto', protocolParams:params} }).effective.resolution,'auto');
    }
    const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const input = await readFile(new URL('./fixtures/seedream-poster.png', import.meta.url));
    const document = { workflowId: 'saved', nodes: [
        { id:'poster',type:'ImageGenerate',apiConfigId:'m',mediaAssetKeys:['media:poster'],imageCount:1 },
        { id:'split',type:'ImageGenerate',apiConfigId:'m',protocolParams:params,resolution:'auto' }],
        connections: [{ id:'s', from:{nodeId:'poster',port:'image'},to:{nodeId:'split',port:'referenceImages'},type:'image',order:0 }] };
    const item = { b64_json:png.toString('base64'), output_format:'png',size:'512x512' };
    const ocr = { text:'海报',lines:[{ runs:[{ text:'海报',style:{bold:false} }] }] };
    let saved = 0;
    const result = await executeSavedWorkflow({ document,nodeIds:['split'],models:[model],providers:[provider],
        loadMedia: async () => 'data:image/png;base64,' + input.toString('base64'),
        saveMedia: async () => 'media:out' + ++saved,
        requestProvider: async ({ body }) => {
            const data = JSON.parse(body);
            assert.equal(data.model,'ep-poster');
            assert.equal(data.layer_decomposition_options.text_recognition,true);
            return Response.json({ data:[{...item,z_index:1,name:'标题',text_recognition:ocr,bounding_box:{normalized:[0,0,500,500]}},{...item,z_index:0,name:'底图'}] });
        } });
    assert.equal(result.outcome,'completed',JSON.stringify(result.nodeResults));
    const output = result.document.nodes[1];
    assert.deepEqual(output.mediaAssetKeys,['media:out1','media:out2']);
    assert.deepEqual(output.seedreamResults.map(item=>item.name),['底图','标题']);
    assert.deepEqual(output.seedreamResults[1].text_recognition,ocr);
    let downloads = 0;
    const fail = await executeSavedWorkflow({ document:result.document, nodeIds:['split'], models:[model], providers:[provider],
        loadMedia: async () => 'data:image/png;base64,' + input.toString('base64'),
        saveMedia: async () => { throw Error('partial split must never be published'); },
        requestProvider: async ({method}) => {
            if (method === 'GET') { downloads++; return new Response('expired', {status:404}); }
            return Response.json({data:[{...item,z_index:0},{z_index:1,url:'https://example.test/expired.png'}]});
        } });
    assert.equal(downloads, 1);
    assert.notEqual(fail.outcome, 'completed');
    assert.deepEqual(fail.document.nodes[1].mediaAssetKeys, output.mediaAssetKeys);
    assert.deepEqual(fail.document.nodes[1].seedreamResults, output.seedreamResults);
    for (const [version, count] of [[pro,18], [flash,18], [latest,31]]) {
        let attemptedSaves = 0;
        const invalid = await executeSavedWorkflow({ document:result.document, nodeIds:['split'],
            models:[{...model,seedreamModelId:version}], providers:[provider],
            loadMedia: async () => 'data:image/png;base64,' + input.toString('base64'),
            saveMedia: async () => 'media:unexpected' + ++attemptedSaves,
            requestProvider: async () => Response.json({ model:'ep-poster',
                data:Array.from({length:count},(_,z_index)=>({...item,z_index})) }) });
        assert.notEqual(invalid.outcome, 'completed');
        assert.equal(attemptedSaves, 0);
        assert.deepEqual(invalid.document.nodes[1].mediaAssetKeys,output.mediaAssetKeys);
    }
});
test('preview keeps remote layer sources offline and execution checks the original bytes before provider submission', async () => {
    const { readFile } = await import('node:fs/promises');
    const input = await readFile(new URL('./fixtures/seedream-poster.png', import.meta.url));
    const reference = 'https://files.example.test/original?id=42';
    const request = plan(latest,{layer_decomposition:'true'},[reference]);
    let reads = 0;
    const check = blob => request.readAttachments({readImage: async url => { assert.equal(url,reference); reads++; return blob; }});
    assert.equal(request.preview().requestBody.image,reference);
    assert.equal(reads,0);
    await assert.rejects(check(new Blob(['GIF89a'],{type:'image/png'})),/PNG|JPEG/);
    const original = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    original.writeUInt32BE(16,16); original.writeUInt32BE(16,20);
    await assert.rejects(check(new Blob([original])),/像素/);
    await assert.rejects(check({size:31*1024*1024}),/30 MB/);
    await check(new Blob([input],{type:'application/octet-stream'}));
    assert.equal(reads,4);
});
