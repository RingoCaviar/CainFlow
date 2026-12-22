import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/model-api/runtime.mjs';
import { harness, event } from './fixtures/model-api/harness.mjs';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { boundThinking } from '../js/features/execution/model-runtime.js';
import { analyzeVisualStyle } from '../js/features/visual-style/visual-style-analysis.js';
import { analyzeCommerceImageSetProduct } from '../js/features/ecommerce-image-set/commerce-image-set-plan.js';
import { createProductRetouchAnalysisRequest, parseProductRetouchAnalysis } from '../js/features/product-retouch/product-retouch-settings.js';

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
    assert.throws(() => createChatRequestPlan({ ...args, provider: { id: 'stale' } }), /重新绑定/);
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
