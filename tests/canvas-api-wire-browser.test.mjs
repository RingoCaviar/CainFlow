import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { withSite } from './helpers/web-site.mjs';
import { makeVideo } from './helpers/web-test-video.mjs';
import { addFixtureModel, chooseVideoModel, verifyPlayback } from './fixtures/model-api/openlux-video.mjs';
import { key as pressKey } from './helpers/image-first-integrated-fixture.mjs';

const prompt = '湖面 "深蓝" & 夏天\n第二行 🐟';
const answer = '已收到：蓝色的湖面 🐟';
const key = 'local-wire-fixture';
const png = name => readFile(new URL('./fixtures/reference-' + name + '.png', import.meta.url));
const blue = await png('blue');
const red = await png('red');
const routes = [
    ['chat', 'openai-chat', 'chat-example', '/v1/chat/completions'],
    ['chat', 'openai-responses', 'responses-example', '/v1/responses'],
    ['chat', 'google-generate-content', 'gemini-2.5-flash', '/v1beta/models/gemini-2.5-flash:generateContent'],
    ['image', 'openai', 'gpt-image-1', '/v1/images/generations'],
    ['image', 'openai', 'gpt-image-1', '/v1/images/edits', true],
    ['image', 'google', 'gemini-2.5-flash-image', '/v1beta/models/gemini-2.5-flash-image:generateContent'],
    ['image', 'openlux-seedream-pro', 'doubao-seedream-5-0-pro-260628', '/api/v3/images/generations'],
    ['video', 'veo-openai', 'Shared', '/v1/videos']
];

// Independent of both the preview and the production request builders.
function expectedBody(protocol, model, reference, preview = false) {
    const url = preview ? '[redacted]' : 'data:image/png;base64,' + red.toString('base64');
    const parts = [{ text: prompt }];
    if (reference) parts.push({ inlineData: { mimeType: 'image/png', data: preview ? '[已省略媒体数据]' : red.toString('base64') } });
    switch (protocol) {
        case 'openai-chat': {
            const content = reference ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url } }] : prompt;
            return { model, messages: [{ role: 'user', content }], stream: true, stream_options: { include_usage: true } };
        }
        case 'openai-responses': {
            const content = [{ type: 'input_text', text: prompt }];
            if (reference) content.push({ type: 'input_image', image_url: url, detail: 'auto' });
            return { model, input: [{ role: 'user', content }], stream: true, store: false };
        }
        case 'google-generate-content':
            return { contents: [{ role: 'user', parts }] };
        case 'openai':
        case 'openlux-seedream-pro':
            if (reference && preview) return { model, prompt, n: 1, reference_images: ['[已省略媒体数据]'] };
            return reference ? { model, prompt: prompt.replaceAll('\n', '\r\n'), n: '1', image: 'reference_1.png' }
                : { model, prompt, n: 1 };
        case 'google':
            return { contents: [{ parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } };
        case 'veo-openai':
            return { model, prompt, size: '720x1280', duration: '5s', loop: false };
        default:
            assert.fail('Missing wire contract for ' + protocol);
    }
}

async function checkPreviewImage({ evaluate, waitFor }) {
    // Local renders a 1x1 placeholder until the preview cache supplies the actual image.
    const ready = 'i => i.complete && i.naturalWidth > 1 && i.naturalHeight > 1 && i.checkVisibility()';
    await waitFor(`[...document.querySelectorAll("#sink img")].some(${ready})`);
    const pixel = await evaluate(`(() => {
        const image = [...document.querySelectorAll('#sink img')].find(${ready});
        const context = document.createElement('canvas').getContext('2d');
        context.drawImage(image, 0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
    })()`);
    assert.deepEqual(pixel, [0, 0, 255, 255], 'preview must show the returned blue image, never the red input');
}

