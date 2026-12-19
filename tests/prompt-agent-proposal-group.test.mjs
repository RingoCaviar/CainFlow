import test from 'node:test';
import assert from 'node:assert/strict';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { normalizeProposalGroup, requestedProposalCount, sourceChanged } from '../js/features/prompt-agent/prompt-agent-proposal-group.js';
import { createPromptAgentConversationStore } from '../js/features/prompt-agent/prompt-agent-conversation-store.js';
import { createPromptAgentModelReply } from '../js/features/prompt-agent/prompt-agent-model.js';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { collectWorkflowMediaOwnerLists } from '../js/features/media/workflow-media-ownership-commit.js';
import '../js/features/execution/protocols/openai.js';

const candidate = (title, prompt) => ({ title, rationale: title, canvasPlan: { version: 1, steps: [{ id: 'image', type: 'ImageGenerate', modelId: 'm', providerId: 'p', parameters: { prompt, generationCount: 1 } }], connections: [] } });
const models = [{ id: 'm', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['p'], referencePrices: [{ providerId: 'p', currency: 'CNY', unit: 'image', amount: 1 }] }];
const providers = [{ id: 'p', protocol: 'openai', endpoint: 'https://example.com/v1', apikey: 'fake' }];

test('preview proposals preserves independent results and invalid candidates and selected apply creates grouped graph', async () => {
    assert.equal(requestedProposalCount('给我多套方案'), 3);
    assert.equal(requestedProposalCount('给我四个不同方向'), 4);
    assert.equal(requestedProposalCount('给我一个方案'), 0);
    const doc = { workflowId: 'w', nodes: [], connections: [] };
    const saved = createSavedCanvasDocument({ document: doc, revision: 'r', models, providers });
    const { result, document } = await saved.dispatch('preview_proposals', { workflowId: 'w', revision: 'r', request: '多套方案', candidates: [candidate('方向甲', '甲'), candidate('方向乙', '乙'), { title: '错误', canvasPlan: { version: 1, steps: [], connections: [] } }] });
    assert.equal(document, undefined);
    const group = result.proposalGroup;
    assert.equal(group.candidates.length, 3);
    assert.ok(group.candidates[0].plan, group.candidates[0].error);
    assert.ok(group.candidates[1].plan, group.candidates[1].error);
    assert.ok(group.candidates[2].error);
    assert.equal(group.candidates[0].estimate.calls, 1);
    const store = createPromptAgentConversationStore();
    store.append({ role: 'agent', text: '多套方案', proposalGroup: group });
    assert.equal(store.getMessage(0).proposalGroup.id, group.id);
    const malicious = { ...group, mediaAssetKeys: ['media:forged'], unknownField: 'ignore' };
    const savedPreview = await saved.dispatch('save_proposals', { workflowId: 'w', revision: 'r', proposalGroup: malicious });
    assert.equal(savedPreview.document.nodes.length, 0);
    assert.deepEqual(savedPreview.result.proposalGroup.mediaAssetKeys, []);
    assert.equal(savedPreview.result.proposalGroup.unknownField, undefined);
    await assert.rejects(saved.dispatch('save_proposals', { workflowId: 'w', revision: 'r', proposalGroup: { ...group, candidates: [group.candidates[0], group.candidates[0]] } }), /重复/);
    await assert.rejects(saved.dispatch('save_proposals', { workflowId: 'w', revision: 'r', proposalGroup: { ...group, candidates: [{ ...group.candidates[0], id: '__proto__' }, ...group.candidates.slice(1)] } }), /无效/);
    const applied = await saved.dispatch('apply_proposals', { workflowId: 'w', revision: 'r', proposalGroup: group, selectedIds: group.candidates.slice(0, 2).map(item => item.id) });
    assert.equal(applied.document.nodes.length, 2);
    assert.equal(applied.document.groups.length, 2);
    const reopened = createSavedCanvasDocument({ document: applied.document, revision: 'next', models, providers });
    const restored = await reopened.dispatch('read_proposals', { workflowId: 'w', revision: 'next' });
    assert.equal(restored.result.proposalGroups[0].id, group.id);
    assert.deepEqual(Object.keys(restored.result.proposalGroups[0].applications[0].nodeIds), group.candidates.slice(0, 2).map(item => item.id));
    const refreshed = await reopened.dispatch('refresh_proposal', { workflowId: 'w', revision: 'next', proposalGroup: restored.result.proposalGroups[0], candidateId: group.candidates[0].id, candidate: candidate('新方向', '新提示词') });
    assert.equal(refreshed.result.proposalGroup.candidates[0].id, group.candidates[0].id);
    assert.equal(refreshed.result.proposalGroup.candidates[0].title, '新方向');
    assert.deepEqual(refreshed.result.proposalGroup.candidates.slice(1), group.candidates.slice(1));
    const mediaGroup = { ...group, mediaAssetKeys: ['media:source'] };
    assert.deepEqual(collectWorkflowMediaOwnerLists({ nodes: [], promptAgent: { messages: [{ proposalGroup: mediaGroup }] } }), [{ ownerType: 'prompt-agent-result', ownerId: `proposal:${group.id}`, assetKeys: ['media:source'] }]);
});

test('proposal context retains original attachments and identifies a changed source', () => {
    const node = { id: 'source', type: 'TextInput', data: { text: '原始方向' } };
    const context = createCanvasContext({ workflowId: 'w', nodes: [node], connections: [], selectedIds: ['source'] });
    const images = [{ imageId: 'original', reference: { name: '上传参考', dataUrl: 'data:image/png;base64,original' } }];
    const group = normalizeProposalGroup([candidate('甲','甲'), candidate('乙','乙')], { count: 2, context, message: '两套方向', models, providers, images });
    assert.deepEqual(group.source.images, images);
    assert.equal(sourceChanged(group, context), false);
    const changed = createCanvasContext({ workflowId: 'w', nodes: [], connections: [], selectedIds: [] });
    assert.equal(sourceChanged(group, changed), true);
});

test('explicit multi-direction request makes one Agent submission and returns three preview candidates', async () => {
    const chat = { id: 'chat', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['p'] };
    const requests = [], stats = [];
    const context = createCanvasContext({ workflowId: 'w', nodes: [], connections: [] });
    const reply = await createPromptAgentModelReply({ message: '给我多套方案', model: chat, models: [...models, chat], providers, providerId: 'p', canvasContext: context, workflowId: 'w',
        recordRequest: record => stats.push(record), fetchRef: async (_, init) => {
            requests.push(JSON.parse(init.body));
            return Response.json({ choices: [{ message: { content: JSON.stringify({ message: '三套', proposals: [candidate('甲', 'a'), candidate('乙', 'b'), candidate('丙', 'c')] }) } }] });
        } });
    assert.equal(requests.length, 1); assert.equal(stats.length, 1);
    assert.ok(requests[0].messages[0].content.includes('3 套独立方向'));
    assert.equal(reply.proposalGroup.candidates.length, 3);
    assert.ok(reply.proposalGroup.candidates.every(item => item.plan && item.estimate.calls === 1));
    assert.equal(reply.canvasExecution, undefined);
});
