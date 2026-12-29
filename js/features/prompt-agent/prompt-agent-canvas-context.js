import {
    CANVAS_ORG_COLORS,
    findGroupIdForNode,
    findGroupIdForNote,
    normalizeGroupsAndNotes
} from '../canvas-organization/group-note-model.js';
import { VISUAL_STYLE_FIELDS, VISUAL_STYLE_PRESETS, VISUAL_STYLE_DETAIL_LEVELS, normalizeVisualStyleDetailLevel, normalizeVisualStyle } from '../visual-style/visual-style.js';
import { agentNodeDefinition as getNodeDefinition } from './prompt-agent-reference-inputs.js';
import { publicImageProtocolFields } from './prompt-agent-parameters.js';
import { projectSeedreamResults } from './seedream-result-projection.js';
import { listNodeDefinitions, NODE_CONFIGS } from '../../nodes/registry.js';
import {
    hasNodeReusableResult,
    normalizeNodeExecutionMode,
    NODE_EXECUTION_MODES, supportsNodeBypass, supportsNodeFreeze
} from '../../nodes/execution-mode.js';
import { fileImportOutput, isOriginalFileImport, normalizeFileImport, normalizeImportNodeType } from '../workflow/file-import.js';
import { getDynamicNodePorts } from '../../nodes/node-view-factory.js';
import { getImageEditGuideLabel } from '../../nodes/universal-input-policy.js';
import { DOUBAO_VIDEO_RATIO_OPTIONS } from '../execution/provider-request-utils.js';
import { videoTemplate } from '../model-api/index.js';
import { getProtocol } from '../execution/protocols/index.js';
import { ARK_VIDEO_PROTOCOL_ID } from '../execution/protocols/video-protocol-compiler.js';
import { resolveGenerationInputProjection } from '../../nodes/generation-input-projection.js';
import { commerceOutputStatus, projectCommerceReferences } from '../ecommerce-image-set/commerce-reference-revision.js';
import { getCommerceOutputAssetKey } from '../ecommerce-image-set/commerce-detail-page.js';
import {
    COMMERCE_IMAGE_SET_COPY_LANGUAGES, getCommerceProductInfo, getRunnableCommerceImageSetShots,
    isCommerceShotFinalized, isCommerceShotImageStale, normalizeCommerceImageSetCopyLanguage, normalizeCommerceImageSetState
} from '../ecommerce-image-set/commerce-image-set-plan.js';

const colorAdjustment = { type: 'integer', min: -100, max: 100 };
export const CANVAS_SCALAR_RULES = Object.freeze({
    VisualStyle: { styleDetailLevel: { enum: Object.keys(VISUAL_STYLE_DETAIL_LEVELS) }, preset: { enum: Object.keys(VISUAL_STYLE_PRESETS) }, ...Object.fromEntries(Object.keys(VISUAL_STYLE_FIELDS).map(key => [key, { type: 'string' }])) },
    TextChat: { prompt: { type: 'string' }, sysprompt: { type: 'string' }, fixed: { type: 'boolean' } },
    ArkInference: { prompt: { type: 'string' }, arkParams: { type: 'string' } },
    VideoGenerate: { prompt: { type: 'string' }, aspect: { enum: DOUBAO_VIDEO_RATIO_OPTIONS.map(option => option.value) },
        generationCount: { type: 'integer', min: 1 } },
    ColorReset: { whiteBalanceMode: { enum: ['original', 'auto'] }, temperature: colorAdjustment, tint: colorAdjustment,
        vibrance: colorAdjustment, saturation: colorAdjustment },
    ECommerceImageSet: { copyLanguage: { enum: Object.keys(COMMERCE_IMAGE_SET_COPY_LANGUAGES) } },
    TextSplit: { previewEnabled: { type: 'boolean' } }
});