function replyChat(res, protocol) {
    if (protocol === 'google-generate-content') {
        const candidates = [{ content: { role: 'model', parts: [{ text: answer }] }, finishReason: 'STOP' }];
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ candidates }));
    }
    const responses = protocol === 'openai-responses';
    const events = responses ? [
        { type: 'response.output_text.delta', delta: answer },
        { type: 'response.completed', response: { status: 'completed' } }
    ] : [
        { choices: [{ index: 0, delta: { content: answer }, finish_reason: 'stop' }] }
    ];
    const body = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + (responses ? '' : 'data: [DONE]\n\n');
    const bytes = Buffer.from(body);
    const split = bytes.indexOf(Buffer.from('蓝')) + 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(bytes.subarray(0, split));
    res.end(bytes.subarray(split));
}

async function supplier(t, task, protocolId) {
    const calls = [];
    const fixture = { calls };
    const server = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, GET');
        res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-goog-api-key');
        if (req.method === 'OPTIONS') return res.writeHead(204).end();
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        calls.push({ method: req.method, path: req.url, headers: req.headers, bytes: Buffer.concat(chunks) });
        if (task === 'chat') return replyChat(res, protocolId);
        if (req.url.endsWith('/content')) return res.writeHead(200, { 'content-type': 'video/webm' }).end(fixture.video);
        const inlineData = { mimeType: 'image/png', data: blue.toString('base64') };
        const payload = task === 'video' ? { id: 'job-84', status: req.method === 'GET' ? 'completed' : 'queued' }
            : protocolId === 'google' ? { candidates: [{ content: { parts: [{ inlineData }] }, finishReason: 'STOP' }] }
            : { data: [{ b64_json: inlineData.data }] };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    fixture.endpoint = 'http://127.0.0.1:' + server.address().port;
    return fixture;
}

function canvasFor(task, reference) {
    const type = { image: 'ImageGenerate', chat: 'TextChat', video: 'VideoGenerate' }[task];
    const nodes = [{ id: 'movie', type, prompt, x: 420, y: 100 }];
    const connections = [];
    if (task === 'image') {
        nodes.push({ id: 'sink', type: 'ImagePreview', x: 900, y: 130 });
        connections.push({ id: 'out', type: 'image', from: { nodeId: 'movie', port: 'image' }, to: { nodeId: 'sink', port: 'image' } });
    }
    if (reference) {
        nodes.push({ id: 'source', type: 'ImageImport', x: 20, y: 120 });
        connections.push({ id: 'ref', type: 'image', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'movie', port: 'referenceImages' } });
    }
    return { nodes, connections };
}

