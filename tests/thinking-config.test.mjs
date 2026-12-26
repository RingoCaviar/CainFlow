import test from 'node:test';
import assert from 'node:assert/strict';
import { getThinkingCapability, resolveThinking, applyThinking } from '../js/features/execution/thinking-config.js';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { normalizeModelConfig, extractImageResult } from '../js/features/execution/provider-request-utils.js';
import { createPromptAgentConversationStore } from '../js/features/prompt-agent/prompt-agent-conversation-store.js';
import { withFixtureGateway, bindChat, fixtureGateway } from './fixtures/model-api/consumer.mjs';
import { createPromptAgentCompaction as rawcreatePromptAgentCompaction } from '../js/features/prompt-agent/prompt-agent-compaction.js';
const createPromptAgentCompaction = withFixtureGateway(rawcreatePromptAgentCompaction);
const provider = { id: 'p', name: '渠道', endpoint: 'https://relay.invalid/v1', apikey: 'test' };
const model = (profile, task = 'chat', protocol = 'openai') => ({ id: 'm', name: '模型', modelId: 'test', taskType: task, protocol, providerIds: ['p'], thinking: { profile } });
const options = (profile, task = 'chat', protocol = 'openai') => ({ model: model(profile, task, protocol), provider, task, protocol });
const level = value => ({ mode: 'level', value });
for (const [profile, protocol, task, setting, patch] of [
    ['google-image', 'google', 'image', level('minimal'), { generationConfig: { thinkingConfig: { thinkingLevel: 'minimal' } } }],
    ['ttapi-image', 'ttapi', 'image', level('High'), { thinking_level: 'High' }]
]) test(`${profile} ${protocol} maps only supported thinking fields`, () => {
    assert.deepEqual(resolveThinking(options(profile, task, protocol), setting).patch, patch);
});
test('thinking is available only on a bound deployment and uses the protocol’s published levels', () => {
    const config = options('openai-basic');
    assert.equal(getThinkingCapability(config).supported, false);
    config.model.thinking.default = level('high');
    config.model = bindChat(config.model, [provider]);
    assert.deepEqual(getThinkingCapability(config).levels, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(resolveThinking(config).setting.value, 'high');
    assert.equal(resolveThinking(config, { mode: 'default' }).setting.mode, 'default');
    assert.throws(() => resolveThinking(config, level('invalid')), /失效/);
    assert.equal(getThinkingCapability({ ...config, provider: { id: 'removed' } }).supported, false);
});
test('the Google chat protocol honors a saved thinking level and leaves the default unset', () => {
    const chat = bindChat(model('google-level', 'chat', 'google'), [provider]);
    const args = { model: chat, provider, messages: [{ role: 'user', content: 'test' }] };
    assert.deepEqual(getThinkingCapability({ ...args, task: 'chat' }).levels, ['minimal', 'low', 'medium', 'high']);
    assert.equal(createChatRequestPlan(args).requestBody.generationConfig?.thinkingConfig, undefined);
    assert.equal(createChatRequestPlan({ ...args, thinking: level('medium') }).requestBody.generationConfig.thinkingConfig.thinkingLevel, 'medium');
    assert.throws(() => createChatRequestPlan({ ...args, thinking: level('xhigh') }), /reasoning.effort/);
});
test('official Gemini image models constrain thinking levels while relay profiles remain explicit', () => {
    const config = options('auto', 'image', 'google');
    config.provider = { endpoint: 'https://generativelanguage.googleapis.com/v1' };
    config.model.modelId = 'gemini-nano-banana-2.1';
    assert.deepEqual(getThinkingCapability(config).levels, ['minimal', 'medium', 'high']);
    assert.deepEqual(resolveThinking(config, level('medium')).patch, { generationConfig: { thinkingConfig: { thinkingLevel: 'medium' } } });

    config.model.modelId = 'gemini-3.1-flash-image';
    config.model.thinking.profile = 'google-image-extended';
    assert.deepEqual(getThinkingCapability(config).levels, ['minimal', 'high']);
    assert.throws(() => resolveThinking(config, level('medium')), /档位/);

    for (const modelId of ['gemini-3-pro-image', 'gemini-2.5-flash-image']) {
        config.model.modelId = modelId;
        assert.equal(getThinkingCapability(config).supported, false);
        assert.throws(() => resolveThinking(config, level('high')), /不可用/);
        assert.deepEqual(resolveThinking(config, { mode: 'default' }).patch, {});
    }
    assert.deepEqual(getThinkingCapability({ ...config, provider }).levels, ['minimal', 'medium', 'high']);
});
test('Google configuration preserves image and response options; conflicting custom fields fail', () => {
    const body = { generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { imageSize: '2K' } } };
    applyThinking(body, options('google-image', 'image', 'google'), level('high'));
    assert.equal(body.generationConfig.imageConfig.imageSize, '2K');
    assert.deepEqual(body.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
    assert.throws(() => applyThinking({ thinking_level: 'Low' }, options('ttapi-image', 'image', 'ttapi'), level('High')), /冲突/);
    assert.deepEqual(applyThinking({ thinking_level: 'High' }, options('auto', 'image', 'ttapi'), { mode: 'default' }), { thinking_level: 'High' });
});
test('model normalization and Agent restore, clear and compact preserve independent thinking settings', () => {
    const configured = model('openai-basic'); configured.thinking.default = level('high'); configured.thinking.providers = { p: 'openai-max' };
    assert.deepEqual(normalizeModelConfig(configured, 0, [provider]).thinking, configured.thinking);
    const store = createPromptAgentConversationStore(); store.setThinking('chat', 'm', level('high')); store.setThinking('image', 'm', { mode: 'default' });
    store.compact('保留摘要'); store.clear(); const restored = createPromptAgentConversationStore(); restored.restore(JSON.parse(JSON.stringify(store.snapshot())));
    assert.deepEqual(restored.getThinking('chat', 'm'), level('high')); assert.deepEqual(restored.getThinking('image', 'm'), { mode: 'default' });
    restored.restore({}); assert.equal(restored.getThinking('chat', 'm'), undefined);
});
test('chat and Responses search bodies use the same configured default', () => {
    const configured = model('openai-basic'); configured.thinking.default = level('high'); configured.agentSearch = 'web';
    const plan = createChatRequestPlan({ model: bindChat(configured, [provider]), provider, protocol: 'openai', messages: [{ role: 'user', content: 'test' }] });
    assert.equal(plan.requestBody.reasoning_effort, 'high');
    const search = createChatRequestPlan({ model: bindChat({ ...configured, protocol: 'responses' }, [provider]),
        provider, searchEnabled: true, messages: [{ role: 'user', content: 'test' }] });
    assert.deepEqual(search.requestBody.reasoning, { effort: 'high' });
    assert.equal(search.requestBody.reasoning_effort, undefined);
});
test('thought text and intermediate images are excluded from final outputs', async () => {
    const configured = model('google-image', 'image', 'google');
    const payload = { candidates: [{ content: { parts: [{ thought: true, text: 'internal', inlineData: { data: 'THOUGHT' } }, { text: 'final' }, { inlineData: { data: 'FINAL' } }] } }] };
    assert.equal(extractImageResult(provider, payload, configured).dataUrl, 'data:image/png;base64,FINAL');
    const chat = bindChat(model('auto', 'chat', 'google'), [provider]);
    const plan = createChatRequestPlan({ model: chat, provider, messages: [{ role: 'user', content: 'test' }] });
    const result = await requestChatCompletion(plan, { fetchRef: fixtureGateway([chat], async () => Response.json(payload)) });
    assert.equal(result.text, 'final');
});
test('supplier parameter refusal makes one request and never retries without settings', async () => {
    let count = 0;
    const chat = bindChat(model('openai-basic'), [provider]);
    const plan = createChatRequestPlan({ model: chat, provider, thinking: level('high'), messages: [{ role: 'user', content: 'test' }] });
    await assert.rejects(requestChatCompletion(plan, { fetchRef: fixtureGateway([chat], async () => {
        count++;
        return new Response('unsupported reasoning_effort', { status: 400 });
    }) }), e => e.status === 400);
    assert.equal(count, 1);
});

test('compaction uses the captured chat thinking configuration without modifying its budget threshold', async () => {
    const configured = model('openai-basic'); configured.thinking.default = level('high'); configured.autoCompactTokenLimit = 64000;
    let body;
    await createPromptAgentCompaction({ model: configured, providers: [provider], providerId: provider.id, conversation: { messages: [{role:'user', text:'保留海报设计'}] },
        fetchRef: async (_, init) => { body = JSON.parse(init.body); return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({summary:'保留海报设计'})}}]})); } });
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(configured.autoCompactTokenLimit, 64000);
});
