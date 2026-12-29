import assert from 'node:assert/strict';
import test from 'node:test';
import { createCanvasMcpActions } from '../js/features/canvas-mcp/canvas-mcp-actions.js';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { imageParameterCapabilities } from '../js/features/prompt-agent/prompt-agent-model.js';
import { getImageParameterValues } from '../js/nodes/image-parameter-controls.js';
import { createCanvasContext, describeCanvasNodes } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { listNodeDefinitions } from '../js/nodes/registry.js';
import { protocolCatalog } from '../js/features/model-api/index.js';
import { createPromptAgentCanvasAdapter } from '../js/features/prompt-agent/prompt-agent-canvas-adapter.js';
import { projectPlanConnections } from '../js/features/prompt-agent/prompt-agent-reference-inputs.js';
import { normalizeCanvasPlan, describeCanvasPlan } from '../js/features/prompt-agent/prompt-agent-canvas-plan.js';
import '../js/features/execution/protocols/openai.js';
import '../js/features/execution/protocols/ark-video.js';
import '../js/features/execution/protocols/kling-video.js';

test('Agent and MCP describe registered types and default ports even on an empty canvas', () => {
    const inventory = describeCanvasNodes();
    assert.deepEqual(inventory.nodeTypes.filter(t => t.creatable).map(t => t.type), listNodeDefinitions().map(t => t.type));
    const types = ['ImageGenerate', 'TextSplit', 'ImageImport', 'ImageSave'];
    const { capabilities } = createCanvasContext({ nodes: [], connections: [] }).read({ nodeTypes: types });
    assert.deepEqual(capabilities, describeCanvasNodes(types));
    const [generate, split, source, retired] = capabilities.nodeTypes;
    assert.ok(generate.inputs.some(input => input.name === 'referenceImages' && input.multiple));
    assert.equal(split.outputs[0].name, 'part_1');
    assert.deepEqual(source.executionModes, ['active', 'disabled']);
    assert.equal(retired.creatable, false);
    for (const invalid of [[], ['Text', 'Text'], ['unknown']]) {
        assert.throws(() => describeCanvasNodes(invalid), { code: 'invalid_arguments' });
    }
});

test('Agent and saved Canvas MCP expose Ark inference fields and validate the same JSON parameters', async () => {
    const workflowId = 'ark-workflow';
    const nodes = [{ id: 'ark', type: 'ArkInference', prompt: '向量输入', arkParams: '{}', apiConfigId: 'embedding' }];
    const agent = createPromptAgentCanvasAdapter({
        state: { nodes: new Map(nodes.map(node => [node.id, node])), connections: [], selectedNodes: new Set(), models: [], providers: [] },
        serializeNodes: () => nodes, getWorkflowId: () => workflowId
    });
    const { dispatch } = createSavedCanvasDocument({ document: { workflowId, nodes, connections: [] }, revision: 'r1' });
    const scope = { workflowId, revision: 'r1' };
    const context = agent.context(['ark']);
    const { result } = await dispatch('read_canvas', scope);
    assert.deepEqual(result.nodes[0].parameters, context.nodes[0].parameters);
    assert.deepEqual(context.nodes[0].parameters, { prompt: '向量输入', arkParams: '{}' });
    const plan = arkParams => ({ version: 1, steps: [{ id: 'params', nodeId: 'ark', type: 'ArkInference', execute: false,
        parameters: { arkParams } }] });
    assert.throws(() => normalizeCanvasPlan(plan('[]'), context, { mentionedIds: ['ark'] }), /有效的 JSON 对象/);
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan: plan('[]') }), { code: 'invalid_arguments' });
    const changed = await dispatch('edit_canvas', { ...scope, plan: plan('{"dimensions":2}') });
    assert.equal(changed.document.nodes[0].arkParams, '{"dimensions":2}');
});

test('saved model discovery exposes only authorized chat bindings and their public identities', async () => {
    const provider = { id: 'p', name: 'Studio', endpoint: 'https://private.invalid' };
    const model = { id: 'local', modelId: 'upstream', name: 'Writer', providerId: provider.id, providerIds: [provider.id],
        providerModelId: 'writer', taskType: 'chat', protocol: 'openai', protocolId: 'openai-chat' };
    model.modelApi = protocolCatalog.chatConfig(model, provider);
    const binding = model.modelApi.bindings.p;
    binding.authorization = { providerId: 'p', deploymentId: binding.deploymentId, targets: [
        { ...model.modelApi.catalog.endpoints[0], version: 1 }
    ] };
    const { dispatch } = createSavedCanvasDocument({ models: [model], providers: [provider] });
    const list = async () => (await dispatch('list_models', { taskType: 'chat' })).result.models;
    assert.deepEqual(await list(), [{ id: 'local', modelId: 'upstream', name: 'Writer', providers: [{ id: 'p', name: 'Studio' }] }]);
    assert.deepEqual((await dispatch('list_models', {})).result.models, []);
    binding.authorization.targets = [];
    assert.deepEqual(await list(), []);
    await assert.rejects(dispatch('list_models', { taskType: 'invalid' }), { code: 'invalid_arguments' });
});

test('Agent and saved Canvas MCP use the Ark video prompt and ratio instead of stale legacy values', async () => {
    const workflowId = 'ark-video-workflow';
    const node = { id: 'video', type: 'VideoGenerate', apiConfigId: 'video-model', providerId: 'ark',
        prompt: '旧提示词', aspect: '16:9', protocolParams: { prompt: '方舟提示词', ratio: '3:4', referenceVideoUrls: 'https://private.test/video' } };
    const models = [{ id: 'video-model', taskType: 'video', protocol: 'doubao-video', modelId: 'ep-private', providerIds: ['ark'] }];
    const providers = [{ id: 'ark', endpoint: 'https://ark.cn-beijing.volces.com/api/v3', apikey: 'hidden-key' }];
    const live = { ...node, generationInputProjection: { protocolId: 'ark-video' } };
    const agent = createPromptAgentCanvasAdapter({
        state: { nodes: new Map([[node.id, live]]), connections: [], selectedNodes: new Set(), models, providers },
        documentRef: { getElementById: id => id === 'video-param-ratio' ? { options: [{ value: '3:4' }, { value: 'adaptive' }] } : null },
        serializeNodes: () => [node], getWorkflowId: () => workflowId
    });
    const scope = { workflowId, revision: 'r1' };
    const saved = createSavedCanvasDocument({ document: { workflowId, nodes: [node], connections: [] }, revision: 'r1', models, providers });
    const context = agent.context(['video']);
    const initial = (await saved.dispatch('read_canvas', scope)).result.nodes[0];
    assert.deepEqual(initial.parameters, { prompt: '方舟提示词', aspect: '3:4' });
    assert.deepEqual(context.nodes[0].parameters, initial.parameters);
    assert.ok(initial.parameterOptions.aspect.includes('adaptive'));
    assert.ok(context.nodes[0].parameterOptions.aspect.includes('adaptive'));
    assert.doesNotMatch(JSON.stringify(initial), /hidden-key|private\.test/);

    const plan = { version: 1, steps: [{ id: 'edit', nodeId: node.id, type: node.type, execute: false,
        parameters: { prompt: '更新后', aspect: 'adaptive' } }] };
    assert.doesNotThrow(() => normalizeCanvasPlan(plan, context, { mentionedIds: [node.id] }));
    const result = await saved.dispatch('edit_canvas', { ...scope, plan });
    assert.deepEqual(result.document.nodes[0].protocolParams,
        { prompt: '更新后', ratio: 'adaptive', referenceVideoUrls: 'https://private.test/video' });
});