export const CANVAS_FIELDS = Object.freeze({
    ImageImport: [], ImageGenerate: ['prompt', 'aspect', 'resolution', 'customWidth', 'customHeight', 'quality', 'moderation', 'background', 'generationCount', 'search', 'protocolParams'],
    ImageResize: ['resizeMode', 'scalePercent', 'targetWidth', 'targetHeight', 'keepAspect', 'quality'],
    ImageMerge: ['inputCount'], ImagePreview: [], ImageCompare: [], Text: ['text'],
    ...Object.fromEntries(Object.entries(CANVAS_SCALAR_RULES).map(([type, fields]) => [type, Object.keys(fields)])),
    ECommerceImageSet: ['productInfo', ...Object.keys(CANVAS_SCALAR_RULES.ECommerceImageSet)]
});
export const CANVAS_TYPES = Object.keys(CANVAS_FIELDS);
export const CANVAS_CREATABLE_TYPES = listNodeDefinitions().map(node => node.type);
export const CANVAS_NODE_PATCH_FIELDS = Object.freeze(['title', 'x', 'y', 'enabled', 'executionMode']);
export const cloneCanvasValue = value => JSON.parse(JSON.stringify(value));

// Project public canvas conventions, including default dynamic ports, without a workflow or provider configuration.
export function describeCanvasNodes(nodeTypes = Object.keys(NODE_CONFIGS)) {
    if (!Array.isArray(nodeTypes) || !nodeTypes.length || nodeTypes.length > 100 ||
        new Set(nodeTypes).size !== nodeTypes.length || nodeTypes.some(type => typeof type !== 'string' || !Object.hasOwn(NODE_CONFIGS, type))) {
        throw Object.assign(new Error('请指定 1 至 100 个不同的已注册节点类型。'), { code: 'invalid_arguments' });
    }
    return {
        nodePatchFields: [...CANVAS_NODE_PATCH_FIELDS],
        nodeTypes: nodeTypes.map(type => {
            const definition = getNodeDefinition(type);
            const ports = direction => (getDynamicNodePorts(type, direction, {}) || definition[direction] || [])
                .map(({ name, type, label, multiple }) => ({ name, type, label, ...(multiple ? { multiple: true } : {}) }));
            const executionModes = [NODE_EXECUTION_MODES.ACTIVE, NODE_EXECUTION_MODES.DISABLED];
            if (supportsNodeBypass(type)) executionModes.push(NODE_EXECUTION_MODES.BYPASS);
            if (supportsNodeFreeze(type)) executionModes.push(NODE_EXECUTION_MODES.FREEZE);
            return { type, title: definition.title, creatable: CANVAS_CREATABLE_TYPES.includes(type),
                inputs: ports('inputs'), outputs: ports('outputs'), executionModes,
                editableFields: [...(CANVAS_FIELDS[type] || [])], parameterRules: cloneCanvasValue(CANVAS_SCALAR_RULES[type] || {}) };
        })
    };
}

export function collectSharedCanvasNotes(notes = [], groups = []) {
    return (Array.isArray(notes) ? notes : []).flatMap(note => {
        if (note?.shareWithAgent !== true) return [];
        const title = typeof note.title === 'string' ? note.title : '';
        const content = typeof note.content === 'string' ? note.content : '';
        if (!title.trim() && !content.trim()) return [];
        const groupId = note.groupId ?? findGroupIdForNote(groups, note.id);
        return [{ id: note.id, title, content, ...(groupId ? { groupId } : {}) }];
    });
}

function projectCanvasGroup(group) {
    return {
        id: group.id,
        title: group.title,
        color: group.color,
        x: Math.round(Number(group.x) || 0),
        y: Math.round(Number(group.y) || 0),
        width: Math.round(Number(group.width) || 0),
        height: Math.round(Number(group.height) || 0),
        collapsed: group.collapsed === true,
        nodeIds: Array.isArray(group.nodeIds) ? [...group.nodeIds] : [],
        noteIds: Array.isArray(group.noteIds) ? [...group.noteIds] : []
    };
}

