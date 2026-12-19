/**
 * 工作流片段（Subflow Blueprint）纯领域模型（ADR-0030）：
 * - 多选/整组提取与剥离脱敏（剥离生成结果、外部连线、本机原文件绝对路径与凭据，freeze 重置为 active）
 * - 只读结构摘要派生
 * - 独立副本展开（Copy-on-Insert）、全量 ID 重映射、落点避让与非阻断模型降级
 * - 带版本号的脱敏 .json 导出与安全合并导入
 */
import {
    applyNodeExecutionModeToObject,
    getExecutionModeForCopy,
    NODE_EXECUTION_MODES
} from '../../nodes/execution-mode.js';
import {
    isOriginalFileImport,
    normalizeFileImport,
    normalizeImportNodeType,
    projectFileImportForShare
} from '../workflow/file-import.js';
import {
    createGroupId as defaultCreateGroupId,
    createNoteId as defaultCreateNoteId,
    normalizeGroupsAndNotes,
    serializeGroupRecord,
    serializeNoteRecord
} from '../canvas-organization/group-note-model.js';
import { resolveWorkflowModelReferences } from '../persistence/workflow-model-resolver.js';
import { getModelProviderIds, normalizeModelTaskType } from '../execution/provider-request-utils.js';

export const BLUEPRINT_EXPORT_FORMAT = 'cainflow-subflow-blueprints';
export const BLUEPRINT_EXPORT_VERSION = 1;

const MODEL_NODE_TASK_TYPES = Object.freeze({
    ImageGenerate: 'image',
    VideoGenerate: 'video',
    TextChat: 'chat',
    ArkInference: 'inference'
});

const STRIPPED_NODE_KEYS = new Set([
    'images', 'imageData', 'imageDataList', 'image', 'generatedImages', 'generatedHistory',
    'videos', 'video', 'videoUrl', 'videoAssetKey', 'mediaAssetKeys', 'imageAssetKey', 'imageImportAssetKey',
    'imageAssetReady', 'imageCount', 'mediaIntegrity', 'mediaOwnershipTemporaryOwners',
    'lastText', 'lastResponse', 'texts', 'isSucceeded', 'executionFailure', 'concurrentRequestStatus',
    'seedreamResults', 'seedreamLastFailure', 'compareImageA', 'compareImageB', 'batchSweepRound',
    'productRetouchAnalysis', 'productRetouchComparison', 'videoEnhancedPrompt', 'imageHydratedAt', 'lastDuration',
    'isClone', 'cloneSourceId', 'agentReferenceSource', 'imageUrl', 'imageResultPersistence',
    'videoId', 'videoStatus', 'videoStatusText', 'videoCreateHttpStatus', 'videoCreateStatus',
    'videoStatusUpdateTime', 'fileImportStatus', 'blueprintModelWarning',
    'apikey', 'apiKey', 'token', 'secret', 'authorization', 'password',
    'localPath', 'filePath', 'absolutePath', 'sourcePath', 'path'
]);

const SENSITIVE_KEY_PATTERN = /(?:api[_-]?key|token|secret|password|authorization|localpath|filepath|absolutepath|sourcepath)/i;
const INLINE_MEDIA_PATTERN = /^data:(?:image|video|audio)\//i;
const ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|var|etc|tmp|mnt|Volumes|root|private)\/|\/api\/storage\/file-imports\/)/;

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

function sanitizeNestedValue(value) {
    if (value == null) return value;
    if (typeof value === 'string') {
        if (INLINE_MEDIA_PATTERN.test(value) || value.startsWith('media:') || ABSOLUTE_PATH_PATTERN.test(value)) {
            return '';
        }
        return value;
    }
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value.map(sanitizeNestedValue).filter(item => item !== undefined);
    }
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
        if (SENSITIVE_KEY_PATTERN.test(key) || STRIPPED_NODE_KEYS.has(key)) continue;
        result[key] = sanitizeNestedValue(entry);
    }
    return result;
}

