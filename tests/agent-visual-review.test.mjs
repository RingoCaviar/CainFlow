import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { buildVisualReviewSnapshot, buildVisualRefinementPlan, requestVisualReview } from '../js/features/prompt-agent/prompt-agent-visual-review.js';
import '../js/features/execution/protocols/openai.js';

const image = 'data:image/png;base64,AAA=';
const context = createCanvasContext({ workflowId: 'review', nodes: [
    { id: 'source', type: 'ImageImport', mediaAssetKeys: ['media:ref'] },
    { id: 'result', type: 'ImageGenerate', prompt: '产品图', apiConfigId: 'image', providerId: 'p', mediaAssetKeys: ['media:a', 'media:b'] }
], connections: [{ id: 'ref', type: 'image', from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'result', port: 'referenceImages' } }] });
const target = { sourceNodeId: 'result', sourceImageIndex: 1, assetKey: 'media:b', dataUrl: image, visualReviewTarget: true };

test('visual review captures explicit original slot and reference identity, rejects replacements', () => {
    const snapshot = buildVisualReviewSnapshot(context, [target]);
    assert.equal(snapshot.workflowId, 'review');
    assert.equal(snapshot.targets[0].assetKey, 'media:b');
    assert.equal(snapshot.targets[0].prompt, '产品图');
    assert.deepEqual(snapshot.targets[0].references.map(item => item.assetKey), ['media:ref']);
    assert.throws(() => buildVisualReviewSnapshot(context, [{ ...target, assetKey: 'media:a' }]), /原图|结果/);
});

test('review makes one explicitly authorized multimodal call and returns structured diagnostic without graph changes', async () => {
    const records = [], received = [];
    const model = { id: 'chat', modelId: 'gpt-4o', taskType: 'chat', protocol: 'openai', providerIds: ['p'], capabilities: { imageInput: true } };
    const provider = { id: 'p', endpoint: 'https://fixture.test/v1', apikey: 'fake' };
    const result = await requestVisualReview({ message: 'Agent 审图：看是否清楚', canvasContext: context, referenceImages: [target], model, provider, workflowId: 'review',
        getCanvasImage: async () => image, authorizeCost: async () => true,
        recordRequest: record => records.push(record), fetchRef: async (_, request) => {
            received.push(JSON.parse(request.body));
            return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: ['颜色一致'], issues: ['主体不够清楚'], directions: ['提高主体对比'], refinement: '提高对比度' }) } }] });
        } });
    assert.equal(received.length, 1);
    assert.equal(records[0].purpose, 'visual-review');
    assert.deepEqual(result.visualReview.diagnosis.issues, ['主体不够清楚']);
    assert.match(result.message, /提高主体对比/);
    assert.equal(result.canvasPlan, undefined);
});

test('refinement previews independent regeneration and explicit edit without changing source', async () => {
    const review = { snapshot: buildVisualReviewSnapshot(context, [target]), diagnosis: { refinement: '提高对比度' } };
    const regeneration = await buildVisualRefinementPlan(context, review, { strategy: 'regenerate' });
    assert.equal(regeneration.steps.find(step => step.id === 'generate').nodeId, undefined);
    assert.equal(regeneration.steps.find(step => step.type === 'ImageImport').assetKey, 'media:ref');
    const edit = await buildVisualRefinementPlan(context, review, { strategy: 'edit' });
    assert.equal(edit.steps.find(step => step.type === 'ImageImport').assetKey, 'media:b');
    assert.equal(edit.steps.find(step => step.id === 'generate').parameters.prompt, '产品图\n提高对比度');
    const inPlace = await buildVisualRefinementPlan(context, review, { strategy: 'in-place' });
    assert.equal(inPlace.steps.find(step => step.id === 'generate').nodeId, 'result');
    assert.equal(inPlace.applyInPlace, true);
    assert.equal(context.nodes.find(node => node.id === 'result').parameters.prompt, '产品图');
    const changed = { ...context, nodes: context.nodes.map(node => node.id === 'result' ? { ...node, effectivePrompt: '新提示词', parameters: { ...node.parameters, prompt: '新提示词' } } : node) };
    await assert.rejects(buildVisualRefinementPlan(changed, review, { strategy: 'in-place' }), /重新审图/);
});

test('ordered comparison retains the captured original when a result changes and cancelled approval sends nothing', async () => {
    const first = { ...target, sourceImageIndex: 0, assetKey: 'media:a' };
    const historical = { historyId: 'old', historyVersion: '1', historyPrompt: '旧海报', historyModel: 'old-model', assetKey: 'media:h', dataUrl: image, visualReviewTarget: true };
    const snapshot = buildVisualReviewSnapshot(context, [target, first, historical]);
    assert.deepEqual(snapshot.targets.map(item => item.assetKey), ['media:b', 'media:a', 'media:h']);
    assert.equal(snapshot.targets[2].prompt, '旧海报');
    const changed = { ...context, nodes: context.nodes.map(node => node.id === 'result' ? { ...node, assets: ['media:replaced'] } : node) };
    const captured = buildVisualReviewSnapshot(changed, [target], { allowCaptured: true });
    assert.equal(captured.targets[0].assetKey, 'media:b');
    assert.ok(captured.targets[0].missing.includes('原始提示词'));
    let called = false;
    await assert.rejects(requestVisualReview({ message: 'Agent 审图', canvasContext: context, referenceImages: [target],
        model: { id: 'chat', modelId: 'gpt-4o', protocol: 'openai', capabilities: { imageInput: true } },
        provider: { id: 'p', endpoint: 'https://fixture.test/v1', apikey: 'test' }, workflowId: 'review',
        authorizeCost: async () => false, fetchRef: async () => { called = true; } }), { name: 'AbortError' });
    assert.equal(called, false);
});

test('experiment review uses the pinned round prompt and references before downstream confirmation', () => {
    const experimentContext = { ...context, nodes: [...context.nodes, {
        id: 'sweep', type: 'BatchSweep', assets: [], name: '矩阵', enabled: true, parameters: {},
        batchSweepRound: { id: 'round', referenceIdentities: [{ nodeId: 'old-reference', index: 0, assetKey: 'media:original' }], selectedResultIds: [],
            combinations: [{ modelId: 'image', providerId: 'p', prompt: '输入', resolvedPrompt: '实际运行提示词', parameters: { count: 1 },
                results: [{ id: 'r1', assetKey: 'media:result' }] }] }
    }] };
    const selected = { sourceNodeId: 'sweep', sourceImageIndex: 0, assetKey: 'media:result', resultId: 'r1', roundId: 'round' };
    const result = buildVisualReviewSnapshot(experimentContext, [selected]);
    assert.equal(result.targets[0].prompt, '实际运行提示词');
    assert.deepEqual(result.targets[0].references, [{ sourceNodeId: 'old-reference', sourceImageIndex: 0, assetKey: 'media:original' }]);
    assert.equal(result.targets[0].providerId, 'p');
    assert.throws(() => buildVisualReviewSnapshot(experimentContext, [{ ...selected, roundId: 'old' }]), /原图|结果/);
});