function projectCanvasNote(note, groupId = null, { redactUnshared = false } = {}) {
    const shareWithAgent = note.shareWithAgent === true;
    const base = {
        id: note.id,
        color: note.color,
        x: Math.round(Number(note.x) || 0),
        y: Math.round(Number(note.y) || 0),
        width: Math.round(Number(note.width) || 0),
        height: Math.round(Number(note.height) || 0),
        shareWithAgent,
        groupId: groupId || null
    };
    if (redactUnshared && !shareWithAgent) return base;
    return {
        ...base,
        title: typeof note.title === 'string' ? note.title : '',
        content: typeof note.content === 'string' ? note.content : ''
    };
}
const isParameterValue = value => ['string', 'number', 'boolean'].includes(typeof value);
const generationAliases = { aspect: 'aspectRatio', generationCount: 'count' };

export function videoCanvasFields(protocolId, modelId) {
    if (protocolId === ARK_VIDEO_PROTOCOL_ID) return { parameters: getProtocol(protocolId)?.parameters };
    const template = videoTemplate(protocolId, modelId);
    if (!template?.parameters || !template.matched) return null;
    const { ports } = resolveGenerationInputProjection({ protocol: getProtocol(protocolId), modelId, taskType: 'video' });
    return { parameters: template.parameters, ports };
}

function projectVideoCanvasParameters(node, fields) {
    const { prompt, ratio } = node.protocolParams ?? node.data?.protocolParams ?? {};
    return { ...node, prompt: prompt ?? node.prompt, aspect: fields.ports ? ratio : ratio ?? node.aspect };
}

