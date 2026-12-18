import {
    CANVAS_ORG_COLORS,
    CANVAS_ORG_COLOR_LABELS,
    CANVAS_ORG_COLOR_SET,
    DEFAULT_GROUP_COLOR,
    DEFAULT_GROUP_HEIGHT,
    DEFAULT_GROUP_WIDTH,
    DEFAULT_NOTE_COLOR,
    DEFAULT_NOTE_HEIGHT,
    DEFAULT_NOTE_WIDTH,
    MIN_GROUP_HEIGHT,
    MIN_GROUP_WIDTH,
    MIN_NOTE_HEIGHT,
    MIN_NOTE_WIDTH,
    assignNodesToGroup,
    assignNotesToGroup,
    computeGroupBoundsFromRects,
    createGroupId,
    createNoteId,
    findGroupIdForNote,
    normalizeGroupsAndNotes,
    removeNodeFromAllGroups,
    removeNoteFromAllGroups
} from '../canvas-organization/group-note-model.js';

const fail = message => { throw new Error(message); };
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validPlanRef = value => typeof value === 'string' && /^[a-zA-Z][\w-]{0,63}$/.test(value)
    && !['__proto__', 'constructor', 'prototype'].includes(value);

const GROUP_ACTIONS = new Set(['create', 'update', 'ungroup', 'delete']);
const NOTE_ACTIONS = new Set(['create', 'update', 'delete']);

const GROUP_CREATE_FIELDS = new Set(['id', 'action', 'title', 'color', 'x', 'y', 'width', 'height', 'collapsed', 'nodeIds', 'noteIds']);
const GROUP_UPDATE_FIELDS = new Set([
    'action', 'groupId', 'title', 'color', 'x', 'y', 'width', 'height', 'collapsed',
    'nodeIds', 'addNodeIds', 'removeNodeIds', 'noteIds', 'addNoteIds', 'removeNoteIds', 'evidence'
]);
const GROUP_REMOVE_FIELDS = new Set(['action', 'groupId', 'evidence']);

const NOTE_CREATE_FIELDS = new Set(['id', 'action', 'title', 'content', 'color', 'x', 'y', 'width', 'height', 'groupId', 'shareWithAgent']);
const NOTE_UPDATE_FIELDS = new Set(['action', 'noteId', 'title', 'content', 'color', 'x', 'y', 'width', 'height', 'groupId', 'shareWithAgent', 'evidence']);
const NOTE_DELETE_FIELDS = new Set(['action', 'noteId', 'evidence']);

function validateKeys(raw, allowed, label) {
    if (Object.keys(raw).some(key => !allowed.has(key))) {
        fail(`${label}包含不支持的字段`);
    }
}

function validateColor(color, label) {
    if (color === undefined) return undefined;
    if (typeof color !== 'string' || !CANVAS_ORG_COLOR_SET.has(color)) {
        fail(`${label}颜色无效，仅支持：${CANVAS_ORG_COLORS.join('、')}`);
    }
    return color;
}

function validateTitle(title, label, { allowEmpty = true } = {}) {
    if (title === undefined) return undefined;
    if (typeof title !== 'string' || title.length > 120 || /[\x00-\x1F\x7F]/.test(title)) {
        fail(`${label}标题无效`);
    }
    const trimmed = title.trim();
    if (!allowEmpty && !trimmed) fail(`${label}标题不能为空`);
    return trimmed;
}

function validateGeometry(raw, { minWidth, minHeight, label }) {
    const out = {};
    for (const key of ['x', 'y']) {
        if (Object.hasOwn(raw, key)) {
            if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])) fail(`${label}坐标无效`);
            out[key] = raw[key];
        }
    }
    if (Object.hasOwn(raw, 'width')) {
        if (typeof raw.width !== 'number' || !Number.isFinite(raw.width) || raw.width < minWidth) {
            fail(`${label}宽度无效（最小 ${minWidth}）`);
        }
        out.width = raw.width;
    }
    if (Object.hasOwn(raw, 'height')) {
        if (typeof raw.height !== 'number' || !Number.isFinite(raw.height) || raw.height < minHeight) {
            fail(`${label}高度无效（最小 ${minHeight}）`);
        }
        out.height = raw.height;
    }
    return out;
}

