import test from 'node:test';
import assert from 'node:assert/strict';

import { bindChat, withFixtureGateway } from './fixtures/model-api/consumer.mjs';
import { createPromptAgentModelReply as rawcreatePromptAgentModelReply, getAvailablePromptAgentModels, getPromptAgentCanvasImagePreview, imageParameterCapabilities } from '../js/features/prompt-agent/prompt-agent-model.js';
const createPromptAgentModelReply = withFixtureGateway(rawcreatePromptAgentModelReply);
import '../js/features/execution/protocols/google.js';
import '../js/features/execution/protocols/openai.js';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { promptPlanToCanvas } from '../js/features/prompt-agent/prompt-agent-canvas-plan.js';
import { createPromptAgentConversationStore } from '../js/features/prompt-agent/prompt-agent-conversation-store.js';

const model = { id: 'chat-1', modelId: 'gpt-test', protocol: 'openai', capabilities: { imageInput: true }, providerIds: ['provider-1'] };
const provider = { id: 'provider-1', name: 'Test', endpoint: 'https://example.test/v1', apikey: 'secret' };

test('continuing an edit cannot bind old input A instead of latest generated B', async () => {
    const { result } = replyHarness({ intent: 'edit', message: '修改背景', promptPlan: {
        prompt: '将背景改为蓝色', imageRoles: [{ imageId: 'image-1', role: 'edit-target' }]
    } }, { message: '把背景改为蓝色', workflowReferenceImages: [
        { referenceId: 'old', sourceNodeId: 'old', dataUrl: 'data:image/png;base64,AAAA' },
        { referenceId: 'result:B', runId: 'B', assetKey: 'media:B', latestResult: true, resultNumber: 1, dataUrl: 'data:image/png;base64,BBBB' }
    ] });
    assert.equal((await result).promptPlan.referenceImages[0].assetKey, 'media:B');
});

test('latest multi-image edits require explicit selection; explicit old inputs and prompt-only remain supported', async () => {
    const workflowReferenceImages = [
        { referenceId: 'old', sourceNodeId: 'old', dataUrl: 'data:image/png;base64,AAAA' },
        ...[1, 2].map(n => ({ referenceId: `result:${n}`, runId: 'new', latestResult: true,
            resultNumber: n, assetKey: `media:new${n}`, dataUrl: `data:image/png;base64,NEW${n}` }))
    ];
    const payload = { intent: 'edit', promptPlan: { prompt: '修改背景', imageRoles: [{ imageId: 'image-1', role: 'edit-target' }] } };
    const options = { message: '修改背景', workflowReferenceImages };
    const ambiguous = await replyHarness(payload, options).result;
    assert.equal(ambiguous.intent, 'clarify'); assert.equal(ambiguous.promptPlan, null);
    const selected = await replyHarness({ ...payload, targetSelection: { mode: 'latest', imageId: 'image-3', evidence: '第二张' } },
        { ...options, message: '修改第二张的背景' }).result;
    assert.equal(selected.promptPlan.referenceImages[0].assetKey, 'media:new2');
    const original = await replyHarness({ ...payload, targetSelection: { mode: 'explicit', imageId: 'image-1', evidence: '导入原图' } },
        { ...options, message: '修改导入原图的背景' }).result;
    assert.equal(original.promptPlan.referenceImages[0].sourceNodeId, 'old');
    const prompt = await replyHarness({ ...payload, intent: 'refine', targetSelection: { mode: 'prompt-only', evidence: '只改提示词' } },
        { ...options, message: '只改提示词' }).result;
    assert.deepEqual(prompt.promptPlan.referenceImages, [], 'prompt-only cannot invent material from candidates when no prior plan exists');
    const invented = await replyHarness({ ...payload, targetSelection: { mode: 'explicit', imageId: 'image-1', evidence: '导入原图' } }, options).result;
    assert.equal(invented.intent, 'clarify');
});

test('identical pixels retain latest result identity even if an imported image appeared first', async () => {
    const dataUrl = 'data:image/png;base64,SAME';
    const { result, request } = replyHarness({ intent: 'edit', promptPlan: {
        prompt: '继续修改', imageRoles: [{ imageId: 'image-1', role: 'edit-target' }]
    } }, { referenceImages: [{ referenceId: 'import', sourceNodeId: 'import', dataUrl }],
        workflowReferenceImages: [{ referenceId: 'result', runId: 'latest', latestResult: true, assetKey: 'media:same', dataUrl }] });
    assert.equal((await result).promptPlan.referenceImages[0].assetKey, 'media:same');
    const catalog = JSON.parse(request().messages.at(-1).content[0].text);
    assert.deepEqual(catalog.latestResultImageIds, ['image-1']);
    assert.equal(catalog.images[0].runId, 'latest');
    assert.equal(request().messages.at(-1).content.length, 2);
});

test('two identical latest outputs still require a batch position', async () => {
    const { result } = replyHarness({ intent: 'edit', promptPlan: { prompt: '继续', imageRoles: [] } }, {
        workflowReferenceImages: [1, 2].map(resultNumber => ({ referenceId: `result:${resultNumber}`,
            runId: 'latest', latestResult: true, resultNumber, dataUrl: 'data:image/png;base64,SAME' }))
    });
    assert.match((await result).message, /2 张/);
});

test('OpenAI and Google expose actual input usage without counting generated output', async () => {
    for (const protocol of ['openai', 'google']) {
        const reply = await createPromptAgentModelReply({ model: { ...model, protocol }, providers: [provider], providerId: provider.id, message: '你好',
            fetchRef: async () => ({ ok: true, json: async () => protocol === 'google' ? {
                candidates: [{ content: { parts: [{ text: JSON.stringify({ intent: 'chat', message: '你好' }) }] } }],
                usageMetadata: { promptTokenCount: 1234, totalTokenCount: 8888 }
            } : {
                choices: [{ message: { content: JSON.stringify({ intent: 'chat', message: '你好' }) } }],
                usage: { prompt_tokens: 1234, total_tokens: 8888, prompt_tokens_details: { cached_tokens: 1000 } }
            } })
        });
        assert.equal(reply.tokenObservation.inputTokens, 1234);
        assert.ok(reply.tokenObservation.measurement.textTokens > 0);
    }
});

test('Agent uses the configured Ark Responses model and retains its reported input usage', async () => {
    const arkProvider = { ...provider, endpoint: 'https://ark.cn-beijing.volces.com/api/v3/responses', autoComplete: false };
    const arkModel = bindChat({ ...model, modelId: 'ep-agent-model', protocol: 'responses' }, [arkProvider]);
    assert.deepEqual(getAvailablePromptAgentModels([arkModel], [arkProvider]), [arkModel]);

    const reply = await createPromptAgentModelReply({ model: arkModel, providers: [arkProvider], providerId: arkProvider.id, message: '你好',
        fetchRef: async (_, options) => {
            const headers = new Headers(options.headers);
            assert.equal(atob(headers.get('x-target-url-b64')), 'https://ark.cn-beijing.volces.com/api/v3/responses');
            assert.equal(headers.get('authorization'), null);
            assert.equal(JSON.parse(options.body).model, arkModel.modelId);
            return Response.json({
                output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ intent: 'chat', message: '你好' }) }] }],
                usage: { input_tokens: 4321, total_tokens: 8888 }
            });
        }
    });
    assert.equal(reply.message, '你好');
    assert.equal(reply.tokenObservation.inputTokens, 4321);
});

test('explicit compaction sends the checkpoint and exact latest draft with historical image ordinals but no archived dialogue', async () => {
    const store = createPromptAgentConversationStore();
    const images = [
        { name: '主体', referenceId: 'source-a', dataUrl: 'data:image/png;base64,SUBJECT' },
        { name: '配色', referenceId: 'source-b', dataUrl: 'data:image/png;base64,COLOR' }
    ];
    store.append({ role: 'user', text: '仅归档的原话_不要再次发送', referenceImages: images });
    store.append({ role: 'agent', text: '仅归档的回复_不要再次发送', promptPlan: {
        targetNodeId: 'node-1', prompt: '蓝猫海报，标题“出发！”', negativePrompt: '水印',
        parameters: { count: 2 }, referenceImages: [{ ...images[0], role: 'edit-target' }]
    } });
    store.compact('保留蓝猫主体与精确标题，图2仅配色参考。草稿尚未应用。');
    const restored = createPromptAgentConversationStore();
    restored.restore(store.snapshot());
    const { result, request } = replyHarness({ intent: 'chat', message: '收到', promptPlan: null }, {
        message: '沿用第2张的配色',
        conversation: restored.snapshot(),
        workflowReferenceImages: restored.getReferenceImages()
    });
    await result;
    const messages = request().messages;
    const current = JSON.parse(messages.at(-1).content[0].text);
    assert.equal(current.contextSummary, store.snapshot().contextSummary);
    assert.equal(current.workflowMemory, '');
    assert.deepEqual(current.earlierReferenceTurns, [{
        messageNumber: 1, referenceImages: [
            { referenceNumber: 1, name: '主体', imageId: 'image-1' },
            { referenceNumber: 2, name: '配色', imageId: 'image-2' }
        ]
    }]);
    assert.doesNotMatch(JSON.stringify(messages), /仅归档的原话|仅归档的回复/);
    const plan = JSON.parse(messages.find((item) => item.role === 'assistant').content).promptPlan;
    assert.equal(plan.prompt, '蓝猫海报，标题“出发！”');
    assert.equal(plan.negativePrompt, '水印');
    assert.equal(plan.parameters.count, 2);
    assert.equal(plan.referenceImages[0].role, 'edit-target');
    assert.deepEqual(messages.at(-1).content.slice(1).map((part) => part.image_url.url), images.map((image) => image.dataUrl));
});

