import test from 'node:test';
import assert from 'node:assert/strict';
import { configuration, harness, prompt, event, ids, tools } from './fixtures/model-api/harness.mjs';
import { fiction } from './fixtures/model-api/fiction.mjs';

const protocols = [
    ['openai-chat', { choices: [{ message: { content: '你好' }, finish_reason: 'stop' }], usage: { total_tokens: 5 } },
        event({ choices: [{ delta: { content: '你好' }, finish_reason: 'stop' }] }) +
        event({ choices: [], usage: { total_tokens: 5 } }) + event('[DONE]')],
    ['openai-responses', { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '你好' }] }],
        usage: { total_tokens: 5 } }, event({ type: 'response.output_text.delta', delta: '你好' }) +
        event({ type: 'response.completed', response: { status: 'completed', usage: { total_tokens: 5 } } })],
    ['google-generate-content', { candidates: [{ content: { parts: [{ text: '你好' }] }, finishReason: 'STOP' }],
        usageMetadata: { totalTokenCount: 5 } }, event({ candidates: [{ content: { parts: [{ text: '你好' }] }, finishReason: 'STOP' }] }) +
        event({ usageMetadata: { totalTokenCount: 5 } })],
    ['fiction-v1', { fragment: '你好', units: 5, finished: true },
        event({ fragment: '你' }) + event({ fragment: '好' }) + event({ units: 5, finished: true })]
];

for (const [id, full, incremental] of protocols) {
    test(id + ' shared contract: preview, one request, UTF-8, usage, equivalent aggregate and terminal', async () => {
        const opts = { catalog: configuration(id), adapters: { 'fiction-v1': fiction }, split: 1 };
        const { client, context, captured } = harness(packet => packet.responseMode === 'events' ? incremental : full, opts);
        const input = { ...prompt, instructions: 'guide', generation: { temperature: 0 },
            messages: [...prompt.messages, { role: 'assistant', content: 'previous' }, { role: 'user', content: 'again' }] };
        const preview = client.preview(input, context);
        assert.equal(captured.length, 0);
        const whole = await client.complete(input, context, ids);
        assert.equal(whole.text, '你好');
        assert.equal(whole.usage.reported.totalTokens, 5);
        assert.deepEqual(captured[0].body, preview.body);
        assert.equal(captured.length, 1);
        const events = [];
        for await (const part of client.stream({ ...input, delivery: 'stream' }, context, ids)) events.push(part);
        assert.equal(events[0].type, 'response.started');
        assert.equal(events.filter(e => e.type === 'response.completed').length, 1);
        assert.equal(events.filter(e => e.type === 'text.delta').map(e => e.delta).join(''), whole.text);
        assert.deepEqual(events.at(-1).result, whole);
        assert.equal(captured.length, 2);
        assert.deepEqual(events.map(e => e.sequence), events.map((_, i) => i + 1));
    });
}

test('L3 injection only: missing registration, unsupported tools, fault and absent finish fail safely', async () => {
    const catalog = configuration('fiction-v1');
    const unregistered = harness({}, { catalog });
    assert.ok(unregistered.client.validate(prompt, unregistered.context).some(d => d.code === 'missing_adapter'));
    const opts = { catalog, adapters: { 'fiction-v1': fiction } };
    const { client, context } = harness({}, opts);
    const { body } = client.preview({ ...prompt, instructions: 'test' }, context);
    assert.deepEqual(body, { engine: 'Alias.01', incremental: false, turns: [
        { speaker: 'guide', segments: [{ words: 'test' }] }, { speaker: 'human', segments: [{ words: '你好' }] }] });
    assert.equal(client.resolve({ ...prompt, tools }, context).plan, undefined);
    for (const [payload, status] of [[{ fault: true }, 'failed'], [{ fragment: 'hello' }, 'interrupted']]) {
        const h = harness(payload, opts);
        assert.equal((await h.client.complete(prompt, h.context)).status, status);
    }
});