function validateIdList(value, label) {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 100 || value.some(item => typeof item !== 'string' || !item.trim())) {
        fail(`${label}必须是有效的 ID 数组`);
    }
    return [...new Set(value.map(item => item.trim()))];
}

export function normalizeOrgPlanOperations(raw, context, { steps = [], deletedIds = new Set() } = {}) {
    if (raw.groupOperations !== undefined && !Array.isArray(raw.groupOperations)) {
        fail('groupOperations 必须是数组');
    }
    if (raw.noteOperations !== undefined && !Array.isArray(raw.noteOperations)) {
        fail('noteOperations 必须是数组');
    }
    const rawGroupOps = raw.groupOperations || [];
    const rawNoteOps = raw.noteOperations || [];

    const existingNodes = new Map((context.nodes || []).map(node => [node.id, node]));
    const existingGroups = new Map((context.groups || []).map(group => [group.id, group]));
    const existingNotes = new Map((context.notes || []).map(note => [note.id, note]));
    const stepIds = new Set(steps.map(step => step.id));

    const usedPlanRefs = new Set([...stepIds, ...existingNodes.keys(), ...existingGroups.keys(), ...existingNotes.keys()]);
    const createdGroupRefs = new Set();
    const createdNoteRefs = new Set();
    const removedGroupIds = new Set();
    const deletedNoteIds = new Set();
    const touchedGroupIds = new Set();
    const touchedNoteIds = new Set();

    // First pass: register plan-local create IDs and removed/deleted targets
    for (const op of rawGroupOps) {
        if (!isPlainObject(op) || !GROUP_ACTIONS.has(op.action)) fail('分组操作格式或 action 无效');
        if (op.action === 'create') {
            if (op.id !== undefined) {
                if (!validPlanRef(op.id) || usedPlanRefs.has(op.id)) fail('新建分组的方案引用 id 无效或重复');
                usedPlanRefs.add(op.id);
                createdGroupRefs.add(op.id);
            }
        } else {
            if (typeof op.groupId !== 'string' || !existingGroups.has(op.groupId)) fail('目标节点分组不存在');
            if (touchedGroupIds.has(op.groupId)) fail('同一节点分组不能在方案中重复操作');
            touchedGroupIds.add(op.groupId);
            if (op.action === 'ungroup' || op.action === 'delete') removedGroupIds.add(op.groupId);
        }
    }

    for (const op of rawNoteOps) {
        if (!isPlainObject(op) || !NOTE_ACTIONS.has(op.action)) fail('便签操作格式或 action 无效');
        if (op.action === 'create') {
            if (op.id !== undefined) {
                if (!validPlanRef(op.id) || usedPlanRefs.has(op.id)) fail('新建便签的方案引用 id 无效或重复');
                usedPlanRefs.add(op.id);
                createdNoteRefs.add(op.id);
            }
        } else {
            if (typeof op.noteId !== 'string' || !existingNotes.has(op.noteId)) fail('目标注释便签不存在');
            if (touchedNoteIds.has(op.noteId)) fail('同一注释便签不能在方案中重复操作');
            touchedNoteIds.add(op.noteId);
            if (op.action === 'delete') deletedNoteIds.add(op.noteId);
        }
    }

    // Also mark member nodes/notes of group delete operations
    const groupDeletedNodeIds = new Set();
    const groupDeletedNoteIds = new Set();
    for (const op of rawGroupOps) {
        if (op.action !== 'delete') continue;
        const group = existingGroups.get(op.groupId);
        for (const nodeId of group.nodeIds || []) {
            const affected = new Set([nodeId, ...(context.connections || [])
                .filter(link => link.from.nodeId === nodeId || link.to.nodeId === nodeId)
                .flatMap(link => [link.from.nodeId, link.to.nodeId])]);
            if ((context.nodes || []).some(node => affected.has(node.id) && node.running)) {
                fail('分组内节点或相连节点正在运行，不能删除分组及内部节点');
            }
            groupDeletedNodeIds.add(nodeId);
        }
        for (const noteId of group.noteIds || []) {
            groupDeletedNoteIds.add(noteId);
        }
    }

    const allDeletedNodeIds = new Set([...deletedIds, ...groupDeletedNodeIds]);
    const allDeletedNoteIds = new Set([...deletedNoteIds, ...groupDeletedNoteIds]);

    const validateNodeRef = ref => {
        if (allDeletedNodeIds.has(ref)) fail('不能将即将删除的节点加入分组');
        if (!stepIds.has(ref) && !existingNodes.has(ref)) fail(`分组引用的节点不存在：${ref}`);
    };
    const validateNoteRef = ref => {
        if (allDeletedNoteIds.has(ref)) fail('不能将即将删除的便签加入分组');
        if (!createdNoteRefs.has(ref) && !existingNotes.has(ref)) fail(`分组引用的便签不存在：${ref}`);
    };
    const validateGroupRef = ref => {
        if (ref === null || ref === '') return null;
        if (typeof ref !== 'string') fail('便签所属分组 ID 无效');
        if (removedGroupIds.has(ref)) fail('不能将便签放入即将解散或删除的分组');
        if (!createdGroupRefs.has(ref) && !existingGroups.has(ref)) fail(`便签引用的节点分组不存在：${ref}`);
        return ref;
    };

    const groupOperations = rawGroupOps.map(op => {
        if (op.action === 'create') {
            validateKeys(op, GROUP_CREATE_FIELDS, '新建分组');
            const title = validateTitle(op.title, '分组', { allowEmpty: false }) ?? undefined;
            const color = validateColor(op.color, '分组');
            const geometry = validateGeometry(op, { minWidth: MIN_GROUP_WIDTH, minHeight: MIN_GROUP_HEIGHT, label: '分组' });
            if (Object.hasOwn(op, 'collapsed') && typeof op.collapsed !== 'boolean') fail('分组折叠状态必须是布尔值');
            const nodeIds = validateIdList(op.nodeIds, '分组节点列表') || [];
            const noteIds = validateIdList(op.noteIds, '分组便签列表') || [];
            nodeIds.forEach(validateNodeRef);
            noteIds.forEach(validateNoteRef);
            return {
                action: 'create',
                ...(op.id ? { id: op.id } : {}),
                ...(title !== undefined ? { title } : {}),
                ...(color !== undefined ? { color } : {}),
                ...geometry,
                ...(op.collapsed !== undefined ? { collapsed: op.collapsed } : {}),
                nodeIds,
                noteIds
            };
        }
        if (op.action === 'update') {
            validateKeys(op, GROUP_UPDATE_FIELDS, '更新分组');
            const title = validateTitle(op.title, '分组', { allowEmpty: false });
            const color = validateColor(op.color, '分组');
            const geometry = validateGeometry(op, { minWidth: MIN_GROUP_WIDTH, minHeight: MIN_GROUP_HEIGHT, label: '分组' });
            if (Object.hasOwn(op, 'collapsed') && typeof op.collapsed !== 'boolean') fail('分组折叠状态必须是布尔值');
            const nodeIds = validateIdList(op.nodeIds, '分组节点列表');
            const addNodeIds = validateIdList(op.addNodeIds, '新增分组节点列表');
            const removeNodeIds = validateIdList(op.removeNodeIds, '移出分组节点列表');
            const noteIds = validateIdList(op.noteIds, '分组便签列表');
            const addNoteIds = validateIdList(op.addNoteIds, '新增分组便签列表');
            const removeNoteIds = validateIdList(op.removeNoteIds, '移出分组便签列表');
            if (nodeIds !== undefined && (addNodeIds !== undefined || removeNodeIds !== undefined)) {
                fail('不能同时使用 nodeIds 与 addNodeIds/removeNodeIds');
            }
            if (noteIds !== undefined && (addNoteIds !== undefined || removeNoteIds !== undefined)) {
                fail('不能同时使用 noteIds 与 addNoteIds/removeNoteIds');
            }
            (nodeIds || []).forEach(validateNodeRef);
            (addNodeIds || []).forEach(validateNodeRef);
            (noteIds || []).forEach(validateNoteRef);
            (addNoteIds || []).forEach(validateNoteRef);
            const normalized = {
                action: 'update',
                groupId: op.groupId,
                ...(title !== undefined ? { title } : {}),
                ...(color !== undefined ? { color } : {}),
                ...geometry,
                ...(op.collapsed !== undefined ? { collapsed: op.collapsed } : {}),
                ...(nodeIds !== undefined ? { nodeIds } : {}),
                ...(addNodeIds !== undefined ? { addNodeIds } : {}),
                ...(removeNodeIds !== undefined ? { removeNodeIds } : {}),
                ...(noteIds !== undefined ? { noteIds } : {}),
                ...(addNoteIds !== undefined ? { addNoteIds } : {}),
                ...(removeNoteIds !== undefined ? { removeNoteIds } : {})
            };
            if (Object.keys(normalized).length <= 2) fail('更新分组至少需要提供一个修改字段');
            return normalized;
        }
        validateKeys(op, GROUP_REMOVE_FIELDS, op.action === 'ungroup' ? '解散分组' : '删除分组');
        return { action: op.action, groupId: op.groupId };
    });

    const noteOperations = rawNoteOps.map(op => {
        if (op.action === 'create') {
            validateKeys(op, NOTE_CREATE_FIELDS, '新建便签');
            const title = validateTitle(op.title, '便签', { allowEmpty: true });
            if (Object.hasOwn(op, 'content') && (typeof op.content !== 'string' || op.content.length > 20000)) {
                fail('便签正文无效或超过 20000 字符');
            }
            const color = validateColor(op.color, '便签');
            const geometry = validateGeometry(op, { minWidth: MIN_NOTE_WIDTH, minHeight: MIN_NOTE_HEIGHT, label: '便签' });
            if (Object.hasOwn(op, 'shareWithAgent') && typeof op.shareWithAgent !== 'boolean') {
                fail('shareWithAgent 必须是布尔值');
            }
            const groupId = Object.hasOwn(op, 'groupId') ? validateGroupRef(op.groupId) : undefined;
            return {
                action: 'create',
                ...(op.id ? { id: op.id } : {}),
                ...(title !== undefined ? { title } : {}),
                ...(op.content !== undefined ? { content: op.content } : {}),
                ...(color !== undefined ? { color } : {}),
                ...geometry,
                ...(groupId !== undefined ? { groupId } : {}),
                ...(op.shareWithAgent !== undefined ? { shareWithAgent: op.shareWithAgent } : {})
            };
        }
        if (op.action === 'update') {
            validateKeys(op, NOTE_UPDATE_FIELDS, '更新便签');
            const title = validateTitle(op.title, '便签', { allowEmpty: true });
            if (Object.hasOwn(op, 'content') && (typeof op.content !== 'string' || op.content.length > 20000)) {
                fail('便签正文无效或超过 20000 字符');
            }
            const color = validateColor(op.color, '便签');
            const geometry = validateGeometry(op, { minWidth: MIN_NOTE_WIDTH, minHeight: MIN_NOTE_HEIGHT, label: '便签' });
            if (Object.hasOwn(op, 'shareWithAgent') && typeof op.shareWithAgent !== 'boolean') {
                fail('shareWithAgent 必须是布尔值');
            }
            const groupId = Object.hasOwn(op, 'groupId') ? validateGroupRef(op.groupId) : undefined;
            const normalized = {
                action: 'update',
                noteId: op.noteId,
                ...(title !== undefined ? { title } : {}),
                ...(op.content !== undefined ? { content: op.content } : {}),
                ...(color !== undefined ? { color } : {}),
                ...geometry,
                ...(groupId !== undefined ? { groupId } : {}),
                ...(op.shareWithAgent !== undefined ? { shareWithAgent: op.shareWithAgent } : {})
            };
            if (Object.keys(normalized).length <= 2) fail('更新便签至少需要提供一个修改字段');
            return normalized;
        }
        validateKeys(op, NOTE_DELETE_FIELDS, '删除便签');
        return { action: 'delete', noteId: op.noteId };
    });

    return {
        groupOperations,
        noteOperations,
        groupDeletedNodeIds: [...groupDeletedNodeIds]
    };
}