test('Agent and saved Canvas MCP expose only the selected Kling ports, prompt and editable ratios', async () => {
    const workflowId = 'kling-workflow';
    const models = ['text', 'motion'].map(kind => ({ id: kind, taskType: 'video', providerId: 'p', providerIds: ['p'],
        providerModelId: kind, protocolId: 'openlux-kling-' + kind, protocol: 'kling-' + kind,
        modelId: kind === 'text' ? 'kling-video-v4.5-preview' : 'kling-v3' }));
    const providers = [{ id: 'p', endpoint: 'https://relay.invalid' }];
    const nodes = models.map(model => ({ id: model.id, type: 'VideoGenerate', apiConfigId: model.id, providerId: 'p',
        prompt: '旧提示词', aspect: '16:9', protocolParams: { prompt: '湖面', ratio: '4:3', referenceVideoUrls: 'https://private.test/clip.mp4' } }));
    const live = new Map(nodes.map((node, i) => [node.id, { ...node, generationInputProjection: {
        protocolId: models[i].protocol, modelId: models[i].modelId } }]));
    const agent = createPromptAgentCanvasAdapter({ state: { nodes: live, connections: [], selectedNodes: new Set(), models, providers },
        serializeNodes: () => nodes, getWorkflowId: () => workflowId });
    const saved = createSavedCanvasDocument({ document: { workflowId, nodes, connections: [] }, revision: 'r1', models, providers });
    const scope = { workflowId, revision: 'r1' };
    const context = agent.context(['text', 'motion']);
    const initial = (await saved.dispatch('read_canvas', scope)).result;
    for (const { nodes: [text, motion] } of [initial, context]) {
        assert.deepEqual(text.parameters, { prompt: '湖面', aspect: '4:3' });
        assert.deepEqual(motion.parameters, { prompt: '湖面' });
        assert.deepEqual(text.inputs.map(port => port.name), ['prompt', 'params']);
        assert.deepEqual(motion.inputs.map(port => port.name), ['prompt', 'image_1', 'video', 'params']);
        assert.doesNotMatch(JSON.stringify([text, motion]), /private\.test/);
    }
    const plan = nodeId => ({ version: 1, steps: [{ id: 'edit', nodeId, type: 'VideoGenerate', execute: false,
        parameters: { prompt: '船', aspect: 'adaptive' } }] });
    assert.throws(() => normalizeCanvasPlan(plan('motion'), context, { mentionedIds: ['motion'] }), /aspect/);
    const result = await saved.dispatch('edit_canvas', { ...scope, plan: plan('text') });
    assert.equal(result.document.nodes[0].protocolParams.ratio, 'adaptive');
    assert.equal(result.document.nodes[0].protocolParams.prompt, '船');
});

test('Agent and saved Canvas MCP expose file metadata but can only bind files through the desktop', async () => {
    const document = { workflowId: 'files-workflow', connections: [], nodes: [
        { id: 'source', type: 'FileImport', fileImport: { id: 'a'.repeat(32), name: 'notes.md', path: 'D:/private/notes.md' } }
    ] };
    const { dispatch } = createSavedCanvasDocument({ document, revision: 'file-revision' });
    const scope = { workflowId: document.workflowId, revision: 'file-revision' };
    const { result } = await dispatch('read_canvas', scope);
    assert.equal(result.nodes[0].type, 'ImageImport');
    assert.equal(result.nodes[0].name, '导入');
    assert.deepEqual(result.nodes[0].outputs, [
        { name: 'text', type: 'text', label: '文本输出' }, { name: 'file', type: 'file', label: '原件输出' }
    ]);
    assert.deepEqual(result.nodes[0].fileImport, { name: 'notes.md', type: 'text', status: 'registered' });
    assert.doesNotMatch(JSON.stringify(result), /D:\/private|aaaaaaaa/);
    const plan = { version: 1,
        steps: [{ id: 'new-file', type: 'FileImport', execute: false }]
    };
    const agentContext = createCanvasContext(document);
    assert.deepEqual(agentContext.nodes[0].fileImport, result.nodes[0].fileImport);
    assert.deepEqual(agentContext.nodes[0].outputs, result.nodes[0].outputs);
    assert.throws(() => normalizeCanvasPlan(plan, agentContext), /桌面画布/);
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan }), { code: 'invalid_arguments' });
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan: { version: 1,
        steps: [{ id: 'edit-file', type: 'ImageImport', nodeId: 'source', parameters: { path: 'D:/private/notes.md' }, execute: false }]
    } }), { code: 'invalid_arguments' });
});

test('Agent and saved Canvas MCP reject a new link from a source disabled by the same plan', async () => {
    const workflowId = 'disable-and-link';
    const nodes = [
        { id: 'source', type: 'Text', text: 'original', enabled: true },
        { id: 'target', type: 'Text', enabled: true }
    ];
    const workflow = { workflowId, nodes, connections: [] };
    const plan = { version: 1, steps: [
        { id: 'sourceStep', nodeId: 'source', type: 'Text', execute: false, patch: { enabled: false } },
        { id: 'targetStep', nodeId: 'target', type: 'Text', execute: false }
    ], connections: [{ from: { ref: 'sourceStep', port: 'text' }, to: { ref: 'targetStep', port: 'text' } }] };

    const agent = createPromptAgentCanvasAdapter({
        state: { nodes: new Map(nodes.map(node => [node.id, node])), connections: [], selectedNodes: new Set(), models: [], providers: [] },
        serializeNodes: () => nodes, getWorkflowId: () => workflowId
    });
    const mentionedIds = ['source', 'target'];
    const agentContext = agent.context(mentionedIds);
    await assert.rejects(async () => agent.apply(normalizeCanvasPlan(plan, agentContext, { mentionedIds })), /禁用来源/);
    const afterAgent = agent.context(mentionedIds);
    assert.deepEqual(afterAgent.nodes, agentContext.nodes);
    assert.deepEqual(afterAgent.connections, agentContext.connections);

    const { dispatch } = createSavedCanvasDocument({ document: workflow, revision: 'r1' });
    const scope = { workflowId, revision: 'r1' };
    const before = (await dispatch('read_canvas', scope)).result;
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan }), /禁用来源/);
    assert.deepEqual((await dispatch('read_canvas', scope)).result, before);
});

test('saved canvas keeps existing wires when disabling a source and permits a new wire when re-enabling it', async () => {
    const workflowId = 'source-toggle';
    const nodes = ['source', 'retained', 'target'].map(id => ({ id, type: 'Text', enabled: true }));
    const retained = { id: 'retained-wire', from: { nodeId: 'source', port: 'text' },
        to: { nodeId: 'retained', port: 'text' }, type: 'text', order: 4 };
    const { dispatch } = createSavedCanvasDocument({ document: { workflowId, nodes, connections: [retained] }, revision: 'r1' });
    const scope = { workflowId, revision: 'r1' };
    const toggle = enabled => ({ id: 'sourceStep', nodeId: 'source', type: 'Text', execute: false, patch: { enabled } });
    const disabled = await dispatch('edit_canvas', { ...scope, plan: { version: 1, steps: [
        toggle(false), { id: 'keep', nodeId: 'retained', type: 'Text', execute: false }
    ], connections: [{ from: { ref: 'source', port: 'text' }, to: { ref: 'keep', port: 'text' } }] } });
    assert.equal(disabled.document.nodes.find(node => node.id === 'source').enabled, false);
    assert.deepEqual(disabled.document.connections, [retained]);
    const enabled = await dispatch('edit_canvas', { ...scope, plan: { version: 1, steps: [
        toggle(true), { id: 'targetStep', nodeId: 'target', type: 'Text', execute: false }
    ], connections: [{ from: { ref: 'sourceStep', port: 'text' }, to: { ref: 'targetStep', port: 'text' } }] } });
    assert.equal(enabled.document.nodes.find(node => node.id === 'source').enabled, true);
    assert.deepEqual(enabled.document.connections[0], retained);
    assert.deepEqual(enabled.document.connections[1].from, { nodeId: 'source', port: 'text' });
    assert.deepEqual(enabled.document.connections[1].to, { nodeId: 'target', port: 'text' });
});