test('the complete latest plan survives compaction even when its text exceeds the ordinary history budget', async () => {
    const prompt = `${'必须保留的精确文字'.repeat(2100)}结尾也不能丢`;
    for (const messages of [[], [{ role: 'user', text: '后续讨论'.repeat(5000) }]]) {
        const { result, request } = replyHarness({ intent: 'chat', message: '收到', promptPlan: null }, {
            conversation: {
                contextSummary: '保留上版完整方案',
                previousPromptPlan: { prompt, parameters: { count: 2 } },
                messages
            }
        });
        await result;
        const plan = JSON.parse(request().messages.find((item) => item.role === 'assistant').content).promptPlan;
        assert.equal(plan.prompt, prompt);
        assert.equal(plan.parameters.count, 2);
        assert.equal(JSON.parse(request().messages.at(-1).content).contextSummary, '保留上版完整方案');
    }
});

test('Agent offers only configured chat models with a usable Provider', () => {
    const models = [
        bindChat(model, [provider]),
        { ...model, id: 'orphan', providerIds: ['missing'] },
        { ...model, id: 'incomplete', protocol: '' },
        { ...model, id: 'wrong-format', protocol: 'newapi-image-async' },
        { ...model, id: 'image', taskType: 'image' }
    ];
    assert.deepEqual(getAvailablePromptAgentModels(models, [provider]).map((item) => item.id), ['chat-1']);
    assert.deepEqual(getAvailablePromptAgentModels([model], [{ ...provider, endpoint: '  ' }]), []);
});

test('Prompt Agent sends a real structured chat request and converts the response to a target-bound plan', async () => {
    let request;
    const reply = await createPromptAgentModelReply({
        model, providers: [provider], providerId: provider.id, message: '改成电影感夜景', context: { nodeId: 'node-1', prompt: '城市街道', parameters: {} },
        fetchRef: async (url, options) => {
            request = { url, options };
            return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({
                message: '已整理', workSummary: ['读取节点', '优化光线'], prompt: '电影感夜景城市街道',
                negativePrompt: '模糊', parameters: { aspectRatio: '16:9' }
            }) } }] }) };
        },
        getHeaders: (plan) => ({ 'x-target-url-b64': plan.url, Authorization: 'Bearer secret' })
    });
    assert.equal(request.url, '/proxy');
    assert.match(request.options.body, /改成电影感夜景/);
    assert.equal(reply.promptPlan.targetNodeId, 'node-1');
    assert.equal(reply.promptPlan.prompt, '电影感夜景城市街道');
});

test('Prompt Agent rejects missing configuration and malformed model plans', async () => {
    await assert.rejects(createPromptAgentModelReply({ message: '你好' }), /配置/);
    await assert.rejects(createPromptAgentModelReply({ model, providers: [provider], providerId: provider.id, message: '你好', fetchRef: async () => ({
        ok: true, json: async () => ({ choices: [{ message: { content: '不是 JSON' } }] })
    }) }), /有效 JSON/);
});

function replyHarness(payload, options = {}) {
    let request;
    const result = createPromptAgentModelReply({
        model, providers: [provider], providerId: provider.id, message: '再暖一点', getCanvasImage: async()=> 'data:image/png;base64,AAAA', ...options,
        fetchRef: async (url, init) => {
            request = JSON.parse(init.body);
            const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
            return { ok: true, json: async () => options.model?.protocol === 'google'
                ? { candidates: [{ content: { parts: [{ text }] } }] }
                : { choices: [{ message: { content: text } }] } };
        }
    });
    return { result, request: () => request };
}

test('a shared-prompt batch runs once using the captured selected image inputs', async () => {
    const sources = Array.from({ length: 15 }, (_, index) => ({
        id: `source-${index}`, type: 'ImageImport', imageImportAssetKey: `media:original-${index}`
    }));
    const incidental = [{ id: 'text', type: 'Text', text: '冷色，保留商品细节' },
        { id: 'old-image', type: 'ImageGenerate', mediaAssetKeys: ['media:old'] }];
    const canvasContext = createCanvasContext({ workflowId: 'batch', nodes: [...sources, ...incidental],
        selectedIds: [...sources, ...incidental].map(node => node.id), connections: [] });
    const requests = [];
    const reply = await createPromptAgentModelReply({
        model, providers: [provider], providerId: provider.id, message: '一个提示词给选中的十五张图用，保留商品细节，换成冷色背景，然后跑批处理',
        canvasContext, getCanvasImage: async () => assert.fail('图像结构规划不需要上传全部原图供对话模型查看'),
        fetchRef: async (_url, init) => {
            const { messages } = JSON.parse(init.body);
            const content = messages.at(-1).content;
            requests.push(JSON.parse(typeof content === 'string' ? content : content[0].text));
            const payload = { intent: 'edit', canvasBatch: { prompt: '将背景改为冷色，保持商品细节。' } };
            return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }) };
        }
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].canvasBatchScope.sourceCount, 15);
    assert.equal(reply.canvasExecution, 'run');
    assert.equal(reply.canvasPlan.steps.filter(step => step.type === 'Text').length, 1);
    assert.equal(reply.canvasPlan.steps.filter(step => step.type === 'ImageGenerate').length, 15);
    assert.deepEqual(reply.canvasPlan.connections.filter(link => link.to.port === 'referenceImages').map(link => link.from.ref),
        sources.map(node => node.id));
});

test('a structured batch reply cannot authorize a run or substitute model-chosen source IDs', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'batch', nodes: [
        { id: 'first', type: 'ImageImport', imageImportAssetKey: 'media:first' },
        { id: 'second', type: 'ImageImport', imageImportAssetKey: 'media:second' },
        { id: 'unselected', type: 'ImageImport', imageImportAssetKey: 'media:unselected' }
    ], selectedIds: ['first', 'second'], connections: [] });
    const proposal = { intent: 'generate', canvasBatch: { prompt: '保留商品，换成冷色背景' } };
    const preview = await replyHarness(proposal, { canvasContext, message: '先给选中的每张图做一套共用提示词的批处理方案，不要运行' }).result;
    assert.ok(preview.canvasPlan);
    assert.equal(preview.canvasExecution, undefined);
    for (const message of [
        '这批图片用同一个提示词逐张处理，但不要批量运行',
        '每张图片用同一个提示词生图，不要立刻运行',
        '请帮我逐张生成选中的图片，等我确认，然后直接执行',
        '选中的图片用同一个提示词逐张生图，等我确认再搭建，然后运行',
        'Generate each image using a shared prompt. Wait for my approval, then execute.'
    ]) {
        const reply = await replyHarness(proposal, { canvasContext, message }).result;
        assert.ok(reply.canvasPlan, message);
        assert.equal(reply.canvasExecution, undefined, message);
    }
    await assert.rejects(replyHarness({ ...proposal, canvasBatch: { ...proposal.canvasBatch, sourceNodeIds: ['unselected'] } },
        { canvasContext, message: '为选中的每张图写共用提示词，然后直接批量运行' }).result, /批处理方案/);
    await assert.rejects(replyHarness(proposal, { canvasContext, message: '这个应用支持什么功能？' }).result, /批处理方案/);
});

