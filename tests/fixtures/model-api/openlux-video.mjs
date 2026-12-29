import { createServer } from 'node:http';
import { runWorkflowShortcut } from '../../helpers/workflow-run-shortcut.mjs';
import assert from 'node:assert/strict';
import { originals } from '../../helpers/image-first-integrated-fixture.mjs';

const seedance = '/api/v3/contents/generations/tasks';
export const videoCases = [
    { protocolId: 'openlux-muse', modelId: 'muse-video-2.0', path: '/v1/videos',
        params: { duration: '12s', size: '720x1280', referenceVideoUrls: 'https://media.invalid/boat.mp4' },
        expected: prompt => ({ model: 'muse-video-2.0', prompt, seconds: '12', size: '720x1280',
            reference_videos: ['https://media.invalid/boat.mp4'] }) },
    { protocolId: 'openlux-seedance', modelId: 'doubao-seedance-2-6-261215', path: seedance,
        params: { ratio: '9:16', resolution: '1080p', duration: '25', generate_audio: 'false', seed: '0' },
        expected: text => ({ model: 'doubao-seedance-2-6-261215', ratio: '9:16', resolution: '1080p',
            duration: 25, generate_audio: false, seed: 0, content: [{ type: 'text', text }] }) }
];

// Use the live controls so the test catches coercion and stale draft problems.
export async function setVideoParameters(app, params) {
    await app.evaluate(`(() => {
        for (const [id, value] of Object.entries(${JSON.stringify(params)})) {
            const control = document.getElementById('movie-param-' + id);
            control.value = value;
            if (control.value !== value) throw Error('Missing option ' + id);
            control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        }
    })()`);
}

export function connectVideoFixtures(nodes, connections, protocolId) {
    nodes.push({ id: 'photo', type: 'ImageImport', x: -280, y: 100 });
    connections.push({ id: 'reference', type: 'image', from: { nodeId: 'photo', port: 'image' },
        to: { nodeId: 'movie', port: protocolId === 'openlux-muse' ? 'image_1' : 'referenceImages' } });
}