// Explicit field projection: never serialize providers, arbitrary node data or URLs.
export function projectCanvasNode(node, running = false, { groupId = null } = {}) {
    const type = normalizeImportNodeType(node.type);
    const definition = getNodeDefinition(type);
    const original = isOriginalFileImport(node);
    const fileImport = original ? normalizeFileImport(node.fileImport ?? node.data?.fileImport) : null;
    const fields = Object.hasOwn(CANVAS_FIELDS, type) ? CANVAS_FIELDS[type] : ['prompt', 'text'];
    const readableFields = node.type === 'TextSplit' ? [...fields, 'text'] : fields;
    const parameters = Object.fromEntries(readableFields.filter(key =>
        isParameterValue(node[key])).map(key => [key, node[key]]));
    if (node.type === 'VisualStyle') {
        const { version, ...style } = normalizeVisualStyle(node.visualStyle ?? node.data?.visualStyle);
        Object.assign(parameters, style, { styleDetailLevel: normalizeVisualStyleDetailLevel(node.styleDetailLevel ?? node.data?.styleDetailLevel) });
    }
    let commerceDetailPage;
    if (node.type === 'ECommerceImageSet') {
        const commerce = node.commerceImageSet ?? node.data?.commerceImageSet;
        parameters.copyLanguage = normalizeCommerceImageSetCopyLanguage(commerce?.copyLanguage);
        const productInfo = Object.fromEntries(Object.entries(getCommerceProductInfo(commerce))
            .filter(([, value]) => value.length));
        if (Object.keys(productInfo).length) parameters.productInfo = productInfo;
        if (commerce?.plan?.detailPage) {
            const { plan, results } = normalizeCommerceImageSetState(commerce);
            if (plan?.detailPage) {
                const sections = new Set(plan.detailPage.sections.map(section => section.shotId));
                const shots = new Map(plan.shots.map(shot => [shot.id, shot]));
                const output = new Set(node.mediaAssetKeys ?? node.data?.mediaAssetKeys ?? []);
                const readySectionCount = plan.stale ? 0 : results.filter(row => sections.has(row.shotId)
                    && row.status === 'completed' && output.has(getCommerceOutputAssetKey(row))
                    && !isCommerceShotImageStale(shots.get(row.shotId), row)).length;
                commerceDetailPage = { sectionCount: sections.size, readySectionCount };
            }
        }
    }
    // URL mode may retain old upload keys for switching back, but those are not its current output.
    const assetKeys = original || (type === 'ImageImport' && node.importMode === 'url') ? []
        : node.mediaAssetKeys?.length ? node.mediaAssetKeys : [node.imageImportAssetKey, node.imageAssetKey];
    const seedream = projectSeedreamResults(node, assetKeys);
    const executionMode = normalizeNodeExecutionMode({ ...node, type });
    const hasReusableResult = hasNodeReusableResult({
        ...node,
        type,
        executionMode,
        data: { ...(node.data || {}), ...node }
    });
    return {
        id: node.id, type, name: node.customTitle || definition?.title || type,
        groupId: groupId || null,
        position: { x: Number(node.x) || 0, y: Number(node.y) || 0, width: Number(node.width) || definition?.defaultWidth || 0, height: Number(node.height) || definition?.defaultHeight || 0 },
        executionMode,
        enabled: executionMode !== NODE_EXECUTION_MODES.DISABLED,
        hasReusableResult,
        running, editable: CANVAS_TYPES.includes(type) && node.isClone !== true,
        patchable: definition?.type === type && node.isClone !== true, parameters,
        ...(commerceDetailPage ? { commerceDetailPage } : {}),
        ...(seedream ? { seedream } : {}),
        ...(fileImport ? { fileImport: {
            name: fileImport.name, type: fileImportOutput(fileImport).name, status: node.fileImportStatus || (fileImport.id ? 'registered' : 'unbound')
        } } : {}),
        ...(type === 'ImageImport' && !original && node.data?.imageDescription ? { imageDescription: String(node.data.imageDescription).slice(0, 2000) } : {}),
        ...(node.type === 'TextChat' && node.isClone !== true ? { supportsSystemPrompt: true } : {}),
        inputs: getDynamicNodePorts(node.type, 'inputs', node) || definition?.inputs || [],
        outputs: getDynamicNodePorts(node.type, 'outputs', node) || definition?.outputs || [],
        assets: (node.mediaAssetKeys?.length ? assetKeys : [...new Set(assetKeys)])
            .filter(key => typeof key === 'string' && key.startsWith('media:')),
        ...(Number.isSafeInteger(node.imageCount) && node.imageCount > 0 ? { imageCount: node.imageCount } : {}),
        thinking: node.thinking ? cloneCanvasValue(node.thinking) : null,
        providerId: node.providerId || null,
        missing: node.mediaIntegrity?.state === 'missing', modelId: node.apiConfigId || null
    };
}

