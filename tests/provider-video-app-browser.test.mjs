import { openNodeFailure } from './helpers/node-failure.mjs';
import { klingReply, addVideoModel, chooseVideoModel, seedanceCase, videoCases, setVideoParameters, checkVideoPreview, expectedWithPhoto,
    connectVideoFixtures, attachVideoReference, verifyPlayback, localReferences, exerciseReferences } from './fixtures/model-api/openlux-video.mjs';
import { openParameters } from './helpers/image-first-integrated-fixture.mjs';
import { flashModel, localOriginal, checkDurationRejection, checkRestoredVideoFailure, checkVideoHeartbeat,
    klingImageFlash, checkKlingOriginalPrompt } from './fixtures/model-api/openlux-video.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { protocolCatalog } from '../js/features/model-api/index.js';
import { expectToastDuring, reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
import { restartMediaApp } from './helpers/media-restart.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const saved = "fetch('/api/storage/documents/session').then(r => r.json()).then(doc => doc.value)";
const prompt = '湖面上的帆船';
const protocol = 'veo-openai';

async function site(t, id, calls, fixture) {
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
        const authorized = req.headers.authorization === 'Bearer fixture-' + id;
        calls.push({ id, path: req.url, method: req.method, authorized, body });
        if (req.url === '/result.webm') {
            res.setHeader('Access-Control-Allow-Origin', '*');
            assert.equal(req.headers.authorization, undefined);
            return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(fixture.video);
        }
        if (req.method === 'GET' && req.url.startsWith('/api/v3/')) {
            return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
                id: id + '-task', status: 'succeeded', content: { video_url: 'http://127.0.0.1:' + server.address().port + '/result.webm' }
            }));
        }
        if (!authorized) return res.writeHead(401).end();
        if (req.url.startsWith('/kling/')) {
            const url = 'http://127.0.0.1:' + server.address().port + '/result.webm';
            return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(klingReply(id + '-task', body ? null : url)));
        }
        if (body && fixture.rejection) return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify(fixture.rejection));
        if (body && fixture.disconnect) return req.socket.destroy();
        if (body && fixture.missingId) return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        if (req.url === '/v1/videos/' + id + '-task/content') {
            if (fixture.expired) return res.writeHead(410).end();
            return res.writeHead(200, { 'content-type': 'video/webm' }).end(fixture.video);
        }
        const reject = id === 'a' && body?.duration === '10s';
        res.writeHead(reject ? 400 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reject ? { error: { message: '10s unsupported token=hidden' } }
            : { id: id + '-task', status: body || fixture.queued ? 'queued' : 'completed' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { id, name: 'Site ' + id, type: 'openai', endpoint: 'http://127.0.0.1:' + server.address().port,
        apikey: 'fixture-' + id };
}

test('Local Kling original frame reports a missing prompt before submission', async t => {
    const calls = [], fixture = {};
    const { endpoint, apikey } = await site(t, 'a', calls, fixture);
    const nodes = [{ type: 'VideoGenerate', id: 'movie', prompt: '', x: 150, y: 100 }];
    const connections = [];
    connectVideoFixtures(nodes, connections, klingImageFlash.photoPort);
    await withAppBrowser({ nodes, models: [], providers: [], connections, autoCheckUpdatesOnLoad: false }, async app => {
        await addVideoModel(app, { endpoint, apikey, ...klingImageFlash });
        await chooseVideoModel(app);
        fixture.video = await makeVideo(app);
        await checkKlingOriginalPrompt(app, () => calls.find(c => c.body)?.body);
    }, { initScript: localOriginal });
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
});

test('Local reports rejected duration with an original image on the canvas', { timeout: 45000 }, async t => {
    const calls = [];
    const fixture = {};
    const providers = [await site(t, 'a', calls, fixture)];
    const models = [{ id: 'avideo', name: flashModel, modelId: flashModel, providerId: 'a', providerIds: ['a'],
        taskType: 'video', providerModelId: 'local-a', protocolId: 'openlux-seedance', protocol: 'ark-video' }];
    const nodes = [{ type: 'VideoGenerate', id: 'movie', prompt, x: 150, y: 100, apiConfigId: 'avideo', providerId: 'a' }];
    const connections = [];
    connectVideoFixtures(nodes, connections, 'image_1');
    await withAppBrowser({ nodes, models, providers, connections, autoCheckUpdatesOnLoad: false }, async app => {
        fixture.video = await makeVideo(app);
        await checkDurationRejection(app, fixture, () => calls.findLast(c => c.body)?.body);
        await reloadAppBrowser(app);
        await checkRestoredVideoFailure(app);
    }, { initScript: localOriginal });
    assert.equal(calls.filter(c => c.method === 'POST').length, 2);
});

async function makeVideo(app) {
    return Buffer.from(await app.evaluate(`(async () => {
        const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
        const stream = canvas.captureStream(15), parts = [];
        const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
        recorder.ondataavailable = e => parts.push(e.data);
        const stopped = new Promise(resolve => recorder.onstop = resolve);
        recorder.start();
        for (let i = 0; i < 10; i++) {
            context.fillStyle = 'hsl(' + i * 30 + ' 65% 55%)';
            context.fillRect(0, 0, 300, 150);
            await new Promise(resolve => setTimeout(resolve, 75));
        }
        recorder.stop();
        await stopped;
        stream.getTracks().forEach(t => t.stop());
        return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()));
    })()`));
}

async function withVideoSites(t, run) {
    const calls = [], fixture = {};
    const providers = await Promise.all(['a','b'].map(id => site(t, id, calls, fixture)));
    const models = providers.flatMap(({ id }) => ['image','video'].map(taskType => ({
        id: id + taskType, name: 'Shared', modelId: 'Shared', taskType, providerId: id, providerIds: [id],
        providerModelId: 'local-' + id, protocol: taskType === 'video' ? protocol : 'openai',
        protocolId: taskType === 'video' ? protocol : 'openai'
    })));
    const nodes = [{ type: 'VideoGenerate', id: 'movie', prompt, x: 150, y: 100, apiConfigId: 'avideo', providerId: 'a' }];
    await withAppBrowser({ nodes, connections: [], models, providers, autoRetry: true, maxRetries: 2,
        autoCheckUpdatesOnLoad: false }, app => run({ app, fixture, calls, providers }));
}

async function openVideoPicker(app) {
    await openParameters(app, 'movie', 'model');
    await app.evaluate(`(() => {
        const picker = document.getElementById('movie-model-picker');
        if (!picker.open) picker.querySelector('summary').click();
    })()`);
}

test('Local rejects a text body labeled as WebM without resubmitting the video', {
    skip: process.platform !== 'win32', timeout: 60000
}, t => withVideoSites(t, async ({ app, fixture, calls }) => {
    fixture.video = Buffer.from('not a video');
    await openParameters(app, 'movie');
    await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').click()");
    await app.waitFor(saved + '.then(s => s.nodes[0].mediaTaskBinding?.acquisition === "failed")');
    await openNodeFailure(app, 'movie');
    await app.waitFor('document.body.innerText.includes("不是有效视频")');
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
    assert.equal(calls.filter(c => c.path.endsWith('/content')).length, 1);
}));

test('queued video survives a local stop and restart, refreshes a failed download only on the original site', {
    skip: process.platform !== 'win32', timeout: 60000
}, t => withVideoSites(t, async ({ app, fixture, calls }) => {
    fixture.video = await makeVideo(app);
    fixture.queued = true;
    const click = id => app.evaluate(`document.getElementById('${id}').click()`);
    const read = () => app.evaluate(saved + '.then(s => s.nodes[0])');
    const task = saved + '.then(s => s.nodes[0].mediaTaskBinding)';
    await openParameters(app, 'movie');
    await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').click()");
    await app.waitFor(task + '.then(t => t?.generation === "queued" && t.counts.poll === 1)');
    await checkVideoHeartbeat(app);
    await click('btn-stop');
    await app.waitFor("!document.querySelector('#movie .node-poll')");
    await app.waitFor(task + '.then(t => t?.localStatus === "interrupted")');
    const stopped = await read();
    assert.match(stopped.videoStatusText, /计费/);
    assert.equal(stopped.mediaTaskBinding.remoteStatus, 'queued');
    await openVideoPicker(app);
    await app.evaluate("document.querySelector('#movie-model-picker [data-site=b]').click()");
    await app.evaluate("document.querySelector('#movie-model-picker [data-choice=bvideo]').click()");
    await restartMediaApp(app);
    assert.equal((await read()).providerId, 'b');
    assert.deepEqual((await read()).mediaTaskBinding, stopped.mediaTaskBinding);
    assert.equal(calls.length, 2);
    fixture.queued = false;
    fixture.expired = true;
    await click('movie-resume-video');
    await app.waitFor(task + '.then(t => t?.acquisition === "failed")');
    assert.ok(!(await app.evaluate(saved)).models.some(m => m.lastSuccess));
    fixture.expired = false;
    await reloadAppBrowser(app);
    await app.waitFor('document.querySelector("#movie-video-recovery")?.open && document.querySelector("#movie-video-status").textContent.includes("恢复原任务")');
    await click('movie-resume-video');
    await app.waitFor(task + '.then(t => t?.publication === "completed")', 15000);
    const restored = await read();
    assert.equal(restored.providerId, 'b');
    for (const key of ['providerId', 'deploymentId', 'revision', 'protocol', 'remoteTaskId', 'localTaskId', 'executionId', 'index']) {
        assert.equal(restored.mediaTaskBinding[key], stopped.mediaTaskBinding[key], key);
    }
    assert.deepEqual(restored.mediaTaskBinding.counts, { generation: 1, poll: 3, download: 2 });
    assert.equal(restored.mediaTaskBinding.assetId, restored.videoAssetKey);
    assert.deepEqual((await app.evaluate(saved)).models.filter(m => m.lastSuccess).map(m => m.id), ['avideo']);
    await reloadAppBrowser(app);
    await expectToastDuring(app, '未重复运行下游节点', () => click('movie-resume-video'));
    assert.deepEqual((await read()).mediaTaskBinding, restored.mediaTaskBinding);
    assert.ok(calls.every(c => c.id === 'a' && c.authorized));
    assert.deepEqual(calls.map(c => c.path), ['/v1/videos', '/v1/videos/a-task',
        '/v1/videos/a-task', '/v1/videos/a-task/content', '/v1/videos/a-task', '/v1/videos/a-task/content']);

    // A new submission on B loses its acknowledgement. The old asset still belongs to A.
    fixture.missingId = true;
    await app.evaluate(runWorkflowShortcut);
    await app.waitFor(task + '.then(t => t?.generation === "unknown")');
    await reloadAppBrowser(app);
    const unknown = await read();
    assert.equal(unknown.videoId, '');
    assert.equal(unknown.mediaTaskBinding.providerId, 'b');
    assert.equal(unknown.mediaTaskBinding.remoteTaskId, undefined);
    assert.deepEqual(unknown.mediaTaskBinding.earlier, [restored.mediaTaskBinding]);
    assert.equal(unknown.videoAssetKey, restored.videoAssetKey);
    assert.equal(await app.evaluate(`fetch('/api/storage/assets/' + encodeURIComponent('${unknown.videoAssetKey}')).then(r=>r.blob()).then(b=>b.size)`),
        fixture.video.length);
    assert.ok(await app.evaluate("document.getElementById('movie-resume-video').disabled"));
    assert.deepEqual(calls.slice(6).map(c => [c.id, c.method, c.authorized]), [['b', 'POST', true]]);
}));

test('lost and incomplete video acknowledgements remain unpollable through restart', {
    skip: process.platform !== 'win32', timeout: 60000
}, t => withVideoSites(t, async ({ app, fixture, calls }) => {
    for (const delivery of ['possibly_sent', 'response_received']) {
        fixture.disconnect = delivery === 'possibly_sent';
        fixture.missingId = !fixture.disconnect;
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(saved + `.then(s => s.nodes[0].mediaTaskBinding?.delivery === '${delivery}')`);
        const before = (await app.evaluate(saved)).nodes[0];
        const task = before.mediaTaskBinding;
        assert.equal(task.generation, 'unknown');
        assert.equal(task.remoteTaskId, undefined);
        assert.equal(task.providerId, 'a');
        assert.ok(task.localTaskId && task.executionId && task.revision);
        assert.match(before.videoStatusText, /计费/);
        await restartMediaApp(app);
        const after = await app.evaluate(saved);
        assert.deepEqual(after.nodes[0].mediaTaskBinding, task);
        assert.ok(!after.models.some(m => m.lastSuccess));
        assert.ok(await app.evaluate("document.getElementById('movie-resume-video').disabled"));
        assert.doesNotMatch(JSON.stringify(task), /fixture-|Bearer /);
    }
    assert.deepEqual(calls.map(c => [c.id, c.method, c.authorized]), [['a','POST',true], ['a','POST',true]]);
}));

test('both video models retain protocol options across floating and docked editors and deliver only on the selected site', {
    skip: process.platform !== 'win32', timeout: 90000
}, async t => {
    await withVideoSites(t, async ({ app, fixture, calls, providers }) => {
        fixture.video = await makeVideo(app);
        const click = selector => app.evaluate(`document.querySelector('${selector}').click()`);
        const duration = "document.getElementById('movie-param-duration')";
        const menu = '#movie-param-duration + .node-select';
        const selectDuration = async value => {
            await openParameters(app, 'movie', 'size');
            await click(menu + ' .node-select-trigger');
            await click(menu + ' [data-value="' + value + '"]');
        };
        const choices = async () => {
            await openParameters(app, 'movie', 'size');
            await click(menu + ' .node-select-trigger');
            const result = await app.evaluate(`[...document.querySelectorAll('${menu} [data-value]')].filter(o=>o.checkVisibility()).map(o=>o.dataset.value)`);
            await click(menu + ' .node-select-trigger');
            return result;
        };
        const preview = async () => {
            const count = calls.length;
            await app.evaluate("document.getElementById('movie').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true,clientX:300,clientY:140}))");
            await click('#context-menu-preview-request-body');
            await app.waitFor("document.querySelector('.node-request-body-preview-code code')?.checkVisibility()");
            const plan = await app.evaluate("JSON.parse(document.querySelector('.node-request-body-preview-code code').textContent)");
            await click('button[data-close-request-body-preview]');
            assert.equal(calls.length, count);
            assert.doesNotMatch(JSON.stringify(plan), /fixture-|Bearer /);
            return plan;
        };
        const expected = protocolCatalog.get(protocol).parameters.seconds.map(n => n + 's');
        const choose = async id => {
            await openVideoPicker(app);
            assert.ok(await app.evaluate(`document.querySelector('#movie-model-picker [data-site=${id}]').checkVisibility()`));
            await click('#movie-model-picker [data-site=' + id + ']');
            assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#movie-model-picker [data-choice]')].map(o=>o.dataset.choice)"), [id + 'video']);
            await click('#movie-model-picker [data-choice=' + id + 'video]');
            assert.deepEqual(await choices(), expected);
        };
        await click('#movie');
        const themes = await app.evaluate("[...document.querySelectorAll('.theme-menu-item[data-theme-id]')].map(e=>e.dataset.themeId)");
        assert.ok(themes.length >= 7);
        for (const theme of themes) {
            await click('.theme-menu-item[data-theme-id="' + theme + '"]');
            for (const mode of ['normal','docked']) {
                const button = '[data-video-editor=' + mode + ']';
                await openParameters(app, 'movie', 'more');
                await click(button);
                await openParameters(app, 'movie', 'size');
                assert.deepEqual(await app.evaluate(`(() => {
                    const field = document.querySelector('${menu} .node-select-trigger');
                    return [field.closest('#image-parameter-panel')?.dataset.mode, field.checkVisibility(), getComputedStyle(field).height];
                })()`), [mode, true, '32px'], theme);
                await click('#image-parameter-panel [data-parameter-action=close]');
                assert.ok(await app.evaluate(`!${duration}.checkVisibility()`), theme);
            }
        }
        await app.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 760, deviceScaleFactor: 1, mobile: false });
        for (const mode of ['normal','docked']) {
            await openParameters(app, 'movie', 'more');
            await click('[data-video-editor=' + mode + ']');
            await choose('b');
            await choose('a');
        }
        await selectDuration('10s');
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: 1, mobile: false });
        const refused = await preview();
        assert.deepEqual(calls, []);
        await app.evaluate(runWorkflowShortcut);
        await openNodeFailure(app, 'movie');
        await app.waitFor("document.body.innerText.includes('10s unsupported') && document.getElementById('btn-stop').disabled");
        assert.doesNotMatch(await app.evaluate('document.body.innerText'), /token=hidden|fixture-/);
        await app.evaluate("document.querySelector('#modal-error .modal-close').click()");
        assert.deepEqual(await choices(), expected);
        assert.equal(await app.evaluate(duration + '.value'), '10s');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].body.duration, '10s');
        assert.deepEqual(calls[0].body, refused.requestBody);
        assert.ok(!(await app.evaluate(saved)).models.some(m => m.lastSuccess));
        await selectDuration('5s');
        assert.equal(calls.length, 1);
        for (const id of ['a','b']) {
            if (id === 'b') {
                await choose('b');
                await selectDuration('10s');
            }
            const plan = await preview();
            assert.equal(plan.url, providers.find(p => p.id === id).endpoint + '/v1/videos');
            const start = calls.length;
            await app.evaluate(runWorkflowShortcut);
            await app.waitFor(saved + `.then(s => s.models.some(m => m.id === '${id}video' && m.lastSuccess) &&
                s.nodes[0].mediaTaskBinding?.publication === 'completed' && s.nodes[0].videoAssetKey)`, 15000);
            const session = await app.evaluate(saved);
            assert.deepEqual(calls[start].body, plan.requestBody);
            const task = session.nodes[0].mediaTaskBinding;
            assert.equal(task.providerId, id);
            assert.equal(task.remoteTaskId, id + '-task');
            assert.ok(task.localTaskId && task.executionId);
            assert.equal(task.protocol, protocol);
            assert.equal(task.assetId, session.nodes[0].videoAssetKey);
            await app.waitFor("document.querySelector('#movie video')?.readyState >= 1");
            assert.deepEqual([task.generation, task.acquisition, task.persistence, task.publication], Array(4).fill('completed'));
            assert.deepEqual(task.counts, { generation: 1, poll: 1, download: 1 });
            assert.ok(session.models.filter(m => m.lastSuccess).every(m => m.taskType === 'video'));
            assert.equal(await app.evaluate(`fetch('/api/storage/assets/' + encodeURIComponent('${task.assetId}')).then(r=>r.blob()).then(b=>b.size)`), fixture.video.length);
        }
        assert.deepEqual(calls.map(c => [c.id, c.method, c.body?.duration ?? c.path]), [
            ['a','POST','10s'], ['a','POST','5s'], ['a','GET','/v1/videos/a-task'], ['a','GET','/v1/videos/a-task/content'],
            ['b','POST','10s'], ['b','GET','/v1/videos/b-task'], ['b','GET','/v1/videos/b-task/content']
        ]);
        assert.ok(calls.every(c => c.authorized && (!c.body || c.body.model === 'Shared')));
        await reloadAppBrowser(app);
        assert.deepEqual(await choices(), expected);
        assert.equal(await app.evaluate(duration + '.value'), '10s');
        assert.equal(calls.length, 7);
    });
});

