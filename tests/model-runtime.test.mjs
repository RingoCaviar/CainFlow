import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/model-api/runtime.mjs';
import { createProtocolCatalog, protocolCatalog, createModelClient, createModelRegistry } from '../js/features/model-api/index.js';
import { harness, event } from './fixtures/model-api/harness.mjs';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { boundThinking } from '../js/features/execution/model-runtime.js';
import { createMockTransport } from '../js/features/model-api/index.js';
import { analyzeVisualStyle } from '../js/features/visual-style/visual-style-analysis.js';
import { analyzeCommerceImageSetProduct } from '../js/features/ecommerce-image-set/commerce-image-set-plan.js';
import { createProductRetouchAnalysisRequest, parseProductRetouchAnalysis } from '../js/features/product-retouch/product-retouch-settings.js';

test('a file-only chat copy remaps path, fields and response without changing provider', async () => {
    const original = protocolCatalog.get('openai-chat');
    const copy = { ...original, id: 'other-chat', path: '/tenant/dialogue', request: { model: 'engine' },
        output: { choices: 'result.answers' } };
    const catalog = createProtocolCatalog([copy]);
    for (const invalid of [{ path: '//elsewhere.invalid' }, { secret: 'forbidden' }, { script: 'bad' },
        { auth: 'unknown' }, { version: 0 }, { adapter: 'missing' },
        { encodes: ['chat'], parameters: { 'reasoning.effort': ['high'] } },
        { parameters: { 'reasoning.effort': ['low', 'low'] } }]) {
        assert.throws(() => createProtocolCatalog([{ ...copy, ...invalid }]));
    }
    assert.throws(() => createProtocolCatalog([copy, copy]));
    const { model, provider } = fixture();
    const config = catalog.chatConfig({ ...model, modelId: 'X.1-A', protocolId: copy.id }, provider);
    const endpoint = config.catalog.endpoints[0];
    assert.equal(endpoint.url, 'https://relay.invalid/tenant/dialogue');
    const { captured, transport } = harness({ result: { answers: [
        { message: { content: 'done' }, finish_reason: 'stop' }] } });
    const client = createModelClient({ registry: createModelRegistry(config.catalog), transport, protocols: catalog });
    const deploymentId = config.bindings.p.deploymentId;
    const context = { authorization: { deploymentId, providerId: 'p', targets: [{ ...endpoint, version: 1 }] } };
    const request = { deploymentId, delivery: 'complete', messages: [{ role: 'user', content: 'hi' }] };
    const preview = client.preview(request, context);
    assert.equal(preview.body.engine, 'X.1-A');
    assert.equal(captured.length, 0);
    assert.equal((await client.complete(request, context)).text, 'done');
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].body, preview.body);
});

test('an upstream refusal keeps its safe explanation and sends once', async () => {
    const options = fixture();
    let count = 0;
    const transport = createMockTransport(() => {
        count++;
        return { status: 400, headers: { 'content-type': 'application/json' },
            chunks: [new TextEncoder().encode(JSON.stringify({error:{message:'Unsupported quality. Bearer demo-private-key'}}))] };
    });
    await assert.rejects(requestChatCompletion(createChatRequestPlan(options), { transport }), error => {
        assert.match(error.message, /Unsupported quality/);
        assert.doesNotMatch(error.message, /private-key/);
        return true;
    });
    assert.equal(count, 1);
});

test('a preview contains no provider credentials and cannot run after its grant changes', async () => {
    const options = fixture();
    options.provider.apikey = 'unused-legacy-key';
    const plan = createChatRequestPlan(options);
    assert.doesNotMatch(JSON.stringify(plan), /unused-legacy-key/);
    options.model.modelApi.bindings.p.authorization.targets[0].version++;
    await assert.rejects(requestChatCompletion(plan, { fetchRef: assert.fail }), /绑定已变化/);
});