test('copying an Agent plan cannot turn an existing disabled input into a new wire', async () => {
    const nodes = [{ id: 'source', type: 'Text', enabled: false }, { id: 'target', type: 'Text', enabled: true }];
    const original = { id: 'original', type: 'text', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'target', port: 'text' } };
    const agent = createPromptAgentCanvasAdapter({
        state: { nodes: new Map(nodes.map(node => [node.id, node])), connections: [original], selectedNodes: new Set(['target']), models: [], providers: [] },
        serializeNodes: () => nodes, getWorkflowId: () => 'copy-disabled'
    });
    const before = agent.context();
    const template = normalizeCanvasPlan({ version: 1, steps: [{ id: 'copy', nodeId: 'target', type: 'Text', execute: false }] }, before);
    await assert.rejects(agent.apply(agent.instantiate(template)), /禁用来源/);
    assert.deepEqual(agent.context().connections, before.connections);
});

test('saved MCP and Agent share protocol choices and never replace missing or deleted provider selections', async () => {
    const providers = ['a', 'b'].map(id => ({ id, endpoint: 'https://' + id + '.invalid', name: id,
        modelAccess: { targets: ['generations', 'edits'].map(route => ({
            operation: 'create', version: 1, protocolId: 'openai', authMethod: 'bearer',
            url: 'https://' + id + '.invalid/v1/images/' + route
        })) } }));
    const models = providers.map(({ id }) => ({ id: 'img-' + id, name: 'same', providerId: id, providerIds: [id],
        providerModelId: 'local-' + id, modelId: 'dall-e-3', protocolId: 'openai', protocol: 'openai', taskType: 'image',
        imports: [{ id: 'old', single: false }] }));
    const document = { workflowId: 'w', connections: [], nodes: [
        { id: 'g', type: 'ImageGenerate', apiConfigId: 'old', providerId: 'b', prompt: 'test' }
    ] };
    const scope = { workflowId: 'w', revision: 'r' };
    const { dispatch } = createSavedCanvasDocument({ document, models, providers, revision: scope.revision });
    const { result: listed } = await dispatch('list_models', {});
    const quality = listed.models[1].providers[0].parameters.quality;
    assert.deepEqual(quality, imageParameterCapabilities(models[1], providers[1]).parameters.quality);
    assert.deepEqual(quality.enum, ['', ...getImageParameterValues('openai', 'dall-e-3', models[1]).quality]);
    assert.ok(quality.enum.includes('hd'));
    const { result: canvas } = await dispatch('read_canvas', scope);
    assert.equal(canvas.nodes[0].modelId, 'img-b');
    assert.equal(canvas.nodes[0].providerId, 'b');
    assert.doesNotMatch(JSON.stringify([listed, canvas]), /\.invalid|modelAccess|authMethod/);
    const edit = choice => dispatch('edit_canvas', { ...scope, plan: { version: 1, steps: [
        { id: 'new', type: 'ImageGenerate', parameters: { prompt: 'test' }, ...choice }
    ] } });
    await assert.rejects(edit({}), { code: 'edit_failed' });
    await assert.rejects(edit({ modelId: 'img-a' }), { code: 'invalid_arguments' });
    await assert.rejects(edit({ modelId: 'img-a', providerId: 'b' }), { code: 'invalid_arguments' });
    await assert.rejects(edit({ modelId: 'img-b', providerId: 'b', parameters: { prompt: 'test', quality: 'retired' } }), { code: 'edit_failed' });
    providers[1].modelAccess.targets = [];
    await assert.rejects(edit({ modelId: 'img-b', providerId: 'b' }), { code: 'invalid_arguments' });
    assert.deepEqual((await dispatch('list_models', {})).result.models.map(row => row.id), ['img-a']);
    assert.equal(document.nodes.length, 1);
    assert.equal(document.nodes[0].apiConfigId, 'old');
});

test('saved canvas edits restore the target binding and expose only its active parameters to Agent and MCP', async () => {
    const providers = ['p', 'q'].map(id => ({ id, endpoint: 'https://' + id + '.invalid', apikey: 'fake-' + id,
        modelAccess: { targets: ['generations', 'edits'].map(route => ({
            operation: 'create', version: 1, protocolId: 'openai', authMethod: 'bearer',
            url: 'https://' + id + '.invalid/v1/images/' + route
        })) } }));
    const models = providers.map(({ id }) => ({
        id: id + '-model', modelId: 'same', name: 'same', taskType: 'image', providerIds: [id], providerId: id,
        providerModelId: id, protocol: 'openai', protocolId: 'openai'
    }));
    const scope = { workflowId: 'image-drafts', revision: 'r1' };
    const initial = { id: 'photo', type: 'ImageGenerate', prompt: '原提示词', apiConfigId: 'p-model', providerId: 'p',
        quality: 'medium', resolution: '1K', aspect: '16:9' };
    const document = { workflowId: scope.workflowId, nodes: [initial], connections: [] };
    const { dispatch } = createSavedCanvasDocument({ document, revision: scope.revision, models, providers });
    const change = (id, parameters = {}) => dispatch('edit_canvas', { ...scope, plan: { version: 1, steps: [
        { id: 's', nodeId: 'photo', type: 'ImageGenerate', modelId: id + '-model', providerId: id, execute: false, parameters }
    ] } });
    await change('q', { resolution: '1K', aspect: '2:3', quality: 'high' });
    const read = async () => (await dispatch('read_canvas', scope)).result.nodes[0];
    assert.equal((await read()).parameters.quality, 'high');
    await assert.rejects(change('p', { quality: 'retired' }), { code: 'edit_failed' });
    assert.equal((await read()).providerId, 'q');
    const { document: edited } = await change('p');
    const agent = createPromptAgentCanvasAdapter({
        state: { nodes: new Map([['photo', edited.nodes[0]]]), connections: [], selectedNodes: new Set(), models, providers },
        serializeNodes: () => edited.nodes, getWorkflowId: () => scope.workflowId
    });
    for (const view of [await read(), agent.context(['photo']).nodes[0]]) {
        assert.equal(view.parameters.aspect, '16:9');
        assert.equal(view.parameters.resolution, '1K');
        assert.equal(view.parameters.quality, 'medium');
        assert.equal(view.parameters.prompt, '原提示词');
        assert.doesNotMatch(JSON.stringify(view), /fake-|imageSizeDrafts/);
    }
    assert.deepEqual(document.nodes[0], initial);
});