test('an additive canvas plan runs only when the current user expressly directs execution', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'new', nodes: [], connections: [] });
    const proposal = { intent: 'generate', canvasPlan: { version: 1, steps: [{ id: 'new', type: 'ImageGenerate',
        parameters: { prompt: '白底商品图' } }] } };
    const mode = async message => (await replyHarness(proposal, { canvasContext, message }).result).canvasExecution;
    assert.equal(await mode('直接创建生图节点，然后自动运行'), 'run');
    assert.equal(await mode('直接创建生图节点，完成后我来运行'), 'apply');
    assert.equal(await mode('直接创建生图节点并写上运行状态说明'), 'apply');
    assert.equal(await mode('先看看直接创建生图节点的方案'), undefined);
    assert.equal(await mode('我不想直接创建并运行，先讨论一下'), undefined);
    assert.equal(await mode('等我确认，然后直接创建生图节点并运行'), undefined);
    const withExternalText = { ...proposal, canvasPlan: { ...proposal.canvasPlan,
        connections: [{ from: { ref: 'sensitive', port: 'text' }, to: { ref: 'new', port: 'prompt' } }] } };
    const textContext = createCanvasContext({ workflowId: 'new', nodes: [
        { id: 'sensitive', type: 'Text', customTitle: '原有方案文本', text: '已有工作流内容' }
    ], selectedIds: ['sensitive'], connections: [] });
    assert.equal((await replyHarness(withExternalText, { canvasContext: textContext, message: '直接创建生图节点，然后自动运行' }).result).canvasExecution, undefined);
    assert.equal((await replyHarness(withExternalText, { canvasContext: textContext, message: '使用原有方案文本，直接创建生图节点，然后自动运行' }).result).canvasExecution, 'run');
});

test('the Agent targets the captured node even with unrelated latest results', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'edit', nodes: [
        { id: 'selected', type: 'Text', text: '原文' }, { id: 'other', type: 'Text', text: '保留' }
    ], selectedIds: ['selected'], connections: [] });
    const requests = [];
    const message = '修改选中节点的文本为新内容，只应用';
    const reply = await createPromptAgentModelReply({
        model, providers: [provider], providerId: provider.id, message, canvasContext,
        workflowReferenceImages: [1, 2].map(resultNumber => ({ referenceId: `result:${resultNumber}`, runId: 'latest',
            latestResult: true, resultNumber, dataUrl: `data:image/png;base64,LATEST${resultNumber}` })),
        fetchRef: async (_url, { body }) => {
            const content = JSON.parse(body).messages.at(-1).content;
            requests.push(JSON.parse(typeof content === 'string' ? content : content[0].text));
            const steps = [{ id: 'revise', nodeId: 'selected', type: 'Text',
                parameters: { text: '新内容' }, execute: false }];
            return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({
                intent: 'edit', canvasPlan: { version: 1, steps }
            }) } }] }) };
        }
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].userRequest, message);
    assert.deepEqual(requests[0].canvas.selectedIds, ['selected']);
    assert.equal(reply.canvasPlan.steps[0].nodeId, 'selected');
    assert.equal(reply.canvasPlan.applyInPlace, true);
    assert.equal(reply.canvasExecution, undefined);
});

test('the Agent keeps a requested copy in the reusable creation path and rejects persistently empty drafts', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'edit', nodes: [
        { id: 'source', type: 'Text', text: '原文' }
    ], selectedIds: ['source'], connections: [] });
    const plan = { version: 1, steps: [{ id: 'copy', nodeId: 'source', type: 'Text',
        parameters: { text: '新内容' }, execute: false }] };
    const copy = await replyHarness({ intent: 'generate', canvasPlan: plan },
        { canvasContext, message: '复制选中的文本节点并修改副本' }).result;
    assert.equal(copy.canvasPlan.applyInPlace, undefined);
    const original = await replyHarness({ intent: 'generate', canvasPlan: plan },
        { canvasContext, message: '别复制，把选中的节点内容直接改掉' }).result;
    assert.equal(original.canvasPlan.applyInPlace, true);
    const transfer = await replyHarness({ intent: 'generate', canvasPlan: plan },
        { canvasContext, message: '把提示词复制给选中的节点' }).result;
    assert.equal(transfer.canvasPlan.applyInPlace, true);
    await assert.rejects(replyHarness({ intent: 'generate', canvasPlan: { version: 1, steps: [] } },
        { canvasContext, message: '调整所选节点' }).result, /请补充要改的节点、输入或具体值/);
});

test('the Agent can append a named reference without requesting authorization for retained reference links', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'edit', selectedIds: ['generation'], nodes: [
        { id: 'existing', type: 'ImageImport', customTitle: '原有图', mediaAssetKeys: ['media:existing'] },
        { id: 'additional', type: 'ImageImport', customTitle: '侧面图', mediaAssetKeys: ['media:additional'] },
        { id: 'generation', type: 'ImageGenerate', customTitle: '现有生图' }
    ], connections: [{ id: 'original-link', from: { nodeId: 'existing', port: 'image' },
        to: { nodeId: 'generation', port: 'referenceImages' }, type: 'image', order: 2 }] });
    const steps = [{ id: 'target', type: 'ImageGenerate', nodeId: 'generation', parameters: {} }];
    const connections = ['existing', 'additional'].map((ref, order) => ({ from: { ref, port: 'image' },
        to: { ref: 'target', port: 'referenceImages' }, order }));
    const reply = await replyHarness({ intent: 'edit', canvasPlan: { version: 1, steps, connections } },
        { canvasContext, message: '把侧面图追加到选中节点的参考图' }).result;
    assert.equal(reply.canvasPlan.applyInPlace, true);
    assert.equal(reply.canvasPlan.steps[0].execute, false);
    assert.deepEqual(reply.canvasPlan.connections.map(link => link.from.ref), ['existing', 'additional']);
    await assert.rejects(replyHarness({ intent: 'edit', canvasPlan: { version: 1, steps, connections } },
        { canvasContext, message: '把选中节点的提示词改成红色' }).result, /明确指定/);
});

test('editing and running an existing node stays a canvas edit instead of selecting an unrelated result image', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'edit', selectedIds: ['generation'], nodes: [
        { id: 'generation', type: 'ImageGenerate', customTitle: '现有生图', prompt: '旧提示词' }
    ], connections: [] });
    const steps = [{ id: 'target', type: 'ImageGenerate', nodeId: 'generation', parameters: { prompt: '新提示词' } }];
    const workflowReferenceImages = [1, 2].map(resultNumber => ({ referenceId: `result:${resultNumber}`, runId: 'latest',
        latestResult: true, resultNumber, assetKey: `media:result-${resultNumber}` }));
    const result = await replyHarness({ intent: 'edit', canvasPlan: { version: 1, steps } },
        { message: '把选中节点的提示词换成新提示词，然后运行', canvasContext, workflowReferenceImages }).result;
    assert.equal(result.intent, 'edit');
    assert.equal(result.canvasPlan.applyInPlace, true);
    assert.equal(result.canvasPlan.steps[0].execute, true);
    assert.equal(result.canvasExecution, undefined);

    const newImageSteps = [{ id: 'target', type: 'ImageGenerate', parameters: { prompt: '修改背景为蓝色' } }];
    const continuation = await replyHarness({ intent: 'edit', canvasPlan: { version: 1, steps: newImageSteps } },
        { message: '把刚才的背景改成蓝色', canvasContext, workflowReferenceImages }).result;
    assert.equal(continuation.intent, 'clarify');
});

test('asking to run existing generation nodes does not authorize new branches', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'new', nodes: [
        { id: 'one', type: 'ImageGenerate', mediaAssetKeys: ['media:first'] },
        { id: 'two', type: 'ImageGenerate', mediaAssetKeys: ['media:second'] }
    ], selectedIds: ['one', 'two'], connections: [] });
    const runExisting = replyHarness({ intent: 'chat', message: '当前已有生图节点' },
        { canvasContext, message: '批量运行这些生图节点' });
    const reply = await runExisting.result;
    assert.equal(reply.canvasPlan, undefined);
    const content = runExisting.request().messages.at(-1).content;
    assert.equal(JSON.parse(typeof content === 'string' ? content : content[0].text).canvasBatchScope, undefined);
});

test('an explicitly mentioned generation configuration is not reused as a batch image source', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'mixed', nodes: [
        { id: 'config', type: 'ImageGenerate', customTitle: '生图配置', mediaAssetKeys: ['media:unrelated'] },
        { id: 'first', type: 'ImageImport', imageImportAssetKey: 'media:first' },
        { id: 'second', type: 'ImageImport', imageImportAssetKey: 'media:second' }
    ], selectedIds: ['first', 'second'], mentionedIds: ['config'], connections: [] });
    const reply = await replyHarness({ intent: 'generate', canvasBatch: { prompt: '保留商品主体，换成中性背景' } }, {
        canvasContext, message: '沿用 @生图配置[config] 的配置，把选中的图用同一个提示词逐张处理，然后运行'
    }).result;
    assert.equal(reply.canvasExecution, 'run');
    assert.deepEqual(reply.canvasPlan.connections.filter(link => link.to.port === 'referenceImages').map(link => link.from.ref), ['first', 'second']);
});

test('discussion and clarification replies do not require or expose an applicable plan', async () => {
    for (const intent of ['chat', 'clarify']) {
        const { result } = replyHarness({
            intent, message: '请说明希望保留哪张图中的主体。', workSummary: [],
            // A stray model plan must not turn a discussion into an action.
            promptPlan: { prompt: '不应被应用', parameters: {} }
        });
        assert.deepEqual(await result, {
            intent, message: '请说明希望保留哪张图中的主体。', workSummary: [], promptPlan: null
        });
    }
});

