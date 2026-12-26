import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { bindChat, fixtureGateway } from './fixtures/model-api/consumer.mjs';
import { harness, ids } from './fixtures/model-api/harness.mjs';
import { preflightModelMigration } from '../js/features/model-api/index.js';

const provider = { id: 'relay', endpoint: 'https://relay.invalid/v1', apikey: 'never-forward' };
function input(protocol, overrides = {}) {
    const model = bindChat({ id: 'local', modelId: 'opaque', protocol, providerIds: ['relay'] }, [provider]);
    return { provider, model, messages: [{ role: 'user', content: 'read' }], ...overrides };
}
const chat = { choices: [{ message: { content: 'ok' } }] };
const responses = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] };
const google = { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
for (const [protocol, route, payload] of [
    ['openai', '/v1/chat/completions', chat], ['responses', '/v1/responses', responses],
    ['google', '/v1beta/models/opaque:generateContent', google]
]) {
    test(protocol + ' executes the preview on its authorized endpoint without legacy credentials', async () => {
        const args = input(protocol, { systemPrompt: 'instruction', customParams: { top_p: 0.75 },
            messages: [{ role: 'user', content: 'prior' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'read' }],
            media: ['QUJD', 'REVG'].map(data => ({ url: 'data:image/png;base64,' + data })) });
        const plan = createChatRequestPlan(args);
        assert.ok(plan.url.endsWith(route));
        assert.doesNotMatch(JSON.stringify(plan), /never-forward/);
        const sent = [];
        const fetchRef = fixtureGateway([args.model], async (_, { body, headers }) => {
            sent.push({ body: JSON.parse(body), url: atob(headers['X-Target-URL-B64']) });
            return Response.json(payload);
        });
        const result = await requestChatCompletion(plan, { fetchRef });
        assert.equal(result.text, 'ok');
        assert.equal(sent.length, 1);
        assert.equal(sent[0].url, plan.url);
        const wire = JSON.stringify(sent[0].body).replace(/(?:data:image\/png;base64,)?(?:QUJD|REVG)/g, '[redacted]');
        assert.deepEqual(JSON.parse(wire), JSON.parse(JSON.stringify(plan.preview.requestBody)));
        assert.match(JSON.stringify(sent[0].body), /prior.*reply.*read.*QUJD.*REVG/);
        assert.match(JSON.stringify(sent[0].body), /0\.75/);
    });
}
test('search and files never infer a different URL from the host or model name', () => {
    for (const [protocol, suffix] of [['openai', '/chat/completions'], ['responses', '/responses']]) {
        const args = input(protocol, { searchEnabled: true,
            attachments: [{ name: 'brief.pdf', mimeType: 'application/pdf', data: 'JVBERg==' }] });
        const { url, requestBody } = createChatRequestPlan(args);
        assert.ok(url.endsWith(suffix));
        assert.match(JSON.stringify(requestBody), /web_search/);
        assert.match(JSON.stringify(requestBody), /brief.pdf.*redacted/);
    }
});
for (const [protocol, route, payload] of [
    ['ark-chat', '/api/v3/chat/completions', chat], ['ark-responses', '/api/v3/responses', responses]
]) test(protocol + ' retains its original adapter and cannot silently become a new published binding', async () => {
    const args = input(protocol);
    assert.throws(() => createChatRequestPlan(args), /未绑定/);
    const { catalog } = preflightModelMigration({ models: [args.model], providers: [provider] });
    assert.ok(catalog.endpoints[0].url.endsWith(route));
    assert.doesNotMatch(JSON.stringify(catalog), /never-forward/);
    const { client, context, captured } = harness(payload, { catalog });
    const request = { deploymentId: catalog.deployments[0].id, messages: [{ role: 'user', content: [
        { type: 'text', text: 'read' },
        { type: 'audio', source: { kind: 'inline', mimeType: 'audio/wav', data: 'QUJD' } },
        { type: 'video', source: { kind: 'url', url: 'https://media.invalid/a.mp4' } },
        { type: 'audio', source: { kind: 'file', fileId: 'file-opaque' } }
    ] }] };
    const preview = client.preview(request, context);
    const result = await client.complete(request, context, ids);
    assert.equal(result.text, 'ok');
    assert.equal(captured.length, 1);
    assert.equal(preview.url, catalog.endpoints[0].url);
    assert.doesNotMatch(JSON.stringify(preview), /file-opaque|QUJD/);
    const body = captured[0].body;
    if (protocol === 'ark-chat') {
        assert.deepEqual(body.messages[0].content.map(p => p.type), ['text', 'input_audio', 'video_url', 'input_audio']);
        assert.equal(body.messages[0].content.at(-1).input_audio.file_id, 'file-opaque');
    } else {
        assert.deepEqual(body.input[0].content.map(p => p.type), ['input_text', 'input_audio', 'input_video', 'input_audio']);
        assert.equal(body.input[0].content.at(-1).file_id, 'file-opaque');
    }
});
test('deployment capabilities control parameters and media before any transport', () => {
    const args = input('openai');
    args.model.modelApi.catalog.deployments[0].capabilities.image = { status: 'unsupported' };
    assert.throws(() => createChatRequestPlan({ ...args, media: [{ url: 'data:image/png;base64,QUJD' }] }), /image/);
    assert.throws(() => createChatRequestPlan({ ...args, customParams: { messages: [] } }));
    assert.throws(() => createChatRequestPlan({ ...args, customParams: { max_tokens: 1, max_completion_tokens: 2 } }), /重复/);
    const plan = createChatRequestPlan({ ...args, customParams: { max_tokens: 200 } });
    assert.equal(plan.requestBody.max_completion_tokens ?? plan.requestBody.max_tokens, 200);
});
test('unbound and stale configurations cannot use a legacy key or a fabricated plan', async () => {
    const args = input('openai');
    delete args.model.modelApi;
    assert.throws(() => createChatRequestPlan(args), /未绑定.*供应商与模型.*对话协议/);
    await assert.rejects(requestChatCompletion({ url: provider.endpoint, requestBody: {} }, { fetchRef: assert.fail }));
});
