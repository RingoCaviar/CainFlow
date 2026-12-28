import { imageVariantId } from '../execution/seedream.js';
import { restoreProviderSelection } from '../model-api/index.js';
import { canUseProviderModel, resolveProviderSelection } from '../execution/model-runtime.js';
import { getNodeDefinition } from '../../nodes/registry.js';
import { prepareAssetKitNode } from '../workflow/asset-kit-controller.js';
import { findAssetKitConnection } from '../workflow/asset-kit-actions.js';
import { findNearbyNodePosition, nodeBounds } from '../execution/node-placement.js';
import { expandSubflowBlueprintGraph, extractSubflowBlueprintGraph } from '../subflow-blueprints/subflow-blueprint-model.js';
import { applyNodeExecutionModeToObject, NODE_EXECUTION_MODES, normalizeNodeExecutionMode } from '../../nodes/execution-mode.js';
import { activateImageGenerationDraft, readImageGenerationSettings } from '../../nodes/image-generation-settings.js';
import { createCanvasContext, projectArkVideoCanvasParameters } from '../prompt-agent/prompt-agent-canvas-context.js';
import { createPrepareApplyPrompt, isPromptLibraryWrite, validatePromptLibraryWrite } from '../prompt-agent/prompt-agent-apply-library-prompt.js';
import { getAvailablePromptAgentImageModels } from '../prompt-agent/prompt-agent-node-adapter.js';
import { imageParameterCapabilities } from '../prompt-agent/prompt-agent-model.js';
import { resolveAgentParameterPatch } from '../prompt-agent/prompt-agent-parameters.js';
import { resolveDraftImageSize } from '../prompt-agent/prompt-agent-size.js';
import { validateCanvasPlanGraph } from '../prompt-agent/prompt-agent-canvas-plan.js';
import { applyOrgOperationsToLists } from '../prompt-agent/prompt-agent-canvas-org-plan.js';
import { getImageAspectOptionsForProtocol, getImageResolutionOptionsForProtocol } from '../execution/image-generation-size.js';
import { getEffectiveProtocol, getModelProviders, getResolvedProviderForModel } from '../execution/provider-request-utils.js';
import { getProtocol } from '../execution/protocols/index.js';
import { ARK_VIDEO_PROTOCOL_ID } from '../execution/protocols/video-protocol-compiler.js';
import { normalizeVisualStyle } from '../visual-style/visual-style.js';
import { normalizeCommerceImageSetState, updateCommerceImageSetCopyLanguage, updateCommerceProductInfoField } from '../ecommerce-image-set/commerce-image-set-plan.js';
import { createCanvasMcpActions } from './canvas-mcp-actions.js';
import { createCainflowAppActions } from './cainflow-app-actions.js';
import { createHistoryCanvasImporter } from './canvas-history-import.js';
import { createLocalImageImporter } from './canvas-local-image-import.js';
import { dispatchSavedVisualReview } from './saved-canvas-visual-review.js';

function configuredImages(models, providers) {
    return getAvailablePromptAgentImageModels(models, providers).map(model => ({
        id: model.id, name: model.name, modelId: model.modelId,
        providers: getModelProviders(model, providers)
            .filter(provider => canUseProviderModel(model, provider))
            .map(provider => {
                const protocol = getEffectiveProtocol(model, provider);
                const { parameters: { count, ...parameters }, maxReferences } = imageParameterCapabilities(model, provider);
                return {
                    id: provider.id, name: provider.name, maxReferences,
                    parameters: {
                        ...parameters, generationCount: count,
                        aspect: { type: 'string', enum: getImageAspectOptionsForProtocol(protocol, imageVariantId(model, protocol)).map(option => option.value) },
                        resolution: { type: 'string', enum: getImageResolutionOptionsForProtocol(protocol, imageVariantId(model, protocol)).map(option => option.value) }
                    }
                };
            })
    })).filter(model => model.providers.length);
}

function newNode(step, id, index) {
    const definition = getNodeDefinition(step.type);
    return {
        id, type: step.type, customTitle: step.title, enabled: true,
        x: 80 + (index % 5) * 360, y: 80 + Math.floor(index / 5) * 360,
        width: definition.defaultWidth, height: definition.defaultHeight
    };
}