export function sanitizeNodeForBlueprint(rawNode) {
    if (!rawNode || typeof rawNode !== 'object') return null;
    const base = projectFileImportForShare(cloneJson(rawNode));
    const type = normalizeImportNodeType(base.type);
    const cleaned = {};

    for (const [key, value] of Object.entries(base)) {
        if (STRIPPED_NODE_KEYS.has(key) || SENSITIVE_KEY_PATTERN.test(key) || key.startsWith('imageTask')) {
            continue;
        }
        if (key === 'data' && value && typeof value === 'object') continue;
        if (key === 'fileImport') continue;
        if (key === 'commerceImageSet' && value && typeof value === 'object') {
            const { results, ...restCommerce } = value;
            cleaned.commerceImageSet = sanitizeNestedValue(restCommerce);
            continue;
        }
        cleaned[key] = sanitizeNestedValue(value);
    }

    cleaned.id = String(base.id || '');
    cleaned.type = type;
    cleaned.x = Number.isFinite(Number(base.x)) ? Math.round(Number(base.x)) : 0;
    cleaned.y = Number.isFinite(Number(base.y)) ? Math.round(Number(base.y)) : 0;
    if (Number.isFinite(Number(base.width)) && Number(base.width) > 0) cleaned.width = Math.round(Number(base.width));
    if (Number.isFinite(Number(base.height)) && Number(base.height) > 0) cleaned.height = Math.round(Number(base.height));

    const nextMode = getExecutionModeForCopy(base);
    applyNodeExecutionModeToObject(cleaned, nextMode);
    if (type === 'TextChat') cleaned.fixed = false;

    if (isOriginalFileImport(base)) {
        const fileImport = normalizeFileImport(base.fileImport ?? base.data?.fileImport);
        if (fileImport) {
            delete fileImport.id;
            cleaned.importMode = 'original';
            cleaned.fileImport = fileImport;
        }
    } else if (type === 'ImageImport') {
        cleaned.importMode = 'upload';
    }

    return cleaned;
}