test('L1 profile-only change enforces image support, levels, upper bound and disabled temperature', () => {
    const catalog = configuration();
    catalog.profiles = [{ id: 'user/new', revision: 1, parent: 'builtin/generic-chat', capabilities: {
        image: { status: 'supported' }, stream: { status: 'supported' }, temperature: { status: 'unsupported' },
        'reasoning.effort': { status: 'supported', enum: ['low', 'high'] },
        maxOutputTokens: { status: 'supported', max: 16384 }
    } }];
    catalog.deployments[0].profileId = 'user/new';
    const { client, context, registry } = harness({}, { catalog });
    const { support } = registry.getCapabilities('d');
    assert.equal(support.temperature, 'unsupported');
    assert.equal(support.image, 'supported');
    const input = { ...prompt, reasoning: { effort: 'low' }, generation: { maxOutputTokens: 16384 } };
    const preview = client.preview(input, context);
    assert.equal(preview.body.stream, true);
    assert.equal(preview.body.reasoning_effort, 'low');
    assert.equal(preview.body.max_completion_tokens, 16384);
    for (const connected of [{ temperature: 0 }, { maxOutputTokens: 16385 }, { 'reasoning.effort': 'medium' }]) {
        assert.equal(client.resolve(input, { ...context, connected }).plan, undefined);
    }
});

test('L2 controlled field mapping changes only one field and forbids reserved or duplicate targets', () => {
    const c = configuration();
    const { client, registry, context } = harness({}, { catalog: c });
    const input = { ...prompt, generation: { temperature: 0, maxOutputTokens: 50 } };
    const { max_completion_tokens, ...base } = client.preview(input, context).body;
    c.endpoints[0].encoding = { tokenField: 'max_tokens' };
    registry.replace(c);
    assert.deepEqual(client.preview(input, context).body, { ...base, max_tokens: max_completion_tokens });
    for (const tokenField of ['temperature', 'messages', 'model', 'stream']) {
        c.endpoints[0].encoding.tokenField = tokenField;
        registry.replace(c);
        assert.equal(client.resolve(input, context).plan, undefined);
    }
});

test('same alias at three deployments retains separate capabilities, draft provenance and authorization', () => {
    const c = configuration();
    const ids = ['d', 'second', 'third'];
    const levels = ['low', 'medium', 'high'];
    c.models[0].deploymentIds = ids;
    c.endpoints = ids.map(id => ({ id, providerId: id, protocolId: 'openai-chat', url: 'https://' + id + '.invalid/custom' }));
    c.deployments = ids.map((id, i) => ({ ...c.deployments[0], id, providerId: id, defaultEndpointId: id,
        endpointIds: [id], capabilities: {
            image: { status: i === 2 ? 'unsupported' : 'supported' },
            'search.web': { status: ['supported', 'unsupported', 'unknown'][i] },
            'reasoning.effort': { status: 'supported', enum: i === 1 ? ['low', 'high'] : levels },
            maxOutputTokens: { status: 'supported', max: [32768, 8192, 16384][i] }
        } }));
    const { registry, contextFor, client } = harness({}, { catalog: c });
    const drafts = { d: { 'reasoning.effort': 'medium' }, second: { 'reasoning.effort': 'medium' },
        third: { 'reasoning.effort': 'high' } };
    const resolve = id => client.resolve({ ...prompt, deploymentId: id }, { ...contextFor(id), drafts });
    const items = ids.map(id => registry.getCapabilities(id).candidates[0]);
    assert.deepEqual(items.map(i => i.capabilities.image.status), ['supported', 'supported', 'unsupported']);
    assert.deepEqual(items.map(i => i.capabilities['search.web'].status), ['supported', 'unsupported', 'unknown']);
    assert.deepEqual(items.map(i => i.capabilities.maxOutputTokens.max), [32768, 8192, 16384]);
    assert.equal(items[1].sources.maxOutputTokens.max.at(-1), 'deployment:second');
    assert.equal(resolve('d').plan.body.reasoning_effort, 'medium');
    assert.ok(resolve('second').diagnostics.some(d => d.code === 'suspended_draft'));
    assert.equal(resolve('third').plan.body.reasoning_effort, 'high');
    assert.equal(resolve('d').plan.body.reasoning_effort, 'medium');
    assert.equal(client.resolve(prompt, contextFor('second')).plan, undefined);
});
