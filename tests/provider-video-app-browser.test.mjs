import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { protocolCatalog } from '../js/features/model-api/index.js';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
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
        if (!authorized) return res.writeHead(401).end();
        if (req.url === '/v1/videos/' + id + '-task/content') {
            return res.writeHead(200, { 'content-type': 'video/webm' }).end(fixture.video);
        }
        const reject = id === 'a' && body?.duration === '10s';
        res.writeHead(reject ? 400 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reject ? { error: { message: '10s unsupported token=hidden' } }
            : { id: id + '-task', status: body ? 'queued' : 'completed' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { id, name: 'Site ' + id, type: 'openai', endpoint: 'http://127.0.0.1:' + server.address().port,
        apikey: 'fixture-' + id };
}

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

test('both video models retain protocol options across inline, floating and docked editors and deliver only on the selected site', {
    skip: process.platform !== 'win32', timeout: 90000
}, async t => {
    const calls = [], fixture = {};
    const providers = await Promise.all(['a','b'].map(id => site(t, id, calls, fixture)));
    const models = providers.flatMap(({ id }) => ['image','video'].map(taskType => ({
        id: id + taskType, name: 'Shared', modelId: 'Shared', taskType, providerId: id, providerIds: [id],
        providerModelId: 'local-' + id, protocol: taskType === 'video' ? protocol : 'openai',
        protocolId: taskType === 'video' ? protocol : 'openai'
    })));
    const nodes = [{ type: 'VideoGenerate', id: 'movie', prompt, x: 150, y: 100, apiConfigId: 'avideo', providerId: 'a' }];
    await withAppBrowser({ nodes, connections: [], models, providers, autoRetry: true, maxRetries: 2,
        autoCheckUpdatesOnLoad: false }, async app => {
        fixture.video = await makeVideo(app);
        const click = selector => app.evaluate(`document.querySelector('${selector}').click()`);
        const duration = "document.getElementById('movie-param-duration')";
        const menu = '#movie-param-duration + .node-select';
        const selectDuration = async value => {
            await click(menu + ' .node-select-trigger');
            await click(menu + ' [data-value="' + value + '"]');
        };
        const choices = async () => {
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
            await app.evaluate(`(() => { const picker = document.getElementById('movie-model-picker');
                for (const item of [picker.closest('.node-model-settings'), picker]) {
                    if (!item.open) item.querySelector('summary').click();
                } })()`);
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
                await click(button);
                assert.deepEqual(await app.evaluate(`(() => {
                    const field = document.querySelector('${menu} .node-select-trigger');
                    return [field.closest('#image-parameter-panel')?.dataset.mode, field.checkVisibility(), getComputedStyle(field).height];
                })()`), [mode, true, '32px'], theme);
                await click('#image-parameter-panel [data-parameter-action=close]');
                assert.ok(await app.evaluate(`${duration}.closest('#movie') && document.activeElement.matches('${button}')`), theme);
            }
        }
        await app.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 760, deviceScaleFactor: 1, mobile: false });
        for (const mode of ['inline','normal','docked']) {
            const root = mode === 'inline' ? '#movie' : '#image-parameter-panel[data-mode=' + mode + '][data-node-id=movie]';
            if (mode !== 'inline') await click('[data-video-editor=' + mode + ']');
            await app.waitFor(`document.querySelector('${root} #movie-param-duration')?.checkVisibility()`);
            await choose('b');
            await choose('a');
        }
        await selectDuration('10s');
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: 1, mobile: false });
        const refused = await preview();
        assert.deepEqual(calls, []);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.body.innerText.includes('10s unsupported') && document.getElementById('btn-stop').disabled");
        assert.doesNotMatch(await app.evaluate('document.body.innerText'), /token=hidden|fixture-/);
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
