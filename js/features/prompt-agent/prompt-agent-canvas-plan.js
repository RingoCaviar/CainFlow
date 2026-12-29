import { isMultiConnectionInput } from '../../nodes/reference-image-ports.js';
import { hasKeyedCanvasSnapshot, recordedReferenceAssetKey } from './prompt-agent-result-reference.js';
import { FILE_ATTACHMENTS_PORT } from '../execution/model-file-attachments.js';
import { parseArkInferenceParams } from '../execution/ark-inference.js';
import { agentNodeDefinition as getNodeDefinition, isReferencePort, normalizePlanInputs, assertReferenceInputsPreserved, referenceManifest, projectPlanConnections, matchesDisconnectPort, isAuthorizedExactDisconnect } from './prompt-agent-reference-inputs.js';
import { CANVAS_CREATABLE_TYPES, CANVAS_FIELDS, CANVAS_NODE_PATCH_FIELDS, CANVAS_SCALAR_RULES, CANVAS_TYPES,
    canvasBaseline, cloneCanvasValue, canvasPlanExecutionNodeIds } from './prompt-agent-canvas-context.js';
import { excludesReferenceImages, mayUseCandidate, referenceInputChangePermission } from './prompt-agent-reference-policy.js';
import { orderImageReferenceConnections } from '../../nodes/image-reference-projection.js';
import { getDynamicNodePorts } from '../../nodes/node-view-factory.js';
import {
    isValidExecutionMode,
    NODE_EXECUTION_MODES,
    normalizeNodeExecutionMode,
    resolveBypassUpstreamEdge,
    supportsNodeBypass,
    supportsNodeFreeze
} from '../../nodes/execution-mode.js';
import { normalizeImportNodeType } from '../workflow/file-import.js';
import { COMMERCE_IMAGE_SET_COPY_LANGUAGES, COMMERCE_PRODUCT_INFO_LIMITS } from '../ecommerce-image-set/commerce-image-set-plan.js';
import {
    describeOrgPlanOperations,
    hasMutatingOrgOperations,
    normalizeOrgPlanOperations
} from './prompt-agent-canvas-org-plan.js';