export function createCanvasContext({ workflowId, nodes, connections, groups = [], notes = [], selectedIds = [], mentionedIds = [], runningIds = [], getGenerationContext = null,
    getVideoAspects = null, getVideoFields = null }) {
    const runningNodeIds = new Set(runningIds);
    const validNodeIds = new Set(nodes.map(node => node.id));
    const normalizedOrg = normalizeGroupsAndNotes(groups, notes, { validNodeIds });
    const projectedGroups = normalizedOrg.groups.map(projectCanvasGroup);
    const projectedNotes = normalizedOrg.notes.map(note => projectCanvasNote(note, findGroupIdForNote(projectedGroups, note.id)));
    const sharedNoteIdSet = new Set(projectedNotes.filter(note => note.shareWithAgent === true).map(note => note.id));
    // Only sharedCanvasNotes carries text. Keep geometry for canvas edits and full records for MCP.
    const summaryNotes = projectedNotes.filter(note => sharedNoteIdSet.has(note.id))
        .map(({ title, content, ...metadata }) => metadata);
    const summaryGroups = projectedGroups.map(group => ({
        ...group,
        noteIds: group.noteIds.filter(id => sharedNoteIdSet.has(id))
    }));
    const commerceNodes = nodes.filter(node => node.type === 'ECommerceImageSet');
    const unavailableCommerceOutputs = new Set();
    if (commerceNodes.length) {
        // The shared reference projection accepts live nodes. Serialized snapshots keep media fields at the top level.
        const referenceState = { connections, runningNodeIds, nodes: new Map(nodes.map(node => [node.id, { ...node, data: {
            ...node.data, mediaAssetKeys: node.mediaAssetKeys ?? node.data?.mediaAssetKeys,
            imageAssetKey: node.imageAssetKey ?? node.data?.imageAssetKey,
            imageCount: node.imageCount ?? node.data?.imageCount, mediaIntegrity: node.mediaIntegrity ?? node.data?.mediaIntegrity
        } }])) };
        for (const node of commerceNodes) {
            const settings = node.commerceImageSet ?? node.data?.commerceImageSet;
            const references = projectCommerceReferences(referenceState, node.id);
            if (commerceOutputStatus(settings, references) !== 'available') {
                unavailableCommerceOutputs.add(node.id);
            }
        }
    }
    const videoFields = new Map();
    const projected = nodes.map(node => {
        const fields = node.type === 'VideoGenerate' && getVideoFields?.(node);
        if (fields) {
            videoFields.set(node.id, fields);
            node = projectVideoCanvasParameters(node, fields);
        }
        const output = projectCanvasNode(node, runningNodeIds.has(node.id), {
            groupId: findGroupIdForNode(projectedGroups, node.id)
        });
        if (unavailableCommerceOutputs.has(node.id)) {
            output.assets = [];
            delete output.imageCount;
            if (output.commerceDetailPage) output.commerceDetailPage.readySectionCount = 0;
        }
        return output;
    });
    const commerceRunSettings = nodes.flatMap(node => {
        if (node.type !== 'ECommerceImageSet') return [];
        const settings = normalizeCommerceImageSetState(node.commerceImageSet ?? node.data?.commerceImageSet);
        const candidateCount = settings.candidateCount ?? 1;
        const finalizedShotIds = getRunnableCommerceImageSetShots(settings)
            .filter(shot => shot.source === 'generate' && isCommerceShotFinalized(settings, shot.id))
            .map(shot => shot.id);
        if (settings.shotReferences || settings.styleReferenceTypes) {
            return [[node.id, candidateCount, finalizedShotIds, settings.shotReferences || {}, settings.styleReferenceTypes || {}]];
        }
        return candidateCount > 1 || finalizedShotIds.length ? [[node.id, candidateCount, finalizedShotIds]] : [];
    });
    const links = connections.map(link => ({ id: link.id, ...(Number.isInteger(link.order)?{order:link.order}:{}), from: { nodeId: link.from?.nodeId, port: link.from?.port }, to: { nodeId: link.to?.nodeId, port: link.to?.port } }));
    for (const node of projected) {
        const fields = CANVAS_SCALAR_RULES[node.type];
        const options = Object.fromEntries(Object.entries(fields || {}).filter(([, rule]) => rule.enum)
            .map(([field, rule]) => [field, rule.enum]));
        if (node.type === 'VideoGenerate') {
            const video = videoFields.get(node.id);
            if (video?.ports) {
                node.inputs = [...video.ports.map(({ id, type, label }) => ({ name: id, type, label })),
                    ...node.inputs.filter(port => port.name === 'params')];
                options.aspect = video.parameters.ratio?.options.map(option => option.value) || [];
                if (!options.aspect.length) delete node.parameters.aspect;
            } else {
                const aspects = getVideoAspects?.(node.id) ?? video?.parameters?.ratio?.options
                    ?.filter(option => !option.disabled).map(option => option.value);
                if (aspects?.length) options.aspect = aspects;
            }
        }
        if (Object.keys(options).length) node.parameterOptions = options;
    }
    for (const node of projected.filter(node => node.type === 'ImageGenerate')) {
        const actual = getGenerationContext?.(node.id);
        const protocolSchema = actual?.parameterSchema?.protocolParams?.properties || {};
        if (protocolSchema.systemPrompt?.type === 'string') node.supportsSystemPrompt = true;
        const actualProtocolParams = actual?.parameters?.protocolParams || {};
        if (actualProtocolParams.edit_guide === 'markup') {
            const label = getImageEditGuideLabel({ data: { protocolParams: actualProtocolParams } });
            node.inputs = node.inputs.map(port => port.name === 'mask' ? { ...port, label } : port);
        }
        const protocolParams = Object.fromEntries(Object.entries(actualProtocolParams).filter(([key, value]) => {
            if (!publicImageProtocolFields.has(key) || !Object.hasOwn(protocolSchema, key) || !isParameterValue(value)) return false;
            const formats = protocolSchema[key].requiresOutputFormat;
            return !formats || formats.includes(actualProtocolParams.output_format);
        }));
        if (Object.keys(protocolParams).length) node.parameters.protocolParams = protocolParams;
        if (actual?.parameterSchema) {
            const options = CANVAS_FIELDS.ImageGenerate.flatMap(key => {
                const definition = actual.parameterSchema[generationAliases[key] || key];
                return definition?.enum ? [[key, definition.enum]] : [];
            });
            for (const [key, definition] of Object.entries(protocolSchema)) {
                if (publicImageProtocolFields.has(key) && definition.enum) options.push([`protocolParams.${key}`, definition.enum]);
            }
            if (options.length) node.parameterOptions = Object.fromEntries(options);
        }
        const input = links.filter(link => link.to.nodeId === node.id && link.to.port === 'prompt').at(-1);
        const source = projected.find(candidate => candidate.id === input?.from.nodeId);
        const text = source?.enabled && !source.running ? String(source.parameters.text || '') : '';
        node.effectivePrompt = actual?.prompt ?? (text.trim() ? text : node.parameters.prompt || '');
        node.promptSource = actual?.promptSource ?? (input ? { nodeId: input.from.nodeId, port: input.from.port,
            type: source?.type || '', name: source?.name || input.from.nodeId, text, connected: true, active: Boolean(text.trim()),
            editable: source?.type === 'Text' && source.editable && source.enabled && !source.running } : null);
    }
    const read = ({ offset = 0, nodeIds = [], nodeTypes, connectionOffset = 0, textOffset = 0, assetOffset = 0, redactUnsharedNotes = false } = {}) => {
        if (![offset, connectionOffset, textOffset, assetOffset].every(value => Number.isInteger(value) && value >= 0) || !Array.isArray(nodeIds)) throw new Error('画布读取参数无效');
        const candidates = nodeIds.length ? projected.filter(node => nodeIds.includes(node.id)) : projected;
        const page = []; let size = 0;
        for (const node of candidates.slice(offset, offset + 40)) {
            const safe = cloneCanvasValue(node);
            safe.assetCount = safe.assets.length;
            safe.assets = safe.assets.slice(assetOffset, assetOffset + 50);
            safe.nextAssetOffset = assetOffset + 50 < safe.assetCount ? assetOffset + 50 : null;
            const fields = [
                ...Object.keys(safe.parameters).map(key => [safe.parameters, key, key]),
                ...Object.keys(safe.parameters.protocolParams || {}).map(key => [safe.parameters.protocolParams, key, `protocolParams.${key}`]),
                ...Object.keys(safe.parameters.productInfo || {}).map(key => [safe.parameters.productInfo, key, `productInfo.${key}`]),
                [safe, 'effectivePrompt', 'effectivePrompt'], [safe.promptSource, 'text', 'promptSource.text']
            ];
            for (const [owner, key, name] of fields) {
                const value = owner?.[key];
                if (typeof value !== 'string' || value.length <= 2000) continue;
                owner[key] = value.slice(textOffset, textOffset + 2000); safe.parameterTextOmitted = true;
                (safe.parameterTextRanges ||= {})[name] = { offset: textOffset, total: value.length, nextOffset: textOffset + 2000 < value.length ? textOffset + 2000 : null };
            }
            const textSize = JSON.stringify(safe).length;
            if (page.length && size + textSize > 14000) break;
            page.push(safe); size += textSize;
        }
        const ids = new Set(page.map(node => node.id));
        const related = links.filter(link => ids.has(link.from.nodeId) || ids.has(link.to.nodeId));
        return { ...(nodeTypes === undefined ? {} : { capabilities: describeCanvasNodes(nodeTypes) }),
            nodes: page, connections: related.slice(connectionOffset, connectionOffset + 120),
            groups: cloneCanvasValue(redactUnsharedNotes ? summaryGroups : projectedGroups),
            ...(!redactUnsharedNotes ? { notes: cloneCanvasValue(projectedNotes) } : {}),
            connectionsOmitted: Math.max(0, related.length - connectionOffset - 120),
            nextConnectionOffset: connectionOffset + 120 < related.length ? connectionOffset + 120 : null,
            missingIds: nodeIds.filter(id => !projected.some(node => node.id === id)),
            total: candidates.length, nextOffset: offset + page.length < candidates.length ? offset + page.length : null };
    };
    const summaryPage = read({ redactUnsharedNotes: true });
    return { workflowId, nodes: projected, connections: links, groups: projectedGroups, notes: projectedNotes, read, commerceRunSettings,
        summary: { workflowId, totalNodes: projected.length, totalConnections: links.length,
            totalGroups: projectedGroups.length, totalNotes: summaryNotes.length,
            groups: cloneCanvasValue(summaryGroups),
            notes: cloneCanvasValue(summaryNotes),
            orgColors: [...CANVAS_ORG_COLORS],
            types: projected.reduce((counts, node) => ({ ...counts, [node.type]: (counts[node.type] || 0) + 1 }), {}),
            selectedIds, mentionedIds, page: summaryPage, readOnlyTool: 'canvasRead: {offset?:number,nodeIds?:string[],nodeTypes?:string[],connectionOffset?:number,textOffset?:number,assetOffset?:number,images?:{nodeId:string,index:number}[]}',
            editableTypes: CANVAS_TYPES, editableFields: CANVAS_FIELDS, creatableTypes: CANVAS_CREATABLE_TYPES,
            nodePatchFields: CANVAS_NODE_PATCH_FIELDS, unread: summaryPage.nextOffset !== null || summaryPage.connectionsOmitted > 0 } };
}