export function hasMutatingOrgOperations(plan) {
    const groupMut = (plan?.groupOperations || []).some(op => op.action !== 'create');
    const noteMut = (plan?.noteOperations || []).some(op => op.action !== 'create');
    return groupMut || noteMut;
}

export function describeOrgPlanOperations(plan, context) {
    const lines = [];
    const groupsById = new Map((context.groups || []).map(g => [g.id, g]));
    const notesById = new Map((context.notes || []).map(n => [n.id, n]));
    const colorLabel = token => CANVAS_ORG_COLOR_LABELS[token] || token;

    for (const op of plan.groupOperations || []) {
        if (op.action === 'create') {
            const count = (op.nodeIds?.length || 0) + (op.noteIds?.length || 0);
            lines.push(`新建节点分组「${op.title || '新分组'}」${count ? `（含 ${count} 个成员）` : ''}`);
        } else if (op.action === 'update') {
            const group = groupsById.get(op.groupId);
            const name = group?.title || op.groupId;
            const changes = [];
            if (op.title !== undefined && op.title !== group?.title) changes.push(`名称 → ${op.title}`);
            if (op.color !== undefined && op.color !== group?.color) changes.push(`颜色 → ${colorLabel(op.color)}`);
            if (op.collapsed !== undefined && op.collapsed !== group?.collapsed) changes.push(op.collapsed ? '折叠' : '展开');
            if (op.nodeIds !== undefined || op.addNodeIds?.length || op.removeNodeIds?.length
                || op.noteIds !== undefined || op.addNoteIds?.length || op.removeNoteIds?.length) {
                changes.push('调整成员');
            }
            if (op.x !== undefined || op.y !== undefined || op.width !== undefined || op.height !== undefined) {
                changes.push('调整位置/尺寸');
            }
            lines.push(`更新节点分组「${name}」${changes.length ? `：${changes.join('、')}` : ''}`);
        } else if (op.action === 'ungroup') {
            const name = groupsById.get(op.groupId)?.title || op.groupId;
            lines.push(`解散节点分组「${name}」（保留内部节点与便签）`);
        } else if (op.action === 'delete') {
            const group = groupsById.get(op.groupId);
            const name = group?.title || op.groupId;
            lines.push(`删除节点分组「${name}」及内部成员（${group?.nodeIds?.length || 0} 个节点）`);
        }
    }

    for (const op of plan.noteOperations || []) {
        if (op.action === 'create') {
            const label = op.title || '未命名便签';
            lines.push(`新建注释便签「${label}」${op.shareWithAgent ? '（供 Agent 参考）' : ''}`);
        } else if (op.action === 'update') {
            const note = notesById.get(op.noteId);
            const label = note?.title || op.noteId;
            const changes = [];
            if (op.title !== undefined && op.title !== note?.title) changes.push(`标题 → ${op.title || '（空）'}`);
            if (op.content !== undefined) changes.push('更新正文');
            if (op.color !== undefined && op.color !== note?.color) changes.push(`颜色 → ${colorLabel(op.color)}`);
            if (op.shareWithAgent !== undefined && op.shareWithAgent !== note?.shareWithAgent) {
                changes.push(op.shareWithAgent ? '开启供 Agent 参考' : '关闭供 Agent 参考');
            }
            if (Object.hasOwn(op, 'groupId')) {
                changes.push(op.groupId ? '调整所属分组' : '移出分组');
            }
            lines.push(`更新注释便签「${label}」${changes.length ? `：${changes.join('、')}` : ''}`);
        } else if (op.action === 'delete') {
            const note = notesById.get(op.noteId);
            lines.push(`删除注释便签「${note?.title || op.noteId}」`);
        }
    }
    return lines;
}