export async function attachVideoReference(app) {
    await app.evaluate(`(async () => {
        const files = new DataTransfer();
        files.items.add(new File([await (await fetch('${originals[0]}')).blob()], 'red.png', { type: 'image/png' }));
        const input = document.querySelector('#photo-file');
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await app.waitFor("document.querySelector('#photo img')?.naturalWidth > 0");
}

export function expectedWithPhoto(expected, preview = false) {
    const url = preview ? '[已省略媒体数据]' : originals[0];
    if (expected.content) expected.content.push({ type: 'image_url', role: 'reference_image', image_url: { url } });
    else expected.input_reference = url;
    if (preview && expected.reference_videos) expected.reference_videos = ['[已省略资源地址]'];
    return expected;
}

export async function checkVideoPreview(app, expected) {
    await app.evaluate("document.getElementById('movie').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true,clientX:300,clientY:140}))");
    await app.evaluate("document.querySelector('#context-menu-preview-request-body').click()");
    await app.waitFor("document.querySelector('.node-request-body-preview-code code')?.checkVisibility()");
    const preview = await app.evaluate("JSON.parse(document.querySelector('.node-request-body-preview-code code').textContent)");
    assert.deepEqual(preview.requestBody, expectedWithPhoto(expected, true));
    await app.evaluate("document.querySelector('button[data-close-request-body-preview]').click()");
}

export async function verifyPlayback(app, selector = '#movie video') {
    await app.waitFor(`document.querySelector('${selector}')?.readyState >= 2`, 12000);
    const playback = await app.send('Runtime.evaluate', {
        expression: `document.querySelector('${selector}').play().catch(() => {})`, userGesture: true, awaitPromise: false
    });
    assert.ok(!playback.exceptionDetails, playback.exceptionDetails?.exception?.description);
    await app.waitFor(`document.querySelector('${selector}').currentTime > 0`);
}

export function localReferences(nodes, connections) {
    for (const [id, port, y] of [['clipIn', 'video', 90], ['soundIn', 'audio', 420]]) {
        nodes.push({ id, type: 'ImageImport', x: 30, y });
        connections.push({ id: id + 'edge', type: port, from: { nodeId: id, port }, to: { nodeId: 'movie', port } });
    }
}

export async function exerciseReferences(t, app, calls, body, reload) {
    const { evaluate, waitFor } = app;
    const uploads = [];
    const host = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'content-type,range');
        res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
        if (req.method === 'OPTIONS') return res.writeHead(204).end();
        assert.equal(req.headers.authorization, undefined);
        const signed = new URL(req.url, origin);
        assert.match(signed.pathname, /^\/test-bucket\/cainflow\/[a-f0-9]{64}\.mp4$/);
        assert.equal(signed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
        assert.match(signed.searchParams.get('X-Amz-Signature'), /^[a-f0-9]{64}$/);
        assert.ok(!req.url.includes('secret-local'));
        if (req.method === 'PUT') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            uploads.push(Buffer.concat(chunks));
            return res.writeHead(200).end();
        }
        if (!uploads.length) return res.writeHead(404).end();
        return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(uploads.at(-1));
    });
    await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
    t.after(() => { host.closeAllConnections(); host.close(); });
    const origin = 'http://127.0.0.1:' + host.address().port;
    const click = selector => evaluate(`document.querySelector('${selector}').click()`);
    await click('#btn-settings');
    await waitFor("document.querySelector('.object-storage summary')");
    await click('.object-storage summary');
    assert.deepEqual(await evaluate(`(() => {
        const field = name => document.querySelector('.object-storage [name='+name+']');
        const preset = field('preset');
        const regions = Array.from(preset.options).slice(1).map(option => {
            preset.value = option.value;
            preset.dispatchEvent(new Event('change'));
            return [field('endpoint').value, field('region').value, field('style').value];
        });
        preset.value = '';
        preset.dispatchEvent(new Event('change'));
        return regions;
    })()`), ['cn-east-1','cn-east-2','cn-north-1','cn-south-1','us-north-1','ap-southeast-1','ap-southeast-2','ap-southeast-3']
        .map(region => ['https://s3.' + region + '.qiniucs.com', region, 'path']));
    await evaluate(`Object.entries({endpoint:'${origin}',region:'auto',bucket:'test-bucket',accessKey:'example',secretKey:'secret-local'})
        .forEach(([name,value])=>document.querySelector('.object-storage [name='+name+']').value=value)`);
    await click('[data-storage-save]');
    await waitFor("document.querySelector('.object-storage [role=status]').textContent==='已启用'");
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('secret-local')"), false);
    await click('#settings-close');
    await evaluate(`void (async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 960; canvas.height = 540;
        const ctx = canvas.getContext('2d'), stream = canvas.captureStream(24), parts = [];
        const recorder = new MediaRecorder(stream, { mimeType: 'video/mp4;codecs=avc1.42001E' });
        recorder.ondataavailable = event => parts.push(event.data);
        const stopped = new Promise(resolve => recorder.onstop = resolve);
        recorder.start();
        for (let i = 0; i < 55; i++) {
            ctx.fillRect(i, 0, 20, 100);
            await new Promise(resolve => setTimeout(resolve, 43));
        }
        recorder.stop();
        await stopped;
        stream.getTracks().forEach(track => track.stop());
        const file = new File(parts, 'reference.mp4', { type: 'video/mp4' });
        const wav = new Uint8Array(44 + 80000), view = new DataView(wav.buffer);
        for (const [offset, tag] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) wav.set(new TextEncoder().encode(tag), offset);
        for (const [offset, value] of [[4,80036],[16,16],[20,65537],[24,16000],[28,32000],[32,1048578],[40,80000]]) view.setUint32(offset, value, true);
        for (const [id, media] of [['clipIn',file],['soundIn',new File([wav], 'sound.wav', {type:'audio/wav'})]]) {
            const input = document.getElementById(id + '-file'), transfer = new DataTransfer();
            transfer.items.add(media);
            input.files = transfer.files;
            input.dispatchEvent(new Event('change', { bubbles:true }));
        }
        window.fixtureVideoSize = file.size;
    })().catch(error => { window.fixtureVideoError = error.message; })`);
    await waitFor('window.fixtureVideoSize || window.fixtureVideoError');
    assert.equal(await evaluate('window.fixtureVideoError'), undefined);
    const size = await evaluate('window.fixtureVideoSize');
    const ready = "['clipIn','soundIn'].every(id=>document.querySelector('#'+id+' video')?.readyState>=1)";
    await waitFor(ready);
    await evaluate("document.getElementById('movie').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:350,clientY:120}))");
    await click('#context-menu-preview-request-body');
    await waitFor("document.querySelector('.node-request-body-preview-code code')?.checkVisibility()");
    const preview = await evaluate("document.querySelector('.node-request-body-preview-code code').textContent");
    assert.match(preview, /reference_video/);
    assert.match(preview, /reference_audio/);
    assert.equal(uploads.length + calls.length, 0);
    await click('button[data-close-request-body-preview]');
    await evaluate(runWorkflowShortcut);
    await verifyPlayback(app);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].length, size);
    const url = new URL(body().content.find(entry => entry.role === 'reference_video').video_url.url);
    assert.equal(url.origin, origin);
    assert.equal(url.searchParams.get('X-Amz-Expires'), '3600');
    assert.match(body().content.find(entry => entry.role === 'reference_audio').audio_url.url, /^data:audio\/wav;base64,UklGR/);
    assert.equal(body().generate_audio, true);
    await waitFor('document.getElementById("btn-stop").disabled');
    const count = calls.length;
    await reload(app);
    await waitFor(ready);
    await verifyPlayback(app);
    assert.equal(uploads.length, 1);
    assert.equal(calls.length, count);
}