export function canvasBaseline(context, ids, ignoreOutputIds = []) {
    const relevant = new Set(ids);
    return JSON.stringify({ nodes: context.nodes.filter(node => relevant.has(node.id)).map(({ running, position, effectivePrompt, promptSource, parameterOptions, supportsSystemPrompt, patchable, imageCount, commerceDetailPage, ...node }) => {
        // Keep the persisted v1 baseline independent of protocol controls projected from the live UI.
        const { protocolParams, ...parameters } = node.parameters;
        // The automatic language is the behavior of workflows saved before this field existed.
        if (node.type === 'ECommerceImageSet' && parameters.copyLanguage === 'auto') delete parameters.copyLanguage;
        // Stored v1 baselines use the registry's static declarations. A new plan that
        // edits custom sockets checks their live shape separately.
        const defaults = getNodeDefinition(node.type);
        const inputs = defaults?.inputs || [];
        // The new style input is visible in the live canvas. Its actual edges are compared below.
        const baselineInputs = node.type === 'ECommerceImageSet' ? inputs.filter(port => port.name !== 'styleReferenceImages') : inputs;
        return { ...node, parameters, inputs: baselineInputs, outputs: defaults?.outputs || [],
                ...(ignoreOutputIds.includes(node.id) ? { assets: [], missing: false, hasReusableResult: false } : {}) };
    }),
        connections: context.connections.filter(link => relevant.has(link.to.nodeId) || relevant.has(link.from.nodeId)) });
}


export function canvasPlanExecutionNodeIds(plan) {
    return plan.steps.filter(step => step.execute !== false).map(step => plan.bindings?.[step.id]).filter(Boolean);
}