test('clarification choices are plain answer labels without a canvas plan or task update', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'w', nodes: [], connections: [] });
    const { result } = replyHarness({
        intent: 'clarify',
        message: '要开始新任务吗？',
        choices: [' 开始新任务 ', '继续当前任务'],
        canvasPlan: { version: 1, steps: [{ id: 'generate', type: 'ImageGenerate', parameters: { prompt: '体育场' } }] },
        taskUpdate: { mode: 'continue', parameters: { resolution: { value: '2K', evidence: '2K' } } }
    }, { canvasContext });
    assert.deepEqual(await result, {
        intent: 'clarify', message: '要开始新任务吗？', workSummary: [], promptPlan: null,
        choices: ['开始新任务', '继续当前任务']
    });
});

test('a model can ask for a new-task confirmation without supplying a task change', async () => {
    const { result } = replyHarness({
        intent: 'clarify', message: '要开始新任务吗？',
        taskUpdate: { mode: 'new', parameters: { resolution: { value: '2K', evidence: '2K' } } }
    });
    assert.deepEqual(await result, {
        intent: 'clarify', message: '要开始新任务吗？', workSummary: [], promptPlan: null, confirmNewTask: true
    });
});

test('malformed choice sets leave the plain clarification question intact', async () => {
    const message = '要用哪张图片？';
    for (const choices of [
        '选第一张', ['第一张'], ['1', '2', '3', '4', '5'], ['第一张', ' 第一张 '],
        ['第一张', ' '], ['第一张', { label: '第二张' }], ['第一张', '二\n图'],
        ['第一张', '<button>第二张</button>'], ['第一张', '选'.repeat(41)]
    ]) {
        assert.deepEqual(await replyHarness({ intent: 'clarify', message, choices }).result,
            { intent: 'clarify', message, workSummary: [], promptPlan: null });
    }
});

test('choices supplied on chat and generation replies are ignored', async () => {
    const choices = ['用第一张', '用第二张'];
    const chat = await replyHarness({ intent: 'chat', message: '收到', choices }).result;
    assert.equal(Object.hasOwn(chat, 'choices'), false);
    const generated = await replyHarness({
        intent: 'generate', message: '已整理', choices, promptPlan: { prompt: '体育场' }
    }).result;
    assert.equal(Object.hasOwn(generated, 'choices'), false);
    assert.equal(generated.promptPlan.prompt, '体育场');
});

test('follow-ups send complete unapplied drafts with assistant roles and keep the current request separate', async () => {
    const { result, request } = replyHarness({ intent: 'chat', message: '收到', promptPlan: null }, {
        context: { nodeId: 'image-1', prompt: '旧城市图', parameters: {} },
        conversation: {
            memory: '旧风格摘要',
            messages: [
                { role: 'user', text: '红车海报，标题“出发！”' },
                { role: 'agent', text: '已整理', intent: 'generate', promptPlan: {
                    targetNodeId: 'image-1', prompt: '红色汽车海报，标题“出发！”', negativePrompt: '人物', parameters: { count: 2 }
                } }
            ]
        },
        message: '车换蓝色，标题不变'
    });
    await result;
    const messages = request().messages;
    assert.deepEqual(messages.map((item) => item.role), ['system', 'user', 'assistant', 'user']);
    const draft = JSON.parse(messages[2].content).promptPlan;
    assert.equal(draft.prompt, '红色汽车海报，标题“出发！”');
    assert.equal(draft.parameters.count, 2);
    const current = JSON.parse(messages.at(-1).content);
    assert.equal(current.currentNode.prompt, '旧城市图');
    assert.equal(current.userRequest, '车换蓝色，标题不变');
    assert.equal(JSON.stringify(messages).split('车换蓝色，标题不变').length - 1, 1);
});

test('current, historical, connected and result images are real deduplicated media with explicit availability', async () => {
    const a = { name: '配色.png', dataUrl: 'data:image/png;base64,REF_A' };
    const b = 'data:image/png;base64,NODE_B';
    const c = 'data:image/png;base64,RESULT_C';
    const { result, request } = replyHarness({
        intent: 'generate', message: '按配色参考整理新画面', promptPlan: {
            prompt: '新空间站', negativePrompt: null, parameters: {},
            imageRoles: [{ imageId: 'image-1', role: 'reference' }]
        }
    }, {
        referenceImages: [a], workflowReferenceImages: [a],
        context: {
            nodeId: 'image-1', parameters: {},
            referenceImages: [
                { sourceNodeId: 'source-a', images: [a.dataUrl] },
                { sourceNodeId: 'source-b', images: [b] },
                { sourceNodeId: 'missing', assetKeys: ['media:missing'], images: [] }
            ],
            outputImages: [{ sourceNodeId: 'image-1', images: [c] }]
        }
    });
    const reply = await result;
    const content = request().messages.at(-1).content;
    assert.deepEqual(content.filter((part) => part.type === 'image_url').map((part) => part.image_url.url), [a.dataUrl, b, c]);
    assert.doesNotMatch(content[0].text, /base64|REF_A|NODE_B|RESULT_C|media:missing/);
    const catalog = JSON.parse(content[0].text).images;
    assert.deepEqual(catalog[0].origins, ['本轮附件', '历史附件']);
    assert.equal(catalog[0].connectedToNode, false);
    assert.equal(catalog[1].sourceNodeId, 'source-a');
    assert.equal(catalog[1].connectedToNode, true);
    assert.equal(catalog[1].attachmentIndex, 1, 'same pixels reuse an attachment while keeping the node slot independent');
    assert.equal(catalog[3].visionAvailable, false);
    assert.equal(catalog[3].attachmentIndex, undefined);
    assert.equal(catalog[4].attachmentIndex, 3);
    assert.equal(catalog[4].connectedToNode, false);
    assert.equal(reply.promptPlan.referenceImages.length, 1);
    assert.equal(reply.promptPlan.referenceImages[0].role, 'reference');
    assert.equal(Object.hasOwn(reply.promptPlan, 'negativePrompt'), false);
});

test('historical pictures remain visible on a text-only follow-up for OpenAI and Google', async () => {
    for (const protocol of ['openai', 'google']) {
        const { result, request } = replyHarness({ intent: 'chat', message: '比较构图', promptPlan: null }, {
            model: { ...model, protocol },
            workflowReferenceImages: [{ name: '前一张.png', dataUrl: 'data:image/png;base64,HISTORY' }]
        });
        await result;
        if (protocol === 'google') {
            assert.deepEqual(request().contents.at(-1).parts[1].inlineData, { mimeType: 'image/png', data: 'HISTORY' });
        } else {
            assert.equal(request().messages.at(-1).content[1].image_url.url, 'data:image/png;base64,HISTORY');
        }
    }
});

test('visible reference numbers map to media even when equal images are selected from different nodes', async () => {
    const a = { name: '主体', referenceId: 'node-a', dataUrl: 'data:image/png;base64,SAME' };
    const b = { name: '复制的主体', referenceId: 'node-b', dataUrl: a.dataUrl };
    const c = { name: '背景', referenceId: 'node-c', dataUrl: 'data:image/png;base64,BACKGROUND' };
    const { result, request } = replyHarness({ intent: 'chat', message: '收到', promptPlan: null }, {
        referenceImages: [a, c, b],
        workflowReferenceImages: [a, b, c],
        conversation: { messages: [{ role: 'user', text: '之前的顺序', referenceImages: [c, a] }] }
    });
    await result;
    const messages = request().messages;
    const content = messages.at(-1).content;
    assert.deepEqual(JSON.parse(content[0].text).images.map((image) => image.referenceNumbers), [[1, 3], [2]]);
    assert.deepEqual(content.slice(1).map((image) => image.image_url.url), [a.dataUrl, c.dataUrl]);
    assert.deepEqual(JSON.parse(messages[1].content).referenceImages, [
        { referenceNumber: 1, name: '背景', imageId: 'image-2' },
        { referenceNumber: 2, name: '主体', imageId: 'image-1' }
    ]);
});

test('a reference ratio uses the original dimensions and the ordinal in the current request', async () => {
    const gif = (width, height) => {
        const header = Buffer.alloc(13);
        header.write('GIF89a');
        header.writeUInt16LE(width, 6);
        header.writeUInt16LE(height, 8);
        return `data:image/gif;base64,${header.toString('base64')}`;
    };
    const { result, request } = replyHarness({
        intent: 'generate', promptPlan: { prompt: '商品图', imageRoles: [] },
        sizeIntent: { referenceImageId: 'image-2', evidence: '画幅比例参考图1' }
    }, {
        message: '生成一张商品图，画幅比例参考图1',
        referenceImages: [{ name: '构图', dataUrl: gif(1400, 1000) }, { name: '主体', dataUrl: gif(1024, 1024) }]
    });
    assert.deepEqual((await result).sizeIntent, {
        referenceSize: { width: 1400, height: 1000 }, referenceLabel: '构图', evidence: '画幅比例参考图1'
    });
    const input = JSON.parse(request().messages.at(-1).content[0].text);
    assert.deepEqual(input.images.map(({ width, height, referenceNumbers }) => [width, height, referenceNumbers]), [
        [1400, 1000, [1]], [1024, 1024, [2]]
    ]);
});

