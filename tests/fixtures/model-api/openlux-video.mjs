import { createServer } from 'node:http';
import { runWorkflowShortcut } from '../../helpers/workflow-run-shortcut.mjs';
import assert from 'node:assert/strict';
import { key, nativeClick, openParameters, originals } from '../../helpers/image-first-integrated-fixture.mjs';
import { openNodeFailure } from '../../helpers/node-failure.mjs';

export async function checkRestoredVideoFailure(app) {
    await openNodeFailure(app, 'movie');
    const reason = await app.evaluate("document.getElementById('error-modal-msg').textContent");
    assert.match(reason, /Output length is limited to 15s/);
    assert.doesNotMatch(reason, /private-frame|test-private|test-web-video-secret|data:image/);
}

export async function checkVideoHeartbeat(app) {
    const badge = "document.querySelector('#movie .node-poll:not([hidden])')";
    await app.waitFor(`${badge}?.dataset.replies === '1'`);
    const time = "document.querySelector('#movie .node-execution-ribbon__detail').textContent";
    const first = await app.evaluate(time);
    assert.match(first, /^\d+\.\ds$/);
    await app.waitFor(`${time} !== ${JSON.stringify(first)}`);
    assert.equal(await app.evaluate("document.querySelectorAll('#movie .node-time-badge, #movie .node-execution-ribbon__detail').length"), 1);
    assert.match(await app.evaluate(badge + '.title'), /已收到 1 次轮询回复/);
}

const seedance = '/api/v3/contents/generations/tasks';
export const flashModel = 'doubao-seedance-2-6-flash-261215';
const durationRejection = { error: { code: 'InvalidParameter', param: 'duration',
    message: 'Output length is limited to 15s in first-frame mode. File: private-frame.png token=test-private' } };
export const localOriginal = `(() => {
    const info = { id: 'a'.repeat(32), name: 'private-frame.png', kind: 'image', mime: 'image/png', version: 'v1' };
    window.__cainflowDesktop = { chooseFileImport: async () => info, setTaskbarStatus() {}, clearTaskbarStatus() {} };
    const originalFetch = window.fetch.bind(window);
    window.fetch = (url, ...options) => {
        if (String(url).startsWith('/api/storage/file-imports/info?')) return Promise.resolve(Response.json(info));
        if (String(url).startsWith('/api/storage/file-imports/content?')) return originalFetch('${originals[0]}');
        return originalFetch(url, ...options);
    };
})()`;

async function importOriginalFrame(app) {
    await app.evaluate(`(async () => {
        const blob = await (await fetch('${originals[0]}')).blob();
        const file = new File([blob], 'private-frame.png', { type: 'image/png' });
        window.showOpenFilePicker = async () => [{ kind: 'file', getFile: async () => file }];
        document.querySelector('#photo .image-first-empty-action').click();
    })()`);
    await app.waitFor("document.querySelector('#photo [data-file-import-name]')?.textContent === 'private-frame.png'");
}

export const klingImageFlash = { protocolId: 'openlux-kling-image', modelId: 'kling-video-v4-flash', photoPort: 'image_1' };

export async function checkKlingOriginalPrompt(app, request) {
    await importOriginalFrame(app);
    await setVideoParameters(app, { duration: '20', resolution: '720p', prompt: '' });
    await app.evaluate(runWorkflowShortcut);
    await openNodeFailure(app, 'movie');
    const [message, detail] = await app.evaluate(`['#error-modal-msg', '#error-modal-detail']
        .map(selector => document.querySelector(selector).textContent)`);
    assert.equal(request(), undefined);
    assert.match(message, /请.*提示词/);
    assert.match(detail, /文件导入/);
    assert.doesNotMatch(message + detail, /未收到具体原因|private-frame|data:image|test-web-video-secret/);

    await app.evaluate("document.querySelector('#modal-error .modal-close').click()");
    await setVideoParameters(app, { prompt: '镜头缓慢推进' });
    await app.evaluate(runWorkflowShortcut);
    await verifyPlayback(app);
    assert.deepEqual(request(), { model_name: klingImageFlash.modelId, prompt: '镜头缓慢推进',
        duration: 20, resolution: '720p', image: originals[0].split(',')[1] });
}