const fail = message => { throw new Error(message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const commerceProductLabels = Object.freeze({
    name: '商品名称', sellingPoints: '核心卖点', audience: '目标人群', useCases: '使用场景', details: '商品资料'
});

function validateCommerceProductInfo(value) {
    if (!object(value) || !Object.keys(value).length || Object.entries(value).some(([field, input]) => {
        if (!Object.hasOwn(commerceProductLabels, field)) return true;
        if (field === 'sellingPoints') return !Array.isArray(input) || input.length > COMMERCE_PRODUCT_INFO_LIMITS.sellingPoints
            || input.some(point => typeof point !== 'string' || point.length > COMMERCE_PRODUCT_INFO_LIMITS.sellingPoint);
        return typeof input !== 'string' || input.length > COMMERCE_PRODUCT_INFO_LIMITS[field];
    })) fail('商品信息字段或长度无效');
}

const executionModeLabels = Object.freeze({
    [NODE_EXECUTION_MODES.ACTIVE]: '正常',
    [NODE_EXECUTION_MODES.DISABLED]: '停用',
    [NODE_EXECUTION_MODES.BYPASS]: '跳过',
    [NODE_EXECUTION_MODES.FREEZE]: '锁定'
});

function resolveEffectiveExecutionMode(existing, patch) {
    if (patch?.executionMode !== undefined) return patch.executionMode;
    const current = normalizeNodeExecutionMode(existing);
    if (patch?.enabled === false) return NODE_EXECUTION_MODES.DISABLED;
    if (patch?.enabled === true) return current === NODE_EXECUTION_MODES.DISABLED ? NODE_EXECUTION_MODES.ACTIVE : current;
    return current;
}

function normalizeNodePatch(raw) {
    if (raw === undefined) return undefined;
    if (!object(raw) || !Object.keys(raw).length || Object.keys(raw).some(key => !CANVAS_NODE_PATCH_FIELDS.includes(key))) {
        fail('节点修改仅支持名称、坐标、启用状态和执行状态');
    }
    const { title, x, y, enabled, executionMode } = raw;
    if (Object.hasOwn(raw, 'title') && (typeof title !== 'string' || title.length > 100 || /[\x00-\x1F\x7F]/.test(title))) fail('节点名称无效');
    if ([['x', x], ['y', y]].some(([key, value]) => Object.hasOwn(raw, key) && !Number.isFinite(value))) fail('节点坐标无效');
    if (Object.hasOwn(raw, 'enabled') && typeof enabled !== 'boolean') fail('节点启用状态必须是布尔值');
    if (Object.hasOwn(raw, 'executionMode') && !isValidExecutionMode(executionMode)) {
        fail('节点执行状态无效，仅支持 active、disabled、bypass、freeze');
    }
    if (Object.hasOwn(raw, 'executionMode') && Object.hasOwn(raw, 'enabled')) {
        const expectedEnabled = executionMode !== NODE_EXECUTION_MODES.DISABLED;
        if (enabled !== expectedEnabled) fail('executionMode 与 enabled 参数冲突');
    }
    return { ...raw, ...(title === undefined ? {} : { title: title.trim() }) };
}

export function isCanvasGraphOnlyStep(plan, step) {
    return step.execute === false && !Object.keys(step.parameters || {}).length && !Object.keys(step.generationPatch || {}).length
        && step.negativePrompt === undefined && !plan.modelOverrides?.[step.id];
}

export function canvasPlanPatchPositions(steps, context) {
    return steps.filter(step => step.patch && (Object.hasOwn(step.patch, 'x') || Object.hasOwn(step.patch, 'y'))).map(step => {
        const position = context.nodes.find(node => node.id === step.nodeId)?.position;
        return [step.nodeId, position?.x, position?.y];
    });
}

export function canvasPlanDynamicPorts(plan, context) {
    const refs = new Map(plan.steps.map(step => [step.id, step.nodeId || plan.bindings?.[step.id]]));
    const nodes = new Map(context.nodes.map(node => [node.id, node]));
    const checks = new Map();
    const add = (ref, direction) => {
        const node = nodes.get(refs.has(ref) ? refs.get(ref) : ref);
        const dynamic = node?.type === 'TextSplit' && direction === 'outputs'
            || ['TextMerge', 'ImageMerge'].includes(node?.type) && direction === 'inputs';
        if (dynamic) checks.set(JSON.stringify([node.id, direction]), [node.id, direction, node[direction].map(port => port.name)]);
    };
    for (const link of plan.connections) {
        add(link.from.ref, 'outputs');
        add(link.to.ref, 'inputs');
    }
    for (const item of plan.disconnects || []) add(item.ref, 'inputs');
    for (const step of plan.steps) if (Object.hasOwn(step.parameters || {}, 'inputCount')) add(step.id, 'inputs');
    return [...checks.values()];
}

function assertCanvasMergeResize(steps, links, identity) {
    for (const step of steps) {
        const count = step.parameters?.inputCount;
        if (step.type !== 'ImageMerge' || !step.nodeId || count === undefined) continue;
        const id = identity(step.id);
        if (links.some(link => link.to.nodeId === id && /^image_\d+$/.test(link.to.port) && Number(link.to.port.slice(6)) >= count)) {
            fail('合并节点必须保留现有连线及其后的一个空输入，请先明确断开不需要的连线。');
        }
    }
}

export function validateCanvasPlanGraph(plan, { connections, currentConnections = connections, getNode, identity }) {
    const links = projectPlanConnections(plan, connections, identity);
    assertReferenceInputsPreserved(plan, connections, identity, links);
    assertCanvasMergeResize(plan.steps, links, identity);

    const previous = new Set(currentConnections);
    const modePatches = new Map(
        plan.steps
            .filter(step => step.patch && (step.patch.executionMode !== undefined || step.patch.enabled !== undefined))
            .map(step => {
                const nodeId = identity(step.id);
                return [nodeId, resolveEffectiveExecutionMode(getNode(nodeId), step.patch)];
            })
    );
    const projectedNodeCache = new Map();
    const getProjectedNode = (nodeId) => {
        if (projectedNodeCache.has(nodeId)) return projectedNodeCache.get(nodeId);
        const base = getNode(nodeId);
        const step = plan.steps.find(item => identity(item.id) === nodeId);
        const type = base?.type || step?.type;
        if (!type) return null;
        const executionMode = modePatches.has(nodeId)
            ? modePatches.get(nodeId)
            : normalizeNodeExecutionMode(base);
        const projected = { id: nodeId, type, executionMode, enabled: executionMode !== NODE_EXECUTION_MODES.DISABLED };
        projectedNodeCache.set(nodeId, projected);
        return projected;
    };
    const projectedNodesProxy = { get: (id) => getProjectedNode(id) };
    const parents = new Map();
    for (const edge of links) {
        const sourceId = edge.from.nodeId;
        if (!previous.has(edge)) {
            const sourceNode = getProjectedNode(sourceId);
            if (sourceNode?.executionMode === NODE_EXECUTION_MODES.DISABLED) {
                fail('不能新增或改写已禁用来源的输入关系。');
            }
            if (sourceNode?.executionMode === NODE_EXECUTION_MODES.BYPASS) {
                const resolved = resolveBypassUpstreamEdge(
                    { nodes: projectedNodesProxy, connections: links },
                    sourceNode,
                    edge.from.port
                );
                if (resolved.status !== 'resolved') {
                    fail('跳过（bypass）节点的直通链缺少有效上游或指向已停用节点，无法建立新连线');
                }
            }
        }
        if (!parents.has(edge.to.nodeId)) parents.set(edge.to.nodeId, []);
        parents.get(edge.to.nodeId).push(sourceId);
    }
    const visiting = new Set();
    const visited = new Set();
    function visit(id) {
        if (visiting.has(id)) fail('方案与已有画布形成循环依赖');
        if (visited.has(id)) return;
        visiting.add(id);
        for (const sourceId of parents.get(id) || []) visit(sourceId);
        visiting.delete(id);
        visited.add(id);
    }
    for (const step of plan.steps) visit(identity(step.id));
    return links;
}

const selectedNodeScope = String.raw`(?:我\s*)?(?:当前\s*|现在\s*)?(?:已\s*)?选中(?:的)?(?:这些|所有|全部)?(?:生图|图片生成|生成图片)?节点`;
const referenceInputs = String.raw`(?:上|中|里|内)?(?:的\s*)?(?:所有|全部)?参考图(?:片)?(?:输入|连线|连接)?`;
const clearVerb = '(?:移除|删除|清空|断开|去掉|清掉)';
const selectedReferenceClear = new RegExp(
    String.raw`^(?:(?:请(?:帮我)?|帮我|麻烦(?:帮我)?|直接)\s*)*(?:(?:把|将)?\s*${selectedNodeScope}\s*${referenceInputs}\s*(?:都|全部|全都|一并)?\s*${clearVerb}|${clearVerb}\s*${selectedNodeScope}\s*${referenceInputs})[。！!]?$`
);

export function isSelectedReferenceClearRequest(message) {
    return selectedReferenceClear.test(String(message || '').trim());
}

export function createSelectedReferenceClearReply(context) {
    const selected = new Set(context?.summary?.selectedIds || []);
    const nodes = (context?.nodes || []).filter(node => selected.has(node.id) && node.type === 'ImageGenerate');
    if (!nodes.length) return { message: '请先选中需要清除参考图的生图节点。' };
    const incoming = new Set(context.connections.filter(link => isReferencePort(link.to.port)).map(link => link.to.nodeId));
    const targets = nodes.filter(node => incoming.has(node.id));
    if (!targets.length) return { message: '选中的生图节点没有已连接的参考图。' };
    const blocked = targets.find(node => !node.enabled || node.running || node.editable === false);
    if (blocked) {
        const status = blocked.running ? '正在运行' : !blocked.enabled ? '已禁用' : '不可编辑';
        return { message: `「${blocked.name}」${status}。请处理该节点后再清除参考图。` };
    }
    if (targets.length > 100) return { message: '请分批选择，每次最多清除 100 个生图节点的参考图。' };
    const usedIds = new Set(context.nodes.map(node => node.id));
    let nextStep = 1;
    const steps = targets.map(node => {
        let id;
        do { id = `clear-reference-${nextStep++}`; } while (usedIds.has(id));
        return { id, nodeId: node.id, type: 'ImageGenerate', execute: false };
    });
    const canvasPlan = normalizeCanvasPlan({
        version: 1, steps,
        disconnects: steps.map(step => ({ ref: step.id, port: 'referenceImages' }))
    }, context, { explicitInputChanges: true });
    canvasPlan.applyInPlace = true;
    return { message: `将断开 ${targets.length} 个选中生图节点的参考图连线，保留参考图节点和其他输入。请确认变更。`, canvasPlan };
}

function canTargetNode(node, context, message, mentionedIds, evidence, includePromptSource = false) {
    const focused = new Set([...(context.summary?.selectedIds || []), ...mentionedIds]);
    if (focused.has(node.id)) return true;
    if (includePromptSource && context.nodes.some(target => context.summary?.selectedIds?.includes(target.id)
        && target.promptSource?.editable && target.promptSource.nodeId === node.id)) return true;
    return typeof evidence === 'string' && Boolean(evidence.trim()) && message.includes(evidence)
        && evidence.includes(node.name) && context.nodes.filter(item => item.name === node.name).length === 1;
}

function promptInputChangePermission(message, steps, context, mentionedIds, connections) {
    const targets = steps.filter(step => step.type === 'ImageGenerate' && step.nodeId);
    if (targets.length !== 1) return null;
    const targetId = targets[0].nodeId;
    const sourceId = context.connections.filter(edge => edge.to.nodeId === targetId && edge.to.port === 'prompt').at(-1)?.from.nodeId;
    const proposed = connections.find(link => link.to.ref === targets[0].id && link.to.port === 'prompt');
    const nextSourceId = steps.find(step => step.id === proposed?.from.ref)?.nodeId || proposed?.from.ref;
    const allowedIds = new Set([targetId, sourceId, nextSourceId]);
    const clauses = String(message).split(/[。！!；;\n]/);
    const allowed = clauses.some(clause => {
        // Text edits such as ‘清除提示词中的水印’ never authorize changing its source.
        const relation = clause.match(/(?:断开|解除).{0,18}(?:提示词|prompt)\s*(?:输入(?!框|栏|区)|来源|连线|连接)(?!\s*(?:中|里|内|的?(?:文字|文本|内容|描述)))/i)
            || clause.match(/(?:移除|清除|替换).{0,18}(?:提示词|prompt)\s*(?:输入(?:连线|连接)|来源|连线|连接)(?!\s*(?:中|里|内|的?(?:文字|文本|内容|描述)))/i);
        if (!relation
            || /(?:不(?:要|能|许|准|得|必)?|别|勿|保留|保持).{0,12}(?:断开|移除|解除|清除|替换)/.test(clause)) return false;
        const named = context.nodes.filter(node => clause.includes(`[${node.id}]`)
            || node.name?.length > 1 && clause.includes(node.name) && context.nodes.filter(item => item.name === node.name).length === 1);
        if (named.some(node => !allowedIds.has(node.id))) return false;
        return named.some(node => node.id === targetId) || !named.length && mentionedIds.includes(targetId) && mentionedIds.every(id => allowedIds.has(id));
    });
    return allowed ? { authorizationVersion: 1, targetNodeIds: [targets[0].nodeId] } : null;
}

function ordinalReferenceGroups(context, targetId) {
    const nodes = new Map(context.nodes.map(node => [node.id, node]));
    const references = orderImageReferenceConnections(context.connections.filter(link => link.to.nodeId === targetId));
    return references.map(link => {
        const source = nodes.get(link.from.nodeId);
        if (!source?.enabled || source.running) return [link.id, 0];
        const count = Math.max(source.assets?.length || 0, source.imageCount || 0);
        return [link.id, source.missing || !count ? null : count];
    });
}

function canDisconnectExactEdge(message, evidence, edge, context, mentionedIds, ordinalGroups) {
    const text = String(message);
    if (evidence !== undefined && (typeof evidence !== 'string' || !evidence.trim() || !text.includes(evidence.trim()))) return false;
    const names = new Map();
    for (const node of context.nodes) names.set(node.name, (names.get(node.name) || 0) + 1);
    const nodes = new Map(context.nodes.map(node => [node.id, node]));
    const source = nodes.get(edge.from.nodeId), target = nodes.get(edge.to.nodeId);
    const chineseDigit = value => '零一二三四五六七八九'.indexOf(value);
    const ordinalNumber = value => {
        if (/^\d+$/.test(value)) return Number(value);
        if (!value.includes('十')) return chineseDigit(value);
        if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(value)) return NaN;
        const [tens, ones] = value.split('十');
        return (tens ? chineseDigit(tens) : 1) * 10 + (ones ? chineseDigit(ones) : 0);
    };
    const matchesOnlyImageAt = number => {
        // A source may contribute several image slots through one connection.
        // Removing that connection cannot represent a request to remove one slot.
        if (!Number.isSafeInteger(number) || number < 1) return false;
        const references = ordinalReferenceGroups(context, edge.to.nodeId);
        let slot = 0;
        for (const [connectionId, count] of references) {
            if (count === null) return false;
            if (number <= slot + count) {
                if (count !== 1 || connectionId !== edge.id) return false;
                ordinalGroups.set(edge.to.nodeId, references);
                return true;
            }
            slot += count;
        }
        return false;
    };
    const clauses = text.split(/[。！？!?；;\n，,]/);
    return clauses.some(clause => {
        if (!/(?:断开|移除|去掉|删除|拔掉|\b(?:disconnect|unlink|remove|delete)\b)/i.test(clause)
            || /(?:不要|别|不许|不得|无需|如何|怎么|能否|是否|如果|例如|\b(?:don't|not|how|would|if)\b)/i.test(clause)) return false;
        const tokens = clause.match(/[a-zA-Z0-9_-]+/g) || [];
        if (/(?:连线|连接|\b(?:connection|edge|link)\b)/i.test(clause)
            && (clause.includes('[' + edge.id + ']') || tokens.includes(edge.id))) return true;
        const mentionLocation = node => {
            if (!node) return -1;
            const mention = clause.indexOf('[' + node.id + ']');
            if (mention !== -1) return mention;
            return names.get(node.name) === 1 && (node.name?.length > 1 || tokens.includes(node.name)) ? clause.indexOf(node.name) : -1;
        };
        const sourceIndex = mentionLocation(source), targetIndex = mentionLocation(target);
        const named = context.nodes.filter(node => mentionLocation(node) !== -1);
        const ordinal = clause.match(/第\s*([0-9一二三四五六七八九十]+)\s*(?:张|个)?\s*参考图|参考图(?:片)?\s*第?\s*([0-9一二三四五六七八九十]+)\s*(?:张|个)?/);
        if (ordinal && target?.type === 'ImageGenerate' && isReferencePort(edge.to.port)) {
            const focused = [...new Set([...(context.summary?.selectedIds || []), ...mentionedIds])];
            const targetNamed = named.length === 1 && targetIndex !== -1
                || !named.length && focused.length === 1 && focused[0] === target.id;
            return targetNamed && matchesOnlyImageAt(ordinalNumber(ordinal[1] || ordinal[2]));
        }
        if (named.length !== 2 || sourceIndex < 0 || targetIndex <= sourceIndex || !/(?:到|至|连向|→|->|\bto\b)/i.test(clause)) return false;
        const edges = context.connections.filter(link => link.from.nodeId === source.id && link.to.nodeId === target.id);
        return edges.length === 1;
    });
}

// A prompt proposal cannot become effective by silently replacing its real source.
export function assertCanvasPlanPromptInputs(plan, context) {
    const identity = ref => plan.steps.find(step => step.id === ref)?.nodeId || plan.bindings?.[ref] || ref;
    const links = projectPlanConnections(plan, context.connections, identity);
    for (const step of plan.steps) {
        const node = context.nodes.find(node => node.id === identity(step.id));
        if (node?.editable === false && (step.type === 'ImageGenerate' || Object.keys(step.parameters || {}).length)) throw new Error('目标节点参数只读，不能修改克隆或派生文本来源。');
        if (node && ['VideoGenerate', 'TextChat'].includes(step.type) && Object.hasOwn(step.parameters || {}, 'prompt')
            && step.parameters.prompt !== (node.parameters.prompt || '')
            && links.some(link => link.to.nodeId === node.id && link.to.port === 'prompt')) {
            throw new Error('目标提示词已接入上游，请修改实际文本来源或明确调整提示词连线。');
        }
        if (step.type !== 'ImageGenerate' || !node) continue;
        const previous = context.connections.filter(link => link.to.nodeId === node.id && link.to.port === 'prompt').at(-1);
        const next = links.filter(link => link.to.nodeId === node.id && link.to.port === 'prompt').at(-1);
        const changed = previous && (!next || previous.from.nodeId !== next.from.nodeId || previous.from.port !== next.from.port);
        // Old stored flags used a broader text-edit matcher and cannot prove input authorization.
        const permitted = isAuthorizedExactDisconnect(plan, previous, identity) && (!next || context.connections.includes(next))
            || plan.deletes?.some(item => item.nodeId === previous?.from.nodeId)
            || plan.promptInputChange?.authorizationVersion === 1 && plan.promptInputChange.targetNodeIds?.includes(node.id);
        if (changed && plan.promptInputChange && !permitted) throw new Error('旧方案的提示词输入授权无法核验，请重新生成方案并确认输入关系。');
        if (changed && !permitted) throw new Error('方案不能擅自断开或替换上游提示词来源；请明确要求修改输入关系。');
        if (!changed && node.promptSource?.active && Object.hasOwn(step.parameters || {}, 'prompt')
            && step.parameters.prompt !== node.effectivePrompt) {
            throw new Error(`提示词来自上游「${node.promptSource.name || node.promptSource.nodeId}」，请在方案中明确修改支持的真实来源；只读或视角来源请到来源编辑。`);
        }
    }
}
function needsSingleImageImport(source, reference) {
    return source?.type === 'ImageImport' && Math.max(source.assets.length, source.imageCount || 0,
        (reference.sourceImageIndex ?? 0) + 1) > 1;
}

function bindSceneReference(reference, context, bindings, direct = false) {
    if (direct && needsSingleImageImport(context.nodes.find(node => node.id === reference.sourceNodeId), reference)) {
        fail('请用所选图片的 imageId 单独导入原图后连接。');
    }
    const imported = context.nodes.some(node => node.id === reference.sourceNodeId && node.type === 'ImageImport');
    const legacyKey = imported && reference.referenceId?.startsWith('canvas:') && recordedReferenceAssetKey(reference);
    const legacySelection = imported && !reference.referenceId && (reference.dataUrl || reference.assetKey
        || Number.isInteger(reference.sourceImageIndex));
    if (reference.runId || !reference.referenceId?.startsWith('[') && !legacySelection && !legacyKey) return;
    const referenceId = context.resolveSceneReferenceId?.(legacyKey
        ? { ...reference, referenceId: undefined, assetKey: legacyKey } : reference);
    if (!referenceId) fail('方案参考图已变化或无法确认原图，请重新选择。');
    bindings.push({ sourceNodeId: reference.sourceNodeId, sourceImageIndex: reference.sourceImageIndex ?? 0, referenceId,
        ...(direct ? { singleOutput: true } : {}) });
}

function planReferenceAssetKey(reference, source) {
    const recorded = recordedReferenceAssetKey(reference);
    if (recorded) return recorded;
    if (source?.type === 'ImageImport' && (!reference.referenceId || reference.referenceId.startsWith('['))) {
        return source.assets[reference.sourceImageIndex ?? 0];
    }
    throw new Error('无法确认方案参考原图，请重新选择。');
}

function generatedSnapshot(reference, source) {
    return Boolean(reference.dataUrl && (source?.type === 'ImageGenerate' || reference.runId || !source && hasKeyedCanvasSnapshot(reference)));
}

// Plan refs resolve to steps first. Keep real nodeId fields untouched, and reserve
// even unresolved refs so a generated ID cannot accidentally validate a broken link.
function separateCanvasStepIds(raw, context) {
    const nodeIds = new Set(context.nodes.map(node => node.id));
    const ids = new Set();
    const aliases = new Map();
    for (const step of raw.steps) {
        if (!object(step) || typeof step.id !== 'string' || !/^[a-zA-Z][\w-]{0,63}$/.test(step.id)
            || ['constructor', 'prototype'].includes(step.id) || ids.has(step.id)) fail('步骤身份无效或重复');
        ids.add(step.id);
        if (nodeIds.has(step.id)) aliases.set(step.id, null);
    }
    if (!aliases.size) return raw;

    const used = new Set([...nodeIds, ...ids]);
    for (const group of context.groups || []) used.add(group.id);
    for (const note of context.notes || []) used.add(note.id);
    for (const link of raw.connections || []) {
        used.add(link?.from?.ref);
        used.add(link?.to?.ref);
    }
    for (const item of raw.disconnects || []) used.add(item?.ref);
    const members = ['nodeIds', 'addNodeIds', 'removeNodeIds'];
    const memberId = id => typeof id === 'string' ? id.trim() : id;
    for (const op of [...(raw.groupOperations || []), ...(raw.noteOperations || [])]) {
        used.add(op?.id);
        for (const key of members) if (Array.isArray(op?.[key])) op[key].forEach(id => used.add(memberId(id)));
    }
    let next = 1;
    for (const id of aliases.keys()) {
        let alias;
        do { alias = `plan-step-${next++}`; } while (used.has(alias));
        aliases.set(id, alias);
    }
    const resolve = ref => aliases.get(ref) ?? ref;
    const endpoint = item => aliases.has(item?.ref) ? { ...item, ref: resolve(item.ref) } : item;
    return {
        ...raw,
        steps: raw.steps.map(step => ({ ...step, id: resolve(step.id) })),
        connections: (raw.connections || []).map(link => object(link)
            ? { ...link, from: endpoint(link.from), to: endpoint(link.to) } : link),
        disconnects: (raw.disconnects || []).map(endpoint),
        groupOperations: (raw.groupOperations || []).map(op => {
            if (!object(op)) return op;
            const copy = { ...op };
            for (const key of members) if (Array.isArray(op[key])) copy[key] = op[key].map(id => resolve(memberId(id)));
            return copy;
        })
    };
}

export function normalizeCanvasPlan(raw, context, { message = '', mentionedIds = [], images = [], referencePolicy, explicitInputChanges = false, batchSourceNodeIds = [] } = {}) {
    const sceneReferences = [];
    const referenceSnapshots = {};
    const selectedImages = images.filter(item => item.origins?.includes('本轮附件')
        || referencePolicy?.selection?.mode === 'explicit' && referencePolicy.selection.imageId === item.imageId);
    const totalOps = (Array.isArray(raw?.steps) ? raw.steps.length : 0)
        + (Array.isArray(raw?.deletes) ? raw.deletes.length : 0)
        + (Array.isArray(raw?.groupOperations) ? raw.groupOperations.length : 0)
        + (Array.isArray(raw?.noteOperations) ? raw.noteOperations.length : 0);
    if (!object(raw) || raw.version !== 1 || !Array.isArray(raw.steps) || !Array.isArray(raw.deletes || [])
        || (raw.groupOperations !== undefined && !Array.isArray(raw.groupOperations))
        || (raw.noteOperations !== undefined && !Array.isArray(raw.noteOperations))
        || totalOps < 1 || totalOps > 100) fail('画布方案必须为 v1，包含 1 至 100 个操作');
    if (!Array.isArray(raw.connections || []) || !Array.isArray(raw.disconnects || [])) fail('画布连线和断开操作必须为数组');
    const originalSteps = raw.steps;
    raw = separateCanvasStepIds(raw, context);
    const deletedIds = new Set();
    const deletes = (raw.deletes || []).map(item => {
        const node = context.nodes.find(node => node.id === item?.nodeId);
        if (!node || deletedIds.has(node.id)) fail('删除目标不存在或重复');
        if (!canTargetNode(node, context, message, mentionedIds, item.evidence)) fail('删除已有节点前请选中或使用 @节点 明确指定目标');
        const affected = new Set([node.id, ...context.connections.filter(link => link.from.nodeId === node.id || link.to.nodeId === node.id)
            .flatMap(link => [link.from.nodeId, link.to.nodeId])]);
        if (context.nodes.some(item => affected.has(item.id) && item.running)) fail('目标节点或相连节点正在运行，不能删除');
        deletedIds.add(node.id);
        return { nodeId: node.id, title: node.name, type: node.type };
    });
    if (referencePolicy) {
        const noImages = excludesReferenceImages(message, referencePolicy.selection);
        const promptOnly = referencePolicy.selection?.mode === 'prompt-only';
        const retained = key => Boolean(key && referencePolicy.previousAssetKeys?.includes(key));
        for (const step of raw.steps.filter(item => item.type === 'ImageImport' && !item.nodeId)) {
            if (step.execute === false && !step.assetKey && !step.imageId) continue;
            if (batchSourceNodeIds.includes(step.assetSourceNodeId)
                && context.nodes.some(node => node.id === step.assetSourceNodeId && node.assets.includes(step.assetKey))) continue;
            const image = images.find(item => item.imageId === step.imageId || item.reference.assetKey === step.assetKey);
            const used = (raw.connections || []).some(link => link.from?.ref === step.id);
            const explicitImport = typeof step.evidence === 'string' && message.includes(step.evidence)
                && /导入|import/i.test(step.evidence);
            if (promptOnly && !retained(step.assetKey || image?.reference.assetKey)) fail('仅改提示词不能增加新的参考素材，请沿用上一版方案输入');
            if ((!used && !explicitImport) || (!explicitImport && !promptOnly && (noImages || !mayUseCandidate(image, {
                ...referencePolicy, message, evidence: step.evidence })))) fail('方案包含未确认使用的参考图，请移除多余导入步骤或明确指定素材');
        }
        if (noImages && (raw.connections || []).some(link => isReferencePort(link.to?.port)
            && raw.steps.some(step => step.id === link.to.ref && step.type === 'ImageGenerate'))) fail('纯文字生成方案不能连接参考图，请重新整理方案');
        for (const link of raw.connections || []) {
            if (!isReferencePort(link.to?.port)) continue;
            const target = raw.steps.find(step => step.id === link.to.ref && step.type === 'ImageGenerate');
            if (!target) continue;
            if (raw.steps.some(step => step.id === link.from?.ref)) continue;
            const node = context.nodes.find(node => node.id === link.from?.ref);
            const selected = selectedImages.find(item => item.reference.sourceNodeId === node?.id);
            const image = selected || images.find(item => item.reference.sourceNodeId === node?.id);
            if (promptOnly && !node?.assets.some(retained)) fail('仅改提示词不能改用其他画布素材');
            const existing = target.nodeId && context.connections.some(edge => edge.to.nodeId === target.nodeId
                && isReferencePort(edge.to.port) && edge.from.nodeId === node?.id && edge.from.port === link.from?.port);
            if (existing) continue;
            const named = node && (mentionedIds.includes(node.id) || (message.includes(node.name)
                && context.nodes.filter(item => item.name === node.name).length === 1));
            if (referencePolicy.intent === 'generate' && !named && !batchSourceNodeIds.includes(node?.id)
                && !mayUseCandidate(image, { ...referencePolicy, message, evidence: link.evidence })) {
                fail('请明确指定方案使用的画布参考图，选中节点或旧连线不能自动成为本次输入');
            }
        }
    }
    const ids = new Set(), existingIds = new Set();
    const steps = raw.steps.map((step, index) => {
        if (step.type === 'FileImport') {
            if (!step.nodeId) fail('请在桌面画布上选择或拖入原文件。');
            step = { ...step, type: normalizeImportNodeType(step.type) };
        }
        ids.add(step.id);
        if (step.modelId || step.providerId || step.modelOverrides) fail('模型必须由用户手动选择');
        if (step.imageId) {
            const image = images.find(item => item.imageId === step.imageId);
            if (!image) fail('引用图片不存在');
            const reference = image.reference;
            bindSceneReference(reference, context, sceneReferences);
            const source = context.nodes.find(node => node.id === reference.sourceNodeId);
            const assetKey = planReferenceAssetKey(reference, source);
            if (!assetKey) fail('参考图尚未保存为本地原图资产，请重新导入');
            if (!step.nodeId && step.type === 'ImageImport' && generatedSnapshot(reference, source)) {
                referenceSnapshots[step.id] = reference.dataUrl;
            }
            step = { ...step, assetKey };
        }
        const existing = step.nodeId && context.nodes.find(node => node.id === step.nodeId);
        const patch = normalizeNodePatch(step.patch);
        if (patch && (!existing || !existing.patchable)) fail('只能修改当前画布中的非克隆节点，目标不存在或只读');
        if (existing && existingIds.has(existing.id)) fail('同一节点不能在方案中重复修改');
        if (existing) existingIds.add(existing.id);
        if (deletedIds.has(step.nodeId)) fail('不能同时修改和删除同一节点');
        const editsInput = existing && ((raw.connections || []).some(link => link?.to?.ref === step.id)
            || (raw.disconnects || []).some(link => link?.ref === step.id));
        const editsOnly = editsInput && !Object.keys(step.parameters || {}).length;
        const execute = step.execute === true || step.execute !== false && !patch && !editsOnly;
        if (step.nodeId && (!existing || existing.type !== step.type || existing.running)) fail('目标节点不存在或正在运行');
        const nextExecutionMode = resolveEffectiveExecutionMode(existing, patch);
        if (patch?.executionMode === NODE_EXECUTION_MODES.BYPASS && !supportsNodeBypass(step.type)) {
            fail('该节点不支持跳过（bypass），请改用停用（disabled）');
        }
        if (patch?.executionMode === NODE_EXECUTION_MODES.FREEZE) {
            if (!supportsNodeFreeze(step.type)) {
                fail('该节点类型不支持结果锁定（freeze）');
            }
            const alreadyFrozen = normalizeNodeExecutionMode(existing) === NODE_EXECUTION_MODES.FREEZE;
            if (!alreadyFrozen && existing?.hasReusableResult !== true) {
                fail('节点尚无有效成功结果，需先运行产出结果后再锁定');
            }
        }
        if (execute && nextExecutionMode === NODE_EXECUTION_MODES.DISABLED) fail('不能执行已停用的节点');
        if (execute && nextExecutionMode === NODE_EXECUTION_MODES.FREEZE) fail('不能直接执行已锁定结果（freeze）的节点，请先解除锁定');
        if (existing?.editable === false && Object.keys(step.parameters || {}).length) fail('目标节点参数只读，不能修改克隆或派生文本来源。');
        if (existing && !canTargetNode(existing, context, message, mentionedIds, step.evidence, !patch && !editsInput)) fail('修改已有节点前请选中或使用 @节点 明确指定目标');
        if (existing && editsInput && !existing.patchable) fail('不能修改只读节点的输入连线');
        let parameters = step.parameters || {};
        if (step.type === 'ImageGenerate' && Object.hasOwn(parameters, 'aspectRatio')) {
            if (Object.hasOwn(parameters, 'aspect') && parameters.aspect !== parameters.aspectRatio) fail('方案中的比例设置冲突');
            const { aspectRatio, ...rest } = parameters; parameters = { ...rest, aspect: aspectRatio };
        }
        if (!object(parameters)) fail('节点参数必须是对象');
        const fields = Object.hasOwn(CANVAS_FIELDS, step.type) ? CANVAS_FIELDS[step.type] : [];
        const registered = existing ? existing.patchable : CANVAS_CREATABLE_TYPES.includes(step.type);
        if (!CANVAS_TYPES.includes(step.type) && (!registered || execute || Object.keys(parameters).length)) {
            fail(`节点类型 ${step.type} 仅支持基础画布操作`);
        }
        if (step.type === 'ECommerceImageSet' && execute) fail('电商套图编辑请使用 execute: false。');
        for (const [key, value] of Object.entries(parameters)) {
            if (step.type === 'ECommerceImageSet' && key === 'productInfo') {
                validateCommerceProductInfo(value);
                continue;
            }
            if (step.type === 'ImageGenerate' && key === 'protocolParams') {
                if (!object(value) || Object.entries(value).some(([name, setting]) =>
                    ['__proto__', 'constructor', 'prototype'].includes(name) || !['string', 'number', 'boolean'].includes(typeof setting)
                    || (typeof setting === 'number' && !Number.isFinite(setting)) || (typeof setting === 'string' && setting.length > 25000))) {
                    fail('生图模型参数必须是有效的设置项');
                }
                continue;
            }
            if (!fields.includes(key) || !['string', 'number', 'boolean'].includes(typeof value)) fail(`不支持参数 ${step.type}.${key}`);
            const rule = CANVAS_SCALAR_RULES[step.type]?.[key];
            if (rule?.enum && !(existing?.parameterOptions?.[key] || rule.enum).includes(value)) fail(`参数 ${key} 的值不受支持`);
            if (rule?.type === 'integer' && (!Number.isSafeInteger(value) || value < rule.min || value > (rule.max ?? Infinity))) {
                fail(`参数 ${key} 超出范围`);
            }
            if (rule?.type && rule.type !== 'integer' && typeof value !== rule.type) fail(`参数 ${key} 的类型无效`);
            if (!rule && typeof value === 'number' && (!Number.isFinite(value) || value < 0)) fail(`参数 ${key} 无效`);
            if (typeof value === 'string' && value.length > (step.type === 'VisualStyle' ? (key === 'description' ? 20000 : 2000) : 25000)) fail(`参数 ${key} 过长`);
        }
        if (parameters.inputCount !== undefined && (!Number.isInteger(parameters.inputCount) || parameters.inputCount < 1 || parameters.inputCount > 20)) fail('合并输入数量必须在 1 至 20 之间');
        if (step.type === 'ArkInference' && parameters.arkParams !== undefined) parseArkInferenceParams(parameters.arkParams);
        if (step.type === 'ImageGenerate' && !existing && (execute || Object.keys(parameters).length) && !String(parameters.prompt || '').trim()
            && ![true, 'true'].includes(parameters.protocolParams?.layer_decomposition)) fail('新建生图步骤缺少提示词');
        if (step.type === 'ImageImport' && !existing && !(step.execute === false && !step.assetKey && !step.imageId) && !/^media:/.test(step.assetKey || '')) fail('图片导入必须引用已登记的本地原图资产');
        if (step.assetKey && !context.nodes.some(node => node.assets.includes(step.assetKey))
            && !images.some(image => recordedReferenceAssetKey(image.reference) === step.assetKey || image.reference.assetKeys?.includes(step.assetKey))) fail('图片资产未登记在当前画布或对话中');
        const assetSource = step.assetSourceNodeId && context.nodes.find(node => node.id === step.assetSourceNodeId
            && node.enabled && !node.running && !node.missing && node.assets.includes(step.assetKey));
        if (step.assetSourceNodeId && !assetSource) fail('图片资产不属于指定的可用画布来源');
        return { id: step.id, type: step.type, title: String(existing?.name || step.title || getNodeDefinition(step.type).title).slice(0, 100),
            ...(step.id !== originalSteps[index].id ? { originalId: originalSteps[index].id } : {}),
            ...(existing ? { nodeId: existing.id } : {}), ...(patch ? { patch } : {}), parameters: { ...parameters },
            ...(step.assetKey ? { assetKey: step.assetKey,
                ...(images.find(image => image.imageId === step.imageId)?.reference.runId ? {} : {
                    assetSourceNodeId: assetSource?.id || context.nodes.find(node => node.assets.includes(step.assetKey))?.id || null
                }) } : {}), execute };
    });
    const lookup = ref => steps.find(step => step.id === ref)?.type || context.nodes.find(node => node.id === ref)?.type;
    const portType = (ref, port, direction, useExisting = false) => {
        const type = lookup(ref);
        if (type === 'ImageGenerate' && direction === 'inputs' && isReferencePort(port)) return 'image';
        const step = steps.find(item => item.id === ref);
        const node = context.nodes.find(item => item.id === (step?.nodeId || ref));
        const resized = !useExisting && type === 'ImageMerge' && step?.parameters.inputCount !== undefined;
        const ports = resized ? getDynamicNodePorts(type, direction, step.parameters) : node?.[direction];
        return (ports || getNodeDefinition(type)?.[direction])?.find(item => item.name === port)?.type;
    };
    if (!Array.isArray(raw.connections || [])) fail('连线必须是数组');
    const ports = new Set(), retainedDisabled = new Set();
    const connections = (raw.connections || []).map(link => {
        if (!object(link) || !object(link.from) || !object(link.to)) fail('连线无效');
        if (deletedIds.has(link.from.ref) || deletedIds.has(link.to.ref)) fail('不能连接即将删除的节点');
        if (!ids.has(link.to.ref)) fail('只能修改方案内目标节点的输入连线');
        if (steps.some(step => step.id === link.from.ref && step.type === 'ImageImport' && !step.nodeId && !step.assetKey)) fail('空图片节点没有原图，不能作为方案输入');
        const type = portType(link.from.ref, link.from.port, 'outputs');
        const external = context.nodes.find(node => node.id === link.from.ref);
        const enabled = steps.find(step => step.nodeId === external?.id && step.nodeId)?.patch?.enabled ?? external?.enabled;
        if (external && (!enabled || external.missing || external.running)) {
            const target = steps.find(step => step.id === link.to.ref);
            const retained = enabled === false && !external.running && context.connections.find(edge =>
                edge.from.nodeId === external.id && edge.from.port === link.from.port && edge.to.nodeId === target?.nodeId
                && (edge.to.port === link.to.port || target?.type === 'ImageGenerate' && isReferencePort(edge.to.port) && isReferencePort(link.to.port)));
            if (!retained) fail('引用的外部节点已禁用、原图缺失或正在运行');
            retainedDisabled.add(retained);
        }
        if (!type || type !== portType(link.to.ref, link.to.port, 'inputs')) fail('连线端口不存在或类型不匹配');
        const key = `${link.to.ref}:${link.to.port}`;
        if (ports.has(key) && !isMultiConnectionInput(lookup(link.to.ref), link.to.port)) fail('同一输入端口不能重复连接');
        if (link.to.port === 'styleReferenceImages' || link.to.port === FILE_ATTACHMENTS_PORT) {
            const sourceKey = JSON.stringify([key, link.from.ref, link.from.port]);
            if (ports.has(sourceKey)) fail(link.to.port === FILE_ATTACHMENTS_PORT ? '同一文件附件来源不能重复连接' : '同一风格参考图来源不能重复连接');
            ports.add(sourceKey);
        }
        ports.add(key);
        return { from: { ref: link.from.ref, port: link.from.port }, to: { ref: link.to.ref, port: link.to.port }, type, ...(Number.isInteger(link.order) ? {order:link.order} : {}) };
    });
    if (!Array.isArray(raw.disconnects || [])) fail('断开输入必须是数组');
    const removedConnectionIds = new Set();
    const ordinalGroups = new Map();
    const disconnects = (raw.disconnects || []).map(item => {
        if (!ids.has(item?.ref) || !portType(item.ref, item.port, 'inputs', true)) fail('只能断开方案内节点的有效输入');
        if (item.connectionId !== undefined) {
            const step = steps.find(candidate => candidate.id === item.ref);
            const matches = context.connections.filter(link => link.id === item.connectionId);
            const edge = matches[0];
            if (typeof item.connectionId !== 'string' || !item.connectionId || matches.length !== 1
                || removedConnectionIds.has(item.connectionId) || !step.nodeId || edge.to.nodeId !== step.nodeId
                || !matchesDisconnectPort(step.type, item.port, edge.to.port)) fail('连线不存在、重复或与指定输入端口不匹配');
            if (deletedIds.has(edge.from.nodeId) || context.nodes.some(node => node.id === edge.from.nodeId && node.running)) {
                fail('连线来源正在运行或已包含在删除操作中');
            }
            if (!explicitInputChanges && !canDisconnectExactEdge(message, item.evidence, edge, context, mentionedIds, ordinalGroups)) {
                fail('本轮未明确授权断开这条连线，请指定连接编号、唯一的起止节点，或第几张参考图。');
            }
            removedConnectionIds.add(item.connectionId);
            return { ref: item.ref, port: item.port, connectionId: item.connectionId };
        }
        return { ref: item.ref, port: item.port };
    });
    for (const item of disconnects.filter(item => item.connectionId !== undefined)) {
        const type = lookup(item.ref);
        if (disconnects.some(other => other.connectionId === undefined && other.ref === item.ref && matchesDisconnectPort(type, item.port, other.port))
            || connections.some(link => link.to.ref === item.ref && matchesDisconnectPort(type, item.port, link.to.port))) {
            fail('同一个输入端口不能同时断开指定连线和整体改线');
        }
    }
    const exactDisconnectAuthorization = removedConnectionIds.size ? { version: 1, ids: [...removedConnectionIds],
        ...(ordinalGroups.size ? { ordinalGroups: Object.fromEntries(ordinalGroups) } : {}) } : undefined;
    // External typed edits identify the exact input port in their operation.
    // Agent proposals still need evidence from the user message.
    const inputEdits = explicitInputChanges ? [...connections.map(link => link.to), ...disconnects.filter(item => item.connectionId === undefined)] : [];
    const inputTargets = matches => {
        const refs = new Set(inputEdits.filter(item => matches(item.port)).map(item => item.ref));
        return steps.filter(step => step.type === 'ImageGenerate' && step.nodeId && refs.has(step.id)).map(step => step.nodeId);
    };
    const explicitReferenceTargets = inputTargets(isReferencePort);
    const referenceInputChange = explicitReferenceTargets.length ? { mode: 'replace', targetNodeIds: explicitReferenceTargets }
        : referenceInputChangePermission(message, steps.filter(step => step.type === 'ImageGenerate'
            && !disconnects.some(item => item.ref === step.id && item.connectionId !== undefined && isReferencePort(item.port))).map(step => step.nodeId));
    if (referenceInputChange?.mode === 'clear') {
        for (const step of steps.filter(step => step.type === 'ImageGenerate' && step.nodeId)) {
            for (const link of context.connections.filter(link => link.to.nodeId === step.nodeId && isReferencePort(link.to.port))) {
                if (!disconnects.some(item => item.ref === step.id && item.port === link.to.port)) disconnects.push({ ref: step.id, port: link.to.port });
            }
        }
    }
    const explicitPromptTargets = inputTargets(port => port === 'prompt');
    const promptInputChange = explicitPromptTargets.length ? { authorizationVersion: 1, targetNodeIds: explicitPromptTargets }
        : promptInputChangePermission(message, steps, context, mentionedIds, connections);
    const identity = ref => steps.find(step => step.id === ref)?.nodeId || (ids.has(ref) ? `new:${ref}` : ref);
    const projectedLinks = projectPlanConnections({ steps, connections, disconnects, deletes, exactDisconnectAuthorization }, context.connections, identity);
    const generators = new Set(steps.filter(step => step.type === 'ImageGenerate').map(step => identity(step.id)));
    const imageParents = new Map();
    for (const link of projectedLinks) {
        const from = link.from.nodeId;
        const inputs = imageParents.get(link.to.nodeId) || [];
        if ((link.type || portType(from, link.from.port, 'outputs')) !== 'image') continue;
        inputs.push(from);
        imageParents.set(link.to.nodeId, inputs);
    }
    const pending = projectedLinks.filter(link => generators.has(link.to.nodeId) && isReferencePort(link.to.port))
        .map(link => link.from.nodeId);
    const inputSources = new Set();
    while (pending.length) {
        const source = pending.pop();
        if (inputSources.has(source)) continue;
        inputSources.add(source);
        pending.push(...(imageParents.get(source) || []));
    }
    for (const { reference } of selectedImages) {
        if (reference.targetPort || reference.images || reference.mentionMode === 'upstream'
            || !inputSources.has(reference.sourceNodeId)) continue;
        if (context.nodes.some(node => node.id === reference.sourceNodeId && node.type === 'ImageGenerate')) {
            fail('请用所选图片的 imageId 单独导入原图后连接，不能用生成节点的整批输出代替。');
        }
        bindSceneReference(reference, context, sceneReferences, true);
    }
    const order = []; const visiting = new Set(); const visited = new Set();
    const visit = id => {
        if (visiting.has(id)) fail('方案存在循环依赖');
        if (visited.has(id)) return;
        visiting.add(id);
        for (const link of projectedLinks.filter(link => link.to.nodeId === identity(id))) {
            const parent = steps.find(step => identity(step.id) === link.from.nodeId);
            if (parent) visit(parent.id);
        }
        visiting.delete(id); visited.add(id); order.push(id);
    };
    steps.forEach(step => visit(step.id));
    const dependencies = [...new Set([...deletedIds, ...context.connections.filter(link => deletedIds.has(link.from.nodeId) || deletedIds.has(link.to.nodeId))
        .flatMap(link => [link.from.nodeId, link.to.nodeId]), ...steps.flatMap(step => [step.nodeId, step.assetSourceNodeId]),
        ...context.connections.filter(link => steps.some(step => step.nodeId === link.to.nodeId)).map(link => link.from.nodeId),
        ...context.connections.filter(link => steps.some(step => step.nodeId === link.from.nodeId && step.type === 'ImageGenerate')).map(link => link.to.nodeId),
        ...connections.map(link => ids.has(link.from.ref) ? null : link.from.ref)].filter(Boolean))];
    const { groupOperations, noteOperations, groupDeletedNodeIds } = normalizeOrgPlanOperations(raw, context, { steps, deletedIds });
    for (const nodeId of groupDeletedNodeIds) {
        if (steps.some(step => step.nodeId === nodeId)) fail('不能同时修改和删除同一分组内的节点');
        if (connections.some(link => link.from.ref === nodeId || link.to.ref === nodeId)) {
            fail('不能连接即将随分组删除的节点');
        }
    }
    const allDeletedNodeIds = new Set([...deletedIds, ...groupDeletedNodeIds]);
    const hasOrgOps = groupOperations.length > 0 || noteOperations.length > 0;
    const hasOrgMutations = hasMutatingOrgOperations({ groupOperations, noteOperations });
    const orgBaseline = hasOrgOps ? JSON.stringify({ groups: context.groups || [], notes: context.notes || [] }) : undefined;
    const allDeletionConnections = context.connections.filter(link => allDeletedNodeIds.has(link.from.nodeId) || allDeletedNodeIds.has(link.to.nodeId));
    const allDependencies = [...new Set([...dependencies, ...groupDeletedNodeIds,
        ...allDeletionConnections.flatMap(link => [link.from.nodeId, link.to.nodeId])])];
    const plan = normalizePlanInputs({ version: 1, referenceInputChange, promptInputChange, id: globalThis.crypto?.randomUUID?.() || `plan-${Date.now()}-${Math.random()}`, workflowId: context.workflowId,
        steps, connections, disconnects, deletes,
        ...(groupOperations.length ? { groupOperations } : {}),
        ...(noteOperations.length ? { noteOperations } : {}),
        ...(orgBaseline !== undefined ? { orgBaseline } : {}),
        ...(Object.keys(referenceSnapshots).length ? { referenceSnapshots } : {}), ...(sceneReferences.length ? { sceneReferences } : {}), ...(exactDisconnectAuthorization ? { exactDisconnectAuthorization } : {}),
        ...(steps.some(step => step.patch) || hasOrgMutations ? { applyInPlace: true, ...(steps.some(step => step.patch) ? { patchPositions: canvasPlanPatchPositions(steps, context) } : {}) } : {}),
        deletionConnections: allDeletionConnections,
        order, dependencies: allDependencies, baseline: canvasBaseline(context, allDependencies), modelOverrides: {}, bindings: {}, runs: [] });
    const dynamicPorts = canvasPlanDynamicPorts(plan, context);
    if (dynamicPorts.length) plan.dynamicPorts = dynamicPorts;
    const graphNodes = new Map(context.nodes.map(node => [node.id, node]));
    const retainedLinks = validateCanvasPlanGraph(plan, { connections: context.connections, getNode: id => graphNodes.get(id), identity });
    if ([...retainedDisabled].some(edge => !retainedLinks.includes(edge))) fail('已禁用来源只能原位保留，不能作为新增输入或改变顺序。');
    assertCanvasPlanPromptInputs(plan, context);
    return plan;
}

export function describeCanvasPlan(plan, context, { changesOnly = false, valueLimit = 0 } = {}) {
    const copiesExisting = changesOnly && !plan.applyInPlace && plan.steps.some(step => step.nodeId);
    const displayValue = value => value === '' || value == null ? '（空）' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    const displayProductField = value => Array.isArray(value) ? value.join('；') : value;
    const stepLabel = step => context.nodes.find(node => node.id === (step.nodeId || plan.bindings?.[step.id]))?.name || step.title;
    const fieldChange = (step, field, before, after) => {
        const previous = displayValue(before), next = displayValue(after);
        if (changesOnly && previous === next) return [];
        if (valueLimit) {
            const shorten = value => {
                const oneLine = value.replace(/\s+/g, ' ').trim();
                return oneLine.length > valueLimit ? `${oneLine.slice(0, valueLimit)}…` : oneLine;
            };
            return [`${stepLabel(step)} · ${field}：${shorten(previous)} → ${shorten(next)}`];
        }
        return /[\r\n]/.test(previous + next)
            ? [`${stepLabel(step)} · ${field}\n修改前：\n${previous}\n修改后：\n${next}`]
            : [`${stepLabel(step)} · ${field}：${previous} → ${next}`];
    };
    const label = ref => {
        const step = plan.steps.find(step => step.id === ref);
        return (step && stepLabel(step)) || context.nodes.find(node => node.id === ref)?.name
            || plan.deletes?.find(item => item.nodeId === ref)?.title || ref;
    };
    const portLabel = port => port === 'image' ? '图片' : port === 'referenceImages' ? '参考图'
        : /^image_\d+$/.test(port) ? `参考图 ${port.split('_')[1]}` : port === 'prompt' ? '提示词' : port;
    const endpoint = (ref, port) => `${label(ref)} · ${portLabel(port)}`;
    const lines = plan.steps.flatMap(step => {
        if (!step.nodeId && !plan.bindings?.[step.id]) return [`新增 ${step.title}（${getNodeDefinition(step.type)?.title || step.type}）`];
        if (plan.applyInPlace && plan.libraryPrompt?.stepId === step.id) {
            const { target, expectedValue } = plan.libraryPrompt;
            return target === 'system'
                ? fieldChange(step, '系统提示词', expectedValue, step.type === 'TextChat'
                    ? step.parameters.sysprompt : step.parameters.protocolParams.systemPrompt)
                : fieldChange(step, '普通提示词', expectedValue, step.parameters[step.type === 'Text' ? 'text' : 'prompt']);
        }
        const node = context.nodes.find(node => node.id === (step.nodeId || plan.bindings?.[step.id]));
        const changes = Object.entries(step.parameters).flatMap(([key, value]) => {
            if (key === 'productInfo') return Object.entries(value).flatMap(([field, content]) => fieldChange(step, commerceProductLabels[field],
                displayProductField(node?.parameters?.productInfo?.[field]), displayProductField(content)));
            if (key === 'copyLanguage') return fieldChange(step, '图中文字语言',
                COMMERCE_IMAGE_SET_COPY_LANGUAGES[node?.parameters?.copyLanguage], COMMERCE_IMAGE_SET_COPY_LANGUAGES[value]);
            const field = changesOnly ? ({ prompt: '提示词', text: '文本', sysprompt: '系统提示词' }[key] || key) : key;
            return fieldChange(step, field, node?.parameters?.[key], value);
        });
        if (copiesExisting && step.nodeId) changes.unshift(`创建「${stepLabel(step)}」的副本`);
        if (step.patch && node) {
            const { title, enabled, executionMode, x, y } = step.patch;
            if (title !== undefined) changes.push(...fieldChange(step, '名称', node.name, title || getNodeDefinition(node.type)?.title));
            if (executionMode !== undefined) {
                const prevMode = normalizeNodeExecutionMode(node);
                changes.push(...fieldChange(step, '执行状态', executionModeLabels[prevMode] || prevMode, executionModeLabels[executionMode] || executionMode));
            } else if (enabled !== undefined) {
                changes.push(...fieldChange(step, '状态', node.enabled ? '启用' : '停用', enabled ? '启用' : '停用'));
            }
            if (x !== undefined || y !== undefined) {
                const previous = node.position;
                changes.push(...fieldChange(step, '位置', `${previous.x}, ${previous.y}`, `${x ?? previous.x}, ${y ?? previous.y}`));
            }
        }
        return changes;
    });
    const deletedIds = new Set((plan.deletes || []).map(item => item.nodeId));
    for (const item of plan.deletes || []) lines.push(`删除 ${item.title} [${item.nodeId}]`);
    for (const link of plan.deletionConnections || context.connections.filter(link => deletedIds.has(link.from.nodeId) || deletedIds.has(link.to.nodeId))) {
        lines.push(`移除连线 ${endpoint(link.from.nodeId, link.from.port)} → ${endpoint(link.to.nodeId, link.to.port)}`);
    }
    lines.push(...describeOrgPlanOperations(plan, context));
    if (changesOnly) {
        const identity = ref => {
            const step = plan.steps.find(item => item.id === ref);
            return step?.nodeId || (copiesExisting && step ? `new:${ref}` : plan.bindings?.[ref] || ref);
        };
        const previous = new Set(context.connections);
        const proposed = projectPlanConnections(plan, context.connections, identity);
        if (copiesExisting) {
            // The template's current relationships are inputs to the new graph.
            // The original canvas edges remain in place when a copy is applied.
            const stepByTarget = new Map(plan.steps.map(step => [identity(step.id), step]));
            const copyEndpoint = ({ nodeId, port }) => {
                const step = stepByTarget.get(nodeId);
                const name = step?.nodeId ? `${stepLabel(step)}的副本` : step?.title || label(nodeId);
                return `${name} · ${portLabel(port)}`;
            };
            for (const link of proposed) {
                const target = stepByTarget.get(link.to.nodeId);
                if (!target) continue;
                const cached = target.type === 'ImageGenerate' && target.execute === false
                    && context.nodes.find(node => node.id === target.nodeId)?.assets?.length;
                if (!cached) lines.push(`连接 ${copyEndpoint(link.from)} → ${copyEndpoint(link.to)}`);
            }
            return lines;
        }
        const retained = new Set(proposed);
        for (const link of previous) {
            if (!retained.has(link) && !deletedIds.has(link.from.nodeId) && !deletedIds.has(link.to.nodeId)) {
                lines.push(`移除连线 ${endpoint(link.from.nodeId, link.from.port)} → ${endpoint(link.to.nodeId, link.to.port)}`);
            }
        }
        for (const link of proposed) {
            if (!previous.has(link)) lines.push(`连接 ${endpoint(link.from.nodeId, link.from.port)} → ${endpoint(link.to.nodeId, link.to.port)}`);
        }
        return lines;
    }
    for (const link of plan.connections) {
        const target = plan.steps.find(step => step.id === link.to.ref);
        for (const old of context.connections.filter(item => item.to.nodeId === target?.nodeId && item.to.port === link.to.port)) {
            lines.push(`移除连线 ${endpoint(old.from.nodeId, old.from.port)} → ${endpoint(old.to.nodeId, old.to.port)}`);
        }
        lines.push(`连接 ${endpoint(link.from.ref, link.from.port)} → ${endpoint(link.to.ref, link.to.port)}`);
    }
    for (const item of plan.disconnects || []) {
        const target = plan.steps.find(step => step.id === item.ref)?.nodeId || plan.bindings?.[item.ref];
        context.connections.filter(link => (item.connectionId === undefined || link.id === item.connectionId)
            && link.to.nodeId === target && (link.to.port === item.port
            || item.port === 'referenceImages' && isReferencePort(link.to.port)))
            .forEach(link => lines.push(`移除连线 ${endpoint(link.from.nodeId, link.from.port)} → ${endpoint(target, link.to.port)}`));
    }
    return lines;
}

export function assertCanvasSceneReferences(plan, context) {
    if (plan.sceneReferences?.some(reference => context.resolveSceneReferenceId?.(reference) !== reference.referenceId
        || reference.singleOutput && needsSingleImageImport(context.nodes.find(node => node.id === reference.sourceNodeId), reference))) {
        fail('方案参考图已变化，请重新选择原图。');
    }
}

export function assertCanvasPlanCurrent(plan, context) {
    assertCanvasSceneReferences(plan, context);
    const relevant = new Set(plan.dependencies);
    const baselineContext = plan.templateId ? { ...context, connections: context.connections.filter(edge => relevant.has(edge.to.nodeId)) } : context;
    const patchPositionsChanged = plan.patchPositions
        && JSON.stringify(plan.patchPositions) !== JSON.stringify(canvasPlanPatchPositions(plan.steps, context));
    const dynamicPortsChanged = plan.dynamicPorts && JSON.stringify(plan.dynamicPorts) !== JSON.stringify(canvasPlanDynamicPorts(plan, context));
    const ordinalGroupsChanged = !plan.appliedSignature && Object.entries(plan.exactDisconnectAuthorization?.ordinalGroups || {})
        .some(([targetId, groups]) => JSON.stringify(groups) !== JSON.stringify(ordinalReferenceGroups(context, targetId)));
    const orgChanged = plan.orgBaseline !== undefined && !plan.appliedSignature
        && plan.orgBaseline !== JSON.stringify({ groups: context.groups || [], notes: context.notes || [] });
    if (plan.workflowId !== context.workflowId || patchPositionsChanged || dynamicPortsChanged || ordinalGroupsChanged || orgChanged
        || plan.baseline !== canvasBaseline(baselineContext, plan.dependencies, canvasPlanExecutionNodeIds(plan))) {
        fail(plan.applyInPlace ? '相关画布内容已变化，请重新发送原指令，确认新的变更清单。'
            : '相关画布内容已变化。请在下方 Agent 输入框发送“根据当前画布重新生成方案”，确认新方案后再点击“运行”。');
    }
}

export function restoreCanvasPlan(value) {
    if (!object(value) || value.version !== 1 || !Array.isArray(value.steps)) return null;
    const plan = cloneCanvasValue(value);
    delete plan.historyId;
    for (const entry of plan.modelOperations || []) if (entry.status === 'started') entry.status = 'unverified';
    for (const run of plan.runs || []) if (run.status === 'running') run.status = 'interrupted';
    if (plan.instances) plan.instances = plan.instances.map(restoreCanvasPlan).filter(Boolean);
    return plan;
}

export function projectCanvasPlan(plan) {
    if (!plan) return null;
    return { version: plan.version, id: plan.id, steps: plan.steps, connections: plan.connections,
        disconnects: plan.disconnects || [], deletes: plan.deletes || [], deletionConnections: plan.deletionConnections || [],
        ...(plan.groupOperations?.length ? { groupOperations: plan.groupOperations } : {}),
        ...(plan.noteOperations?.length ? { noteOperations: plan.noteOperations } : {}),
        bindings: plan.bindings || {}, modelOverrides: plan.modelOverrides || {}, providerOverrides: plan.providerOverrides || {}, agentProviders: plan.agentProviders || {}, thinkingOverrides: plan.thinkingOverrides || {}, agentThinking: plan.agentThinking || {}, agentSizes: plan.agentSizes || {},
        completedSteps: plan.completedSteps || [], completedDeletions: plan.completedDeletions || [], latestAttempt: plan.runs?.at(-1) || null };
}

export function promptPlanToCanvas(prompt, context, { message = '' } = {}) {
    const target = prompt.targetNodeId && context.nodes.find(node => node.id === prompt.targetNodeId);
    const steps = [{ id: 'generate', type: 'ImageGenerate', title: target?.name || '图片生成', parameters: { prompt: prompt.prompt },
        generationPatch: cloneCanvasValue(prompt.parameters || {}), ...(typeof prompt.negativePrompt === 'string' ? { negativePrompt: prompt.negativePrompt } : {}),
        ...Object.fromEntries(['sizeIntent', 'sizeAnswer', 'parameterSources', 'parameterAnswers'].filter(key => prompt[key] !== undefined)
            .map(key => [key, cloneCanvasValue(prompt[key])])),
        ...(target ? { nodeId: target.id } : {}), execute: true }];
    let referenceInputChange = referenceInputChangePermission(message, [target?.id]);
    const connections = [], dependencies = target ? [target.id] : [];
    const existingReferences = target ? context.connections.filter(link => link.to.nodeId === target.id && isReferencePort(link.to.port)) : [];
    existingReferences.forEach(link => dependencies.push(link.from.nodeId));
    const retainReferenceSnapshot = target && prompt.preserveReferenceSnapshot && !referenceInputChange;
    if (retainReferenceSnapshot) {
        const actual = referenceManifest(context.nodes, context.connections, [target.id])[0].inputs
            .flatMap(input => input.assets.map((assetKey, index) => [input.nodeId, input.port, index, assetKey]));
        const expected = (prompt.referenceImages || []).map(image => [image.sourceNodeId, image.sourcePort || 'image',
            image.sourceImageIndex || 0, recordedReferenceAssetKey(image)]);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('参考图原图或输入顺序已变化，请根据当前画布重新生成方案。');
    }

    const sceneReferences = [];
    const keepConnections = existingReferences.length && !referenceInputChange;
    // The complete ordered snapshot above already matches the target's live connections.
    // Only newly selected images need binding or importing as individual references.
    const references = retainReferenceSnapshot ? [] : prompt.referenceImages || [];
    const referenceSnapshots = {};
    const replacements = new Map();
    for (const [index, image] of references.entries()) {
        const source = context.nodes.find(node => node.id === image.sourceNodeId);
        const positional = image.targetPort || image.images || image.mentionMode === 'upstream';
        const snapshot = !positional && generatedSnapshot(image, source);
        const legacySelection = source?.type === 'ImageGenerate' && !positional
            && (image.referenceId?.startsWith('canvas:') || !image.referenceId && !image.assetKeys && !image.imageCount
                && (image.assetKey || Number.isInteger(image.sourceImageIndex)));
        if (keepConnections && !snapshot && !legacySelection) {
            const explicitlySelected = !positional && (image.referenceId || image.dataUrl || image.assetKey || Number.isInteger(image.sourceImageIndex));
            if (explicitlySelected && existingReferences.some(link => link.from.nodeId === image.sourceNodeId)) {
                bindSceneReference(image, context, sceneReferences, true);
                if (source?.type === 'ImageGenerate' && (source.assets.length !== 1
                    || source.assets[0] !== recordedReferenceAssetKey(image))) {
                    fail('请将选中的生成原图单独导入后重新选择。');
                }
            }
            continue;
        }
        let key;
        if (!positional) key = snapshot ? recordedReferenceAssetKey(image) : planReferenceAssetKey(image, source);
        let ref = source?.id;
        if (snapshot || key && (image.runId || !source || source.type !== 'ImageImport' || needsSingleImageImport(source, image) || source.assets[0] !== key)) {
            ref = `reference_${index + 1}`;
            steps.unshift({ id: ref, type: 'ImageImport', title: image.name || `参考图 ${index + 1}`, parameters: {}, ...(key ? { assetKey: key } : {}), execute: true });
            if (snapshot) referenceSnapshots[ref] = image.dataUrl;
            if (source && !snapshot && !image.runId) dependencies.push(source.id);
        } else if (source) dependencies.push(source.id);
        else throw new Error('方案参考图已失效，请重新选择原图');
        if (!positional) bindSceneReference(image, context, sceneReferences, ref === source?.id);
        const link = { from: { ref, port: image.sourcePort || 'image' }, to: { ref: 'generate', port: 'referenceImages' }, type: 'image', order: index };
        if (keepConnections) {
            const edge = existingReferences.find(edge => edge.from.nodeId === image.sourceNodeId && edge.from.port === link.from.port);
            if (!replacements.has(edge)) replacements.set(edge, []);
            replacements.get(edge).push(link);
        } else connections.push(link);
    }
    if (replacements.size) {
        referenceInputChange = { mode: 'replace', targetNodeIds: [target.id] };
        for (const edge of orderImageReferenceConnections(existingReferences)) {
            connections.push(...(replacements.get(edge) || [{ from: { ref: edge.from.nodeId, port: edge.from.port },
                to: { ref: 'generate', port: 'referenceImages' }, type: 'image' }]));
        }
        connections.push(...(replacements.get(undefined) || []));
        connections.forEach((link, order) => { link.order = order; });
    }
    return normalizePlanInputs({ version: 1, referenceInputChange, id: globalThis.crypto?.randomUUID?.() || `plan-${Date.now()}`, workflowId: context.workflowId,
        steps, connections, ...(Object.keys(referenceSnapshots).length ? { referenceSnapshots } : {}), ...(sceneReferences.length ? { sceneReferences } : {}),
        disconnects: target && referenceInputChange ? existingReferences.map(link => ({ ref: 'generate', port: link.to.port })) : [],
        order: steps.map(step => step.id), dependencies: [...new Set(dependencies)],
        baseline: canvasBaseline(context, dependencies), modelOverrides: {}, bindings: {}, runs: [] });
}