test('saved Canvas MCP projects and validates OpenAI GIF frame and edit guide settings', async () => {
    const document = { workflowId: 'gif-workflow', connections: [], nodes: [
        { id: 'generate', type: 'ImageGenerate', apiConfigId: 'image', providerId: 'provider', prompt: '摇摆的树' }
    ] };
    const { dispatch } = createSavedCanvasDocument({ document, revision: 'saved-1',
        models: [{ id: 'image', modelId: 'gpt-image-2.6-flare', taskType: 'image', protocol: 'openai', protocolId: 'openai',
            providerId: 'provider', providerModelId: 'local-image', providerIds: ['provider'] }],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', modelAccess: { targets: ['generations', 'edits'].map(route => ({
            operation: 'create', version: 1, protocolId: 'openai', authMethod: 'bearer', url: 'https://controlled.test/v1/images/' + route
        })) } }]
    });
    const listed = await dispatch('list_models', {});
    assert.doesNotMatch(JSON.stringify(listed), /never-exposed|controlled\.test/);
    const fields = listed.result.models[0].providers[0].parameters.protocolParams.properties;
    assert.ok(fields.output_format.enum.includes('gif') && fields.output_format.enum.includes('svg'));
    assert.deepEqual(fields.frame_count, { type: 'integer', minimum: 2, maximum: 16, requiresOutputFormat: ['gif'] });
    assert.deepEqual(fields.frame_duration_ms, { type: 'integer', minimum: 20, maximum: 2000, requiresOutputFormat: ['gif'] });
    assert.deepEqual(fields.edit_guide.enum, ['', 'mask', 'markup']);

    const scope = { workflowId: document.workflowId, revision: 'saved-1' };
    const edit = parameters => dispatch('edit_canvas', { ...scope, plan: { version: 1, steps: [
        { id: 'edit', nodeId: 'generate', type: 'ImageGenerate', execute: false, parameters }
    ] } });
    await assert.rejects(edit({ protocolParams: { frame_count: 12 } }), { code: 'edit_failed' });
    await assert.rejects(edit({ protocolParams: { output_format: 'gif', frame_count: 17 } }), { code: 'edit_failed' });
    const gif = { output_format: 'gif', frame_count: 12, frame_duration_ms: 250 };
    await edit({ protocolParams: gif });
    const read = () => dispatch('read_canvas', scope);
    await assert.rejects(edit({ background: 'transparent' }), { code: 'edit_failed' });
    assert.deepEqual((await read()).result.nodes[0].parameters.protocolParams, gif);
    await edit({ background: 'transparent', protocolParams: { output_format: 'png', edit_guide: 'markup' } });
    const node = (await read()).result.nodes[0];
    assert.equal(node.parameters.background, 'transparent');
    assert.deepEqual(node.parameters.protocolParams, { output_format: 'png', edit_guide: 'markup' });
    assert.equal(node.inputs.find(port => port.name === 'mask').label, '标注图层');
    await assert.rejects(edit({ protocolParams: { output_format: 'svg', edit_guide: '' } }), { code: 'edit_failed' });
    const { document: patched } = await edit({ background: 'opaque', generationCount: 3, protocolParams: { output_format: 'svg', edit_guide: '' } });
    assert.equal(patched.nodes[0].generationCount, 3);
    assert.equal(patched.nodes[0].protocolParams.output_format, 'svg');
});

test('MCP reads and validates visual style edits with revision guards', async () => {
    const node = { id: 'style', type: 'VisualStyle', visualStyle: { preset: 'natural', palette: '青绿' } };
    let applied = 0;
    const { dispatch } = createCanvasMcpActions({ canvasAdapter: {
        context: () => createCanvasContext({ workflowId: 'style-workflow', nodes: [node], connections: [] }),
        async apply(plan) {
            applied++;
            Object.assign(node.visualStyle, plan.steps[0].parameters);
            plan.bindings[plan.steps[0].id] = node.id;
            return plan;
        }
    } });
    const read = await dispatch('read_canvas');
    assert.equal(read.nodes[0].parameters.palette, '青绿');
    const plan = { version: 1, steps: [{ id: 'edit', nodeId: node.id, type: node.type, execute: false, parameters: { palette: '暖棕色' } }] };
    const write = { workflowId: read.workflowId, revision: read.revision, plan };
    await dispatch('edit_canvas', write);
    assert.equal((await dispatch('read_canvas')).nodes[0].parameters.palette, '暖棕色');
    await assert.rejects(dispatch('edit_canvas', write), { code: 'stale_revision' });
    const current = await dispatch('read_canvas');
    plan.steps[0].parameters = { palette: 9 };
    await assert.rejects(dispatch('edit_canvas', { ...write, revision: current.revision }), /类型无效/);
    assert.equal(applied, 1);
});

test('reads a page of the live workflow with a stable revision and projected node fields', async () => {
    const nodes = [
        { id: 'intro', type: 'Text', text: 'First', apikey: 'private' },
        { id: 'next', type: 'Text', text: 'Second' }
    ];
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: { context: () => createCanvasContext({ workflowId: 'wf-a', nodes, connections: [], selectedIds: ['intro'] }) }
    });
    const canvas = await dispatch('read_canvas', {});
    const page = await dispatch('read_canvas', { workflowId: 'wf-a', offset: 1 });
    assert.equal(canvas.workflowId, 'wf-a');
    assert.ok(canvas.revision);
    assert.equal(page.revision, canvas.revision);
    assert.equal(canvas.totalNodes, 2);
    assert.deepEqual(canvas.selectedIds, ['intro']);
    assert.ok(canvas.editableTypes.includes('Text'));
    assert.deepEqual(page.nodes.map(node => node.parameters.text), ['Second']);
    assert.equal(JSON.stringify(canvas).includes('private'), false);
    const scope = { workflowId: canvas.workflowId, revision: canvas.revision, offset: 1 };
    assert.deepEqual(await dispatch('read_canvas', scope), page);
    await assert.rejects(dispatch('read_canvas', scope, { isCurrent: () => false }), { code: 'stale_editor' });
    nodes[0].text = 'Changed between pages';
    await assert.rejects(dispatch('read_canvas', scope), { code: 'stale_revision' });
    assert.notEqual((await dispatch('read_canvas', { offset: 1 })).revision, canvas.revision);
});

test('edits the live graph in place and rejects stale and wrong-workflow writes', async () => {
    const nodes = [{ id: 'intro', type: 'Text', text: 'First' }];
    let workflowId = 'wf-a';
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: {
            context: () => createCanvasContext({ workflowId, nodes, connections: [] }),
            async apply(plan) {
                const step = plan.steps[0];
                nodes.find(node => node.id === step.nodeId).text = step.parameters.text;
                plan.bindings[step.id] = step.nodeId;
                return plan;
            }
        }
    });
    const plan = { version: 1, steps: [{ id: 'edit', nodeId: 'intro', type: 'Text', parameters: { text: 'Revised' } }] };
    const { revision } = await dispatch('read_canvas');
    const edited = await dispatch('edit_canvas', { workflowId, revision, plan });
    assert.deepEqual(edited.bindings, { edit: 'intro' });
    assert.notEqual(edited.revision, revision);
    assert.equal((await dispatch('read_canvas')).nodes[0].parameters.text, 'Revised');
    await assert.rejects(dispatch('edit_canvas', { workflowId, revision, plan }), { code: 'stale_revision' });
    workflowId = 'wf-b';
    await assert.rejects(dispatch('edit_canvas', { workflowId: 'wf-a', revision: edited.revision, plan }), { code: 'wrong_workflow' });
});

