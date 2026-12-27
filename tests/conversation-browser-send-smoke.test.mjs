import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { startCainflowServer, startChromium } from './helpers/browser-theme-fixture.mjs';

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
        async stop() {
            release();
            const closed = new Promise(resolve => server.close(resolve));
            server.closeAllConnections();
            await closed;
        }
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

function pageEvaluator({ send }) {
    return async expression => {
        const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
        return result.result.value;
    };
}

test('browser: sending without configuration gives a visible setup next step', { skip: !enabled }, async () => {
    const serverFixture = process.env.CAINFLOW_BROWSER_SMOKE_URL ? null : await startCainflowServer();
    let client;
    try {
        const url = process.env.CAINFLOW_BROWSER_SMOKE_URL || `${serverFixture.baseUrl}/`;
        client = await startChromium('cainflow-send-smoke-', url);
        const evaluate = pageEvaluator(client);
        const browserErrors = [];
        client.socket.addEventListener('message', ({ data }) => {
            const message = JSON.parse(data);
            if (message.method === 'Network.loadingFailed') browserErrors.push(message.params.errorText);
            if (message.method === 'Runtime.exceptionThrown') browserErrors.push(message.params.exceptionDetails.text);
        });
        await client.send('Network.enable');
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
        try { await client?.stop(); }
        finally { await serverFixture?.stop(); }
    }
});

test('browser: configured chat model completes a real conversation request', { skip: !liveSendEnabled }, async () => {
    const providerFixture = process.env.CAINFLOW_BROWSER_SMOKE_URL ? null : await startDelayedProvider();
    let serverFixture, client;
    try {
        serverFixture = process.env.CAINFLOW_BROWSER_SMOKE_URL ? null : await startCainflowServer({
            session: {
                providers: [{ id: 'browser-provider', name: 'Browser Provider', type: 'openai', endpoint: providerFixture.endpoint, apikey: 'browser-test-key' }],
                models: [{ id: 'browser-model', name: 'Browser model', modelId: 'browser-model', taskType: 'chat', protocol: 'openai', providerIds: ['browser-provider'] }]
            }
        });
        const url = process.env.CAINFLOW_BROWSER_SMOKE_URL || `${serverFixture.baseUrl}/`;
        client = await startChromium('cainflow-live-send-', url);
        const evaluate = pageEvaluator(client);
        for (let attempt = 0; attempt < 160; attempt += 1) {
            if (await evaluate('window.__cainflowAppReady === true')) break;
            await delay(50);
        }
        const bootState = JSON.parse(await evaluate("JSON.stringify({ ready: window.__cainflowAppReady === true, error: window.__cainflowBootstrapError || '' })"));
        assert.equal(bootState.ready, true, `application must finish booting: ${bootState.error}`);
        if (providerFixture) {
            const target = await evaluate(`import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp()).then(({state}) =>
                state.models[0]?.modelApi?.catalog?.endpoints[0]?.url)`);
            assert.equal(target, providerFixture.endpoint + '/chat/completions');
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
        try { await client?.stop(); }
        finally {
            try { await serverFixture?.stop(); }
            finally { await providerFixture?.stop(); }
        }
    }
});