test('direct reference ratio requests recover a draft even without a structured model size intent', async () => {
    const header = Buffer.from('474946383961c0030004000000', 'hex');
    const referenceImages = [{ name: '构图图', dataUrl: `data:image/gif;base64,${header.toString('base64')}` }];
    const draft = { intent: 'generate', promptPlan: { prompt: '商品图', imageRoles: [] } };
    const { result } = replyHarness(draft, {
        message: '生成一张商品图，比例尽可能贴近图1，同一张图里呈现三个状态',
        referenceImages
    });
    assert.deepEqual((await result).sizeIntent, {
        referenceSize: { width: 960, height: 1024 }, referenceLabel: '构图图', evidence: '比例尽可能贴近图1'
    });
    const unsupported = await replyHarness({
        ...draft, sizeIntent: { referenceImageId: 'image-1', evidence: '画幅比例参考图2', width: 100, height: 200 }
    }, { message: '画幅比例参考图2', referenceImages }).result;
    assert.deepEqual(unsupported.sizeIntent, { referenceUnavailable: true, evidence: '画幅比例参考图2' });
    const composition = await replyHarness({
        ...draft, sizeIntent: { referenceImageId: 'image-1', evidence: '产品的比例贴近图1' }
    }, { message: '产品的比例贴近图1，画幅保持当前设置', referenceImages }).result;
    assert.equal(composition.sizeIntent, undefined);
    for (const text of [
        '画幅比例不用参考图1',
        '画幅是16:9，图1只参考构图',
        '不要做正方形，画幅设成16:9',
        '生成正方形的桌子，场景参考图1'
    ]) {
        const reply = await replyHarness({
            ...draft, sizeIntent: { referenceImageId: 'image-1', evidence: text }
        }, { message: text, referenceImages }).result;
        assert.equal(reply.sizeIntent, undefined, text);
    }
});

test('generation parameter requests retain direct search and format requirements through a model omission', async () => {
    const draft = { intent: 'generate', promptPlan: { prompt: '商品图', imageRoles: [] } };
    const { result } = replyHarness(draft, {
        message: '生成两张商品图，关闭联网搜索，输出格式设为 WebP，压缩率 65%'
    });
    assert.deepEqual((await result).requestedImageParameters, {
        search: false, protocolParams: { output_format: 'webp', output_compression: 65 }
    });
    const content = await replyHarness(draft, {
        message: '生成带有“联网搜索”和“PNG”字样的海报，展示三个状态'
    }).result;
    assert.equal(content.requestedImageParameters, undefined);
});

test('generation requests preserve explicit GIF format and frame settings', async () => {
    const draft = { intent: 'generate', promptPlan: { prompt: '摇摆的树', imageRoles: [] } };
    const reply = await replyHarness(draft, {
        message: '生成 GIF 动图，画一棵摇摆的树，帧数设为 12，每帧时长 0.25 秒'
    }).result;
    assert.deepEqual(reply.requestedImageParameters, {
        protocolParams: { output_format: 'gif', frame_count: 12, frame_duration_ms: 250 }
    });
    const markup = await replyHarness(draft, { message: '画一棵树，编辑引导设为标注图层' }).result;
    assert.deepEqual(markup.requestedImageParameters, { protocolParams: { edit_guide: 'markup' } });
});

test('a shared aspect covers every image step while an evidenced override affects only its step', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'aspect-scope', nodes: [], connections: [] });
    const payload = {
        intent: 'generate', canvasPlan: {
            version: 1, steps: ['hero', 'detail'].map(id => ({ id, type: 'ImageGenerate', parameters: { prompt: id } })),
            connections: []
        },
        sizeIntent: {
            aspectRatio: '16:9', evidence: '两张都用16:9',
            steps: { detail: { aspectRatio: '4:3', evidence: '详情图用4:3' } }
        },
        parameterIntent: { evidence: '两张都关闭联网搜索' }
    };
    const reply = await replyHarness(payload, {
        canvasContext, message: '两张都用16:9，详情图用4:3，两张都关闭联网搜索'
    }).result;
    assert.deepEqual(reply.sizeIntent.steps, {
        hero: { aspectRatio: '16:9', evidence: '两张都用16:9' },
        detail: { aspectRatio: '4:3', evidence: '详情图用4:3' }
    });
    assert.deepEqual(reply.requestedImageParameters, { search: false });
});

test('the chat request exposes the selected image model request parameters without provider configuration', async () => {
    const providerConfig = { ...provider, apikey: 'image-provider-secret' };
    for (const [imageModel, expected] of [
        [{ protocol: 'openai', modelId: 'gpt-image-2' }, {
            quality: ['', 'auto', 'low', 'medium', 'high', 'xhigh', 'max', 'standard', 'hd'],
            formats: ['', 'png', 'jpeg', 'webp', 'gif', 'svg'], maxReferences: 16,
            frameCount: { type: 'integer', minimum: 2, maximum: 16, requiresOutputFormat: ['gif'] },
            frameDuration: { type: 'integer', minimum: 20, maximum: 2000, requiresOutputFormat: ['gif'] },
            editGuide: ['', 'mask', 'markup']
        }],
        [{ protocol: 'openai', modelId: 'gpt-image-2.6-sunburst' }, {
            quality: ['', 'auto', 'low', 'medium', 'high', 'xhigh', 'max', 'standard', 'hd'],
            formats: ['', 'png', 'jpeg', 'webp', 'gif', 'svg'], maxReferences: 16,
            frameCount: { type: 'integer', minimum: 2, maximum: 16, requiresOutputFormat: ['gif'] },
            frameDuration: { type: 'integer', minimum: 20, maximum: 2000, requiresOutputFormat: ['gif'] },
            editGuide: ['', 'mask', 'markup']
        }],
        [{ protocol: 'google', modelId: 'gemini-2.5-flash-image' }, { maxReferences: 3 }],
        [{ protocol: 'google', modelId: 'gemini-3-pro-image' }, { search: 'boolean', maxReferences: 14 }]
    ]) {
        const { result, request } = replyHarness({
            intent: 'generate', promptPlan: { prompt: '商品图', parameters: { count: '2' } }
        }, {
            message: '生成两张商品图',
            imageParameterCapabilities: imageParameterCapabilities({ id: 'image-model', ...imageModel }, providerConfig)
        });
        assert.equal((await result).promptPlan.parameters.count, 2);
        const input = JSON.parse(request().messages.at(-1).content).imageParameterCapabilities;
        assert.deepEqual(input.parameters.count, { type: 'integer', minimum: 1, maximum: 20 });
        assert.equal(input.maxReferences, expected.maxReferences);
        assert.deepEqual(input.parameters.quality?.enum, expected.quality);
        const imageProtocolParams = input.parameters.protocolParams?.properties;
        if (expected.formats) assert.deepEqual(new Set(imageProtocolParams.output_format.enum), new Set(expected.formats));
        else assert.deepEqual(imageProtocolParams?.output_format?.enum, expected.format);
        assert.deepEqual(imageProtocolParams?.frame_count, expected.frameCount);
        assert.deepEqual(imageProtocolParams?.frame_duration_ms, expected.frameDuration);
        assert.deepEqual(imageProtocolParams?.edit_guide?.enum, expected.editGuide);
        assert.equal(input.parameters.protocolParams?.properties.systemPrompt?.type, 'string');
        assert.equal(input.parameters.search?.type, expected.search);
        assert.doesNotMatch(JSON.stringify(input), /image-provider-secret|example\.test/);
    }
});

test('image mentions map to their own source slots even when those slots share pixels', async () => {
    const dataUrl = 'data:image/png;base64,SAME';
    const a = { name: '同名参考', referenceId: 'node-a', sourceNodeId: 'a', sourceImageIndex: 0, dataUrl, mentionToken: '@图片2' };
    const b = { ...a, referenceId: 'node-b', sourceNodeId: 'b', mentionToken: '@图片1' };
    const { result, request } = replyHarness({ intent: 'chat', message: '收到' }, {
        message: '比较 @图片1 和 @图片2', referenceImages: [b, a], workflowReferenceImages: [a, b],
        conversation: { messages: [{ role: 'user', text: '之前的顺序', referenceImages: [a, b] }] }
    });
    await result;
    const messages = request().messages;
    const content = JSON.parse(messages.at(-1).content[0].text);
    assert.deepEqual(content.images.map(image => [image.imageId, image.mentionTokens]), [['image-1', ['@图片1']], ['image-2', ['@图片2']]]);
    assert.deepEqual(JSON.parse(messages[1].content).referenceImages.map(image => [image.mentionToken, image.imageId]),
        [['@图片2', 'image-2'], ['@图片1', 'image-1']]);
});