export async function checkDurationRejection(app, fixture, request) {
    await importOriginalFrame(app);
    await setVideoParameters(app, { duration: '5', resolution: '720p', ratio: '9:16' });
    await app.evaluate(runWorkflowShortcut);
    await verifyPlayback(app);
    await app.waitFor('document.querySelector("#btn-stop").disabled');
    await checkPlaybackControls(app);
    assert.equal(request().duration, 5);
    fixture.rejection = durationRejection;
    await setVideoParameters(app, { duration: '30' });
    await app.evaluate(runWorkflowShortcut);
    await app.waitFor("document.querySelector('#movie.error .node-failure-indicator:not(.hidden)')");
    const failure = await app.evaluate(`(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const card = document.getElementById('movie');
        const markers = [...card.querySelectorAll('.node-failure-indicator,.node-card-run-status,.node-execution-ribbon,.node-failure-summary,.node-lod-status-card')]
            .filter(el => el.checkVisibility());
        const button = card.querySelector('.node-failure-indicator');
        const r = button.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        button.focus();
        return { labels: markers.map(el => el.textContent.trim()), reachable: button.contains(hit),
            focused: document.activeElement === button, autoOpened: !!document.querySelector('#modal-error.active') };
    })()`);
    assert.deepEqual(failure, { labels: ['失败'], reachable: true, focused: true, autoOpened: false });
    await key(app, 'Enter');
    await app.waitFor("document.querySelector('#modal-error.active')");
    const [msg, detail, title] = await app.evaluate(`['#error-modal-msg', '#error-modal-detail', '#movie .node-failure-indicator']
        .map((sel,i) => i === 2 ? document.querySelector(sel).title : document.querySelector(sel).textContent)`);
    assert.equal(request()?.duration, 30, msg + ' ' + title);
    assert.ok(request().content.some(item => item.image_url?.url === originals[0]));
    assert.ok(msg.includes('Output length is limited to 15s in first-frame mode.'), msg);
    assert.equal(title, '查看失败原因');
    assert.match(detail, /400/);
    assert.match(detail, /InvalidParameter/);
    assert.match(detail, /duration/);
    assert.match(detail, /Output length is limited to 15s/);
    const copied = await app.evaluate(`(() => {
        let copied = '';
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { copied = text; } } });
        document.getElementById('btn-copy-error').click();
        return copied;
    })()`);
    assert.ok(copied.includes(msg) && copied.includes(detail));
    assert.doesNotMatch(copied + title, /private-frame|test-private|test-web-video-secret|data:image|处理原文件输入失败/);
}

// Start from an empty provider list on both Local and Web. Fixture secrets stay on loopback.
export async function addFixtureModel({ evaluate, waitFor }, { endpoint, apikey, modelId, protocolId, task, remember = true }) {
    assert.equal(new URL(endpoint).hostname, '127.0.0.1');
    assert.ok(['chat', 'image', 'video'].includes(task));
    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await click('#btn-settings');
    await click('#btn-add-provider');
    if (!remember) await click('#remember-provider-key');
    await evaluate(`(() => {
        for (const [field, value] of Object.entries(${JSON.stringify({name: 'Test', endpoint, apikey})})) {
            const input = document.querySelector('#provider-connection [data-field='+field+']');
            input.value=value;
            input.dispatchEvent(new Event('input', { bubbles:true }));
            input.dispatchEvent(new Event('blur'));
        }
    })()`);
    await waitFor('document.querySelector("[data-field=apikey]")?.readOnly');
    await click('#btn-add-model');
    await waitFor('!!document.querySelector("#manual-model-id")');
    await evaluate(`(() => {
        const input = document.querySelector('#manual-model-id');
        input.value = ${JSON.stringify(modelId)};
        input.dispatchEvent(new Event('blur'));
    })()`);
    const ready = 'document.querySelector("#models-list").getAttribute("aria-busy")==="false"';
    await waitFor(ready);
    const checkbox = 'input[data-task=' + task + ']';
    if (!await evaluate(`document.querySelector('${checkbox}').checked`)) await click(checkbox);
    await waitFor(ready);
    await evaluate(`(() => {
        const control = document.querySelector('select[data-task=${task}]');
        control.value = ${JSON.stringify(protocolId)};
        control.dispatchEvent(new Event('change'));
    })()`);
    await waitFor(ready);
    assert.equal(await evaluate(`document.querySelector('select[data-task=${task}]').value`), protocolId);
    await click('#settings-close');
}

export function addVideoModel(app, options) {
    return addFixtureModel(app, { ...options, task: 'video' });
}

export async function chooseVideoModel({ evaluate }) {
    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await evaluate("document.getElementById('movie').click()");
    await click('#image-parameter-panel [data-parameter-group-toggle=model]');
    await click('#movie-model-picker summary');
    await click('#movie-model-picker [data-site]');
    await click('#movie-model-picker [data-choice]');
    await evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
}