test('bursts coalesce draft refreshes and flush the entire final delta without another request', async () => {
    const delta = event({ choices: [{ delta: { content: '字' } }] });
    const { transport, captured } = harness(delta.repeat(300) + event({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
        event('[DONE]'), { split: 16384 });
    const updates = [], chunks = [];
    const start = performance.now();
    const response = await requestChatCompletion(createChatRequestPlan(fixture()), {
        transport, onText: text => updates.push(text), onChunk: chunk => chunks.push(chunk)
    });
    assert.equal(captured.length, 1);
    assert.ok(updates.length <= 2 + Math.floor((performance.now() - start) * 30 / 1000));
    assert.equal(updates[0], '字');
    assert.equal(updates.at(-1), '字'.repeat(300));
    assert.equal(response.text, chunks.join(''));
});

test('commerce, retouch and style use the same image-capable deployment without legacy headers', async () => {
    const { model, provider } = fixture();
    const reference = 'data:image/png;base64,QUJD';
    const replies = [{ productInfo: { sellingPoints: ['light'] } }, { adjustments: [] }, { description: 'warm' }];
    let chunk;
    const bodies = [];
    const fetchRef = async (url, options) => {
        assert.equal(url, '/api/model/bridge');
        const { action, data } = JSON.parse(options.body);
        if (action === 'open') {
            bodies.push(data.body);
            chunk = btoa(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies.shift()) }, finish_reason: 'stop' }] }));
            return Response.json({ result: { status: 200, headers: { 'content-type': 'application/json' } } });
        }
        const result = chunk ? { chunk } : { done: true };
        chunk = null;
        return Response.json({ result });
    };
    const args = { references: [reference], models: [model], providers: [provider], fetchRef, getProxyHeaders: assert.fail };
    const commerce = await analyzeCommerceImageSetProduct({ ...args, settings: { plannerModelId: 'm', plannerProviderId: 'p' } });
    assert.deepEqual(commerce.productInfo.sellingPoints, ['light']);
    const plan = createProductRetouchAnalysisRequest({ model, provider, reference, settings: {} });
    const reply = await requestChatCompletion(plan, { fetchRef });
    assert.deepEqual(parseProductRetouchAnalysis(reply.text), { prompt: '' });
    const style = await analyzeVisualStyle({ ...args, fields: ['description'],
        node: { data: { styleModelId: 'm', styleProviderId: 'p' } } });
    assert.equal(style.description, 'warm');
    assert.equal(bodies.length, 3);
    for (const body of bodies) {
        assert.equal(body.model, 'Alias.01');
        assert.equal(body.messages.at(-1).content.at(-1).image_url.url, reference);
    }
});

test('deployment preview and execution preserve ordered references and validate connected parameters', async () => {
    const args = fixture();
    assert.deepEqual(boundThinking(args.model, args.provider).levels, ['low', 'high']);
    assert.throws(() => createChatRequestPlan({ ...args, customParams: { temperature: 2 } }), /temperature/);
    assert.throws(() => createChatRequestPlan({ ...args, provider: { id: 'stale' } }), /对话模型未绑定.*供应商与模型.*原站点和对话协议/);
    const urls = ['data:image/png;base64,QUJD','data:image/png;base64,REVG'];
    const plan = createChatRequestPlan({ ...args, media: urls.map(url => ({ url })),
        attachments: [{ name: 'doc.pdf', mimeType: 'application/pdf', data: 'QUJD' }],
        thinking: { mode: 'level', value: 'high' } });
    const { transport, captured } = harness(event({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }) + event('[DONE]'));
    const reply = await requestChatCompletion(plan, { transport });
    assert.equal(reply.text, '好');
    assert.equal(plan.preview.requestBody.messages[0].content[1].image_url.url, '[redacted]');
    const body = captured[0].body;
    assert.equal(body.reasoning_effort, 'high');
    assert.deepEqual(body.messages[0].content.slice(1,3).map(p => p.image_url.url), urls);
    assert.equal(body.messages[0].content[3].file.filename, 'doc.pdf');
});

test('cancel after delta never accepts the late final text', async () => {
    const plan = createChatRequestPlan(fixture());
    const controller = new AbortController();
    const { transport } = harness(event({ choices: [{ delta: { content: 'draft' } }] }) + event('[DONE]'));
    await assert.rejects(requestChatCompletion(plan, { transport, signal: controller.signal,
        onText: () => controller.abort() }), { name: 'AbortError' });
});