test('MCP uses the normal workflow run for commerce and projects only selected results', async () => {
    const workflowId = 'commerce-workflow';
    const node = { id: 'commerce', type: 'ECommerceImageSet', mediaAssetKeys: ['media:current'],
        commerceImageSet: { platformId: 'amazon', selectedShotIds: ['feature'], candidateCount: 3,
            plan: { version: 1, platformId: 'amazon', sourceKey: 'references', confirmed: true,
                sellingPoints: [], shots: [{ id: 'feature', prompt: '当前方案' }] },
            results: [{ shotId: 'feature', status: 'completed', assetKey: 'media:current' }],
            candidates: [{ shotId: 'feature', assetKey: 'media:older', aspect: '1:1', draft: { prompt: '候选草稿' } }] } };
    let startCount = 0;
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: { context: () => createCanvasContext({ workflowId, nodes: [node], connections: [] }) },
        async runWorkflow(input, options) {
            options.validateBeforeRun();
            startCount++;
            assert.equal(input.mode, 'selected-only');
            assert.deepEqual(input.selectedNodeIds, [node.id]);
            assert.equal(input.commerceAction, undefined);
            assert.equal(input.candidateCount, undefined);
            return { workflowId, outcome: 'completed', started: true, executed: true,
                nodeResults: [{ nodeId: node.id, succeeded: true, imageCount: 1, mediaAssetKeys: node.mediaAssetKeys }] };
        }
    });
    const canvas = await dispatch('read_canvas');
    assert.ok(canvas.nodes.find(item => item.id === node.id).inputs.some(port => port.name === 'styleReferenceImages' && port.type === 'image'));
    assert.doesNotMatch(JSON.stringify(canvas), /media:older|候选草稿|finalized|candidateCount|commerceRunSettings/);
    node.commerceImageSet.shotReferences = { '*': ['media:style'] };
    await assert.rejects(dispatch('run_workflow', { workflowId, revision: canvas.revision, nodeIds: [node.id] }), { code: 'stale_revision' });
    assert.doesNotMatch(JSON.stringify((await dispatch('read_canvas')).nodes), /media:style/);
    delete node.commerceImageSet.shotReferences;
    const restored = await dispatch('read_canvas');
    await assert.rejects(dispatch('edit_canvas', { workflowId, revision: restored.revision, plan: { version: 1, steps: [
        { id: 'edit', type: node.type, nodeId: node.id, parameters: { candidateCount: 8 }, execute: false }
    ] } }), /不支持参数.*candidateCount/);
    node.commerceImageSet.candidateCount = 8;
    await assert.rejects(dispatch('run_workflow', { workflowId, revision: restored.revision, nodeIds: [node.id] }), { code: 'stale_revision' });
    const updated = await dispatch('read_canvas');
    node.commerceImageSet.results[0].finalized = true;
    await assert.rejects(dispatch('run_workflow', { workflowId, revision: updated.revision, nodeIds: [node.id] }), { code: 'stale_revision' });
    const locked = await dispatch('read_canvas');
    delete node.commerceImageSet.results[0].finalized;
    await assert.rejects(dispatch('run_workflow', { workflowId, revision: locked.revision, nodeIds: [node.id] }), { code: 'stale_revision' });
    const unlocked = await dispatch('read_canvas');
    assert.deepEqual([updated.nodes, locked.nodes, unlocked.nodes], [canvas.nodes, canvas.nodes, canvas.nodes]);
    assert.equal(startCount, 0);
    const run = await dispatch('run_workflow', { workflowId, revision: unlocked.revision, nodeIds: [node.id] });
    await new Promise(resolve => setImmediate(resolve));
    const result = await dispatch('get_workflow_run', run);
    assert.equal(result.status, 'completed');
    assert.equal(startCount, 1);
    assert.deepEqual(result.nodeResults[0].mediaAssetKeys, ['media:current']);
});

test('MCP omits stale or unverified commerce output from canvas reads and batch selection', async () => {
    const workflowId = 'commerce-references';
    const source = { id: 'source', type: 'ImageImport', mediaAssetKeys: ['media:original'] };
    const commerce = { id: 'commerce', type: 'ECommerceImageSet', mediaAssetKeys: ['media:result'], imageCount: 1,
        commerceImageSet: { plan: { sourceKey: 'saved-plan', referenceRevision: 'v1:["media:original"]' } } };
    const edge = { id: 'ref', from: { nodeId: source.id, port: 'image' }, to: { nodeId: commerce.id, port: 'referenceImages' } };
    const { dispatch } = createCanvasMcpActions({ canvasAdapter: { context: () => createCanvasContext({
        workflowId, nodes: [source, commerce], connections: [edge], selectedIds: [commerce.id] }) } });

    const initial = await dispatch('read_canvas');
    assert.deepEqual(initial.nodes[1].assets, ['media:result']);
    assert.equal(initial.nodes[1].imageCount, 1);
    source.mediaAssetKeys = ['media:replacement'];
    const stale = await dispatch('read_canvas');
    assert.deepEqual(stale.nodes[1].assets, []);
    assert.equal(stale.nodes[1].assetCount, 0);
    assert.equal(stale.nodes[1].imageCount, undefined);
    await assert.rejects(dispatch('generate_image_batch', { workflowId, revision: stale.revision, prompt: '批处理' }), /没有可用原图/);

    delete commerce.commerceImageSet.plan.referenceRevision;
    const legacy = await dispatch('read_canvas');
    assert.deepEqual(legacy.nodes[1].assets, []);
    assert.equal(legacy.nodes[1].imageCount, undefined);
    source.enabled = false;
    assert.deepEqual((await dispatch('read_canvas')).nodes[1].assets, []);
    source.enabled = true;

    commerce.commerceImageSet.plan = null;
    commerce.commerceImageSet.previousExportResults = [{ outputKey: 'media:result', referenceRevision: 'v1:["media:original"]' }];
    const archived = await dispatch('read_canvas');
    assert.deepEqual(archived.nodes[1].assets, []);
    source.mediaAssetKeys = ['media:original'];
    assert.deepEqual((await dispatch('read_canvas')).nodes[1].assets, ['media:result']);
});

test('MCP applies ordinary scalar edits through the native controls and preserves node identity', async () => {
    const workflowId = 'scalar-edit';
    const edits = [
        ['chat', 'TextChat', [
            ['prompt', 'prompt', 'new question'], ['sysprompt', 'sysprompt', 'private instruction'],
            ['fixed', 'fixed', true, 'checkbox']
        ]],
        ['video', 'VideoGenerate', [
            ['prompt', 'prompt', 'new scene'], ['aspect', 'aspect', '9:16', 'select'],
            ['generationCount', 'generation-count', 3, 'number']
        ]],
        ['color', 'ColorReset', [
            ['whiteBalanceMode', 'white-balance', 'auto', 'select'], ['temperature', 'temperature', -30, 'range']
        ]],
        ['split', 'TextSplit', [
            ['previewEnabled', 'preview-enabled', false, 'checkbox']
        ]]
    ];
    const state = { nodes: new Map(), connections: [], selectedNodes: new Set(), models: [], providers: [] };
    const controls = new Map();
    const changes = [];
    for (const [id, type, fields] of edits) {
        const node = { id, type };
        state.nodes.set(id, node);
        for (const [field, suffix, value, inputType] of fields) {
            const options = field === 'aspect' ? ['16:9', '9:16'] : ['original', 'auto'];
            const control = {
                type: inputType,
                ...(inputType === 'select' ? { options: options.map(value => ({ value })) } : {}),
                ...(inputType === 'number' ? { min: '1' } : {}),
                dispatchEvent(event) {
                    if (event.type !== 'change') return;
                    node[field] = typeof value === 'boolean' ? this.checked : typeof value === 'number' ? Number(this.value) : this.value;
                    changes.push([id, field]);
                }
            };
            controls.set(`${id}-${suffix}`, control);
        }
    }
    const documentRef = { body: { children: [] }, defaultView: { Event }, getElementById: id => controls.get(id) };
    let saves = 0;
    const canvasAdapter = createPromptAgentCanvasAdapter({ state, documentRef, getWorkflowId: () => workflowId,
        serializeNodes: () => [...state.nodes.values()], origin: () => ({ x: 0, y: 0 }), graphChanged: () => {},
        session: () => ({ applyCanvasBatch: async (mutate, persist) => { await mutate(); await persist(); return { historyId: 'edit' }; } }),
        save: async () => { saves++; return true; }
    });
    const { dispatch } = createCanvasMcpActions({ canvasAdapter });
    const { revision } = await dispatch('read_canvas');
    const steps = edits.map(([id, type, fields]) => ({ id: `edit-${id}`, type, nodeId: id,
        parameters: Object.fromEntries(fields.map(([field, , value]) => [field, value])) }));
    await dispatch('edit_canvas', { workflowId, revision, plan: { version: 1, steps } });
    const edited = await dispatch('read_canvas');
    assert.deepEqual(edited.nodes.map(node => [node.id, node.parameters]), steps.map(step => [step.nodeId, step.parameters]));
    assert.deepEqual(changes, edits.flatMap(([id, , fields]) => fields.map(([field]) => [id, field])));
    assert.equal(saves, 1);
});