function applyImageParameters(node, parameters, plan, step, models, providers) {
    const modelId = plan.modelOverrides?.[step.id] || (node.apiConfigId ?? node.data?.apiConfigId);
    const model = models.find(item => item.id === modelId);
    const providerId = plan.providerOverrides?.[step.id]?.[modelId] || (node.providerId ?? node.data?.providerId);
    const provider = model && getModelProviders(model, providers).find(item => item.id === providerId);
    const { aspect, generationCount, prompt, resolution, customWidth, customHeight, ...other } = parameters;
    const hasSettings = Object.keys(parameters).length || plan.modelOverrides?.[step.id];
    if (!hasSettings) return;
    if (!model || !provider || !canUseProviderModel(model, provider)) throw new Error('生图节点需要已配置的模型和供应商');
    const capabilities = imageParameterCapabilities(model, provider);
    if (plan.imageBatch && capabilities.maxReferences === 0) throw new Error('当前生图模型不支持参考图输入');
    const fields = { ...other, ...(generationCount === undefined ? {} : { count: generationCount }) };
    const sources = Object.fromEntries([...Object.keys(fields), ...Object.keys(fields.protocolParams || {}).map(key => `protocolParams.${key}`)]
        .map(key => [key, '本轮设置']));
    const previous = { ...node.data, ...node };
    const protocol = getEffectiveProtocol(model, provider);
    const snapshot = readImageGenerationSettings({ ...node, data: previous });
    const current = activateImageGenerationDraft(node, snapshot, {
        model, providerId, protocol, previousModel: models.find(item => item.id === previous.apiConfigId)
    });
    if (current !== snapshot) Object.assign(node, current);
    const validated = resolveAgentParameterPatch(fields, sources, capabilities.parameters, {}, current);
    const { count, protocolParams, ...settings } = validated;
    Object.assign(node, settings, { apiConfigId: modelId, providerId });
    if (prompt !== undefined) node.prompt = prompt;
    if (count !== undefined) node.generationCount = count;
    const size = Object.fromEntries(Object.entries({ aspectRatio: aspect, resolution, customWidth, customHeight })
        .filter(([, value]) => value !== undefined));
    if (Object.keys(size).length) {
        const { patch } = resolveDraftImageSize({
            protocol, modelId: imageVariantId(model, protocol),
            current: { ...current, aspectRatio: current.aspect }, parameters: size,
            sources: Object.fromEntries(Object.keys(size).map(key => [key, '本轮设置']))
        });
        const { aspectRatio, ...dimensions } = patch;
        Object.assign(node, dimensions);
        if (aspectRatio !== undefined) node.aspect = aspectRatio;
    }
    if (protocolParams) node.protocolParams = { ...(node.protocolParams ?? node.data?.protocolParams), ...protocolParams };
}

