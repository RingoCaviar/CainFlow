import { openNodeFailure } from './helpers/node-failure.mjs';
import { videoCases, setVideoParameters, checkVideoPreview, expectedWithPhoto,
    connectVideoFixtures, attachVideoReference, verifyPlayback, localReferences, exerciseReferences } from './fixtures/model-api/openlux-video.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { withSite } from './helpers/web-site.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { makeVideo } from './helpers/web-test-video.mjs';
import { flashModel, checkDurationRejection, checkRestoredVideoFailure, checkVideoHeartbeat } from './fixtures/model-api/openlux-video.mjs';

const key = 'test-web-video-secret';

async function setup({ evaluate, waitFor, click }, endpoint, { modelId = 'Model.Example', protocolId = 'veo-openai', localMedia = false } = {}) {
    await click('#btn-settings');
    await click('#btn-add-provider');
    if (!localMedia) await click('#remember-provider-key');
    await evaluate(`(() => {
        for (const [field, value] of Object.entries({name: 'Test', endpoint: '${endpoint}', apikey: '${key}'})) {
            const input = document.querySelector('#provider-connection [data-field='+field+']');
            input.value=value;
            input.dispatchEvent(new Event('input', { bubbles:true }));
            input.dispatchEvent(new Event('blur'));
        }
    })()`);
    await waitFor('document.querySelector("[data-field=apikey]")?.readOnly');
    await click('#btn-add-model');
    await waitFor('!!document.querySelector("#manual-model-id")');
    await evaluate(`const input=document.querySelector('#manual-model-id');
        input.value='${modelId}'; input.dispatchEvent(new Event('blur'))`);
    const ready = 'document.querySelector("#models-list").getAttribute("aria-busy")==="false"';
    await waitFor(ready);
    if (!await evaluate("document.querySelector('input[data-task=video]').checked")) await click('input[data-task=video]');
    await waitFor(ready);
    await evaluate(`const control = document.querySelector('select[data-task=video]');
        control.value='${protocolId}'; control.dispatchEvent(new Event('change'))`);
    await waitFor(ready);
    await click('#settings-close');
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = 'Video';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent === "Video" && document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
    const nodes = [{id:'movie',type:'VideoGenerate',prompt:'Example',x:200,y:100},{id:'save',type:'ImageSave',x:660,y:120}];
    const connections = [{id:'clip',type:'video',from:{nodeId:'movie',port:'video'},to:{nodeId:'save',port:'video'}}];
    if (localMedia) localReferences(nodes, connections);
    else if (protocolId.startsWith('openlux-')) connectVideoFixtures(nodes, connections, protocolId, modelId === flashModel ? 'image_1' : undefined);
    await evaluate(`(() => {
        const source = document.querySelector('#import-file');
        const files = new DataTransfer();
        files.items.add(new File([${JSON.stringify(JSON.stringify({nodes, connections}))}], 'video.json', { type: 'application/json' }));
        source.files = files.files;
        source.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const confirm = 'document.querySelector("#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]")';
    await waitFor(confirm + ' !== null');
    await evaluate(confirm + '.click()');
    await waitFor('document.body.innerText.includes("保存节点已弃用")');
    await click('#app-action-dialog [data-dialog-style-1-action=cancel]');
    await waitFor('document.body.innerText.includes("导入成功")');
    await evaluate("document.getElementById('movie').click()");
    await click('#image-parameter-panel [data-parameter-group-toggle=model]');
    await click('#movie-model-picker summary');
    await click('#movie-model-picker [data-site]');
    await click('#movie-model-picker [data-choice]');
    await evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
}

async function startSite(t, app, template) {
    const calls = [], mode = { queued: true };
    const video = await makeVideo(app);
    const server = createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Methods','POST, GET');
        res.setHeader('Access-Control-Allow-Headers','authorization, content-type');
        // Close the preflight socket so Chromium cannot replay a reset on a reused connection.
        if (req.method === 'OPTIONS') return res.writeHead(204, { Connection: 'close' }).end();
        calls.push([req.method, req.url]);
        if (req.url === '/temporary?token=private') {
            assert.equal(req.headers.authorization, undefined);
            assert.equal(req.headers.cookie, undefined);
            assert.equal(req.headers.referer, undefined);
            return res.writeHead(200, {'Content-Type':'application/octet-stream'}).end(video);
        }
        if (req.url === '/temporary?token=expired') {
            assert.equal(req.headers.authorization, undefined);
            assert.equal(req.headers.referer, undefined);
            return res.writeHead(410).end();
        }
        assert.equal(req.headers.authorization, 'Bearer ' + key);
        if (mode.disconnect) return req.socket.destroy();
        if (template && req.method === 'POST') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            mode.body = JSON.parse(Buffer.concat(chunks));
            if (mode.rejection) {
                const { error } = mode.rejection;
                return res.writeHead(400, { 'content-type': 'application/json' })
                    .end(JSON.stringify({ error: { ...error, message: error.message + ' echoed ' + key } }));
            }
        }
        if (template?.protocolId === 'openlux-seedance' && req.method === 'GET') {
            return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                id: 'job-15', status: 'succeeded', content: { video_url: 'http://127.0.0.1:' + server.address().port + '/temporary?token=private' }
            }));
        }
        if (req.url.endsWith('/content')) {
            if (mode.denyDownload) res.removeHeader('Access-Control-Allow-Origin');
            return res.writeHead(200, {'Content-Type':'video/webm'}).end(video);
        }
        if (mode.denyPoll && req.method === 'GET') res.removeHeader('Access-Control-Allow-Origin');
        if (mode.queued && req.method === 'GET') {
            mode.firstPoll ??= app.evaluate('movie().then(n => n?.mediaTaskBinding?.remoteTaskId)');
        }
        const status = req.method === 'POST' || mode.queued ? 'queued' : 'completed';
        const video_url = mode.expired || mode.signed ? 'http://127.0.0.1:' + server.address().port +
            '/temporary?token=' + (mode.expired ? 'expired' : 'private') : undefined;
        res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(mode.missing ? {} : { id:'job-15', status, video_url }));
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    await setup(app, 'http://127.0.0.1:' + server.address().port, template);
    return { calls, mode, video };
}

test('Web reports rejected duration with an original image on the canvas', async t => withSite('/preview/', async app => {
    const { mode, calls } = await startSite(t, app, { protocolId: 'openlux-seedance', modelId: flashModel });
    await checkDurationRejection(app, mode, () => mode.body);
    await app.waitFor('dispatchEvent(new Event("beforeunload", { cancelable: true }))');
    await reopen(app);
    await checkRestoredVideoFailure(app);
    assert.equal(calls.filter(([method]) => method === 'POST').length, 2);
}));

async function readState(app) {
    await app.evaluate(`(async () => {
        const {openWebDocuments} = await import('./js/services/web-documents.js');
        const db = await openWebDocuments(window.__cainflowRuntime.siteId);
        const {createWebWorkflows} = await import('./js/services/web-workflows.js');
        const {workflowServices} = createWebWorkflows(db);

        window.movie = async (id = 'movie') => (await workflowServices.loadWorkflowFromFile('Video')).nodes.find(n=>n.id===id);
    })()`);
}

async function waitForSavedVideo(app) {
    await app.waitFor('document.querySelector("#btn-stop").disabled');
    await readState(app);
    await app.waitFor(`Promise.all([movie(), movie('save')]).then(([source, save]) =>
        source?.videoAssetKey && save?.videos?.some(v => v.assetKey === source.videoAssetKey))`);
    // A later edit may still be pending. Exercise the exit guard before a real
    // reload so the browser is never blocked on a native confirmation dialog.
    await app.waitFor('dispatchEvent(new Event("beforeunload", { cancelable: true }))');
}

async function reopen({ send, waitFor, evaluate, click }) {
    // Wait for the new document before evaluating JS. During reload the old context can disappear mid-command.
    const loader = async () => (await send('Page.getFrameTree')).frameTree.frame.loaderId;
    const before = await loader();
    await send('Page.reload');
    const deadline = Date.now() + 10000;
    while (await loader() === before) {
        if (Date.now() >= deadline) throw Error('Web video page did not reload');
        await pause(40);
    }
    await waitFor('window.__cainflowAppReady || document.body?.innerText.includes("保存节点已弃用")');
    if (await evaluate('document.body.innerText.includes("保存节点已弃用")')) await click('#app-action-dialog [data-dialog-style-1-action=cancel]');
    await waitFor('window.__cainflowAppReady && !!document.querySelector("#movie-resume-video")');
}

async function originalVideos({ evaluate }) {
    return evaluate(`(async () => {
        const root = await navigator.storage.getDirectory();
        const site = await root.getDirectoryHandle('cainflow-' + window.__cainflowRuntime.siteId);
        const originals = await site.getDirectoryHandle('originals');
        const videos = [];
        for await (const [name, handle] of originals.entries()) {
            if (name.endsWith('.webm')) videos.push(Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer())));
        }
        return videos;
    })()`);
}

test('Web retains the original and its task when reloading immediately on downstream metadata', async t => withSite('/preview/', async app => {
    const { calls, mode, video } = await startSite(t, app);
    mode.queued = false;
    await readState(app);
    await app.evaluate(runWorkflowShortcut);
    await app.waitFor('document.querySelector("#save video")?.readyState>=1');
    await app.waitFor('document.querySelector("#movie video")?.readyState>=1');
    await reopen(app);
    await readState(app);
    const saved = await app.evaluate('movie()');
    assert.equal(saved.mediaTaskBinding.remoteTaskId, 'job-15');
    assert.equal(saved.mediaTaskBinding.publication, 'completed');
    assert.equal(saved.mediaTaskBinding.assetId, saved.videoAssetKey);
    assert.deepEqual(await originalVideos(app), [Array.from(video)]);
    await app.waitFor('document.querySelector("#movie-response a")?.href.startsWith("blob:")');
    await app.waitFor('document.querySelector("#movie video")?.readyState>=1');
    assert.deepEqual(calls.filter(([method]) => method === 'POST'), [['POST', '/v1/videos']]);
}));

test('Web resumes the same video only after a fresh grant', async t => withSite('/preview/',async app => {
    const { evaluate, waitFor, click } = app;
    const { calls, mode, video } = await startSite(t, app);
    await readState(app);
    await evaluate("document.getElementById('movie').click()");
    await click('#image-parameter-panel [data-parameter-action=generate]');

    await waitFor('movie().then(n => n?.mediaTaskBinding?.counts?.poll > 0)');
    assert.equal(await mode.firstPoll, 'job-15');
    await checkVideoHeartbeat(app);
    await click('#btn-stop');
    await waitFor("!document.querySelector('#movie .node-poll')");
    await waitFor('movie().then(n=>n?.mediaTaskBinding?.localStatus==="interrupted")');
    const saved = await evaluate('movie()');
    assert.equal(saved.videoId,'job-15');
    assert.ok(!JSON.stringify(saved).includes(key));
    await reopen(app);
    await readState(app);
    await click('#movie-resume-video');
    await waitFor('document.body.innerText.includes("重新填写密钥")');
    await click('#btn-settings');
    await evaluate(`(() => {
        const input = document.querySelector('[data-field=apikey]');
        input.value = '${key}'; input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('blur'));
    })()`);
    await waitFor('document.querySelector("[data-field=apikey]").readOnly');
    await click('#settings-close');
    mode.queued = false;
    mode.expired = true;
    await click('#movie-resume-video');

    await waitFor('movie().then(n=>n.mediaTaskBinding?.acquisition==="failed")');
    assert.deepEqual(calls.at(-1), ['GET', '/temporary?token=expired']);
    await waitFor('document.querySelector("#movie-video-recovery")?.open && document.querySelector("#movie-video-status").textContent.includes("恢复原任务")');
    assert.doesNotMatch(JSON.stringify(await evaluate('movie()')), /token=expired/);
    mode.expired = false;
    await click('#movie-resume-video');
    await waitFor('movie().then(n=>n.mediaTaskBinding?.publication==="completed")');
    await waitFor('document.querySelector("#movie-response a")?.href.startsWith("blob:")');
    // Publication now precedes the end of the resume run. The next command needs an idle canvas.
    await waitFor('document.querySelector("#btn-stop").disabled');
    const asset = await evaluate('movie()');
    assert.equal(asset.mediaTaskBinding.remoteTaskId, 'job-15');
    assert.equal(asset.mediaTaskBinding.localTaskId, saved.mediaTaskBinding.localTaskId);
    assert.doesNotMatch(JSON.stringify(asset), /blob:|api\/storage|test-web-video-secret/);
    await evaluate(`(() => {
        const node=document.getElementById('save'),r=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:r.left+12,clientY:r.top+12}));
        window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));
        node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:600,clientY:180}));
        document.getElementById('context-menu-run-selected').click();
    })()`);

    await waitFor('document.querySelector("#save video")?.readyState>=1');
    // The runner can be idle while the edited downstream node is still awaiting autosave.
    await waitFor('document.querySelector("#btn-stop").disabled');
    await waitFor(`movie('save').then(n => n?.videos?.some(v => v.assetKey === ${JSON.stringify(asset.videoAssetKey)}))`);
    await reopen(app);
    await waitFor('document.querySelector("#movie-response a")?.href.startsWith("blob:")');
    await waitFor('document.querySelector("#save video")?.readyState>=1');
    await evaluate(`(() => {
        const player = document.querySelector('#save video');
        player.muted = true;
        player.play();
        const proto = HTMLAnchorElement.prototype, original = proto.click;
        proto.click = function () {
            proto.click = original;
            if (this.download) window.download = this.href;
        };
    })()`);
    await waitFor('document.querySelector("#save video")?.currentTime>0');
    await click('#movie-download-video');
    await waitFor('window.download?.startsWith("blob:")');
    assert.deepEqual(await evaluate('fetch(window.download).then(r=>r.arrayBuffer()).then(b=>Array.from(new Uint8Array(b)))'), Array.from(video));
    assert.equal(calls.filter(([method])=>method==='POST').length,1);
}));

for (const failure of ['missing', 'disconnect']) {
    test('Web marks delivery unknown after ' + failure + ' without another creation', async t => withSite('/preview/', async app => {
        const { calls, mode } = await startSite(t, app);
        mode[failure] = true;
        await readState(app);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor('movie().then(n=>n?.mediaTaskBinding?.generation==="unknown")');
        // The unknown binding is persisted before the runner publishes its network diagnostic.
        await openNodeFailure(app, 'movie');
        await app.waitFor('document.querySelector("#btn-stop").disabled && document.body.innerText.includes("未知")');
        if (failure === 'disconnect') assert.match(await app.evaluate('document.body.innerText'), /跨域/);
        assert.deepEqual(calls, [['POST', '/v1/videos']]);
    }));
}

test('Web recovers a CORS-blocked video from a fresh signed link without leaking the grant', async t => withSite('/', async app => {
    const { calls, mode, video } = await startSite(t, app);
    mode.queued = false;
    mode.denyPoll = true;
    await readState(app);
    await app.evaluate(runWorkflowShortcut);
    await openNodeFailure(app, 'movie');
    await app.waitFor('document.querySelector("#btn-stop").disabled && document.body.innerText.includes("视频进度查询失败")');
    await app.click('#modal-error .modal-close');
    assert.equal(await app.evaluate('movie().then(n => n?.mediaTaskBinding?.remoteTaskId)'), 'job-15');
    mode.denyPoll = false;
    mode.denyDownload = true;
    await app.click('#movie-resume-video');
    await app.waitFor('movie().then(n=>n?.mediaTaskBinding?.acquisition==="failed")');
    await app.waitFor('document.querySelector("#btn-stop").disabled');
    assert.match(await app.evaluate('document.body.innerText'), /下载接口的跨域权限/);
    assert.deepEqual(await originalVideos(app), []);
    mode.signed = true;
    await app.click('#movie-resume-video');
    await app.waitFor('movie().then(n=>n.mediaTaskBinding?.publication==="completed")');
    assert.deepEqual(calls.at(-1), ['GET', '/temporary?token=private']);
    assert.equal(calls.filter(([method]) => method === 'POST').length, 1);
    assert.deepEqual(await originalVideos(app), [Array.from(video)]);
    assert.doesNotMatch(JSON.stringify(await app.evaluate('movie()')), /token=private|test-web-video-secret/);
}));

test('Web retries video persistence without creating a new task', async t => withSite('/preview/', async app => {
    const { calls, mode } = await startSite(t, app);
    mode.queued = false;
    await readState(app);
    await app.evaluate(`(() => {
        const proto = FileSystemFileHandle.prototype;
        const write = proto.createWritable;
        proto.createWritable = function (...args) {
            if (this.name.endsWith('.webm')) throw new DOMException('quota', 'QuotaExceededError');
            return write.apply(this, args);
        };
        window.restore = () => { proto.createWritable = write; };
    })()`);
    await app.evaluate(runWorkflowShortcut);
    await app.waitFor('movie().then(n=>n?.mediaTaskBinding?.persistence==="failed")');
    await openNodeFailure(app, 'movie');
    await app.waitFor('document.getElementById("btn-stop").disabled && document.body.innerText.includes("quota")');
    await app.click('#modal-error .btn-primary');
    await app.waitFor('!document.querySelector("#movie-resume-video").disabled');
    await app.evaluate('restore()');
    await app.click('#movie-resume-video');
    await app.waitFor('movie().then(n=>n?.mediaTaskBinding?.publication==="completed")');
    assert.equal(calls.filter(([method])=>method==='POST').length,1);
    assert.equal(calls.filter(([,url])=>url.endsWith('/content')).length,1);
}));

for (const template of videoCases) {
    test('Web submits and plays ' + template.protocolId, async t => withSite('/preview/', async app => {
        const { mode, calls } = await startSite(t, app, template);
        await attachVideoReference(app);
        await setVideoParameters(app, template.params);
        await checkVideoPreview(app, template.expected('Example'));
        assert.equal(calls.length, 0);
        mode.queued = false;
        await app.evaluate(runWorkflowShortcut);
        await verifyPlayback(app, '#save video');
        await verifyPlayback(app);
        await waitForSavedVideo(app);
        await reopen(app);
        await verifyPlayback(app);
        await verifyPlayback(app, '#save video');
        await readState(app);
        const stored = await app.evaluate('movie()');
        assert.equal(stored.mediaTaskBinding.publication, 'completed');
        assert.doesNotMatch(JSON.stringify(stored), /token=private|test-web-video-secret/);
        assert.deepEqual(mode.body, expectedWithPhoto(template.expected('Example')));
        assert.deepEqual(calls.map(c => c[1]), [template.path, template.path + '/job-15',
            template.protocolId === 'openlux-muse' ? template.path + '/job-15/content' : '/temporary?token=private']);
    }));
}

test('Web imports audio and video, previews without upload, then runs and reloads', async t => withSite('/preview/', async app => {
    const { mode, calls } = await startSite(t, app, { ...videoCases[1], localMedia: true });
    // Expose the interval between the detached run publishing a result and the
    // visible player obtaining its own copy from browser storage.
    await app.evaluate(`(() => {
        const read = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = async function () {
            const file = await read.call(this);
            await new Promise(resolve => setTimeout(resolve, 170));
            return file;
        };
        window.movieLoads = 0;
        document.querySelector('#movie video').addEventListener('loadstart', () => window.movieLoads++);
    })()`);
    mode.queued = false;
    let firstRun = true;
    await exerciseReferences(t, app, calls, () => mode.body, async page => {
        await waitForSavedVideo(page);
        if (firstRun) {
            await page.waitFor('document.querySelector("#movie-response a")?.href === document.querySelector("#movie video").currentSrc');
            assert.equal(await page.evaluate('window.movieLoads'), 1);
            assert.ok(await page.evaluate('document.querySelector("#movie video").currentTime > 0'));
            firstRun = false;
        }
        await reopen(page);
    });
    await readState(app);
    assert.doesNotMatch(JSON.stringify(await app.evaluate('movie()')), /secret-local|session-local|updated-local|temp-session|X-Amz-Signature/);
}));
