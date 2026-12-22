import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { testWorkspace as tmpdir } from '../scripts/test-workspace.mjs';

import { chromePath, startCainflowServer, chromiumNetworkArgs } from './helpers/browser-theme-fixture.mjs';

const enabled = process.env.CAINFLOW_BROWSER_SMOKE === '1';
const liveSendEnabled = process.env.CAINFLOW_BROWSER_LIVE_SEND === '1';
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function startDelayedProvider() {
    let release;
    const mayReply = new Promise(resolve => { release = resolve; });
    const server = createHttpServer(async (request, response) => {
        request.resume();
        await mayReply;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        const content = JSON.stringify({ intent: 'chat', message: '浏览器探针已完成' });
        response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    return {
        endpoint: `http://127.0.0.1:${address.port}/v1`,
        release,
        async stop() { release(); await new Promise((resolve) => server.close(resolve)); }
    };
}

async function sendAgentMessage(evaluate, text) {
    await evaluate(`(() => {
        const input = document.getElementById('prompt-agent-input');
        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('prompt-agent-send').click();
    })()`);
}

test('browser: sending without configuration gives a visible setup next step', { skip: !enabled }, async () => {
    assert.ok(chromePath, 'Chrome or Chromium is required');
    const serverFixture = process.env.CAINFLOW_BROWSER_SMOKE_URL ? null : await startCainflowServer();
    const targetUrl = process.env.CAINFLOW_BROWSER_SMOKE_URL || `${serverFixture.baseUrl}/`;
    const port = 34000 + Math.floor(Math.random() * 1000);
    const profile = mkdtempSync(join(tmpdir(), 'cainflow-send-smoke-'));
    const browser = spawn(chromePath, [
        '--headless=new', ...chromiumNetworkArgs(), '--disable-gpu', '--no-sandbox', '--disable-extensions',
        `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, targetUrl
    ], { stdio: 'ignore' });
    let socket;
    try {
        let endpoint = '';
        for (let attempt = 0; attempt < 120; attempt += 1) {
            try {
                const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
                endpoint = pages.find((page) => page.type === 'page')?.webSocketDebuggerUrl || '';
                if (endpoint) break;
            } catch {}
            await delay(50);
        }
        assert.ok(endpoint, 'browser did not expose a debugging page');
        socket = new WebSocket(endpoint);
        await new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, { once: true });
            socket.addEventListener('error', reject, { once: true });
        });
        let sequence = 0;
        const replies = new Map();
        const browserErrors = [];
        socket.addEventListener('message', ({ data }) => {
            const message = JSON.parse(data);
            if (message.method === 'Network.loadingFailed') browserErrors.push(message.params.errorText);
            if (message.method === 'Runtime.exceptionThrown') browserErrors.push(message.params.exceptionDetails.text);
            const resolve = replies.get(message.id);
            if (resolve) { replies.delete(message.id); resolve(message); }
        });
        const evaluate = async (expression) => {
            const id = ++sequence;
            const reply = new Promise((resolve) => replies.set(id, resolve));
            socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
            const message = await reply;
            assert.equal(message.result.exceptionDetails, undefined, message.result.exceptionDetails?.exception?.description);
            return message.result.result.value;
        };
        await new Promise((resolve) => {
            const id = ++sequence;
            replies.set(id, resolve);
            socket.send(JSON.stringify({ id, method: 'Network.enable' }));
        });
        for (let attempt = 0; attempt < 160; attempt += 1) {
            if (await evaluate('window.__cainflowAppReady === true')) break;
            await delay(50);
        }
        const bootState = JSON.parse(await evaluate("JSON.stringify({ ready: window.__cainflowAppReady === true, error: window.__cainflowBootstrapError || '' })"));
        assert.equal(bootState.ready, true, `application must finish booting: ${bootState.error}; browser: ${browserErrors.join(' | ')}`);
        await evaluate("document.getElementById('btn-prompt-agent').click()");
        await sendAgentMessage(evaluate, '浏览器发送探针');
        const result = await evaluate(`(() => {
            const setup = document.getElementById('prompt-agent-add-model');
            return { mode: document.body.dataset.workspaceMode, open: document.getElementById('prompt-agent-panel').classList.contains('active'),
                guidance: document.getElementById('prompt-agent-model-status').textContent,
                setupVisible: setup.checkVisibility() && !setup.disabled, label: setup.textContent };
        })()`);
        assert.equal(result.mode, 'canvas');
        assert.equal(result.open, true);
        assert.match(result.guidance, /配置对话模型/);
        assert.equal(result.setupVisible, true);
        assert.equal(result.label, '配置对话模型');
    } finally {
        socket?.close();
        browser.kill();
        await new Promise((resolve) => browser.once('exit', resolve));
        rmSync(profile, { recursive: true, force: true });
        await serverFixture?.stop();
    }
});

test('browser: configured chat model completes a real conversation request', { skip: !liveSendEnabled }, async () => {
    assert.ok(chromePath, 'Chrome or Chromium is required');
    const providerFixture = process.env.CAINFLOW_BROWSER_SMOKE_URL ? null : await startDelayedProvider();
    const serverFixture = process.env.CAINFLOW_BROWSER_SMOKE_URL ? null : await startCainflowServer({
        session: {
            providers: [{ id: 'browser-provider', name: 'Browser Provider', type: 'openai', endpoint: providerFixture.endpoint, apikey: 'browser-test-key' }],
            models: [{ id: 'browser-model', name: 'Browser model', modelId: 'browser-model', taskType: 'chat', protocol: 'openai', providerIds: ['browser-provider'] }]
        }
    });
    const targetUrl = process.env.CAINFLOW_BROWSER_SMOKE_URL || `${serverFixture.baseUrl}/`;
    const port = 38000 + Math.floor(Math.random() * 1000);
    const profile = mkdtempSync(join(tmpdir(), 'cainflow-live-send-'));
    const browser = spawn(chromePath, [
        '--headless=new', ...chromiumNetworkArgs(), '--disable-gpu', '--no-sandbox', '--disable-extensions',
        `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, targetUrl
    ], { stdio: 'ignore' });
    let socket;
    try {
        let endpoint = '';
        for (let attempt = 0; attempt < 120; attempt += 1) {
            try {
                const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
                endpoint = pages.find((page) => page.type === 'page')?.webSocketDebuggerUrl || '';
                if (endpoint) break;
            } catch {}
            await delay(50);
        }
        assert.ok(endpoint, 'browser did not expose a debugging page');
        socket = new WebSocket(endpoint);
        await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
        let sequence = 0;
        const replies = new Map();
        socket.onmessage = ({ data }) => {
            const message = JSON.parse(data);
            const resolve = replies.get(message.id);
            if (resolve) { replies.delete(message.id); resolve(message); }
        };
        const evaluate = async (expression) => {
            const id = ++sequence;
            const reply = new Promise((resolve) => replies.set(id, resolve));
            socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
            const message = await reply;
            assert.equal(message.result.exceptionDetails, undefined, message.result.exceptionDetails?.exception?.description);
            return message.result.result.value;
        };
        for (let attempt = 0; attempt < 160; attempt += 1) {
            if (await evaluate('window.__cainflowAppReady === true')) break;
            await delay(50);
        }
        const bootState = JSON.parse(await evaluate("JSON.stringify({ ready: window.__cainflowAppReady === true, error: window.__cainflowBootstrapError || '' })"));
        assert.equal(bootState.ready, true, `application must finish booting: ${bootState.error}`);
        if (providerFixture) {
            // Only the disposable local session may be migrated by the probe.
            await evaluate("document.getElementById('btn-settings').click();document.getElementById('model-cutover').open=true");
            for (let i = 0; i < 80 && !await evaluate("document.getElementById('cutover-provider').options.length > 1"); i++) await delay(50);
            await evaluate("document.getElementById('cutover-preview').click()");
            const result = "document.getElementById('cutover-result').textContent";
            const preview = await evaluate(result);
            assert.ok(preview.includes(providerFixture.endpoint + '/chat/completions'));
            await evaluate("document.getElementById('cutover-apply').click()");
            for (let i = 0; i < 160 && await evaluate(result) === preview; i++) await delay(50);
            assert.match(await evaluate(result), /已完成/);
            await evaluate("document.getElementById('settings-close').click()");
        }
        await evaluate("document.getElementById('btn-prompt-agent').click()");
        const modelId = await evaluate(`(() => {
            const toggle = document.getElementById('prompt-agent-model-settings-toggle');
            if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
            document.querySelector('#prompt-agent-model + button').click();
            const menu = document.getElementById('prompt-agent-model-menu');
            if (!menu) throw new Error(document.getElementById('prompt-agent-model-status').textContent || document.querySelector('#prompt-agent-model + button').textContent);
            const option = menu.querySelector('[aria-checked="true"][data-provider-id]') || menu.querySelector('[data-model-id][data-provider-id]:not(:disabled)');
            option?.click();
            return option?.dataset.modelId;
        })()`);
        assert.ok(modelId, 'a configured Agent chat model must be selectable');
        const repliesBefore = await evaluate("document.querySelectorAll('.prompt-agent-message-agent').length");
        await sendAgentMessage(evaluate, '只回复：对话链路已成功');
        let pendingVisible = false;
        for (let attempt = 0; attempt < 40; attempt += 1) {
            if (await evaluate(`[...document.querySelectorAll('.prompt-agent-message-user')].at(-1)?.textContent.includes('只回复：对话链路已成功')
                && document.getElementById('prompt-agent-cancel').checkVisibility()`)) {
                pendingVisible = true;
                break;
            }
            await delay(25);
        }
        assert.equal(pendingVisible, true, 'user and pending assistant messages must render before the provider responds');
        providerFixture?.release();
        let completed = false;
        for (let attempt = 0; attempt < 240; attempt += 1) {
            const response = await evaluate(`(() => {
                const replies = [...document.querySelectorAll('.prompt-agent-message-agent')].slice(${repliesBefore});
                const last = replies.at(-1);
                return { done: document.getElementById('prompt-agent-cancel').hidden, failed: last?.classList.contains('prompt-agent-message-error'),
                    text: last?.querySelector('.prompt-agent-message-body')?.textContent.trim() || '' };
            })()`);
            assert.ok(!response.failed, providerFixture ? response.text : 'the provider request must succeed');
            if (response.done && response.text) {
                if (providerFixture) assert.match(response.text, /浏览器探针已完成/);
                completed = true;
                break;
            }
            await delay(500);
        }
        assert.equal(completed, true, 'configured chat send must render a completed assistant response');
    } finally {
        socket?.close();
        browser.kill();
        await new Promise((resolve) => browser.once('exit', resolve));
        rmSync(profile, { recursive: true, force: true });
        await serverFixture?.stop();
        await providerFixture?.stop();
    }
});