async function importWorkflow({ click, waitFor, evaluate }, canvas) {
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = 'Wire';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent === "Wire"');
    // The workflow title updates before the modal finishes closing and releases shortcuts.
    await waitFor('![...document.querySelectorAll("[role=dialog], dialog[open]")].some(d => d.checkVisibility())');
    await evaluate(`(() => {
        const input = document.querySelector('#import-file');
        const transfer = new DataTransfer();
        transfer.items.add(new File([${JSON.stringify(JSON.stringify(canvas))}], 'wire.json', { type: 'application/json' }));
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const confirm = '#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]';
    await waitFor('!!document.querySelector(' + JSON.stringify(confirm) + ')');
    await click(confirm);
    await waitFor('document.body.innerText.includes("导入成功")');
    await waitFor('![...document.querySelectorAll("[role=dialog], dialog[open]")].some(d => d.checkVisibility())');
}

async function preview({ evaluate, waitFor }, click) {
    await evaluate("document.querySelector('#movie').dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, clientX:440, clientY:160 }))");
    await click('#context-menu-preview-request-body');
    await waitFor("document.querySelector('.node-request-body-preview-code code')?.checkVisibility()");
    const payload = await evaluate("JSON.parse(document.querySelector('.node-request-body-preview-code code').textContent)");
    await click('button[data-close-request-body-preview]');
    return payload;
}

async function inspectBody(call, edit) {
    const type = call.headers['content-type'];
    if (!edit) {
        assert.match(type, /^application\/json\b/);
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(call.bytes));
    }
    assert.match(type, /^multipart\/form-data; boundary=/);
    const fields = await new Response(call.bytes, { headers: { 'content-type': type } }).formData();
    const result = {};
    for (const [name, value] of fields) {
        assert.ok(!Object.hasOwn(result, name), 'duplicate field ' + name);
        if (typeof value === 'string') result[name] = value;
        else {
            assert.equal(value.type, 'image/png');
            assert.deepEqual(Buffer.from(await value.arrayBuffer()), red);
            result[name] = value.name;
        }
    }
    return result;
}

const matrix = routes.flatMap(route => route[0] === 'chat' || route[1] === 'google'
    ? [route, [...route, true]] : [route]);

for (const platform of ['Local', 'Web']) for (const [task, protocolId, modelId, path, reference] of matrix) {
    test(platform + ' canvas wire ' + protocolId + ' ' + path + (reference ? ' with reference' : ''), { timeout: 65000 }, async t => {
        const fixture = await supplier(t, task, protocolId);
        const { endpoint, calls } = fixture;
        const canvas = canvasFor(task, reference);
        const exercise = async app => {
            const { evaluate, waitFor } = app;
            const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
            await addFixtureModel(app, { endpoint, apikey: key, modelId, protocolId, task });
            if (platform === 'Web') await importWorkflow(app, canvas);
            if (task === 'video') {
                fixture.video = await makeVideo(app);
                await chooseVideoModel(app);
            } else {
                await click('#movie-model-picker summary');
                await click('#movie-model-picker [data-site]');
                await click('#movie-model-picker [data-choice]');
            }
            if (reference) {
                await evaluate(`(() => {
                    const input = document.querySelector('#source-file');
                    const files = new DataTransfer();
                    files.items.add(new File([Uint8Array.from(atob('${red.toString('base64')}'), c => c.charCodeAt(0))],
                        'red.png', { type: 'image/png' }));
                    input.files = files.files;
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                })()`);
                await waitFor('[...document.querySelectorAll("#source img")].some(i => i.complete && i.naturalWidth > 1)');
            }
            const plan = await preview(app, click);
            assert.equal(calls.length, 0);
            await evaluate("document.getElementById('canvas-container').focus({ preventScroll: true })");
            await pressKey(app, 'Enter', 'Enter', 2);
            if (task === 'chat') await waitFor(`document.querySelector('#movie-response')?.textContent.includes(${JSON.stringify(answer)})`);
            else if (task === 'image') await checkPreviewImage(app);
            else await verifyPlayback(app);
            const body = await inspectBody(calls[0], path === '/v1/images/edits');
            assert.deepEqual(calls.map(c => [c.method, c.path]), [
                ['POST', path], ...(task === 'video' ? [['GET', path + '/job-84'], ['GET', path + '/job-84/content']] : [])
            ]);
            for (const { headers, method, bytes } of calls) {
                assert.equal(headers.cookie, undefined);
                const google = protocolId.startsWith('google');
                assert.equal(headers.authorization, google ? undefined : 'Bearer ' + key);
                assert.equal(headers['x-goog-api-key'], google ? key : undefined);
                if (method === 'GET') assert.equal(bytes.length, 0);
            }
            assert.ok(!JSON.stringify([body, plan]).includes(key));
            assert.equal(plan.method, 'POST');
            assert.equal(plan.url, endpoint + path);
            assert.deepEqual(body, expectedBody(protocolId, modelId, reference));
            assert.deepEqual(plan.requestBody, expectedBody(protocolId, modelId, reference, true));
        };
        if (platform === 'Web') await withSite('/preview/', exercise);
        else await withAppBrowser({ ...canvas, models: [], providers: [], autoCheckUpdatesOnLoad: false }, exercise);
    });
}