const museCase = { protocolId: 'openlux-muse', modelId: 'muse-video-2.0', path: '/v1/videos', photoPort: 'image_1',
    params: { duration: '12s', size: '720x1280', referenceVideoUrls: 'https://media.invalid/boat.mp4' },
    expected: prompt => ({ model: 'muse-video-2.0', prompt, seconds: '12', size: '720x1280',
        reference_videos: ['https://media.invalid/boat.mp4'] }) };
export const seedanceCase = { protocolId: 'openlux-seedance', modelId: 'doubao-seedance-2-6-261215', path: seedance, photoPort: 'referenceImages',
    params: { ratio: '9:16', resolution: '1080p', duration: '25', generate_audio: 'false', seed: '0' },
    expected: text => ({ model: 'doubao-seedance-2-6-261215', ratio: '9:16', resolution: '1080p',
        duration: 25, generate_audio: false, seed: 0, content: [{ type: 'text', text }] }) };
const kling = '/kling/v1/videos/';
const clip = 'https://media.invalid/dance.mp4';
export const videoCases = [museCase, seedanceCase,
    { protocolId: 'openlux-kling-text', modelId: 'kling-video-v4.5-preview', path: kling + 'text2video',
        params: { duration: '45', ratio: '4:3', resolution: '480p' },
        expected: prompt => ({ model_name: 'kling-video-v4.5-preview', prompt, duration: 45, aspect_ratio: '4:3', resolution: '480p' }) },
    { protocolId: 'openlux-kling-image', modelId: 'kling-v3', path: kling + 'image2video', photoPort: 'image_1',
        params: { duration: '12', mode: 'pro', sound: 'on', negative_prompt: 'blur' },
        expected: prompt => ({ model_name: 'kling-v3', prompt, duration: 12, mode: 'pro', sound: 'on', negative_prompt: 'blur' }) },
    { protocolId: 'openlux-kling-omni', modelId: 'kling-video-v4-flash', path: kling + 'omni-video', photoPort: 'referenceImages',
        params: { duration: '20', ratio: 'adaptive', referenceVideoUrls: clip },
        expected: prompt => ({ model_name: 'kling-video-v4-flash', prompt, duration: 20, aspect_ratio: 'adaptive',
            mode: 'std', video_list: [{ video_url: clip, refer_type: 'feature' }] }) },
    { protocolId: 'openlux-kling-motion', modelId: 'kling-v2-6', path: kling + 'motion-control', photoPort: 'image_1',
        params: { mode: 'pro', character_orientation: 'image', keep_original_sound: 'no', referenceVideoUrls: clip },
        expected: prompt => ({ model_name: 'kling-v2-6', prompt, mode: 'pro', character_orientation: 'image',
            keep_original_sound: 'no', video_url: clip }) }
];

export function klingReply(id, url) {
    return { code: 0, message: 'SUCCEED', data: { task_id: id, task_status: url ? 'succeed' : 'submitted',
        ...(url && { task_result: { videos: [{ id: 'asset', url }] } }) } };
}

// Use the live controls so the test catches coercion and stale draft problems.
export async function setVideoParameters(app, params) {
    const remaining = { ...params };
    if (params.ratio && params.resolution) {
        await openParameters(app, 'movie', 'size');
        for (const key of ['ratio', 'resolution']) {
            const selector = '#movie-param-' + key + ' + .node-select .image-size-choices [data-value="' + params[key] + '"]';
            const button = 'document.querySelector(' + JSON.stringify(selector) + ')';
            if (!await app.evaluate(button)) {
                const wrapper = '#movie-param-' + key + ' + .node-select ';
                await app.evaluate("document.querySelector('" + wrapper + ".node-select-trigger').click()");
                const option = wrapper + '.node-select-option[data-value="' + params[key] + '"]';
                const item = 'document.querySelector(' + JSON.stringify(option) + ')';
                await app.waitFor(item + '?.checkVisibility()');
                await app.evaluate(item + '.click()');
                assert.equal(await app.evaluate("document.getElementById('movie-param-" + key + "').value"), params[key]);
                delete remaining[key];
                continue;
            }
            assert.ok(await app.evaluate(button + '?.checkVisibility()'), key);
            await app.evaluate(button + '.click()');
            assert.equal(await app.evaluate(button + '.getAttribute("aria-pressed")'), 'true');
            delete remaining[key];
        }
        assert.ok(await app.evaluate("document.querySelector('#movie-param-ratio + .node-select .node-select-trigger').checkVisibility()"));
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
    }
    await app.evaluate(`(() => {
        for (const [id, value] of Object.entries(${JSON.stringify(remaining)})) {
            const control = document.getElementById('movie-param-' + id);
            control.value = value;
            if (control.value !== value) throw Error('Missing option ' + id);
            control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        }
    })()`);
}