test('uses only listed model and provider identities for typed generation edits', async () => {
    const workflowId = 'wf-a';
    const models = [{ id: 'other-model', modelId: 'gemini-image', name: 'Image model', apikey: 'hidden',
        providers: [{ id: 'other-provider', name: 'Alternate', endpoint: 'https://private.test/v1' }, { id: 'second-provider', name: 'Second' }] }];
    let applied;
    const { dispatch } = createCanvasMcpActions({
        getImageModels: () => models,
        canvasAdapter: {
            context: () => createCanvasContext({ workflowId, nodes: [], connections: [] }),
            async apply(plan) { applied = plan; return plan; }
        }
    });
    assert.deepEqual(await dispatch('list_models'), { models: [{
        id: 'other-model', modelId: 'gemini-image', name: 'Image model',
        providers: [{ id: 'other-provider', name: 'Alternate' }, { id: 'second-provider', name: 'Second' }]
    }] });
    const { revision } = await dispatch('read_canvas');
    const edit = (choices) => dispatch('edit_canvas', { workflowId, revision, plan: { version: 1, steps: [{
        id: 'generate', type: 'ImageGenerate', parameters: { prompt: 'Retouch' }, ...choices
    }] } });
    await assert.rejects(edit({ modelId: 'other-model' }), { code: 'invalid_arguments' });
    await assert.rejects(edit({ modelId: 'other-model', providerId: 'unbound' }), { code: 'invalid_arguments' });
    await assert.rejects(edit({ modelId: 'custom-url', providerId: 'other-provider' }), { code: 'invalid_arguments' });
    assert.equal(applied, undefined);
    await edit({ modelId: 'other-model', providerId: 'other-provider' });
    assert.deepEqual(applied.modelOverrides, { generate: 'other-model' });
    assert.deepEqual(applied.providerOverrides, { generate: { 'other-model': 'other-provider' } });
});

test('local original import stages the chosen file under the resolved step ID', async () => {
    const { createLocalImageImporter } = await import('../js/features/canvas-mcp/canvas-local-image-import.js');
    const context = createCanvasContext({ workflowId: 'wf-a', nodes: [{ id: 'local_0', type: 'Text' }], connections: [] });
    const nodeId = 'node_' + crypto.randomUUID();
    const fileImport = { id: 'a'.repeat(32), name: 'image.png', kind: 'image' };
    const importImages = createLocalImageImporter({
        pickWebImages: async () => ({ items: [{ nodeId, fileImport }], finish() {} }),
        canvasAdapter: {
            context: () => context,
            async apply(plan, _model, _change, _current, { stagedImports }) {
                const { id } = plan.steps[0];
                assert.notEqual(id, 'local_0');
                assert.deepEqual(stagedImports.get(id), { nodeId, fileImport });
                return { bindings: { [id]: nodeId } };
            }
        }
    });
    const result = await importImages({}, { context, isCurrent: () => true });
    assert.deepEqual(result.imported, [{ nodeId, referenceId: fileImport.id }]);
});

test('edit_canvas preserves client bindings and model choices across a step ID collision', async () => {
    const workflowId = 'wf-a';
    const { dispatch } = createCanvasMcpActions({
        getImageModels: () => [{ id: 'image', providers: [{ id: 'p' }] }],
        canvasAdapter: {
            context: () => createCanvasContext({ workflowId, nodes: [{ id: 'hero', type: 'Text' }], connections: [] }),
            async apply(plan) {
                const [step] = plan.steps;
                assert.notEqual(step.id, 'hero');
                assert.equal(step.nodeId, undefined);
                assert.equal(plan.modelOverrides[step.id], 'image');
                assert.equal(plan.providerOverrides[step.id].image, 'p');
                plan.bindings[step.id] = 'new-node';
                return plan;
            }
        }
    });
    const { revision } = await dispatch('read_canvas');
    const result = await dispatch('edit_canvas', { workflowId, revision, plan: { version: 1, steps: [
        { id: 'hero', type: 'ImageGenerate', parameters: { prompt: 'Retouch' }, modelId: 'image', providerId: 'p' }
    ] } });
    assert.deepEqual(result.bindings, { hero: 'new-node' });
});

test('applies a selected image batch once and starts only its newly bound generation and preview nodes', async () => {
    const workflowId = 'wf-a';
    const nodes = Array.from({ length: 12 }, (_, index) => ({
        id: `source-${index}`, type: 'ImageImport', mediaAssetKeys: [`media:source-${index}`]
    }));
    let selectedIds = nodes.map(node => node.id);
    let applied;
    let runInput;
    const { dispatch } = createCanvasMcpActions({
        getImageDefaults: () => ({ modelId: 'model', providerIds: { model: 'provider' } }),
        canvasAdapter: {
            context: () => createCanvasContext({ workflowId, nodes, connections: [], selectedIds }),
            async apply(plan, modelId, _onPlanChange, isCurrent) {
                assert.equal(applied, undefined);
                assert.equal(modelId, 'model');
                assert.ok(isCurrent());
                applied = plan;
                for (const step of plan.steps) {
                    const id = `new-${step.id}`;
                    plan.bindings[step.id] = id;
                    nodes.push({ id, type: step.type });
                }
                return plan;
            }
        },
        async runWorkflow(input, options) {
            options.validateBeforeRun();
            runInput = input;
            return { workflowId, outcome: 'completed' };
        }
    });
    const prompt = '统一成自然棚拍风格';
    const original = await dispatch('read_canvas');
    selectedIds = selectedIds.slice(1);
    await assert.rejects(dispatch('generate_image_batch', { workflowId, revision: original.revision, prompt, run: true }),
        { code: 'stale_revision' });
    assert.equal(applied, undefined);
    selectedIds = original.selectedIds;
    const canvas = await dispatch('read_canvas');
    const batch = await dispatch('generate_image_batch', { workflowId, revision: canvas.revision, prompt, run: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(applied.steps.filter(step => step.type === 'Text').length, 1);
    assert.equal(applied.steps.filter(step => step.type === 'ImageGenerate').length, 12);
    assert.equal(applied.steps.filter(step => step.type === 'ImagePreview').length, 12);
    assert.deepEqual(applied.connections.filter(edge => edge.to.port === 'referenceImages').map(edge => edge.from.ref), original.selectedIds);
    assert.notEqual(batch.revision, canvas.revision);
    assert.equal(batch.nodeIds.length, 24);
    assert.deepEqual(runInput, { mode: 'selected-only', selectedNodeIds: batch.nodeIds, imageBatch: true });
    assert.equal((await dispatch('get_workflow_run', batch.run)).status, 'completed');
});

test('an explicit typed connection can replace an existing prompt input', async () => {
    const nodes = [
        { id: 'old-text', type: 'Text', text: 'Original prompt' },
        { id: 'new-text', type: 'Text', text: 'New prompt' },
        { id: 'image', type: 'ImageGenerate', apiConfigId: 'model', providerId: 'provider' }
    ];
    let connections = [{ id: 'original', from: { nodeId: 'old-text', port: 'text' }, to: { nodeId: 'image', port: 'prompt' } }];
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: {
            context: () => createCanvasContext({ workflowId: 'wf-a', nodes, connections }),
            async apply(plan) {
                plan.bindings.target = 'image';
                connections = projectPlanConnections(plan, connections, ref => plan.bindings[ref] || ref);
                return plan;
            }
        }
    });
    const { revision, workflowId } = await dispatch('read_canvas');
    await dispatch('edit_canvas', { workflowId, revision, plan: {
        version: 1,
        steps: [{ id: 'target', type: 'ImageGenerate', nodeId: 'image' }],
        connections: [{ from: { ref: 'new-text', port: 'text' }, to: { ref: 'target', port: 'prompt' } }]
    } });
    const canvas = await dispatch('read_canvas');
    assert.deepEqual(canvas.connections.map(({ from, to }) => [from.nodeId, to.nodeId, to.port]), [['new-text', 'image', 'prompt']]);
});