export function createSavedCanvasDocument({ document = { nodes: [], connections: [] }, revision, models = [], providers = [],
    runningIds = [], rpc }) {
    let updatedDocument = null;
    const selectedNode = node => restoreProviderSelection({ ...node.data, ...node }, models);
    function arkVideo(node) {
        if (node?.type !== 'VideoGenerate') return false;
        const { apiConfigId, providerId } = selectedNode(node);
        const model = models.find(item => item.id === apiConfigId);
        // The read/edit projection also serves pre-migration drafts with an explicit saved provider.
        const provider = model?.providerModelId ? getResolvedProviderForModel(model, providers, providerId)
            : model && providerId && model.providerIds?.includes(providerId) && providers.find(item => item.id === providerId);
        return Boolean(model && getEffectiveProtocol(model, provider) === ARK_VIDEO_PROTOCOL_ID);
    }
    const context = () => createCanvasContext({
        workflowId: document.workflowId,
        nodes: document.nodes.map(node => {
            const snapshot = selectedNode(node);
            return arkVideo(node) ? projectArkVideoCanvasParameters(snapshot) : snapshot;
        }),
        connections: document.connections,
        groups: document.groups || [],
        notes: document.notes || [],
        runningIds,
        getVideoAspects(id) {
            if (!arkVideo(document.nodes.find(item => item.id === id))) return null;
            return getProtocol(ARK_VIDEO_PROTOCOL_ID)?.parameters?.ratio?.options?.filter(option => !option.disabled).map(option => option.value);
        },
        getGenerationContext(id) {
            const node = document.nodes.find(item => item.id === id);
            const { apiConfigId, providerId } = selectedNode(node);
            const model = models.find(item => item.id === apiConfigId);
            const provider = model && getModelProviders(model, providers).find(item => item.id === providerId);
            if (!model || !provider || !canUseProviderModel(model, provider)) return null;
            const protocol = getEffectiveProtocol(model, provider);
            return {
                parameterSchema: {
                    ...imageParameterCapabilities(model, provider).parameters,
                    aspectRatio: { enum: getImageAspectOptionsForProtocol(protocol, imageVariantId(model, protocol)).map(option => option.value) },
                    resolution: { enum: getImageResolutionOptionsForProtocol(protocol, imageVariantId(model, protocol)).map(option => option.value) }
                },
                parameters: { protocolParams: node.protocolParams ?? node.data?.protocolParams }
            };
        }
    });
    const getImageModels = () => configuredImages(models, providers);
    const canvasAdapter = {
        context,
        async apply(plan, _model, _onChange, isCurrent, { stagedImports = new Map() } = {}) {
            if (!isCurrent()) throw new Error('工作流版本已变化');
            const before = context();
            const next = structuredClone(document);
            const deleted = new Set(plan.deletes.map(item => item.nodeId));
            const bindings = Object.fromEntries(plan.steps.map(step => [
                step.id, step.nodeId || stagedImports.get(step.id)?.nodeId || `node_${crypto.randomUUID()}`
            ]));
            const positions = new Map(next.nodes.map(node => [node.id, node]));
            const connections = validateCanvasPlanGraph(plan, {
                connections: next.connections, getNode: id => positions.get(id),
                identity: ref => Object.hasOwn(bindings, ref) ? bindings[ref] : ref
            });
            for (const [index, step] of plan.steps.entries()) {
                const id = bindings[step.id];
                const node = positions.get(id) || newNode(step, id, next.nodes.length + index);
                if (!step.nodeId) next.nodes.push(node);
                const parameters = step.parameters;
                if (isPromptLibraryWrite(plan, step)) {
                    const { control, content } = validatePromptLibraryWrite(plan, step, before);
                    if (control === 'param-systemPrompt') {
                        node.protocolParams = { ...(node.protocolParams ?? node.data?.protocolParams), systemPrompt: content };
                    } else {
                        node[control] = content;
                        if (control === 'prompt' && node.type === 'ImageGenerate') {
                            node.protocolParams = { ...(node.protocolParams ?? node.data?.protocolParams) };
                            delete node.protocolParams.prompt;
                        }
                    }
                } else if (step.type === 'ImageGenerate') {
                    applyImageParameters(node, parameters, plan, step, models, providers);
                } else if (step.type === 'VisualStyle') {
                    const { styleDetailLevel, ...style } = parameters;
                    if (styleDetailLevel !== undefined) node.styleDetailLevel = styleDetailLevel;
                    const base = Object.keys(style).length === 1 && Object.hasOwn(style, 'description') ? {}
                        : Object.hasOwn(style, 'preset') ? normalizeVisualStyle({ preset: style.preset }) : node.visualStyle ?? node.data?.visualStyle;
                    node.visualStyle = normalizeVisualStyle({ ...base, ...style });
                } else if (step.type === 'ECommerceImageSet') {
                    node.commerceImageSet = normalizeCommerceImageSetState(node.commerceImageSet ?? node.data?.commerceImageSet);
                    if (Object.hasOwn(parameters, 'copyLanguage')) updateCommerceImageSetCopyLanguage(node.commerceImageSet, parameters.copyLanguage);
                    for (const [field, value] of Object.entries(parameters.productInfo || {})) {
                        updateCommerceProductInfoField(node.commerceImageSet, field, value);
                    }
                } else {
                    Object.assign(node, parameters);
                    if (arkVideo(node) && (parameters.prompt !== undefined || parameters.aspect !== undefined)) {
                        node.protocolParams = { ...(node.protocolParams ?? node.data?.protocolParams),
                            ...(parameters.prompt === undefined ? {} : { prompt: parameters.prompt }),
                            ...(parameters.aspect === undefined ? {} : { ratio: parameters.aspect }) };
                    }
                }
                if (step.patch) {
                    const { title, executionMode, enabled, ...restPatch } = step.patch;
                    Object.assign(node, restPatch);
                    if (title !== undefined) node.customTitle = title;
                    if (executionMode !== undefined || enabled !== undefined) {
                        const prevMode = normalizeNodeExecutionMode(node);
                        const nextMode = executionMode !== undefined
                            ? executionMode
                            : (enabled === false
                                ? NODE_EXECUTION_MODES.DISABLED
                                : (prevMode === NODE_EXECUTION_MODES.DISABLED ? NODE_EXECUTION_MODES.ACTIVE : prevMode));
                        applyNodeExecutionModeToObject(node, nextMode);
                        if (node.type === 'TextChat') node.fixed = nextMode === NODE_EXECUTION_MODES.FREEZE;
                    }
                }
                const original = stagedImports.get(step.id)?.fileImport;
                if (original) Object.assign(node, { importMode: 'original', fileImport: original });
                if (step.assetKey) {
                    if (step.nodeId || step.type !== 'ImageImport') throw new Error('素材键只能用于新建图片导入节点');
                    const staged = stagedImports.get(step.id);
                    if (!staged && !await rpc('hasMedia', { assetKey: step.assetKey })) throw new Error('本地原图已不可用');
                    Object.assign(node, {
                        importMode: 'upload', imageImportAssetKey: step.assetKey, mediaAssetKeys: [step.assetKey],
                        imageAssetReady: true, imageCount: 1
                    });
                    if (staged) {
                        node.agentReferenceSource = { historyId: staged.id, historyVersion: staged.fileVersion, assetKey: step.assetKey };
                    }
                }
            }
            const orgResult = applyOrgOperationsToLists({
                groups: next.groups || [],
                notes: next.notes || [],
                nodes: next.nodes,
                groupOperations: plan.groupOperations || [],
                noteOperations: plan.noteOperations || [],
                bindings,
                deletedNodeIds: [...deleted]
            });
            for (const nid of orgResult.deletedMemberNodeIds) deleted.add(nid);
            next.nodes = next.nodes.filter(node => !deleted.has(node.id));
            next.connections = connections
                .filter(link => !deleted.has(link.from?.nodeId) && !deleted.has(link.to?.nodeId))
                .map(link => ({ ...link, id: link.id || `conn_${crypto.randomUUID()}` }));
            next.groups = orgResult.groups;
            next.notes = orgResult.notes;
            document = next;
            updatedDocument = next;
            return { bindings, steps: plan.steps };
        }
    };

    const promptLibrary = () => ({ getPrompt: args => rpc('getPrompt', args) });
    const appActions = createCainflowAppActions({
        assetKitApi: () => ({
            list: args => rpc('listAssetKit', args),
            async insert(assetId, targetNodeId, isCurrent) {
                const target = targetNodeId && document.nodes.find(node => node.id === targetNodeId);
                if (targetNodeId && (!target || runningIds.includes(targetNodeId) || target.enabled === false || target.isClone)) throw new Error('目标节点不可用。');
                const occupied = document.nodes.map(node => nodeBounds(node));
                const position = findNearbyNodePosition({ x: target ? target.x - 340 : 120, y: target ? target.y : 120, occupied });
                const node = await prepareAssetKitNode(assetId, document.workflowId, `file-${crypto.randomUUID()}`, position,
                    (_action, args) => rpc('prepareAssetKit', args));
                if (!isCurrent()) throw new Error('工作流版本已变化。');
                let edge;
                if (target) {
                    const graph = { nodes: new Map([...document.nodes, node].map(item => [item.id, { ...item, data: { ...item, ...item.data } }])),
                        connections: document.connections, groups: document.groups, models, providers, runningNodeIds: new Set(runningIds) };
                    const source = graph.nodes.get(node.id), destination = graph.nodes.get(targetNodeId);
                    edge = findAssetKitConnection(graph, source, destination);
                    if (!edge) throw new Error('目标节点没有兼容的空闲输入口。');
                }
                document = updatedDocument = { ...document, nodes: [...document.nodes, node],
                    connections: edge ? [...document.connections, edge] : document.connections };
                return { nodeIds: [node.id] };
            }
        }),
        blueprintApi: () => ({
            listBlueprints: args => rpc('listBlueprints', args),
            getBlueprint: args => rpc('getBlueprint', args),
            expandBlueprint: ({ graph }) => expandSubflowBlueprintGraph({ graph, existingNodes: document.nodes, models, providers }),
            applyBlueprint(expanded) {
                const nodes = expanded.nodes.map(({ blueprintModelWarning, ...node }) => node);
                document = updatedDocument = {
                    ...document, nodes: [...document.nodes, ...nodes],
                    connections: [...document.connections, ...expanded.connections],
                    groups: [...(document.groups || []), ...expanded.groups],
                    notes: [...(document.notes || []), ...expanded.notes]
                };
            },
            saveSelectionAsBlueprint({ source, ...metadata }) {
                const graph = extractSubflowBlueprintGraph({
                    nodes: document.nodes.map(node => ({ ...node.data, ...node })),
                    connections: document.connections, groups: document.groups, notes: document.notes, ...source
                });
                return rpc('createBlueprint', { ...metadata, graph });
            }
        }),
        promptLibrary,
        prepareApplyPrompt: createPrepareApplyPrompt({ promptLibrary }),
        applyCanvasPlan: (plan, isCurrent) => canvasAdapter.apply(plan, '', undefined, isCurrent),
        importLocalImages: createLocalImageImporter({ canvasAdapter, selectedImages: () => rpc('selectedImages', {}) }),
        importHistory: createHistoryCanvasImporter({
            canvasAdapter, listHistoryImages: args => rpc('listHistory', args),
            getHistoryImageBlob: async (id, { fileVersion }) => {
                const data = await rpc('historyMedia', { id, fileVersion });
                return new Blob([Buffer.from(data.body, 'base64')], { type: data.mimeType });
            },
            saveWorkflowNodeMediaAsset: async (blob, _workflowId, nodeId) => {
                const dataUrl = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
                const staged = await rpc('stageMedia', { nodeId, dataUrl });
                return { asset_key: staged.assetKeys[0], mediaTemporaryOwnerId: staged.ownerId };
            },
            // Publication and rollback are coordinated by the server after the document returns.
            cancelWorkflowNodeMediaOperation: async () => {}
        })
    });

    const actions = createCanvasMcpActions({
        canvasAdapter, getSavedRevision: () => revision, getImageModels, appActions,
        getTaskModels(taskType) {
            return models.filter(model => model.taskType === taskType).flatMap(model => {
                try {
                    const { provider } = resolveProviderSelection({ models, providers, selection: model }, taskType);
                    if (canUseProviderModel(model, provider)) return [{ id: model.id, name: model.name, modelId: model.modelId,
                        providers: [{ id: provider.id, name: provider.name }] }];
                } catch { /* An ambiguous or retired binding is unavailable to the saved runner. */ }
                return [];
            });
        }
    });
    return {
        async dispatch(method, args) {
            if (['read_visual_review', 'get_visual_review_image', 'preview_visual_refinement', 'apply_visual_refinement'].includes(method)) {
                const result = await dispatchSavedVisualReview(method, { context: context(), revision, args, rpc, imageModels: getImageModels(),
                    applyPlan: (plan, stagedImports) => canvasAdapter.apply(plan, '', undefined, () => true, { stagedImports })
                });
                return { result, ...(updatedDocument ? { document: updatedDocument } : {}) };
            }
            const result = await actions.dispatch(method, args);
            return { result, ...(updatedDocument ? { document: updatedDocument } : {}) };
        }
    };
}