export function connectVideoFixtures(nodes, connections, port) {
    nodes.push({ id: 'photo', type: 'ImageImport', x: -280, y: 100 });
    connections.push({ id: 'reference', type: 'image', from: { nodeId: 'photo', port: 'image' },
        to: { nodeId: 'movie', port } });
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
    await openParameters(app, 'movie', 'model');
    assert.ok(await app.evaluate("document.querySelector('#movie.image-first-card.node-video-generate') !== null"));
    assert.ok(await app.evaluate("document.getElementById('movie-model-settings-heading').checkVisibility()"));
    await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
}

export function expectedWithPhoto(expected, preview = false) {
    const url = preview ? '[已省略媒体数据]' : originals[0];
    if (expected.model_name) {
        const raw = preview ? url : url.split(',')[1];
        if (expected.character_orientation) expected.image_url = url;
        else if (expected.video_list) expected.image_list = [{ image_url: raw }];
        else if (expected.model_name === 'kling-v3') expected.image = raw;
        if (preview && expected.video_url) expected.video_url = '[已省略资源地址]';
        if (preview && expected.video_list) expected.video_list[0].video_url = '[已省略资源地址]';
        return expected;
    }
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

async function checkPlaybackControls(app) {
    await app.waitFor("Number.isFinite(document.querySelector('#movie video').duration)");
    const controls = await app.evaluate(`(async () => {
        const root = document.querySelector('#movie .node-video-result-field');
        const v = root.querySelector('video');
        const button = action => root.querySelector('[data-playback=' + action + ']');
        if (!v.paused) button('play').click();
        button('mute').click();
        button('speed').click();
        button('loop').click();
        const slider = root.querySelector('.video-scrubber input');
        slider.value = '500';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        if (v.seeking) await new Promise(resolve => v.addEventListener('seeked', resolve, { once: true }));
        const result = [v.controls, v.paused, v.muted, v.playbackRate, v.loop,
            Math.abs(v.currentTime - v.duration / 2) < .04, !slider.disabled && slider.checkVisibility(),
            root.querySelector('.video-transport').scrollWidth <= root.querySelector('.video-transport').clientWidth];
        button('loop').click();
        button('mute').click();
        v.playbackRate = 1;
        return result;
    })()`);
    assert.deepEqual(controls, [false, true, true, 1.25, true, true, true, true]);
    // WebViews can advertise fullscreen support and still reject the request.
    const player = "document.querySelector('#movie .node-video-result-field')";
    await app.evaluate(`(() => {
        const root = ${player};
        root.requestFullscreen = async () => { throw new TypeError('not granted'); };
        root.querySelector('[data-playback=full]').click();
        delete root.requestFullscreen;
    })()`);
    await app.waitFor(player + ".matches(':popover-open')");
    assert.equal(await app.evaluate(`${player}.offsetWidth === innerWidth && ${player}.offsetHeight === innerHeight`), true);
    for (const type of ['keyDown', 'keyUp']) {
        await app.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    await app.waitFor('!' + player + ".matches(':popover-open')");

    // Click the rendered picture after selecting another node, not the card wrapper.
    await openParameters(app, 'photo');
    await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
    await app.waitFor("!document.querySelector('#movie.selected') && document.querySelector('#image-parameter-panel').hidden");
    await nativeClick(app, '#movie video');
    await app.waitFor("document.querySelector('#movie.selected') && document.querySelector('#image-parameter-panel:not([hidden])[data-node-id=movie]')");
    assert.equal(await app.evaluate("document.querySelector('#movie video').paused"), true, 'selection does not start playback');
    await nativeClick(app, '#movie video');
    await app.waitFor("!document.querySelector('#movie video').paused");
    await app.evaluate("document.querySelector('#movie video').pause()");
}

export async function verifyPlayback(app, selector = '#movie video') {
    await app.waitFor(`document.querySelector('${selector}')?.readyState >= 2`, 12000);
    const playback = await app.send('Runtime.evaluate', {
        expression: selector === '#movie video'
            ? `(() => {
                const v = document.querySelector('#movie video');
                if (v.paused) document.querySelector('#movie [data-playback=play]').click();
            })()`
            : `document.querySelector('${selector}').play()`, userGesture: true, awaitPromise: true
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
    const uploads = [], reads = [];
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
        reads.push(signed.searchParams);
        if (!uploads.length) return res.writeHead(404).end();
        return res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(uploads.at(-1));
    });
    await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
    t.after(() => { host.closeAllConnections(); host.close(); });
    const origin = 'http://127.0.0.1:' + host.address().port;
    const click = async selector => {
        if (!selector.startsWith('.object-storage') && !selector.startsWith('[data-storage-')) {
            return evaluate(`document.querySelector('${selector}').click()`);
        }
        const target = JSON.stringify(selector);
        await evaluate(`document.querySelector(${target}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
        const point = `(() => {
            const el = document.querySelector(${target});
            const rect = el.getBoundingClientRect();
            const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
            return el.contains(document.elementFromPoint(x,y)) && !el.disabled && {x,y};
        })()`;
        await waitFor(point);
        const { x, y } = await evaluate(point);
        for (const type of ['mousePressed','mouseReleased']) {
            await app.send('Input.dispatchMouseEvent', { type, x, y, button:'left', clickCount:1 });
        }
    };
    await click('#btn-settings');
    const available = "document.querySelector('.object-storage:not([aria-busy]) summary')";
    await waitFor(available);
    const web = await evaluate("window.__cainflowRuntime?.target === 'web'");
    const edit = async fields => {
        for (const [name, text] of Object.entries(fields)) {
            await evaluate(`document.querySelector('.object-storage [name=${name}]').select()`);
            await app.send('Input.insertText', { text });
        }
    };
    const status = value => waitFor(`document.querySelector('.object-storage:not([aria-busy]) [role=status]')?.textContent === '${value}'`);
    const submit = async () => {
        await click('[data-storage-save]');
        await waitFor(available);
    };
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
    assert.equal(await evaluate("document.querySelector('.object-storage [name=remember]')?.checked ?? false"), web);
    await edit({ endpoint:origin, region:'auto', bucket:'test-bucket', accessKey:'example', secretKey:'secret-local', token:'session-local' });
    await submit();
    await status('已启用');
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

    // Reloaded configuration must actually sign the next canvas run without credentials being entered again.
    const before = reads.length;
    await evaluate(runWorkflowShortcut);
    await waitFor('!document.getElementById("btn-stop").disabled');
    await waitFor('document.getElementById("btn-stop").disabled');
    assert.ok(calls.length > count);
    assert.ok(reads.length > before);
    assert.equal(reads.at(-1).get('X-Amz-Security-Token'), 'session-local');
    assert.match(reads.at(-1).get('X-Amz-Credential'), /^example\//);
    assert.equal(uploads.length, 1);
    const snapshot = web ? await evaluate(`(async () => {
        const { openWebDocuments } = await import('./js/services/web-documents.js');
        const { createWebWorkflows } = await import('./js/services/web-workflows.js');
        const db = await openWebDocuments(window.__cainflowRuntime.siteId);
        return createWebWorkflows(db).workflowServices.loadWorkflowFromFile('Video');
    })()`) : await evaluate("fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value)");
    assert.ok(snapshot.nodes.some(node => node.id === 'movie'));
    assert.doesNotMatch(JSON.stringify(snapshot), /secret-local|session-local|X-Amz-Signature/);
    await click('#btn-settings');
    await status('已启用');
    await click('.object-storage summary');
    assert.equal(await evaluate("document.querySelector('.object-storage [name=secretKey]').value"), '');
    assert.equal(await evaluate("document.querySelector('.object-storage [name=bucket]').value"), 'test-bucket');
    await edit({ endpoint:origin.replace('127.0.0.1', 'localhost') });
    await submit();
    await waitFor("document.querySelector('.object-storage output').textContent.includes('重新填写')");
    await edit({ endpoint:origin, ttl:'30' });
    await submit();
    await status('已启用');
    await click('.object-storage summary');
    await edit({ accessKey:'new-key', secretKey:'updated-local', token:'temp-session' });
    if (web) await click('.object-storage [name=remember]');
    await submit();
    await status(web ? '已启用，仅当前页面' : '已启用');
    await click('#settings-close');
    await reload(app);
    await click('#btn-settings');
    await status(web ? '需重新填写密钥' : '已启用');
    await click('.object-storage summary');
    if (!web) {
        await click('[data-storage-forget]');
        await status('需重新填写密钥');
    }
    assert.equal(await evaluate("document.querySelector('.object-storage [name=ttl]').value"), '30');
    await click('[data-storage-clear]');
    await status('未启用');
    assert.equal(await evaluate("document.querySelector('.object-storage [name=endpoint]').value"), '');
}
