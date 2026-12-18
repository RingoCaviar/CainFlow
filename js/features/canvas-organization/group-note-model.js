/**
 * 节点分组（Node Group）与注释便签（Sticky Note）纯领域模型与不变量校验（ADR-0029）。
 * 单层扁平显式归属：每个节点和每张便签最多归属一个分组，不支持分组嵌套。
 */

export const CANVAS_ORG_COLORS = Object.freeze(['neutral', 'blue', 'teal', 'amber', 'rose', 'violet']);
export const CANVAS_ORG_COLOR_SET = new Set(CANVAS_ORG_COLORS);
export const CANVAS_ORG_COLOR_LABELS = Object.freeze({
    neutral: '中性',
    blue: '蓝色',
    teal: '青色',
    amber: '琥珀',
    rose: '玫红',
    violet: '紫色'
});

export const DEFAULT_GROUP_COLOR = 'neutral';
export const DEFAULT_NOTE_COLOR = 'amber';
export const DEFAULT_GROUP_WIDTH = 340;
export const DEFAULT_GROUP_HEIGHT = 220;
export const DEFAULT_NOTE_WIDTH = 240;
export const DEFAULT_NOTE_HEIGHT = 160;
export const MIN_GROUP_WIDTH = 220;
export const MIN_GROUP_HEIGHT = 120;
export const MIN_NOTE_WIDTH = 180;
export const MIN_NOTE_HEIGHT = 110;
export const COLLAPSED_GROUP_CARD_WIDTH = 248;
export const COLLAPSED_GROUP_CARD_HEIGHT = 76;

export function createGroupId() {
    return `grp_${Math.random().toString(36).slice(2, 10)}`;
}