export function createBlueprintId() {
    return `bp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function extractSubflowBlueprintGraph({
    nodes = [],
    connections = [],
    groups = [],
    notes = [],
    sourceKind = 'selection',
    selectedNodeIds = [],
    selectedNoteIds = [],
    sourceGroupId = null
} = {}) {
    const nodeList = Array.isArray(nodes) ? nodes : [];
    const connList = Array.isArray(connections) ? connections : [];
    const groupList = Array.isArray(groups) ? groups : [];
    const noteList = Array.isArray(notes) ? notes : [];

    const nodesById = new Map(nodeList.map(node => [node.id, node]));
    const notesById = new Map(noteList.map(note => [note.id, note]));

    let targetNodeIds = [];
    let targetNoteIds = [];
    let preservedGroup = null;

    if (sourceKind === 'group' || sourceGroupId) {
        const group = groupList.find(item => item?.id === sourceGroupId);
        if (!group) throw new Error('找不到要保存为片段的节点分组。');
        preservedGroup = serializeGroupRecord(group);
        targetNodeIds = (preservedGroup.nodeIds || []).filter(id => nodesById.has(id));
        targetNoteIds = (preservedGroup.noteIds || []).filter(id => notesById.has(id));
    } else {
        targetNodeIds = [...new Set((selectedNodeIds || []).filter(id => nodesById.has(id)))];
        const explicitNotes = new Set((selectedNoteIds || []).filter(id => notesById.has(id)));
        // Include standalone notes whose center falls inside the selected nodes' bounding box
        if (targetNodeIds.length > 0 && noteList.length > 0) {
            const groupedNoteIds = new Set(groupList.flatMap(g => Array.isArray(g?.noteIds) ? g.noteIds : []));
            let sMinX = Infinity, sMinY = Infinity, sMaxX = -Infinity, sMaxY = -Infinity;
            for (const nid of targetNodeIds) {
                const n = nodesById.get(nid);
                const nx = Number(n?.x) || 0;
                const ny = Number(n?.y) || 0;
                const nw = Number(n?.width) || 260;
                const nh = Number(n?.height) || 160;
                sMinX = Math.min(sMinX, nx);
                sMinY = Math.min(sMinY, ny);
                sMaxX = Math.max(sMaxX, nx + nw);
                sMaxY = Math.max(sMaxY, ny + nh);
            }
            const pad = 24;
            for (const note of noteList) {
                if (!note?.id || groupedNoteIds.has(note.id) || explicitNotes.has(note.id)) continue;
                const cx = (Number(note.x) || 0) + (Number(note.width) || 240) / 2;
                const cy = (Number(note.y) || 0) + (Number(note.height) || 160) / 2;
                if (cx >= sMinX - pad && cx <= sMaxX + pad && cy >= sMinY - pad && cy <= sMaxY + pad) {
                    explicitNotes.add(note.id);
                }
            }
        }
        targetNoteIds = [...explicitNotes];
    }

    if (!targetNodeIds.length) {
        throw new Error('请至少选择一个节点以保存为工作流片段。');
    }

    const includedNodeSet = new Set(targetNodeIds);
    const extractedNodes = targetNodeIds.map(id => sanitizeNodeForBlueprint(nodesById.get(id))).filter(Boolean);
    const extractedNotes = targetNoteIds.map(id => serializeNoteRecord(notesById.get(id))).filter(Boolean);

    // Compute origin (minX, minY) across all extracted entities for clean relative layout
    const allRects = [
        ...extractedNodes,
        ...extractedNotes,
        ...(preservedGroup ? [preservedGroup] : [])
    ];
    let minX = Infinity;
    let minY = Infinity;
    for (const item of allRects) {
        if (Number.isFinite(item.x)) minX = Math.min(minX, item.x);
        if (Number.isFinite(item.y)) minY = Math.min(minY, item.y);
    }
    if (!Number.isFinite(minX)) minX = 0;
    if (!Number.isFinite(minY)) minY = 0;

    // Assign clean deterministic template-local IDs
    const nodeIdMap = new Map();
    const normalizedNodes = extractedNodes.map((node, index) => {
        const tplId = `n${index + 1}`;
        nodeIdMap.set(node.id, tplId);
        return {
            ...node,
            id: tplId,
            x: Math.round(node.x - minX),
            y: Math.round(node.y - minY)
        };
    });

    const noteIdMap = new Map();
    const normalizedNotes = extractedNotes.map((note, index) => {
        const tplId = `nt${index + 1}`;
        noteIdMap.set(note.id, tplId);
        return {
            ...note,
            id: tplId,
            x: Math.round(note.x - minX),
            y: Math.round(note.y - minY)
        };
    });

    // Only keep internal connections between extracted nodes
    const normalizedConnections = connList
        .filter(edge => includedNodeSet.has(edge?.from?.nodeId) && includedNodeSet.has(edge?.to?.nodeId))
        .map((edge, index) => ({
            id: `c${index + 1}`,
            from: { nodeId: nodeIdMap.get(edge.from.nodeId), port: edge.from.port },
            to: { nodeId: nodeIdMap.get(edge.to.nodeId), port: edge.to.port },
            ...(edge.type ? { type: edge.type } : {}),
            ...(Number.isInteger(edge.order) ? { order: edge.order } : {})
        }));

    const normalizedGroups = preservedGroup
        ? [{
            ...preservedGroup,
            id: 'g1',
            collapsed: false,
            x: Math.round(preservedGroup.x - minX),
            y: Math.round(preservedGroup.y - minY),
            nodeIds: normalizedNodes.map(n => n.id),
            noteIds: normalizedNotes.map(n => n.id)
        }]
        : [];

    return {
        nodes: normalizedNodes,
        connections: normalizedConnections,
        groups: normalizedGroups,
        notes: normalizedNotes
    };
}

export function computeBlueprintSummary(graph = {}) {
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const connections = Array.isArray(graph?.connections) ? graph.connections : [];
    const groups = Array.isArray(graph?.groups) ? graph.groups : [];
    const notes = Array.isArray(graph?.notes) ? graph.notes : [];

    const nodeTypes = {};
    let hasUnboundFileImports = false;
    for (const node of nodes) {
        const type = normalizeImportNodeType(node?.type || 'Unknown');
        nodeTypes[type] = (nodeTypes[type] || 0) + 1;
        if (isOriginalFileImport(node)) {
            hasUnboundFileImports = true;
        }
    }

    return {
        nodeCount: nodes.length,
        connectionCount: connections.length,
        nodeTypes,
        hasGroup: groups.length > 0,
        hasNotes: notes.length > 0,
        noteCount: notes.length,
        hasUnboundFileImports
    };
}

function findAvailableFallbackModel(taskType, currentModels, currentProviders) {
    const providerMap = new Map((currentProviders || []).map(p => [p?.id, p]));
    const isProviderReady = (provider) => Boolean(provider && String(provider.endpoint || '').trim());
    const candidates = (currentModels || []).filter(model =>
        model && normalizeModelTaskType(model.taskType, model) === taskType
    );
    for (const model of candidates) {
        const providerIds = getModelProviderIds(model);
        const readyProviderId = providerIds.find(pid => isProviderReady(providerMap.get(pid)));
        if (readyProviderId) {
            return { model, providerId: readyProviderId };
        }
    }
    return null;
}

function computeNonOverlappingAnchor(anchor, graph, existingNodes = [], exactAnchor = false) {
    const base = {
        x: Number.isFinite(Number(anchor?.x)) ? Math.round(Number(anchor.x)) : 120,
        y: Number.isFinite(Number(anchor?.y)) ? Math.round(Number(anchor.y)) : 120
    };
    if (exactAnchor || !Array.isArray(existingNodes) || !existingNodes.length) return base;

    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    let maxRight = -Infinity;
    let minExistingY = Infinity;
    for (const node of existingNodes) {
        if (!node || !Number.isFinite(Number(node.x))) continue;
        const w = Number(node.width) || 260;
        maxRight = Math.max(maxRight, Number(node.x) + w);
        if (Number.isFinite(Number(node.y))) minExistingY = Math.min(minExistingY, Number(node.y));
    }

    // Check if base anchor directly collides with any existing node center
    const collides = nodes.some(tplNode => {
        const nx = base.x + (Number(tplNode.x) || 0);
        const ny = base.y + (Number(tplNode.y) || 0);
        return existingNodes.some(existing =>
            Math.abs((Number(existing.x) || 0) - nx) < 60 && Math.abs((Number(existing.y) || 0) - ny) < 60
        );
    });
    if (!collides || !Number.isFinite(maxRight)) return base;
    return {
        x: Math.round(maxRight + 100),
        y: Number.isFinite(minExistingY) ? Math.round(minExistingY) : base.y
    };
}

export function expandSubflowBlueprintGraph({
    graph,
    anchor = { x: 120, y: 120 },
    exactAnchor = false,
    existingNodes = [],
    models = [],
    providers = [],
    createNodeId = () => `node_${Math.random().toString(36).slice(2, 10)}`,
    createConnectionId = () => `conn_${Math.random().toString(36).slice(2, 10)}`,
    createGroupId = defaultCreateGroupId,
    createNoteId = defaultCreateNoteId
} = {}) {
    if (!graph || !Array.isArray(graph.nodes) || !graph.nodes.length) {
        throw new Error('工作流片段为空或结构无效。');
    }

    const origin = computeNonOverlappingAnchor(anchor, graph, existingNodes, exactAnchor);
    const nodeIdMap = new Map();
    const noteIdMap = new Map();

    // 1. Clone and remap nodes with fresh IDs and offset positions
    const rawExpandedNodes = graph.nodes.map(tplNode => {
        const cleaned = sanitizeNodeForBlueprint(tplNode);
        const newId = createNodeId();
        nodeIdMap.set(tplNode.id, newId);
        return {
            ...cleaned,
            id: newId,
            x: Math.round(origin.x + (Number(cleaned.x) || 0)),
            y: Math.round(origin.y + (Number(cleaned.y) || 0))
        };
    });

    // 2. Resolve model/provider references via shared workflow model resolver + non-blocking fallback
    const resolved = resolveWorkflowModelReferences(
        { nodes: rawExpandedNodes },
        { models, providers }
    );
    const missingModelIds = new Set(resolved.missingModels.map(item => item.id));
    const missingProviderModelIds = new Set(resolved.missingProviders.map(item => item.modelId));
    const providerMap = new Map((providers || []).map(p => [p?.id, p]));
    const modelMap = new Map((models || []).map(m => [m?.id, m]));
    const isProviderReady = (provider) => Boolean(provider && String(provider.endpoint || '').trim());
    const degradedNodes = [];
    const unboundFileNodeIds = [];

    const nodes = resolved.nodes.map(node => {
        const next = { ...node };
        const taskType = MODEL_NODE_TASK_TYPES[next.type];
        const originalModelId = String(next.apiConfigId || '').trim();
        const needsModelFallback = Boolean(taskType && originalModelId && missingModelIds.has(originalModelId));
        let needsProviderFallback = false;
        if (taskType && originalModelId && !needsModelFallback) {
            const currentModel = modelMap.get(originalModelId);
            const allowedProviders = currentModel ? getModelProviderIds(currentModel) : [];
            const activeProvider = providerMap.get(next.providerId);
            const currentProviderValid = Boolean(next.providerId && allowedProviders.includes(next.providerId) && isProviderReady(activeProvider));
            if (!currentProviderValid) {
                const readyBoundId = allowedProviders.find(pid => isProviderReady(providerMap.get(pid)));
                if (readyBoundId) {
                    next.providerId = readyBoundId;
                } else {
                    needsProviderFallback = true;
                }
            } else if (missingProviderModelIds.has(originalModelId)) {
                needsProviderFallback = true;
            }
        }

        if (needsModelFallback || needsProviderFallback) {
            const fallback = findAvailableFallbackModel(taskType, models, providers);
            if (fallback) {
                next.apiConfigId = fallback.model.id;
                next.providerId = fallback.providerId;
                const fallbackName = fallback.model.name || fallback.model.modelId || fallback.model.id;
                const warning = needsModelFallback
                    ? `原模型 (${originalModelId}) 不可用，已自动降级为「${fallbackName}」`
                    : `原供应商不可用，已自动切换为「${fallbackName}」`;
                next.blueprintModelWarning = warning;
                degradedNodes.push({
                    nodeId: next.id,
                    title: next.customTitle || next.type,
                    type: next.type,
                    originalModelId,
                    fallbackModelId: fallback.model.id,
                    fallbackModelName: fallbackName,
                    reason: needsModelFallback ? 'missing-model-fallback' : 'missing-provider-fallback'
                });
            } else {
                next.apiConfigId = '';
                next.providerId = '';
                const warning = `原模型 (${originalModelId}) 在当前环境不可用且无同能力默认模型，请手动选择`;
                next.blueprintModelWarning = warning;
                degradedNodes.push({
                    nodeId: next.id,
                    title: next.customTitle || next.type,
                    type: next.type,
                    originalModelId,
                    fallbackModelId: '',
                    fallbackModelName: '',
                    reason: 'missing-model-cleared'
                });
            }
        }

        if (isOriginalFileImport(next) && !next.fileImport?.id) {
            next.fileImportStatus = 'unbound';
            unboundFileNodeIds.push(next.id);
        }
        return next;
    });

    // 3. Remap internal connections
    const connections = (Array.isArray(graph.connections) ? graph.connections : [])
        .filter(edge => nodeIdMap.has(edge?.from?.nodeId) && nodeIdMap.has(edge?.to?.nodeId))
        .map(edge => ({
            id: createConnectionId(),
            from: { nodeId: nodeIdMap.get(edge.from.nodeId), port: edge.from.port },
            to: { nodeId: nodeIdMap.get(edge.to.nodeId), port: edge.to.port },
            ...(edge.type ? { type: edge.type } : {}),
            ...(Number.isInteger(edge.order) ? { order: edge.order } : {})
        }));

    // 4. Remap notes and groups
    const expandedNotes = (Array.isArray(graph.notes) ? graph.notes : []).map(tplNote => {
        const serialized = serializeNoteRecord(tplNote);
        const newId = createNoteId();
        noteIdMap.set(tplNote.id, newId);
        return {
            ...serialized,
            id: newId,
            x: Math.round(origin.x + (Number(serialized.x) || 0)),
            y: Math.round(origin.y + (Number(serialized.y) || 0))
        };
    });

    const expandedGroups = (Array.isArray(graph.groups) ? graph.groups : []).map(tplGroup => {
        const serialized = serializeGroupRecord(tplGroup);
        return {
            ...serialized,
            id: createGroupId(),
            collapsed: false,
            x: Math.round(origin.x + (Number(serialized.x) || 0)),
            y: Math.round(origin.y + (Number(serialized.y) || 0)),
            nodeIds: (serialized.nodeIds || []).map(id => nodeIdMap.get(id)).filter(Boolean),
            noteIds: (serialized.noteIds || []).map(id => noteIdMap.get(id)).filter(Boolean)
        };
    });

    const normalizedOrg = normalizeGroupsAndNotes(expandedGroups, expandedNotes, {
        validNodeIds: new Set(nodes.map(n => n.id))
    });

    return {
        nodes,
        connections,
        groups: normalizedOrg.groups,
        notes: normalizedOrg.notes,
        degradedNodes,
        unboundFileNodeIds,
        summary: computeBlueprintSummary({
            nodes,
            connections,
            groups: normalizedOrg.groups,
            notes: normalizedOrg.notes
        })
    };
}

export function normalizeBlueprintRecord(raw, { nowIso = new Date().toISOString() } = {}) {
    if (!raw || typeof raw !== 'object') return null;
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 80) : '';
    const graph = raw.graph && typeof raw.graph === 'object' ? raw.graph : null;
    if (!name || !graph || !Array.isArray(graph.nodes) || !graph.nodes.length) return null;

    const sanitizedNodes = graph.nodes.map(sanitizeNodeForBlueprint).filter(Boolean);
    if (!sanitizedNodes.length) return null;
    const validNodeIds = new Set(sanitizedNodes.map(n => n.id));
    const sanitizedConnections = (Array.isArray(graph.connections) ? graph.connections : [])
        .filter(edge => validNodeIds.has(edge?.from?.nodeId) && validNodeIds.has(edge?.to?.nodeId))
        .map((edge, idx) => ({
            id: typeof edge.id === 'string' && edge.id.trim() ? edge.id.trim() : `c${idx + 1}`,
            from: { nodeId: edge.from.nodeId, port: String(edge.from.port || '') },
            to: { nodeId: edge.to.nodeId, port: String(edge.to.port || '') },
            ...(edge.type ? { type: String(edge.type) } : {}),
            ...(Number.isInteger(edge.order) ? { order: edge.order } : {})
        }));
    const org = normalizeGroupsAndNotes(graph.groups || [], graph.notes || [], { validNodeIds });
    const cleanGraph = {
        nodes: sanitizedNodes,
        connections: sanitizedConnections,
        groups: org.groups,
        notes: org.notes
    };

    const tags = [...new Set((Array.isArray(raw.tags) ? raw.tags : [])
        .map(tag => (typeof tag === 'string' ? tag.trim().slice(0, 32) : ''))
        .filter(Boolean))].slice(0, 12);

    return {
        id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 120) : createBlueprintId(),
        name,
        description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 500) : '',
        tags,
        createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso,
        updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso,
        graph: cleanGraph,
        summary: computeBlueprintSummary(cleanGraph)
    };
}

export function serializeBlueprintExportBundle(blueprints = [], { exportedAt = new Date().toISOString() } = {}) {
    const cleanList = (Array.isArray(blueprints) ? blueprints : [])
        .map(item => normalizeBlueprintRecord(item, { nowIso: exportedAt }))
        .filter(Boolean);
    return {
        format: BLUEPRINT_EXPORT_FORMAT,
        version: BLUEPRINT_EXPORT_VERSION,
        exportedAt,
        blueprints: cleanList
    };
}

export function parseBlueprintImportBundle(rawInput) {
    let payload = rawInput;
    if (typeof rawInput === 'string') {
        try {
            payload = JSON.parse(rawInput);
        } catch {
            throw new Error('导入文件不是有效的 JSON 格式。');
        }
    }
    if (!payload || typeof payload !== 'object') {
        throw new Error('工作流片段导入文件格式无效。');
    }
    if (payload.format !== BLUEPRINT_EXPORT_FORMAT) {
        throw new Error('不是有效的 CainFlow 工作流片段导出文件。');
    }
    if (!Number.isInteger(payload.version) || payload.version < 1 || payload.version > BLUEPRINT_EXPORT_VERSION) {
        throw new Error(`不支持的工作流片段文件版本：${payload.version}`);
    }
    if (!Array.isArray(payload.blueprints) || !payload.blueprints.length) {
        throw new Error('导入文件中不包含任何有效的工作流片段。');
    }
    const parsed = payload.blueprints.map(item => normalizeBlueprintRecord(item)).filter(Boolean);
    if (!parsed.length) {
        throw new Error('导入文件中没有通过结构校验的工作流片段。');
    }
    return parsed;
}

export function mergeImportedBlueprints(existingBlueprints = [], incomingBlueprints = [], { nowIso = new Date().toISOString() } = {}) {
    const existing = (Array.isArray(existingBlueprints) ? existingBlueprints : []).map(item => cloneJson(item));
    const usedIds = new Set(existing.map(item => item.id));
    const usedNames = new Set(existing.map(item => String(item.name || '').trim().toLowerCase()));
    const added = [];
    let renamedCount = 0;
    let idRemappedCount = 0;

    for (const raw of Array.isArray(incomingBlueprints) ? incomingBlueprints : []) {
        const normalized = normalizeBlueprintRecord(raw, { nowIso });
        if (!normalized) continue;

        let id = normalized.id;
        if (usedIds.has(id)) {
            do { id = createBlueprintId(); } while (usedIds.has(id));
            idRemappedCount += 1;
        }
        usedIds.add(id);

        let name = normalized.name;
        if (usedNames.has(name.toLowerCase())) {
            const base = name.slice(0, 70);
            let candidate = `${base} (导入)`;
            let counter = 2;
            while (usedNames.has(candidate.toLowerCase())) {
                candidate = `${base} (导入 ${counter++})`;
            }
            name = candidate;
            renamedCount += 1;
        }
        usedNames.add(name.toLowerCase());

        const record = {
            ...normalized,
            id,
            name,
            updatedAt: nowIso
        };
        added.push(record);
        existing.push(record);
    }

    return { merged: existing, added, renamedCount, idRemappedCount };
}