test('text-only models receive explicit missing-vision metadata without image payloads', async () => {
    for (const configuration of [
        { model: { ...model, capabilities: { imageInput: false } } },
        { model: { ...model, capabilities: { imageInput: false }, modelId: 'o3-mini' }, providers: [{ ...provider, endpoint: 'https://api.openai.com/v1' }] }
    ]) {
        const { result, request } = replyHarness({ intent: 'clarify', message: '当前模型无法看图，请描述要修改的对象。', promptPlan: null }, {
            ...configuration,
            referenceImages: [{ name: '照片', dataUrl: 'data:image/png;base64,UNSEEN' }]
        });
        assert.equal((await result).intent, 'clarify');
        assert.doesNotMatch(JSON.stringify(request()), /UNSEEN/);
        const input = JSON.parse(request().messages.at(-1).content);
        assert.equal(input.images[0].visionAvailable, false);
    }
});

test('a draft can request an image count before choosing a generation model or target', async () => {
    const draft = (count, context) => replyHarness({ intent: 'generate', promptPlan: { prompt: '蓝色小猫', parameters: { count } } },
        { message: '生成两张蓝色小猫', context }).result;
    const { promptPlan } = await draft('2');
    assert.equal(promptPlan.targetNodeId, null);
    assert.deepEqual(promptPlan.parameters, { count: 2 });
    for (const count of [0, 1.5, 21]) await assert.rejects(draft(count), /范围/);
    await assert.rejects(draft(2, { nodeId: 'target', parameterSchema: {} }), /不支持参数 count/);
});

test('new plans accept only supported parameter changes and preserve null negative prompts', async () => {
    const context = { nodeId: 'node-1', negativePrompt: '保持原值', parameterSchema: {
        count: { type: 'integer', minimum: 1, maximum: 4 },
        aspectRatio: { type: 'string', enum: ['1:1', '16:9'] },
        protocolParams: { type: 'object', properties: { seed: { type: 'integer', minimum: 0 } } }
    } };
    const payload = { intent: 'refine', message: '已调整', promptPlan: {
        prompt: '暖色光线的原场景', negativePrompt: null,
        parameters: { count: 2, protocolParams: { seed: 42 } }, imageRoles: []
    } };
    const reply = await replyHarness(payload, { context }).result;
    assert.equal(Object.hasOwn(reply.promptPlan, 'negativePrompt'), false);
    assert.deepEqual(reply.promptPlan.parameters, { count: 2, protocolParams: { seed: 42 } });
    for (const parameters of [
        { count: 99 }, { count: true }, { aspectRatio: '77:1' },
        { providerId: 'other' }, { protocolParams: { unknown: 42 } }, []
    ]) {
        await assert.rejects(replyHarness({ ...payload, promptPlan: { ...payload.promptPlan, parameters } }, { context }).result, /参数/);
    }
});

test('malformed plans and invented image references fail before reaching node actions', async () => {
    for (const payload of [
        { intent: 'unknown', message: 'x' },
        { intent: 'generate', promptPlan: null },
        { intent: 'generate', promptPlan: { prompt: { text: 'x' } } },
        { intent: 'generate', promptPlan: { prompt: '猫', negativePrompt: [] } },
        { intent: 'edit', promptPlan: { prompt: '改背景', imageRoles: [] } },
        { intent: 'generate', promptPlan: { prompt: '猫', imageRoles: [{ imageId: 'nonexistent', role: 'reference' }] } },
        'prefix { malformed } suffix'
    ]) {
        await assert.rejects(replyHarness(payload).result);
    }
});

test('conversations retain the complete draft and do not silently omit long uncompressed history', async () => {
    const { result, request } = replyHarness({ intent: 'chat', message: '收到', promptPlan: null }, {
        conversation: {
            memory: '摘要',
            previousPromptPlan: { prompt: '白色陶瓷杯；文字“早安”', parameters: {} },
            messages: [{ role: 'user', text: '再暖一点' }]
        }
    });
    await result;
    assert.match(request().messages.find((item) => item.role === 'assistant').content, /白色陶瓷杯/);
    const bounded = replyHarness({ intent: 'chat', message: '收到', promptPlan: null }, {
        conversation: { messages: [
            { role: 'user', text: '旧'.repeat(20000) },
            { role: 'agent', text: '草稿', promptPlan: { prompt: '保留最近完整方案', parameters: {} } }
        ] }
    });
    await bounded.result;
    assert.ok(JSON.stringify(bounded.request()).length > 20000);
    assert.match(bounded.request().messages.find((item) => item.role === 'assistant').content, /保留最近完整方案/);
    assert.equal(JSON.parse(bounded.request().messages.at(-1).content).historyOmitted, false);
});


test('context-only result selection preserves run identity without inventing image contents', async () => {
    const { result, request } = replyHarness({ intent: 'edit', message: '编辑上一批第二张', promptPlan: {
        prompt: '仅修改背景，保留主体', imageRoles: [{ imageId: 'image-2', role: 'edit-target' }]
    } }, { message: '把刚才第二张背景换成雪山', workflowReferenceImages: [1, 2].map(number => ({
        referenceId: `result:run:${number}`, runId: 'run', messageNumber: 4, resultNumber: number,
        name: `结果 ${number}`, assetKey: `asset:${number}`, contextOrigin: '对话生成结果'
    })) });
    const reply = await result;
    assert.equal(reply.promptPlan.referenceImages[0].assetKey, 'asset:2');
    const input = JSON.parse(request().messages.at(-1).content);
    assert.deepEqual(input.images.map(image => [image.runId, image.resultNumber, image.visionAvailable]),
        [['run', 1, false], ['run', 2, false]]);
});

test('current node output batch resolves each selected image to its own pixels and index', async () => {
    const { result } = replyHarness({ intent: 'edit', promptPlan: {
        prompt: '修改第二张', imageRoles: [{ imageId: 'image-2', role: 'edit-target' }]
    } }, { context: { nodeId: 'generator', parameterSchema: {}, outputImages: [{
        sourceNodeId: 'generator', sourcePort: 'image', images: ['data:image/png;base64,FIRST', 'data:image/png;base64,SECOND']
    }] } });
    const ref = (await result).promptPlan.referenceImages[0];
    assert.equal(ref.dataUrl, 'data:image/png;base64,SECOND');
    assert.equal(ref.sourceImageIndex, 1);
});

test('independent generation must not adopt a historical candidate without explicit selection', async () => {
    const result = await replyHarness({ intent: 'generate', message: '新画面', promptPlan: {
        prompt: '一座雪山', imageRoles: [{ imageId: 'image-1', role: 'reference' }]
    } }, { message: '画一座雪山，不使用参考图', workflowReferenceImages: [
        { referenceId: 'old', runId: 'old', assetKey: 'media:old', dataUrl: 'data:image/png;base64,AAAA' }
    ] }).result;
    assert.equal(result.promptPlan.referenceImages.length, 0);
});

test('pure text result converts to a graph without an import step', async () => {
    const { promptPlanToCanvas } = await import('../js/features/prompt-agent/prompt-agent-canvas-plan.js');
    const { createCanvasContext } = await import('../js/features/prompt-agent/prompt-agent-canvas-context.js');
    const reply = await replyHarness({ intent: 'generate', promptPlan: { prompt: '雪山', imageRoles: [{ imageId: 'image-1', role: 'reference' }] } }, {
        message: '画一座全新的雪山', workflowReferenceImages: [{ runId: 'old', assetKey: 'media:old', dataUrl: 'data:image/png;base64,AAAA' }]
    }).result;
    const graph = promptPlanToCanvas(reply.promptPlan, createCanvasContext({ workflowId: 'w', nodes: [], connections: [] }));
    assert.deepEqual(graph.steps.map(step => step.type), ['ImageGenerate']);
    assert.deepEqual(graph.connections, []);
});

test('prompt-only retains previous draft inputs instead of adopting latest candidates', async () => {
    const old = { sourceNodeId: 'original', assetKey: 'media:original', role: 'reference' };
    const reply = await replyHarness({ intent: 'refine', targetSelection: { mode: 'prompt-only', evidence: '只改提示词' },
        promptPlan: { prompt: '新的提示词', imageRoles: [{ imageId: 'image-1', role: 'edit-target' }] } }, {
        message: '只改提示词', conversation: { messages: [{ role: 'agent', promptPlan: { prompt: '原提示词', referenceImages: [old] } }] },
        workflowReferenceImages: [{ latestResult: true, runId: 'new', assetKey: 'media:new', dataUrl: 'data:image/png;base64,AAAA' }]
    }).result;
    assert.deepEqual(reply.promptPlan.referenceImages, [old]);
});

