import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { withFixtureGateway } from './fixtures/model-api/consumer.mjs';
import { buildVisualReviewSnapshot, buildVisualRefinementPlan, requestVisualReview as rawrequestVisualReview } from '../js/features/prompt-agent/prompt-agent-visual-review.js';
const requestVisualReview = withFixtureGateway(rawrequestVisualReview);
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
    const result = await requestVisualReview({ message: 'Agent 审图：看是否清楚', canvasContext: { ...context, notes: [
        { id: 'shared', shareWithAgent: true, content: '审图便签内容' },
        { id: 'private', shareWithAgent: false, content: '个人记录' }
    ] }, referenceImages: [target], model, provider, workflowId: 'review',
        getCanvasImage: async () => image,
        recordRequest: record => records.push(record), fetchRef: async (_, request) => {
            received.push(JSON.parse(request.body));
            return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: ['颜色一致'], issues: ['主体不够清楚'], directions: ['提高主体对比'], refinement: '提高对比度' }) } }] });
        } });
    assert.equal(received.length, 1);
    assert.equal(JSON.stringify(received).split('审图便签内容').length, 2);
    assert.equal(JSON.stringify(received).includes('个人记录'), false);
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

test('visual refinement retains model and image references after a step ID collision', async () => {
    const review = { snapshot: buildVisualReviewSnapshot(context, [target]), diagnosis: { refinement: '调整亮度' } };
    const occupied = { ...context, nodes: [...context.nodes, { id: 'generate', type: 'Text' }, { id: 'reference_1', type: 'Text' }] };
    const plan = await buildVisualRefinementPlan(occupied, review, { strategy: 'edit' });
    const [reference, generation] = plan.steps;
    assert.equal(plan.modelOverrides[generation.id], 'image');
    assert.equal(plan.providerOverrides[generation.id].image, 'p');
    assert.equal(plan.connections[0].from.ref, reference.id);
    assert.equal(plan.connections[0].to.ref, generation.id);
});

test('ordered comparison retains the captured original when a result changes and aborted request sends nothing', async () => {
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
        signal: AbortSignal.abort(), fetchRef: async () => { called = true; } }), { name: 'AbortError' });
    assert.equal(called, false);
});

test('a matching image passes without an invented change or a plan', async () => {
    const result = await requestVisualReview({ message: 'Agent 审图', canvasContext: context, referenceImages: [target],
        model: { id: 'chat', modelId: 'gpt-4o', protocol: 'openai', capabilities: { imageInput: true } },
        provider: { id: 'p', endpoint: 'https://fixture.test/v1', apikey: 'test' }, workflowId: 'review',
        getCanvasImage: async () => image,
        fetchRef: async () => Response.json({ choices: [{ message: { content: JSON.stringify({
            matches: ['主体完整，包装文字清晰'], issues: [], directions: ['换背景'], refinement: '换成橘色'
        }) } }] }) });
    assert.match(result.message, /审图通过/);
    assert.doesNotMatch(result.message, /换背景|换成橘色/);
    assert.equal(result.visualReview.diagnosis.refinement, '');
    assert.equal(result.canvasPlan, undefined);
});
