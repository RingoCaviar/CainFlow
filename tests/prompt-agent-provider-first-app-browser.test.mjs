import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createHttpBridge } from '../js/features/model-api/index.js';
import { commitCutover, previewCutover } from '../js/features/settings/model-cutover.js';
import { createChatRequestPlan } from '../js/features/execution/chat-request-plan.js';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { createPromptAgentCompaction } from '../js/features/prompt-agent/prompt-agent-compaction.js';
import { getPromptAgentInstructions } from '../js/features/prompt-agent/prompt-agent-instructions.js';
import { createPromptAgentInput } from '../js/features/prompt-agent/prompt-agent-input.js';
import { createPromptAgentModelReply, getAvailablePromptAgentModels } from '../js/features/prompt-agent/prompt-agent-model.js';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { message, responses, search } from './fixtures/model-api/families.mjs';

const alias = 'Same.Model';
const prompt = '检查当前配色';
const chat = text => ({ intent: 'chat', message: text });
const key = id => 'fixture-secret-' + id;

async function site(t, id, calls, replies) {
    const server = createServer(async (request, response) => {
        const parts = [];
        for await (const part of request) parts.push(part);
        const body = JSON.parse(Buffer.concat(parts));
        const authorized = request.headers.authorization === 'Bearer ' + key(id);
        calls.push({ id, path: request.url, method: request.method, authorized, body });
        const reply = replies.shift();
        if (!authorized || !reply) return response.writeHead(403).end();
        if (reply.reject) {
            response.writeHead(400, { 'content-type': 'application/json' });
            return response.end(JSON.stringify({ error: { message: reply.reject } }));
        }
        const text = reply.empty ? '   ' : JSON.stringify(reply);
        const output = { ...message, content: [{ type: 'output_text', text,
            annotations: body.tools ? message.content[0].annotations : [] }] };
        const result = { ...responses, output: body.tools ? [output, search] : [output] };
        if (!body.stream) {
            response.writeHead(200, { 'content-type': 'application/json' });
            return response.end(JSON.stringify(result));
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [
            { type: 'response.output_text.delta', delta: text.slice(0, -2) },
            { type: 'response.output_text.delta', delta: text.slice(-2) },
            { type: 'response.output_item.done', output_index: 0, item: output },
            { type: 'response.completed', response: result }
        ]) response.write('data: ' + JSON.stringify(event) + '\n\n');
        response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return { id, name: 'Site ' + id, type: 'openai', apikey: key(id),
        endpoint: 'http://127.0.0.1:' + server.address().port + '/' + id };
}

function bridgeFetch(base) {
    return (path, init) => {
        assert.equal(path, '/api/model/bridge');
        assert.doesNotMatch(init.body, /fixture-secret-/);
        return fetch(base + path, { ...init, headers: { ...init.headers, Origin: base } });
    };
}

async function verifyAgent(state, provider, fetchRef, calls, replies) {
    const { providers, models } = state;
    const model = models.find(row => row.providerId === provider.id);
    const records = [], previews = [];
    const options = { model, models, providers, providerId: provider.id, fetchRef, message: prompt,
        recordRequest: record => records.push(record), onPreview: value => previews.push(value) };
    const start = calls.length;
    model.modelApi.bindings[provider.id].delivery = 'stream';
    const input = createPromptAgentInput({ model, message: prompt, searchAllowed: false });
    const { preview } = createChatRequestPlan({ model, provider, messages: input.messages,
        media: input.media, systemPrompt: getPromptAgentInstructions(null) });
    assert.equal(calls.length, start);
    assert.equal(preview.protocol, 'openai-responses');
    assert.equal(preview.url, provider.endpoint + '/v1/responses');
    replies.push(chat('流式回复'));
    assert.equal((await createPromptAgentModelReply(options)).message, '流式回复');
    assert.equal(previews.at(-1), '流式回复');
    assert.equal(calls.at(-1).body.stream, true);
    assert.equal(calls.at(-1).body.tools, undefined);
    assert.deepEqual(calls.at(-1).body, preview.requestBody);

    model.modelApi.bindings[provider.id].delivery = 'complete';
    replies.push(chat('搜索结果'));
    const result = await createPromptAgentModelReply({ ...options, searchSettings: { mode: 'auto', modelId: 'obsolete' } });
    assert.equal(result.search.status, 'verified');
    assert.equal(result.search.citations[0].sourceId, result.search.sources[0].id);
    assert.equal(calls.at(-1).body.tools[0].type, 'web_search');
    const summary = '依据 [[source:' + result.search.sources[0].id + ']]';
    replies.push({ summary });
    assert.deepEqual(await createPromptAgentCompaction({ ...options,
        conversation: { messages: [{ ...result, role: 'agent', text: result.message }] } }), { summary });
    assert.ok(JSON.stringify(calls.at(-1).body.input).includes(result.search.sources[0].id));

    const canvasContext = createCanvasContext({ workflowId: 'review', nodes: [
        { id: 'source', type: 'ImageImport', mediaAssetKeys: ['media:ref'], data: { apikey: 'private-canvas' } },
        { id: 'result', type: 'ImageGenerate', mediaAssetKeys: ['media:a', 'media:b'], prompt: '海报' }
    ], connections: [{ id: 'ref', type: 'image', from: { nodeId: 'source', port: 'image' },
        to: { nodeId: 'result', port: 'referenceImages' } }] });
    const images = ['Yg==', 'YQ==', 'cg=='].map(data => 'data:image/png;base64,' + data);
    const referenceImages = [1, 0].map((index, i) => ({ sourceNodeId: 'result', sourceImageIndex: index,
        assetKey: ['media:b', 'media:a'][i], dataUrl: images[i], visualReviewTarget: true }));
    replies.push({ verdict: 'pass', matches: ['配色一致'], issues: [] });
    const review = await createPromptAgentModelReply({ ...options, message: 'Agent 审图', canvasContext, referenceImages,
        getCanvasImage: id => { assert.equal(id, 'media:ref'); return images[2]; } });
    assert.equal(review.visualReview.diagnosis.verdict, 'pass');
    assert.deepEqual(calls.at(-1).body.input.flatMap(item => item.content.filter(part => part.type === 'input_image')
        .map(part => part.image_url)), images);

    replies.push({ canvasRead: { nodeIds: ['result'] } }, { canvasExecution: 'run', message: '请确认',
        canvasPlan: { version: 1, steps: [{ id: 'copy', type: 'Text', parameters: { text: '海报' } }], connections: [] } });
    const plan = await createPromptAgentModelReply({ ...options, message: '仅预览新增文字节点', canvasContext });
    assert.match(JSON.stringify(calls.at(-1).body.input), /canvasReads/);
    assert.equal(plan.canvasPlan.steps[0].id, 'copy');
    assert.equal(plan.canvasPermit, undefined);

    const controller = new AbortController();
    model.modelApi.bindings[provider.id].delivery = 'stream';
    replies.push(chat('未完成的结果'));
    await assert.rejects(createPromptAgentModelReply({ ...options, signal: controller.signal,
        onPreview: () => controller.abort() }), { name: 'AbortError' });
    assert.deepEqual(records.map(record => record.purpose),
        ['chat', 'chat', 'compact', 'visual-review', 'chat', 'canvas-followup', 'chat']);
    assert.equal(records.at(-1).success, false);
    assert.ok(records.every(record => record.providerId === provider.id && record.modelId === model.id));
    const captured = calls.slice(start);
    assert.equal(captured.length, records.length);
    assert.ok(captured.every(call => call.id === provider.id && call.authorized && call.body.model === alias
        && call.path === '/' + provider.id + '/v1/responses' && call.method === preview.method));
    assert.doesNotMatch(JSON.stringify({ records, captured, preview }), /fixture-secret-|private-canvas/);
}

test('provider-first Agent keeps same-name models separate through chat, search, compaction, review and canvas requests', {
    skip: process.platform !== 'win32', timeout: 90000
}, async t => {
    const calls = [], replies = [];
    const providers = await Promise.all(['a', 'b'].map(id => site(t, id, calls, replies)));
    const state = { providers, autoCheckUpdatesOnLoad: false, models: providers.map(({ id }) => ({
        id: 'chat-' + id, name: alias, modelId: alias, providerId: id, providerIds: [id],
        providerModelId: 'local-' + id, taskType: 'chat', protocolId: 'openai-responses', protocol: 'responses'
    })) };
    await withAppBrowser(async base => {
        const bridge = createHttpBridge((path, init) => fetch(base + path, { ...init, headers: { ...init.headers, Origin: base } }));
        const plan = previewCutover(state, provider => provider.endpoint + '/v1/models');
        assert.deepEqual(await commitCutover(state, plan, bridge, async () => true), []);
        return state;
    }, async ({ evaluate, waitFor, server }) => {
        const fetchRef = bridgeFetch(server.baseUrl);
        assert.doesNotMatch(JSON.stringify(state), /fixture-secret-/);
        assert.equal(calls.length, 0);
        const [first, second] = state.models;
        const stale = { ...first, protocolId: 'removed' };
        assert.deepEqual(getAvailablePromptAgentModels([stale, second], state.providers), [second]);
        for (const [model, providerId] of [[first, ''], [first, 'b'], [stale, 'a']]) {
            await assert.rejects(createPromptAgentModelReply({ model, providers: state.providers, providerId,
                fetchRef, message: prompt }), /供应商|部署/);
        }
        for (const provider of state.providers) await verifyAgent(state, provider, fetchRef, calls, replies);

        const select = "document.querySelector('#prompt-agent-model')";
        await evaluate("document.querySelector('#btn-prompt-agent').click()");
        assert.equal(await evaluate(select + '.value'), '');
        for (const id of ['a', 'b', 'a']) {
            await evaluate(`${select}.nextElementSibling.click();document.querySelector('#prompt-agent-model-menu [data-model-id="chat-${id}"][data-provider-id="${id}"]').click()`);
            assert.equal(await evaluate(select + '.value'), 'chat-' + id);
        }
        assert.equal(calls.length, 14);
        const send = async () => {
            // A streamed preview can appear before the previous request releases the form.
            await waitFor("document.querySelector('#prompt-agent-send:enabled')");
            await evaluate(`(() => {
                const input = document.querySelector('#prompt-agent-input');
                input.value = ${JSON.stringify(prompt)};
                input.dispatchEvent(new Event('input', { bubbles: true }));
                document.querySelector('#prompt-agent-send').click();
            })()`);
        };
        replies.push(chat('浏览器本地回复'));
        await send();
        await waitFor("document.body.innerText.includes('浏览器本地回复')");
        replies.push({ reject: 'Unsupported setting token=private-test-token' });
        await send();
        await waitFor("document.querySelector('[data-agent-request-retry]')");
        const text = await evaluate('document.body.innerText');
        assert.doesNotMatch(text, /fixture-secret-|private-test-token/);
        assert.match(text, /Unsupported setting \[已隐藏\]/);
        replies.push({ reject: '<script>private-material</script> https://example.invalid/?token=private-test-token' });
        await send();
        await waitFor("document.querySelectorAll('[data-agent-request-retry]').length === 2");
        assert.doesNotMatch(await evaluate('document.body.innerText'), /private-material|private-test-token/);
        assert.deepEqual(calls.slice(14).map(call => [call.id, call.authorized]), [['a', true], ['a', true], ['a', true]]);

        const beforeEmpty = calls.length;
        replies.push({ empty: true }, { empty: true }, chat('已手动恢复对话'));
        await send();
        await waitFor("document.querySelector('#prompt-agent-cancel').hidden && document.querySelector('#prompt-agent-send:enabled')");
        assert.equal(calls.length, beforeEmpty + 1);
        assert.match(await evaluate('document.getElementById("prompt-agent-messages").textContent'), /空回复/);
        const retries = "document.querySelectorAll('[data-agent-request-retry]')";
        assert.equal(await evaluate(retries + '.length'), 3);
        await evaluate(retries + '[2].click()');
        await waitFor(retries + '.length === 4 && !' + retries + '[3].disabled');
        assert.equal(calls.length, beforeEmpty + 2);
        await evaluate(retries + '[3].click()');
        await waitFor("document.body.innerText.includes('已手动恢复对话')");
        assert.equal(calls.length, beforeEmpty + 3);
        const original = JSON.stringify(calls[beforeEmpty].body.input);
        for (const call of calls.slice(beforeEmpty + 1)) {
            assert.ok(JSON.stringify(call.body.input) === original, 'manual retries must preserve the original input and history');
        }
    });
});
