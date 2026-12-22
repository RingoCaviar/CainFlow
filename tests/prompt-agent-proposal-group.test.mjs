import test from 'node:test';
import assert from 'node:assert/strict';
import { withFixtureGateway } from './fixtures/model-api/consumer.mjs';
import { createPromptAgentModelReply as rawcreatePromptAgentModelReply } from '../js/features/prompt-agent/prompt-agent-model.js';
const createPromptAgentModelReply = withFixtureGateway(rawcreatePromptAgentModelReply);
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import '../js/features/execution/protocols/openai.js';

const models = [{ id: 'm', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['p'] }];
const providers = [{ id: 'p', protocol: 'openai', endpoint: 'https://example.com/v1', apikey: 'fake' }];

test('direction choices are requested before producing a plan, even if the model replies in the old format', async () => {
    const chat = { id: 'chat', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['p'] };
    const requests = [], stats = [];
    const context = createCanvasContext({ workflowId: 'w', nodes: [], connections: [] });
    const reply = await createPromptAgentModelReply({ message: '给我多套方案', model: chat, models: [...models, chat], providers, providerId: 'p', canvasContext: context, workflowId: 'w',
        recordRequest: record => stats.push(record), fetchRef: async (_, init) => {
            requests.push(JSON.parse(init.body));
            return Response.json({ choices: [{ message: { content: JSON.stringify({ message: '三套', proposals: [{ title: '甲' }, { title: '乙' }] }) } }] });
        } });
    assert.equal(requests.length, 1); assert.equal(stats.length, 1);
    assert.match(requests[0].messages[0].content, /本轮只询问创作方向/);
    assert.equal(reply.intent, 'clarify');
    assert.deepEqual(reply.choices, ['甲', '乙']);
    assert.equal(reply.canvasPlan, undefined);
    assert.equal(reply.proposalGroup, undefined);
});

test('declining multiple directions does not force clarification', async () => {
    const chat = { id: 'chat', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['p'] };
    const reply = await createPromptAgentModelReply({ message: '不要多套方案，直接做深色棚拍', model: chat,
        models: [...models, chat], providers, providerId: 'p', workflowId: 'w',
        fetchRef: async (_, init) => {
            assert.doesNotMatch(JSON.parse(init.body).messages[0].content, /本轮只询问创作方向/);
            return Response.json({ choices: [{ message: { content: JSON.stringify({ intent: 'chat', message: '收到' }) } }] });
        } });
    assert.equal(reply.intent, 'chat');
});