test('runs a selected live node and reports its own results after switching workflows', async () => {
    let workflowId = 'wf-a';
    const nodes = [{ id: 'intro', type: 'Text', text: 'First' }, { id: 'next', type: 'Text', text: 'Second' }];
    const completion = Promise.withResolvers();
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: { context: () => createCanvasContext({ workflowId, nodes, connections: [] }) },
        async runWorkflow(input, options) {
            options.validateBeforeRun();
            await completion.promise;
            return {
                workflowId: 'wf-a', outcome: 'completed', started: true, executed: true,
                nodeResults: input.selectedNodeIds.map(nodeId => ({
                    nodeId, succeeded: true, texts: [nodes.find(node => node.id === nodeId).text], error: 'hidden',
                    modelUsage: [{ totalTokens: 9, inputTokens: -2, arbitrary: 'hidden' }],
                    images: ['data:image/png;base64,YQ=='], mediaAssetKeys: ['media:a']
                }))
            };
        }
    });
    const { revision } = await dispatch('read_canvas');
    const run = await dispatch('run_workflow', { workflowId, revision, nodeIds: ['next'] });
    assert.equal(run.status, 'running');
    assert.equal((await dispatch('get_workflow_run', run)).status, 'running');
    workflowId = 'wf-b';
    completion.resolve();
    await new Promise(resolve => setImmediate(resolve));
    const result = await dispatch('get_workflow_run', run);
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.nodeResults, [{ nodeId: 'next', succeeded: true, texts: ['Second'], imageCount: 1,
        mediaAssetKeys: ['media:a'], modelUsage: [{ totalTokens: 9 }] }]);
    await assert.rejects(dispatch('get_workflow_run', { ...run, workflowId: 'wf-b' }), { code: 'run_not_found' });
    await assert.rejects(dispatch('run_workflow', { workflowId: 'wf-a', revision }), { code: 'wrong_workflow' });
});

test('reads only the exact bounded inline image captured by the requested run', async () => {
    const workflowId = 'wf-a';
    const vector = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: { context: () => createCanvasContext({ workflowId, nodes: [], connections: [] }) },
        async runWorkflow() {
            return { workflowId, outcome: 'completed', nodeResults: [{
                nodeId: 'image', succeeded: true, images: [
                    'data:image/png;base64,YQ==',
                    'https://example.test/image.png',
                    'data:image/svg+xml;base64,YQ==',
                    'data:image/png;base64,' + 'A'.repeat(6_000_001)
                ]
            }, {
                nodeId: 'vector', succeeded: true, images: [`data:image/svg+xml;base64,${vector}`], mediaAssetKeys: ['media:svg']
            }] };
        }
    });
    const { revision } = await dispatch('read_canvas');
    const { runId } = await dispatch('run_workflow', { workflowId, revision });
    await new Promise(resolve => setImmediate(resolve));
    const query = { workflowId, runId, nodeId: 'image' };
    assert.deepEqual(await dispatch('get_run_image', { ...query, index: 0 }), { mimeType: 'image/png', data: 'YQ==' });
    assert.deepEqual(await dispatch('get_run_image', { ...query, nodeId: 'vector', index: 0 }), { mimeType: 'image/svg+xml', data: vector });
    for (const index of [1, 2, 3]) {
        await assert.rejects(dispatch('get_run_image', { ...query, index }), { code: 'image_unavailable' });
    }
    await assert.rejects(dispatch('get_run_image', { ...query, nodeId: 'other', index: 0 }), { code: 'image_unavailable' });
    await assert.rejects(dispatch('get_run_image', { ...query, workflowId: 'wf-b', index: 0 }), { code: 'run_not_found' });
});

test('pages successful run node statuses within the encoded response budget', async () => {
    const workflowId = 'wf-a';
    const nodeResults = Array.from({ length: 14 }, (_, index) => ({
        nodeId: `node-${index}`, succeeded: true, texts: Array(5).fill('😀'.repeat(2000))
    }));
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: { context: () => createCanvasContext({ workflowId, nodes: [], connections: [] }) },
        async runWorkflow() {
            return { workflowId, outcome: 'completed', nodeResults };
        }
    });
    const { revision } = await dispatch('read_canvas');
    const { runId } = await dispatch('run_workflow', { workflowId, revision });
    await new Promise(resolve => setImmediate(resolve));
    const all = [];
    let offset = 0;
    do {
        const page = await dispatch('get_workflow_run', { workflowId, runId, offset });
        assert.equal(page.offset, offset);
        assert.equal(page.total, nodeResults.length);
        assert.ok(page.nodeResults.length > 0 && page.nodeResults.length < page.total);
        assert.ok(JSON.stringify(page).replace(/[^\x00-\x7e]/g, '\\u0000').length < 1024 * 1024);
        all.push(...page.nodeResults);
        offset = page.nextOffset;
    } while (offset !== null);
    assert.deepEqual(all.map(node => node.nodeId), nodeResults.map(node => node.nodeId));
    assert.deepEqual(all.at(-1).texts, nodeResults.at(-1).texts);
    await assert.rejects(dispatch('get_workflow_run', { workflowId, runId, offset: -1 }), { code: 'invalid_arguments' });
});

test('retains paged node summaries past 100 even when text exceeds the run cache budget', async () => {
    const workflowId = 'wf-a';
    const nodeResults = Array.from({ length: 105 }, (_, index) => ({
        nodeId: `node-${index}`,
        ...(index === 100
            ? { succeeded: false, failureCategory: 'invalid_api_key', error: 'Untrusted provider detail: secret-value' }
            : { succeeded: true, texts: Array(5).fill('😀'.repeat(2000)) })
    }));
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: { context: () => createCanvasContext({ workflowId, nodes: [], connections: [] }) },
        runWorkflow: async () => ({ workflowId, outcome: 'completed', nodeResults })
    });
    const { revision } = await dispatch('read_canvas');
    const { runId } = await dispatch('run_workflow', { workflowId, revision });
    await new Promise(resolve => setImmediate(resolve));
    const all = [];
    let offset = 0;
    do {
        const page = await dispatch('get_workflow_run', { workflowId, runId, offset });
        assert.equal(page.total, nodeResults.length);
        assert.equal(page.nodeResultsOmitted, undefined);
        all.push(...page.nodeResults);
        offset = page.nextOffset;
    } while (offset !== null);
    assert.deepEqual(all.map(node => node.nodeId), nodeResults.map(node => node.nodeId));
    assert.equal(all[0].texts.length, 5);
    assert.equal(all[100].errorCode, 'node_invalid_api_key');
    assert.match(all[100].error, /供应商拒绝了 API 密钥/);
    assert.ok(!JSON.stringify(all).includes('secret-value'));
    assert.equal(all[104].detailsOmitted, true);
    assert.equal(all[104].texts, undefined);
});

test('reports stale launch guards and preflight failures on the accepted run ID', async () => {
    const workflowId = 'wf-a';
    const node = { id: 'source', type: 'Text', text: 'Original' };
    let invalidate = true;
    const { dispatch } = createCanvasMcpActions({
        canvasAdapter: { context: () => createCanvasContext({ workflowId, nodes: [node], connections: [] }) },
        async runWorkflow(_input, { validateBeforeRun }) {
            if (invalidate) node.text = 'Changed during launch';
            validateBeforeRun();
            return { started: false, reason: 'incomplete-model-configuration', error: 'private-path' };
        }
    });
    const run = async () => {
        const { revision } = await dispatch('read_canvas');
        const { runId } = await dispatch('run_workflow', { workflowId, revision });
        await new Promise(resolve => setImmediate(resolve));
        return dispatch('get_workflow_run', { workflowId, runId });
    };
    const stale = await run();
    assert.equal(stale.status, 'failed');
    assert.equal(stale.errorCode, 'stale_revision');
    invalidate = false;
    const blocked = await run();
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.errorCode, 'incomplete_model_configuration');
    assert.match(blocked.error, /检查目标节点的模型和供应商配置/);
    assert.ok(!JSON.stringify(blocked).includes('private-path'));
});