export function applyOrgOperationsToLists({
    groups = [],
    notes = [],
    nodes = [],
    groupOperations = [],
    noteOperations = [],
    bindings = {},
    deletedNodeIds = []
} = {}) {
    const nextGroups = groups.map(g => ({ ...g, nodeIds: [...(g.nodeIds || [])], noteIds: [...(g.noteIds || [])] }));
    const nextNotes = notes.map(n => ({ ...n }));
    const deletedMemberNodeIds = new Set(deletedNodeIds);
    const createdGroupIds = [];
    const createdNoteIds = [];

    const resolveRef = ref => (Object.hasOwn(bindings, ref) ? bindings[ref] : ref);
    const nodesById = new Map(nodes.map(n => [n.id, n]));

    // Pre-allocate IDs for create ops so cross-references between groupOperations and noteOperations work in any order
    for (const op of groupOperations) {
        if (op.action !== 'create') continue;
        const newId = createGroupId();
        if (op.id) bindings[op.id] = newId;
        createdGroupIds.push({ op, id: newId });
    }
    for (const op of noteOperations) {
        if (op.action !== 'create') continue;
        const newId = createNoteId();
        if (op.id) bindings[op.id] = newId;
        createdNoteIds.push({ op, id: newId });
    }

    // 1. Create notes first (so groups can reference them)
    for (const { op, id } of createdNoteIds) {
        nextNotes.push({
            id,
            title: op.title ?? '',
            content: op.content ?? '',
            color: op.color ?? DEFAULT_NOTE_COLOR,
            x: op.x ?? (140 + nextNotes.length * 24),
            y: op.y ?? (140 + nextNotes.length * 24),
            width: op.width ?? DEFAULT_NOTE_WIDTH,
            height: op.height ?? DEFAULT_NOTE_HEIGHT,
            shareWithAgent: op.shareWithAgent === true
        });
    }

    // 2. Create groups
    for (const { op, id } of createdGroupIds) {
        const resolvedNodeIds = (op.nodeIds || []).map(resolveRef);
        const resolvedNoteIds = (op.noteIds || []).map(resolveRef);
        const memberRects = [
            ...resolvedNodeIds.map(nid => nodesById.get(nid)).filter(Boolean),
            ...resolvedNoteIds.map(nid => nextNotes.find(n => n.id === nid)).filter(Boolean)
        ];
        const autoBounds = memberRects.length
            ? computeGroupBoundsFromRects(memberRects)
            : { x: 80 + nextGroups.length * 32, y: 80 + nextGroups.length * 32, width: DEFAULT_GROUP_WIDTH, height: DEFAULT_GROUP_HEIGHT };

        const record = {
            id,
            title: op.title || `分组 ${nextGroups.length + 1}`,
            color: op.color ?? DEFAULT_GROUP_COLOR,
            x: op.x ?? autoBounds.x,
            y: op.y ?? autoBounds.y,
            width: op.width ?? autoBounds.width,
            height: op.height ?? autoBounds.height,
            collapsed: op.collapsed === true,
            nodeIds: [],
            noteIds: []
        };
        nextGroups.push(record);
        if (resolvedNodeIds.length) assignNodesToGroup(nextGroups, id, resolvedNodeIds);
        if (resolvedNoteIds.length) assignNotesToGroup(nextGroups, id, resolvedNoteIds);
    }

    // 3. Apply note groupId assignments for newly created notes
    for (const { op, id } of createdNoteIds) {
        if (op.groupId) {
            assignNotesToGroup(nextGroups, resolveRef(op.groupId), [id]);
        }
    }

    // 4. Update & delete groups
    for (const op of groupOperations) {
        if (op.action === 'update') {
            const group = nextGroups.find(g => g.id === op.groupId);
            if (!group) continue;
            if (op.title !== undefined) group.title = op.title;
            if (op.color !== undefined) group.color = op.color;
            if (op.x !== undefined) group.x = op.x;
            if (op.y !== undefined) group.y = op.y;
            if (op.width !== undefined) group.width = op.width;
            if (op.height !== undefined) group.height = op.height;
            if (op.collapsed !== undefined) group.collapsed = op.collapsed;
            if (op.nodeIds !== undefined) {
                group.nodeIds = [];
                assignNodesToGroup(nextGroups, group.id, op.nodeIds.map(resolveRef));
            } else {
                if (op.removeNodeIds?.length) {
                    const removeSet = new Set(op.removeNodeIds.map(resolveRef));
                    group.nodeIds = group.nodeIds.filter(nid => !removeSet.has(nid));
                }
                if (op.addNodeIds?.length) {
                    assignNodesToGroup(nextGroups, group.id, op.addNodeIds.map(resolveRef));
                }
            }
            if (op.noteIds !== undefined) {
                group.noteIds = [];
                assignNotesToGroup(nextGroups, group.id, op.noteIds.map(resolveRef));
            } else {
                if (op.removeNoteIds?.length) {
                    const removeSet = new Set(op.removeNoteIds.map(resolveRef));
                    group.noteIds = group.noteIds.filter(nid => !removeSet.has(nid));
                }
                if (op.addNoteIds?.length) {
                    assignNotesToGroup(nextGroups, group.id, op.addNoteIds.map(resolveRef));
                }
            }
        } else if (op.action === 'ungroup') {
            const idx = nextGroups.findIndex(g => g.id === op.groupId);
            if (idx !== -1) nextGroups.splice(idx, 1);
        } else if (op.action === 'delete') {
            const idx = nextGroups.findIndex(g => g.id === op.groupId);
            if (idx !== -1) {
                const [removed] = nextGroups.splice(idx, 1);
                for (const nid of removed.nodeIds || []) deletedMemberNodeIds.add(nid);
                const noteRemoveSet = new Set(removed.noteIds || []);
                for (let i = nextNotes.length - 1; i >= 0; i--) {
                    if (noteRemoveSet.has(nextNotes[i].id)) nextNotes.splice(i, 1);
                }
            }
        }
    }

    // 5. Update & delete notes
    for (const op of noteOperations) {
        if (op.action === 'update') {
            const note = nextNotes.find(n => n.id === op.noteId);
            if (!note) continue;
            if (op.title !== undefined) note.title = op.title;
            if (op.content !== undefined) note.content = op.content;
            if (op.color !== undefined) note.color = op.color;
            if (op.x !== undefined) note.x = op.x;
            if (op.y !== undefined) note.y = op.y;
            if (op.width !== undefined) note.width = op.width;
            if (op.height !== undefined) note.height = op.height;
            if (op.shareWithAgent !== undefined) note.shareWithAgent = op.shareWithAgent === true;
            if (Object.hasOwn(op, 'groupId')) {
                if (op.groupId) assignNotesToGroup(nextGroups, resolveRef(op.groupId), [note.id]);
                else removeNoteFromAllGroups(nextGroups, note.id);
            }
        } else if (op.action === 'delete') {
            removeNoteFromAllGroups(nextGroups, op.noteId);
            const idx = nextNotes.findIndex(n => n.id === op.noteId);
            if (idx !== -1) nextNotes.splice(idx, 1);
        }
    }

    // 6. Clean up any deleted node references from remaining groups
    for (const nid of deletedMemberNodeIds) {
        removeNodeFromAllGroups(nextGroups, nid);
    }

    const remainingNodeIds = new Set(nodes.map(n => n.id).filter(id => !deletedMemberNodeIds.has(id)));
    const normalized = normalizeGroupsAndNotes(nextGroups, nextNotes, { validNodeIds: remainingNodeIds });
    return {
        groups: normalized.groups,
        notes: normalized.notes,
        deletedMemberNodeIds: [...deletedMemberNodeIds],
        createdGroupIds: createdGroupIds.map(item => item.id),
        createdNoteIds: createdNoteIds.map(item => item.id)
    };
}