export function createNoteId() {
    return `note_${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeOrgColor(color, fallback = DEFAULT_GROUP_COLOR) {
    if (typeof color === 'string') {
        const trimmed = color.trim().toLowerCase();
        if (CANVAS_ORG_COLOR_SET.has(trimmed)) return trimmed;
    }
    return CANVAS_ORG_COLOR_SET.has(fallback) ? fallback : DEFAULT_GROUP_COLOR;
}

function toFiniteNumber(value, fallback) {
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

function toGroupList(groups) {
    if (!groups) return [];
    if (groups instanceof Map) return Array.from(groups.values());
    if (Array.isArray(groups)) return groups;
    return Object.values(groups);
}

export function normalizeNoteRecord(raw, { index = 0 } = {}) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const id = typeof source.id === 'string' && source.id.trim()
        ? source.id.trim()
        : createNoteId();
    const title = typeof source.title === 'string' ? source.title.slice(0, 120) : '';
    const content = typeof source.content === 'string' ? source.content.slice(0, 20000) : '';
    const x = toFiniteNumber(source.x, 120 + index * 24);
    const y = toFiniteNumber(source.y, 120 + index * 24);
    const width = Math.max(MIN_NOTE_WIDTH, toFiniteNumber(source.width, DEFAULT_NOTE_WIDTH));
    const height = Math.max(MIN_NOTE_HEIGHT, toFiniteNumber(source.height, DEFAULT_NOTE_HEIGHT));
    return {
        id,
        title,
        content,
        color: normalizeOrgColor(source.color, DEFAULT_NOTE_COLOR),
        x,
        y,
        width,
        height,
        shareWithAgent: source.shareWithAgent === true
    };
}

export function normalizeGroupRecord(raw, { validNodeIds = null, validNoteIds = null, index = 0 } = {}) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const id = typeof source.id === 'string' && source.id.trim()
        ? source.id.trim()
        : createGroupId();
    const title = typeof source.title === 'string' && source.title.trim()
        ? source.title.trim().slice(0, 120)
        : `分组 ${index + 1}`;
    const x = toFiniteNumber(source.x, 80 + index * 32);
    const y = toFiniteNumber(source.y, 80 + index * 32);
    const width = Math.max(MIN_GROUP_WIDTH, toFiniteNumber(source.width, DEFAULT_GROUP_WIDTH));
    const height = Math.max(MIN_GROUP_HEIGHT, toFiniteNumber(source.height, DEFAULT_GROUP_HEIGHT));

    const dedupeIds = (list, validSet) => {
        const result = [];
        const seen = new Set();
        for (const item of Array.isArray(list) ? list : []) {
            const str = typeof item === 'string' ? item.trim() : '';
            if (!str || seen.has(str)) continue;
            if (validSet && !validSet.has(str)) continue;
            seen.add(str);
            result.push(str);
        }
        return result;
    };

    return {
        id,
        title,
        color: normalizeOrgColor(source.color, DEFAULT_GROUP_COLOR),
        x,
        y,
        width,
        height,
        collapsed: source.collapsed === true,
        nodeIds: dedupeIds(source.nodeIds, validNodeIds),
        noteIds: dedupeIds(source.noteIds, validNoteIds)
    };
}

export function normalizeGroupsAndNotes(rawGroups = [], rawNotes = [], { validNodeIds = null } = {}) {
    const seenNoteIds = new Set();
    const notes = [];
    for (let i = 0; i < (Array.isArray(rawNotes) ? rawNotes.length : 0); i++) {
        const normalized = normalizeNoteRecord(rawNotes[i], { index: i });
        if (seenNoteIds.has(normalized.id)) continue;
        seenNoteIds.add(normalized.id);
        notes.push(normalized);
    }

    const validNoteIdSet = seenNoteIds;
    const seenGroupIds = new Set();
    const claimedNodeIds = new Set();
    const claimedNoteIds = new Set();
    const groups = [];

    for (let i = 0; i < (Array.isArray(rawGroups) ? rawGroups.length : 0); i++) {
        const normalized = normalizeGroupRecord(rawGroups[i], {
            validNodeIds,
            validNoteIds: validNoteIdSet,
            index: i
        });
        if (seenGroupIds.has(normalized.id)) continue;
        seenGroupIds.add(normalized.id);
        normalized.nodeIds = normalized.nodeIds.filter((nodeId) => {
            if (claimedNodeIds.has(nodeId)) return false;
            claimedNodeIds.add(nodeId);
            return true;
        });
        normalized.noteIds = normalized.noteIds.filter((noteId) => {
            if (claimedNoteIds.has(noteId)) return false;
            claimedNoteIds.add(noteId);
            return true;
        });
        groups.push(normalized);
    }

    return { groups, notes };
}

export function findGroupForNode(groups, nodeId) {
    if (!nodeId) return null;
    for (const group of toGroupList(groups)) {
        if (Array.isArray(group?.nodeIds) && group.nodeIds.includes(nodeId)) {
            return group;
        }
    }
    return null;
}

export function findGroupIdForNode(groups, nodeId) {
    return findGroupForNode(groups, nodeId)?.id || null;
}

export function findGroupForNote(groups, noteId) {
    if (!noteId) return null;
    for (const group of toGroupList(groups)) {
        if (Array.isArray(group?.noteIds) && group.noteIds.includes(noteId)) {
            return group;
        }
    }
    return null;
}

export function findGroupIdForNote(groups, noteId) {
    return findGroupForNote(groups, noteId)?.id || null;
}

export function removeNodeFromAllGroups(groups, nodeId) {
    if (!nodeId) return false;
    let changed = false;
    for (const group of toGroupList(groups)) {
        if (!Array.isArray(group?.nodeIds)) continue;
        const idx = group.nodeIds.indexOf(nodeId);
        if (idx !== -1) {
            group.nodeIds.splice(idx, 1);
            changed = true;
        }
    }
    return changed;
}

export function removeNoteFromAllGroups(groups, noteId) {
    if (!noteId) return false;
    let changed = false;
    for (const group of toGroupList(groups)) {
        if (!Array.isArray(group?.noteIds)) continue;
        const idx = group.noteIds.indexOf(noteId);
        if (idx !== -1) {
            group.noteIds.splice(idx, 1);
            changed = true;
        }
    }
    return changed;
}

export function assignNodesToGroup(groups, targetGroupId, nodeIds = []) {
    const list = toGroupList(groups);
    const target = list.find((g) => g?.id === targetGroupId) || null;
    if (!target) return false;
    let changed = false;
    const ids = Array.from(new Set((Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter(Boolean)));
    for (const nodeId of ids) {
        for (const group of list) {
            if (!Array.isArray(group.nodeIds)) group.nodeIds = [];
            if (group.id === targetGroupId) continue;
            const idx = group.nodeIds.indexOf(nodeId);
            if (idx !== -1) {
                group.nodeIds.splice(idx, 1);
                changed = true;
            }
        }
        if (!Array.isArray(target.nodeIds)) target.nodeIds = [];
        if (!target.nodeIds.includes(nodeId)) {
            target.nodeIds.push(nodeId);
            changed = true;
        }
    }
    return changed;
}

export function assignNotesToGroup(groups, targetGroupId, noteIds = []) {
    const list = toGroupList(groups);
    const target = list.find((g) => g?.id === targetGroupId) || null;
    if (!target) return false;
    let changed = false;
    const ids = Array.from(new Set((Array.isArray(noteIds) ? noteIds : [noteIds]).filter(Boolean)));
    for (const noteId of ids) {
        for (const group of list) {
            if (!Array.isArray(group.noteIds)) group.noteIds = [];
            if (group.id === targetGroupId) continue;
            const idx = group.noteIds.indexOf(noteId);
            if (idx !== -1) {
                group.noteIds.splice(idx, 1);
                changed = true;
            }
        }
        if (!Array.isArray(target.noteIds)) target.noteIds = [];
        if (!target.noteIds.includes(noteId)) {
            target.noteIds.push(noteId);
            changed = true;
        }
    }
    return changed;
}

export function computeGroupBoundsFromRects(rects = [], {
    paddingX = 28,
    paddingTop = 52,
    paddingBottom = 28,
    minWidth = DEFAULT_GROUP_WIDTH,
    minHeight = DEFAULT_GROUP_HEIGHT
} = {}) {
    if (!Array.isArray(rects) || rects.length === 0) {
        return { x: 80, y: 80, width: minWidth, height: minHeight };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const rect of rects) {
        if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) continue;
        const w = Math.max(1, Number(rect.width) || 240);
        const h = Math.max(1, Number(rect.height) || 120);
        minX = Math.min(minX, rect.x);
        minY = Math.min(minY, rect.y);
        maxX = Math.max(maxX, rect.x + w);
        maxY = Math.max(maxY, rect.y + h);
    }
    if (!Number.isFinite(minX)) {
        return { x: 80, y: 80, width: minWidth, height: minHeight };
    }
    const x = Math.round(minX - paddingX);
    const y = Math.round(minY - paddingTop);
    const width = Math.max(minWidth, Math.round(maxX - minX + paddingX * 2));
    const height = Math.max(minHeight, Math.round(maxY - minY + paddingTop + paddingBottom));
    return { x, y, width, height };
}

export function findContainingGroupForPoint(groups, point, { excludeCollapsed = true } = {}) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
    const list = toGroupList(groups);
    for (let i = list.length - 1; i >= 0; i--) {
        const group = list[i];
        if (!group) continue;
        if (excludeCollapsed && group.collapsed) continue;
        const left = Number(group.x) || 0;
        const top = Number(group.y) || 0;
        const width = group.collapsed ? COLLAPSED_GROUP_CARD_WIDTH : (Number(group.width) || DEFAULT_GROUP_WIDTH);
        const height = group.collapsed ? COLLAPSED_GROUP_CARD_HEIGHT : (Number(group.height) || DEFAULT_GROUP_HEIGHT);
        if (point.x >= left && point.x <= left + width && point.y >= top && point.y <= top + height) {
            return group;
        }
    }
    return null;
}

export function getCollapsedGroupCardBounds(group) {
    const left = Number(group?.x) || 0;
    const top = Number(group?.y) || 0;
    const width = Number(group?.collapsedWidth) > 0 ? Number(group.collapsedWidth) : COLLAPSED_GROUP_CARD_WIDTH;
    const height = Number(group?.collapsedHeight) > 0 ? Number(group.collapsedHeight) : COLLAPSED_GROUP_CARD_HEIGHT;
    return { left, top, right: left + width, bottom: top + height, width, height };
}

export function getCollapsedGroupAnchorPoint(group, direction) {
    const bounds = getCollapsedGroupCardBounds(group);
    return {
        x: direction === 'output' ? bounds.right : bounds.left,
        y: bounds.top + bounds.height / 2
    };
}

export function classifyConnectionForCollapsedGroups(connection, groups) {
    if (!connection || !groups) {
        return { visibility: 'normal', readOnly: false, fromCollapsedGroup: null, toCollapsedGroup: null, collapsedGroupId: null };
    }
    const fromGroup = findGroupForNode(groups, connection.from?.nodeId);
    const toGroup = findGroupForNode(groups, connection.to?.nodeId);
    const fromCollapsed = fromGroup?.collapsed ? fromGroup : null;
    const toCollapsed = toGroup?.collapsed ? toGroup : null;

    if (fromCollapsed && toCollapsed && fromCollapsed.id === toCollapsed.id) {
        return {
            visibility: 'hidden',
            readOnly: true,
            fromCollapsedGroup: fromCollapsed,
            toCollapsedGroup: toCollapsed,
            collapsedGroupId: fromCollapsed.id
        };
    }
    if (fromCollapsed || toCollapsed) {
        return {
            visibility: 'routed',
            readOnly: true,
            fromCollapsedGroup: fromCollapsed,
            toCollapsedGroup: toCollapsed,
            collapsedGroupId: fromCollapsed?.id || toCollapsed?.id || null
        };
    }
    return {
        visibility: 'normal',
        readOnly: false,
        fromCollapsedGroup: null,
        toCollapsedGroup: null,
        collapsedGroupId: null
    };
}

export function serializeGroupRecord(group) {
    return {
        id: group.id,
        title: group.title,
        color: normalizeOrgColor(group.color, DEFAULT_GROUP_COLOR),
        x: Math.round(Number(group.x) || 0),
        y: Math.round(Number(group.y) || 0),
        width: Math.max(MIN_GROUP_WIDTH, Math.round(Number(group.width) || DEFAULT_GROUP_WIDTH)),
        height: Math.max(MIN_GROUP_HEIGHT, Math.round(Number(group.height) || DEFAULT_GROUP_HEIGHT)),
        collapsed: group.collapsed === true,
        nodeIds: Array.isArray(group.nodeIds) ? [...group.nodeIds] : [],
        noteIds: Array.isArray(group.noteIds) ? [...group.noteIds] : []
    };
}

export function serializeNoteRecord(note) {
    return {
        id: note.id,
        title: typeof note.title === 'string' ? note.title : '',
        content: typeof note.content === 'string' ? note.content : '',
        color: normalizeOrgColor(note.color, DEFAULT_NOTE_COLOR),
        x: Math.round(Number(note.x) || 0),
        y: Math.round(Number(note.y) || 0),
        width: Math.max(MIN_NOTE_WIDTH, Math.round(Number(note.width) || DEFAULT_NOTE_WIDTH)),
        height: Math.max(MIN_NOTE_HEIGHT, Math.round(Number(note.height) || DEFAULT_NOTE_HEIGHT)),
        shareWithAgent: note.shareWithAgent === true
    };
}