test('Agent and saved Canvas MCP project executionMode, patch it via step.patch and enforce shared validation rules', async () => {
    const workflowId = 'wf-exec-mode';
    const nodes = [
        { id: 'img_src', type: 'ImageImport', x: 40, y: 100, mediaAssetKeys: ['media:img1'] },
        { id: 'disabled_src', type: 'ImageImport', x: 40, y: 300, enabled: false, mediaAssetKeys: ['media:img2'] },
        { id: 'resize_ok', type: 'ImageResize', x: 300, y: 100, isSucceeded: true, mediaAssetKeys: ['media:res1'] },
        { id: 'resize_empty', type: 'ImageResize', x: 300, y: 300, isSucceeded: false },
        { id: 'preview_dst', type: 'ImagePreview', x: 600, y: 100 }
    ];
    const connections = [
        { id: 'c_ok', from: { nodeId: 'img_src', port: 'image' }, to: { nodeId: 'resize_ok', port: 'image' }, type: 'image' }
    ];
    const agent = createPromptAgentCanvasAdapter({
        state: { nodes: new Map(nodes.map(n => [n.id, n])), connections, selectedNodes: new Set(), models: [], providers: [] },
        serializeNodes: () => nodes, getWorkflowId: () => workflowId
    });
    const { dispatch } = createSavedCanvasDocument({ document: { workflowId, nodes, connections }, revision: 'r1' });
    const scope = { workflowId, revision: 'r1' };

    // 1. Public node projection matches between Agent and Canvas MCP
    const agentCtx = agent.context(['img_src', 'disabled_src', 'resize_ok', 'resize_empty', 'preview_dst']);
    const { result: mcpCanvas } = await dispatch('read_canvas', scope);
    const byId = Object.fromEntries(mcpCanvas.nodes.map(n => [n.id, n]));
    const agentById = Object.fromEntries(agentCtx.nodes.map(n => [n.id, n]));
    for (const id of Object.keys(byId)) {
        assert.equal(byId[id].executionMode, agentById[id].executionMode);
        assert.equal(byId[id].enabled, agentById[id].enabled);
        assert.equal(byId[id].hasReusableResult, agentById[id].hasReusableResult);
    }
    assert.equal(byId.disabled_src.executionMode, 'disabled');
    assert.equal(byId.disabled_src.enabled, false);
    assert.equal(byId.resize_ok.executionMode, 'active');
    assert.equal(byId.resize_ok.hasReusableResult, true);
    assert.equal(byId.resize_empty.hasReusableResult, false);
    assert.equal(byId.img_src.hasReusableResult, false);

    // 2. Rejects unsupported bypass on both Agent & MCP
    const unsupportedBypassPlan = {
        version: 1,
        steps: [{ id: 's1', type: 'ImageImport', nodeId: 'img_src', execute: false, patch: { executionMode: 'bypass' } }]
    };
    assert.throws(() => normalizeCanvasPlan(unsupportedBypassPlan, agentCtx, { mentionedIds: ['img_src'] }), /不支持跳过/);
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan: unsupportedBypassPlan }), /不支持跳过/);

    // 3. Rejects freeze on node without reusable result and on static source
    const emptyFreezePlan = {
        version: 1,
        steps: [{ id: 's1', type: 'ImageResize', nodeId: 'resize_empty', execute: false, patch: { executionMode: 'freeze' } }]
    };
    assert.throws(() => normalizeCanvasPlan(emptyFreezePlan, agentCtx, { mentionedIds: ['resize_empty'] }), /尚无有效成功结果/);
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan: emptyFreezePlan }), /尚无有效成功结果/);

    const staticFreezePlan = {
        version: 1,
        steps: [{ id: 's1', type: 'ImageImport', nodeId: 'img_src', execute: false, patch: { executionMode: 'freeze' } }]
    };
    assert.throws(() => normalizeCanvasPlan(staticFreezePlan, agentCtx, { mentionedIds: ['img_src'] }), /不支持结果锁定/);
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan: staticFreezePlan }), /不支持结果锁定/);

    // 4. Rejects execute: true on frozen or disabled node
    const execFrozenPlan = {
        version: 1,
        steps: [{ id: 's1', type: 'ImageResize', nodeId: 'resize_ok', execute: true, patch: { executionMode: 'freeze' } }]
    };
    assert.throws(() => normalizeCanvasPlan(execFrozenPlan, agentCtx, { mentionedIds: ['resize_ok'] }), /不能直接执行已锁定结果/);
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan: execFrozenPlan }), /不能直接执行已锁定结果/);

    const execDisabledPlan = {
        version: 1,
        steps: [{ id: 's1', type: 'ImageResize', nodeId: 'resize_ok', execute: true, patch: { executionMode: 'disabled' } }]
    };
    assert.throws(() => normalizeCanvasPlan(execDisabledPlan, agentCtx, { mentionedIds: ['resize_ok'] }), /不能执行已停用的节点/);
    await assert.rejects(dispatch('edit_canvas', { ...scope, plan: execDisabledPlan }), /不能执行已停用的节点/);

    // 4b. Preview describes executionMode changes cleanly
    const previewPlan = normalizeCanvasPlan({
        version: 1,
        steps: [{ id: 's1', type: 'ImageResize', nodeId: 'resize_ok', execute: false, patch: { executionMode: 'bypass' } }]
    }, agentCtx, { mentionedIds: ['resize_ok'] });
    const previewText = describeCanvasPlan(previewPlan, agentCtx).join('\n');
    assert.match(previewText, /执行状态.*正常.*跳过/);

    // 5. Valid step.patch sets bypass; rejects new wire from empty or disabled-upstream bypass chain, allows valid bypass chain
    const patched = await dispatch('edit_canvas', {
        ...scope,
        plan: {
            version: 1,
            steps: [
                { id: 's1', type: 'ImageResize', nodeId: 'resize_ok', execute: false, patch: { executionMode: 'bypass' } },
                { id: 's2', type: 'ImageResize', nodeId: 'resize_empty', execute: false, patch: { executionMode: 'bypass' } }
            ]
        }
    });
    assert.equal(patched.document.nodes.find(n => n.id === 'resize_ok').executionMode, 'bypass');
    assert.equal(patched.document.nodes.find(n => n.id === 'resize_empty').executionMode, 'bypass');

    const { dispatch: dispatch2 } = createSavedCanvasDocument({
        document: {
            ...patched.document,
            connections: [
                ...patched.document.connections,
                { id: 'c_dis', from: { nodeId: 'disabled_src', port: 'image' }, to: { nodeId: 'resize_empty', port: 'image' }, type: 'image' }
            ]
        },
        revision: 'r2'
    });
    await assert.rejects(
        dispatch2('edit_canvas', {
            workflowId, revision: 'r2',
            plan: {
                version: 1,
                steps: [{ id: 'dst', type: 'ImagePreview', nodeId: 'preview_dst', execute: false }],
                connections: [{ from: { ref: 'resize_empty', port: 'image' }, to: { ref: 'dst', port: 'image' } }]
            }
        }),
        /直通链缺少有效上游或指向已停用节点/
    );

    const wired = await dispatch2('edit_canvas', {
        workflowId, revision: 'r2',
        plan: {
            version: 1,
            steps: [{ id: 'dst', type: 'ImagePreview', nodeId: 'preview_dst', execute: false }],
            connections: [{ from: { ref: 'resize_ok', port: 'image' }, to: { ref: 'dst', port: 'image' } }]
        }
    });
    assert.equal(wired.document.connections.length, 3);
});