for (const { protocolId, modelId, path, expected, params, photoPort } of videoCases) {
    test('Local preview and submitted video match ' + protocolId, { timeout: 55000 }, async t => {
        const calls = [], fixture = {};
        const { endpoint, apikey } = await site(t, 'a', calls, fixture);
        const nodes = [{ type: 'VideoGenerate', id: 'movie', prompt, x: 150, y: 100 }];
        const connections = [{ id: 'clip', type: 'video', from: { nodeId: 'movie', port: 'video' }, to: { nodeId: 'save', port: 'video' } }];
        nodes.push({ id: 'save', type: 'ImageSave', x: 660, y: 100 });
        if (photoPort) connectVideoFixtures(nodes, connections, photoPort);
        await withAppBrowser({ nodes, models: [], providers: [], connections, autoCheckUpdatesOnLoad: false }, async app => {
            await addVideoModel(app, { endpoint, apikey, modelId, protocolId });
            await chooseVideoModel(app);
            fixture.video = await makeVideo(app);
            if (photoPort) await attachVideoReference(app);
            await setVideoParameters(app, params);
            await checkVideoPreview(app, expected(prompt));
            assert.equal(calls.length, 0);
            await app.evaluate(runWorkflowShortcut);
            await verifyPlayback(app, '#save video');
            await verifyPlayback(app);
            await restartMediaApp(app);
            await verifyPlayback(app);
            await verifyPlayback(app, '#save video');
            assert.deepEqual(calls.map(c => c.method), ['POST', 'GET', 'GET']);
            assert.deepEqual(calls.map(c => c.path), [path, path + '/a-task',
                protocolId === 'openlux-muse' ? path + '/a-task/content' : '/result.webm']);
            assert.deepEqual(calls[0].body, expectedWithPhoto(expected(prompt)));
        });
    });
}

test('Local imports audio and video, previews without upload, then runs and restarts', { timeout: 45000 }, async t => {
    const calls = [], fixture = {};
    const providers = [await site(t, 'a', calls, fixture)];
    const { modelId, protocolId } = seedanceCase;
    const models = [{ id: 'v', name: modelId, modelId, providerId: 'a', providerIds: ['a'], taskType: 'video',
        providerModelId: 'local-a', protocolId, protocol: 'ark-video' }];
    const nodes = [{ type: 'VideoGenerate', id: 'movie', prompt, x: 420, y: 100, apiConfigId: 'v', providerId: 'a' }];
    const connections = [];
    localReferences(nodes, connections);
    await withAppBrowser({ nodes, models, providers, connections, autoCheckUpdatesOnLoad: false }, async app => {
        fixture.video = await makeVideo(app);
        await exerciseReferences(t, app, calls, () => calls[0].body, restartMediaApp);
        assert.doesNotMatch(JSON.stringify(await app.evaluate(saved)), /secret-local|session-local|updated-local|temp-session|X-Amz-Signature/);
    });
});