test('prompt-only uses the most recent canvas plan inputs after single-step upgrade', async () => {
    const reply = await replyHarness({ intent: 'refine', targetSelection: { mode: 'prompt-only', evidence: '只改提示词' }, promptPlan: { prompt: '调整光照', imageRoles: [] } }, {
        message: '只改提示词', conversation: { messages: [{ role: 'agent', canvasPlan: { id: 'saved-plan',
            steps: [{ id: 'input', type: 'ImageImport', assetKey: 'media:original', title: '原素材' }, { id: 'generate', type: 'ImageGenerate' }],
            connections: [{ from: { ref: 'input', port: 'image' }, to: { ref: 'generate', port: 'image_1' } }], bindings: { input: 'imported' } } }] },
        workflowReferenceImages: [{ latestResult: true, runId: 'latest', assetKey: 'media:latest', dataUrl: 'data:image/png;base64,AAAA' }]
    }).result;
    assert.equal(reply.promptPlan.referenceImages[0].assetKey, 'media:original');
});

test('prompt-only keeps every ordered reference from a canonical multi-input canvas plan', async () => {
    const reply = await replyHarness({ intent: 'refine', targetSelection: { mode: 'prompt-only', evidence: '只改提示词' },
        promptPlan: { prompt: '调整光照', imageRoles: [] } }, {
        message: '只改提示词', conversation: { messages: [{ role: 'agent', canvasPlan: { id: 'saved-plan',
            steps: [
                { id: 'first', type: 'ImageImport', assetKey: 'media:first', title: '人物' },
                { id: 'second', type: 'ImageImport', assetKey: 'media:second', title: '配色' },
                { id: 'generate', type: 'ImageGenerate' }
            ], connections: [
                { from: { ref: 'second', port: 'image' }, to: { ref: 'generate', port: 'referenceImages' }, order: 1 },
                { from: { ref: 'first', port: 'image' }, to: { ref: 'generate', port: 'referenceImages' }, order: 0 }
            ], bindings: { first: 'first-node', second: 'second-node' } } }] }
    }).result;
    assert.deepEqual(reply.promptPlan.referenceImages.map(image => image.assetKey), ['media:first', 'media:second']);
});

test('multiple reference roles produce a concise ordered image guide for the actual generation prompt', async () => {
    const references = [
        { name: '人物', referenceId: 'person', sourceNodeId: 'person', assetKey: 'media:person', dataUrl: 'data:image/png;base64,PERSON' },
        { name: '色彩', referenceId: 'palette', sourceNodeId: 'palette', assetKey: 'media:palette', dataUrl: 'data:image/png;base64,PALETTE' }
    ];
    const reply = await replyHarness({ intent: 'generate', promptPlan: { prompt: '画一张海报，保留人物身份，使用暖色调。',
        imageRoles: [
            { imageId: 'image-1', role: 'edit-target', purpose: '保留人物身份' },
            { imageId: 'image-2', role: 'reference', purpose: '仅参考配色' }
        ] } }, { message: '用这两张图画海报', referenceImages: references }).result;
    assert.deepEqual(reply.promptPlan.referenceImages.map(image => image.assetKey), ['media:person', 'media:palette']);
    assert.deepEqual(reply.promptPlan.referenceImages.map(image => image.purpose), ['保留人物身份', '仅参考配色']);
    assert.match(reply.promptPlan.prompt, /^输入图片顺序：图1·编辑目标（保留人物身份）；图2·参考（仅参考配色）。\n/);
    assert.match(reply.promptPlan.prompt, /画一张海报，保留人物身份，使用暖色调。$/);
});


test('explicit image mention reads its original before the first model request and fails closed for missing pixels', async () => {
    const canvasContext = {summary:{mentionedIds:['photo']},nodes:[{id:'photo',name:'参考',type:'ImageImport',assets:['media:photo']}],connections:[]};
    let previews;
    const good = replyHarness({intent:'chat',message:'已查看'}, {canvasContext, getCanvasImage:async()=> 'data:image/png;base64,AAAA', onContextImages: images => { previews = images; }});
    await good.result;
    assert.equal(good.request().messages.at(-1).content.find(part=>part.type==='image_url').image_url.url, 'data:image/png;base64,AAAA');
    assert.equal(previews[0].dataUrl, 'data:image/png;base64,AAAA');
    assert.equal(previews[0].sourceNodeId, 'photo');
    const bad = replyHarness({intent:'chat'}, {canvasContext, getCanvasImage:async()=>null});
    await assert.rejects(bad.result, /原图读取失败/);
    assert.equal(bad.request(), undefined, 'no provider request with missing original or a substituted thumbnail');
});


test('selected generation context hydrates durable originals without requiring a node mention',async()=>{
    const canvasContext=createCanvasContext({workflowId:'w',selectedIds:['target'],nodes:[{id:'source',type:'ImageImport',customTitle:'导入原图',mediaAssetKeys:['media:original']},{id:'target',type:'ImageGenerate',customTitle:'商品主图'}],connections:[{from:{nodeId:'source',port:'image'},to:{nodeId:'target',port:'referenceImages'},order:0}]});
    assert.deepEqual(getPromptAgentCanvasImagePreview({ canvasContext, contextNodeId: 'target', message: '看看选中的节点' }), [
        { name: '导入原图', count: 1, purposes: ['「商品主图」的参考图'], unavailable: '' }
    ]);
    assert.deepEqual(getPromptAgentCanvasImagePreview({ canvasContext, contextNodeId: 'target', message: '清空所有参考图' }), []);
    const test=replyHarness({intent:'chat',message:'已查看'}, {canvasContext,context:{nodeId:'target',referenceImages:[{sourceNodeId:'source',images:['data:image/png;base64,PREVIEW'],assetKeys:['media:original']}]},getCanvasImage:async()=> 'data:image/png;base64,ORIGINAL'});
    await test.result;
    assert.equal(test.request().messages.at(-1).content.find(part=>part.type==='image_url').image_url.url,'data:image/png;base64,ORIGINAL');
});

test('unavailable pixels on an implicit selection do not block a structural deletion proposal', async () => {
    for (const assets of [[], ['media:missing']]) {
        const canvasContext = createCanvasContext({ workflowId: 'w', selectedIds: ['target'], nodes: [
            { id: 'source', type: 'ImageImport', mediaAssetKeys: assets }, { id: 'target', type: 'ImageGenerate' }
        ], connections: [{ from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }, order: 0 }] });
        const test = replyHarness({ intent: 'generate', canvasPlan: { version: 1, steps: [], deletes: [{ nodeId: 'target' }] } }, {
            message: '删除选中的空节点', canvasContext, context: { nodeId: 'target', referenceImages: [] }, getCanvasImage: async () => null
        });
        const reply = await test.result;
        assert.equal(reply.canvasPlan.deletes[0].nodeId, 'target');
        const content = test.request().messages.at(-1).content;
        const input = JSON.parse(typeof content === 'string' ? content : content.find(part => part.type === 'text').text);
        assert.deepEqual(input.canvas.selectedIds, ['target']);
        assert.ok(input.images.every(image => !image.visionAvailable), 'the model never receives substituted preview pixels');
    }
});


test('prompt-only followups preserve complete previous canvas batches including implicitly retained connections',async()=>{
    const canvasContext=createCanvasContext({workflowId:'w',nodes:[{id:'batch',type:'ImageGenerate',mediaAssetKeys:['media:a','media:b','media:c']},{id:'target',type:'ImageGenerate'}],connections:[{from:{nodeId:'batch',port:'image'},to:{nodeId:'target',port:'referenceImages'},order:0}]});
    for(const connections of [[{from:{ref:'batch',port:'image'},to:{ref:'g',port:'referenceImages'},order:0}],[]]) {
        const previous={id:'previous',steps:[{id:'g',type:'ImageGenerate',nodeId:'target'}],connections,bindings:{g:'target'}};
        const reply=await replyHarness({intent:'refine',targetSelection:{mode:'prompt-only',evidence:'只改提示词'},promptPlan:{prompt:'new',imageRoles:[]}}, {message:'只改提示词',canvasContext,conversation:{messages:[{role:'agent',canvasPlan:previous}]}}).result;
        assert.deepEqual(reply.promptPlan.referenceImages.map(image=>image.assetKey),['media:a','media:b','media:c']);
        assert.deepEqual(reply.promptPlan.referenceImages.map(image=>image.sourceImageIndex),[0,1,2]);
    }
});

test('prompt-only followup uses the saved reference manifest rather than later source outputs',async()=>{
    const canvasContext=createCanvasContext({workflowId:'w',nodes:[{id:'batch',type:'ImageGenerate',mediaAssetKeys:['media:changed']},{id:'target',type:'ImageGenerate'}],connections:[]});
    const previous={id:'previous',steps:[{id:'g',type:'ImageGenerate',nodeId:'target'}],connections:[],bindings:{g:'target'},referenceManifest:[{nodeId:'target',inputs:[{nodeId:'batch',port:'image',assets:['media:original-a','media:original-b'],upstream:false}]}]};
    const reply=await replyHarness({intent:'refine',targetSelection:{mode:'prompt-only',evidence:'只改提示词'},promptPlan:{prompt:'new',imageRoles:[]}}, {message:'只改提示词',canvasContext,conversation:{messages:[{role:'agent',canvasPlan:previous}]}}).result;
    assert.deepEqual(reply.promptPlan.referenceImages.map(image=>image.assetKey),['media:original-a','media:original-b']);
});


test('prompt-only followup never mixes several targets or fixes an unexecuted upstream to its old output',async()=>{
    const canvasContext=createCanvasContext({workflowId:'w',nodes:[{id:'a',type:'ImageImport',mediaAssetKeys:['media:a']},{id:'b',type:'ImageImport',mediaAssetKeys:['media:b']},{id:'g1',type:'ImageGenerate'},{id:'g2',type:'ImageGenerate'},{id:'u',type:'ImageGenerate',mediaAssetKeys:['media:old']}],connections:[]});
    const plans=[{id:'multi',steps:[{id:'one',nodeId:'g1',type:'ImageGenerate'},{id:'two',nodeId:'g2',type:'ImageGenerate'}],connections:[],bindings:{one:'g1',two:'g2'},referenceManifest:[{nodeId:'g1',inputs:[{nodeId:'a',port:'image',assets:['media:a']}]},{nodeId:'g2',inputs:[{nodeId:'b',port:'image',assets:['media:b']}]}]},
        {id:'pending',steps:[{id:'up',nodeId:'u',type:'ImageGenerate',parameters:{prompt:'new not yet executed'}},{id:'down',nodeId:'g2',type:'ImageGenerate'}],connections:[{from:{ref:'up',port:'image'},to:{ref:'down',port:'referenceImages'}}],bindings:{},baseline:JSON.stringify({nodes:canvasContext.nodes,connections:[]})}];
    for (const previous of plans) {
        const reply=await replyHarness({intent:'refine',targetSelection:{mode:'prompt-only',evidence:'只改提示词'},promptPlan:{prompt:'new',imageRoles:[]}}, {message:previous.id==='pending'?'只改提示词 @图片生成[g2]':'只改提示词',canvasContext:previous.id==='pending'?{...canvasContext,summary:{...canvasContext.summary,mentionedIds:['g2']}}:canvasContext,conversation:{messages:[{role:'agent',canvasPlan:previous}]}}).result;
        assert.equal(reply.intent,'clarify',previous.id);assert.equal(reply.promptPlan,null);
    }
});

test('unrelated new text-only task is not blocked by an unavailable prior reference',async()=>{
    const previous={id:'old',steps:[{id:'g',type:'ImageGenerate',nodeId:'target'}],bindings:{g:'target'},connections:[],referenceManifest:[{nodeId:'target',inputs:[{nodeId:'gone',port:'image',assets:['media:gone']}]}]};
    const fixture=replyHarness({intent:'generate',promptPlan:{prompt:'全新雪山',imageRoles:[]}}, {message:'新建完全无关的雪山图，不要参考图',getCanvasImage:async()=>null,conversation:{messages:[{role:'agent',canvasPlan:previous}]}});
    const reply=await fixture.result;assert.equal(reply.intent,'generate');assert.deepEqual(reply.promptPlan.referenceImages,[]);assert.ok(fixture.request());
});


test('explicitly clearing a target does not require reading its broken reference originals',async()=>{
    const canvasContext=createCanvasContext({workflowId:'w',nodes:[{id:'gone',type:'ImageImport',mediaAssetKeys:['media:gone'],mediaIntegrity:{state:'missing'}},{id:'target',type:'ImageGenerate'}],connections:[{from:{nodeId:'gone',port:'image'},to:{nodeId:'target',port:'referenceImages'},order:0}],mentionedIds:['target']});
    const fixture=replyHarness({intent:'generate',promptPlan:{prompt:'全新雪山',imageRoles:[]}}, {message:'@图片生成[target] 不要参考图，画雪山',context:{nodeId:'target'},canvasContext,getCanvasImage:async()=>null});
    assert.equal((await fixture.result).intent,'generate');assert.ok(fixture.request());
});


test('modern prompt-only canvas plans cannot drop previous references or rebind them to new pixels',async()=>{
    const canvasContext=createCanvasContext({workflowId:'w',nodes:[{id:'source',type:'ImageImport',mediaAssetKeys:['media:new']},{id:'target',type:'ImageGenerate'}],connections:[{from:{nodeId:'source',port:'image'},to:{nodeId:'target',port:'referenceImages'},order:0}],mentionedIds:['target']});
    const previous={id:'prior',steps:[{id:'g',nodeId:'target',type:'ImageGenerate'}],bindings:{g:'target'},connections:[],referenceManifest:[{nodeId:'target',inputs:[{nodeId:'source',port:'image',assets:['media:old']}]}]};
    const payload={intent:'refine',targetSelection:{mode:'prompt-only',evidence:'只改提示词'},canvasPlan:{version:1,steps:[{id:'g',nodeId:'target',type:'ImageGenerate',parameters:{prompt:'new'}}],connections:[]}};
    await assert.rejects(replyHarness(payload,{message:'@图片生成[target] 只改提示词',canvasContext,conversation:{messages:[{role:'agent',canvasPlan:previous}]}}).result,/参考图|原图/);
    const current={...canvasContext,nodes:canvasContext.nodes.map(node=>node.id==='source'?{...node,assets:['media:old']}:node)};
    await assert.rejects(replyHarness({...payload,canvasPlan:{version:1,steps:[{id:'g',type:'ImageGenerate',parameters:{prompt:'new'}}],connections:[]}},{message:'只改提示词',canvasContext:current,conversation:{messages:[{role:'agent',canvasPlan:previous}]}}).result,/参考图|原图/);
});


test('first prompt-only optimization of an existing node uses its unchanged ordered reference snapshot', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'w', mentionedIds: ['target'],
        nodes: [{ id: 'first', type: 'ImageImport', mediaAssetKeys: ['media:first'] },
            { id: 'second', type: 'ImageImport', mediaAssetKeys: ['media:second'] }, { id: 'target', type: 'ImageGenerate' }],
        connections: ['first','second'].map((id, order) => ({ from: { nodeId: id, port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }, order })) });
    const reply = await replyHarness({ intent: 'refine', targetSelection: { mode: 'prompt-only', evidence: '优化' },
        promptPlan: { prompt: 'optimized prompt', imageRoles: [] } },
        { message: '优化这个节点的提示词，保留参考关系', context: { nodeId: 'target', referenceImages: [] }, canvasContext,
            getCanvasImage: async key => `data:image/png;base64,${key.split(':')[1]}` }).result;
    assert.doesNotThrow(() => promptPlanToCanvas(reply.promptPlan, canvasContext));
    assert.deepEqual(reply.promptPlan.referenceImages.map(image=>image.assetKey), ['media:first','media:second']);
    const reordered = JSON.parse(JSON.stringify(canvasContext));
    reordered.connections.forEach(link => { link.order = 1 - link.order; });
    assert.throws(() => promptPlanToCanvas(reply.promptPlan, reordered), /原图或输入顺序已变化/);
    const replaced = JSON.parse(JSON.stringify(canvasContext));
    replaced.nodes.find(node=>node.id==='first').assets = ['media:replacement'];
    assert.throws(() => promptPlanToCanvas(reply.promptPlan, replaced), /原图或输入顺序已变化/);
});


test('prompt-only optimization of an explicitly changed target does not inherit the old target references', async () => {
    const canvasContext = createCanvasContext({ workflowId: 'w', mentionedIds: ['new-target'],
        nodes: [{ id: 'source', type: 'ImageImport', mediaAssetKeys: ['media:current'] }, { id: 'new-target', type: 'ImageGenerate' }],
        connections: [{ from: { nodeId: 'source', port: 'image' }, to: { nodeId: 'new-target', port: 'referenceImages' }, order: 0 }] });
    const reply = await replyHarness({ intent: 'refine', targetSelection: { mode: 'prompt-only', evidence: '优化' },
        promptPlan: { prompt: 'new target prompt', imageRoles: [] } }, { message: '优化这个明确的新目标', canvasContext,
        context: { nodeId: 'new-target' }, conversation: { messages: [{ role: 'agent', promptPlan: { targetNodeId: 'old-target', referenceImages: [{ sourceNodeId: 'old-source', assetKey: 'media:old' }] } }] },
        getCanvasImage: async () => 'data:image/png;base64,CURRENT' }).result;
    assert.doesNotThrow(() => promptPlanToCanvas(reply.promptPlan, canvasContext));
    assert.deepEqual(reply.promptPlan.referenceImages.map(image=>image.assetKey), ['media:current']);
});
