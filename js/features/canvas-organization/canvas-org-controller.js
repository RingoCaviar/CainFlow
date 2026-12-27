/**
 * 画布「节点分组」与「注释便签」渲染、拖拽吸附、折叠收纳、重命名、调色与成员管理控制器（ADR-0029）。
 */
import {
    CANVAS_ORG_COLORS,
    CANVAS_ORG_COLOR_LABELS,
    COLLAPSED_GROUP_CARD_HEIGHT,
    COLLAPSED_GROUP_CARD_WIDTH,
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
    assignNotesToGroup,
    assignNodesToGroup,
    classifyConnectionForCollapsedGroups,
    computeGroupBoundsFromRects,
    createGroupId,
    createNoteId,
    findContainingGroupForPoint,
    findGroupForNode,
    findGroupForNote,
    findGroupIdForNode,
    findGroupIdForNote,
    normalizeGroupsAndNotes,
    normalizeOrgColor,
    removeNodeFromAllGroups,
    removeNoteFromAllGroups
} from './group-note-model.js';
import { confirmAction } from '../ui/app-dialogs.js';

export function createCanvasOrgControllerApi({
    state,
    elements,
    selectionApi,
    viewportApi,
    documentRef = document,
    windowRef = window,
    showToast = () => {},
    pushHistory = () => {},
    scheduleSave = () => {},
    updateAllConnections = () => {},
    updatePortStyles = () => {},
    onConnectionsChanged = () => {},
    deleteNode = () => {},
    runWorkflow = () => {}
}) {
    const groupEls = new Map();
    const noteEls = new Map();
    const dragBadges = new Map();
    let activeDrag = null;
    let activeResize = null;

    function getGroupsLayer() {
        return elements.groupsLayer || documentRef.getElementById('groups-layer');
    }

    function getNotesLayer() {
        return elements.notesLayer || documentRef.getElementById('notes-layer');
    }

    function getNodeRect(node) {
        if (!node) return null;
        const width = Number(node.width) > 0
            ? Number(node.width)
            : (node.el?.offsetWidth || 240);
        const height = Number(node.height) > 0
            ? Number(node.height)
            : (node.el?.offsetHeight || 120);
        return { x: Number(node.x) || 0, y: Number(node.y) || 0, width, height };
    }

    function getNodeCenter(node) {
        const rect = getNodeRect(node);
        if (!rect) return null;
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }

    function getNoteCenter(note) {
        if (!note) return null;
        return {
            x: (Number(note.x) || 0) + (Number(note.width) || DEFAULT_NOTE_WIDTH) / 2,
            y: (Number(note.y) || 0) + (Number(note.height) || DEFAULT_NOTE_HEIGHT) / 2
        };
    }

    function getViewportCenterPoint() {
        const container = elements.canvasContainer;
        if (!container || typeof viewportApi?.screenToCanvas !== 'function') {
            return { x: 160, y: 160 };
        }
        const rect = container.getBoundingClientRect();
        return viewportApi.screenToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2);
    }

    function clearSelection() {
        if (state.selectedGroupId) {
            groupEls.get(state.selectedGroupId)?.classList.remove('is-selected');
            state.selectedGroupId = null;
        }
        if (state.selectedNoteId) {
            noteEls.get(state.selectedNoteId)?.classList.remove('is-selected');
            state.selectedNoteId = null;
        }
    }

    function selectGroup(groupId) {
        if (!groupId || !state.groups.has(groupId)) {
            clearSelection();
            return;
        }
        selectionApi?.clearSelection?.();
        clearSelection();
        state.selectedGroupId = groupId;
        groupEls.get(groupId)?.classList.add('is-selected');
    }

    function selectNote(noteId) {
        if (!noteId || !state.notes.has(noteId)) {
            clearSelection();
            return;
        }
        selectionApi?.clearSelection?.();
        clearSelection();
        state.selectedNoteId = noteId;
        noteEls.get(noteId)?.classList.add('is-selected');
    }

    // Keep the original edges as minimum bounds. Never move the drop boundary
    // while the pointer is deciding which group owns a member.
    function expandedBounds(group) {
        if (group.collapsed) return null;
        const rects = [];
        for (const id of group.nodeIds) {
            const node = state.nodes.get(id);
            const rect = getNodeRect(node);
            if (!rect) continue;
            rect.width = node.el?.offsetWidth || rect.width;
            rect.height = node.el?.offsetHeight || rect.height;
            rects.push(rect);
        }
        for (const id of group.noteIds) {
            const note = state.notes.get(id);
            if (note) rects.push(note);
        }
        if (!rects.length) return null;
        const bounds = computeGroupBoundsFromRects(rects, {
            minWidth: 0, minHeight: 0, paddingTop: 100, paddingBottom: 52
        });
        const x = Math.min(group.x, bounds.x);
        const y = Math.min(group.y, bounds.y);
        const right = Math.max(group.x + group.width, bounds.x + bounds.width);
        const bottom = Math.max(group.y + group.height, bounds.y + bounds.height);
        if (x === group.x && y === group.y && right === group.x + group.width && bottom === group.y + group.height) return null;
        return { x, y, width: right - x, height: bottom - y };
    }

    function fitGroup(group, bounds = expandedBounds(group)) {
        if (!bounds) return false;
        Object.assign(group, bounds);
        updateGroupElement(group);
        return true;
    }

    const memberSizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
        if (state.dragging || activeDrag || activeResize) return;
        const changed = new Set(entries.map(entry => entry.target.id));
        let grew = false;
        for (const group of state.groups.values()) {
            if (group.nodeIds.some(id => changed.has(id)) && fitGroup(group)) grew = true;
        }
        if (grew) scheduleSave();
    });

    function syncMemberVisibility() {
        const hiddenNodeIds = new Set();
        const hiddenNoteIds = new Set();
        for (const group of state.groups.values()) {
            if (!group.collapsed) continue;
            for (const nid of group.nodeIds) hiddenNodeIds.add(nid);
            for (const noteId of group.noteIds) hiddenNoteIds.add(noteId);
        }
        for (const [nodeId, node] of state.nodes.entries()) {
            node.el?.classList.toggle('group-member-hidden', hiddenNodeIds.has(nodeId));
        }
        for (const [noteId, el] of noteEls.entries()) {
            el.classList.toggle('group-member-hidden', hiddenNoteIds.has(noteId));
        }
        memberSizes?.disconnect();
        for (const group of state.groups.values()) {
            if (group.collapsed) continue;
            fitGroup(group);
            for (const id of group.nodeIds) {
                const el = state.nodes.get(id)?.el;
                if (el) memberSizes?.observe(el);
            }
        }
    }

    function refreshAllAnchorBadges() {
        const incomingByGroup = new Map();
        const outgoingByGroup = new Map();
        for (const conn of state.connections || []) {
            const info = classifyConnectionForCollapsedGroups(conn, state.groups);
            if (info.visibility !== 'routed') continue;
            if (info.toCollapsedGroup) {
                incomingByGroup.set(info.toCollapsedGroup.id, (incomingByGroup.get(info.toCollapsedGroup.id) || 0) + 1);
            }
            if (info.fromCollapsedGroup) {
                outgoingByGroup.set(info.fromCollapsedGroup.id, (outgoingByGroup.get(info.fromCollapsedGroup.id) || 0) + 1);
            }
        }
        for (const [groupId, el] of groupEls.entries()) {
            const inDot = el.querySelector('.canvas-group-anchor.anchor-in');
            const outDot = el.querySelector('.canvas-group-anchor.anchor-out');
            inDot?.classList.toggle('has-connections', (incomingByGroup.get(groupId) || 0) > 0);
            outDot?.classList.toggle('has-connections', (outgoingByGroup.get(groupId) || 0) > 0);
        }
    }

    function syncGroupRunningStates() {
        const runningIds = state.runningNodeIds || new Set();
        for (const [groupId, group] of state.groups.entries()) {
            const el = groupEls.get(groupId);
            if (!el) continue;
            const runningCount = (group.nodeIds || []).filter((id) => runningIds.has(id)).length;
            const isRunning = runningCount > 0;
            el.classList.toggle('is-running', isRunning);
            const runningBadge = el.querySelector('.canvas-group-collapsed-running');
            if (runningBadge) {
                runningBadge.textContent = isRunning ? `运行中 (${runningCount})` : '';
                runningBadge.hidden = !isRunning;
            }
        }
    }

    function updateGroupElement(group) {
        const el = groupEls.get(group.id);
        if (!el) return;
        el.dataset.orgColor = normalizeOrgColor(group.color, DEFAULT_GROUP_COLOR);
        el.style.left = `${group.x}px`;
        el.style.top = `${group.y}px`;
        if (group.collapsed) {
            el.style.width = `${COLLAPSED_GROUP_CARD_WIDTH}px`;
            el.style.height = `${COLLAPSED_GROUP_CARD_HEIGHT}px`;
        } else {
            el.style.width = `${group.width}px`;
            el.style.height = `${group.height}px`;
        }
        el.classList.toggle('is-collapsed', group.collapsed === true);
        el.classList.toggle('is-selected', state.selectedGroupId === group.id);
        el.setAttribute('aria-label', `节点分组 ${group.title}`);

        const titleEl = el.querySelector('.canvas-group-title');
        if (titleEl) titleEl.textContent = group.title;

        const nodeCount = (group.nodeIds || []).filter((id) => state.nodes.has(id)).length;
        const noteCount = (group.noteIds || []).filter((id) => state.notes.has(id)).length;
        const metaEl = el.querySelector('.canvas-group-meta');
        if (metaEl) metaEl.textContent = noteCount > 0 ? `${nodeCount} 节点 · ${noteCount} 便签` : `${nodeCount} 节点`;

        const summaryBadges = el.querySelector('.canvas-group-collapsed-badges');
        if (summaryBadges) {
            summaryBadges.textContent = noteCount > 0
                ? `${nodeCount} 个节点 · ${noteCount} 张便签`
                : `${nodeCount} 个节点`;
        }

        const collapseBtn = el.querySelector('[data-group-action="toggle-collapse"]');
        if (collapseBtn) {
            collapseBtn.title = group.collapsed ? '展开分组' : '折叠分组';
            collapseBtn.setAttribute('aria-label', group.collapsed ? '展开分组' : '折叠分组');
            collapseBtn.setAttribute('aria-expanded', String(!group.collapsed));
        }
    }

    function startInlineGroupRename(groupId) {
        const group = state.groups.get(groupId);
        const el = groupEls.get(groupId);
        if (!group || !el) return;
        const titleEl = el.querySelector('.canvas-group-title');
        if (!titleEl || el.querySelector('.canvas-group-title-input')) return;

        const input = documentRef.createElement('input');
        input.type = 'text';
        input.className = 'canvas-group-title-input';
        input.value = group.title;
        input.maxLength = 120;
        titleEl.replaceWith(input);
        input.focus();
        input.select();

        let committed = false;
        const finish = (save) => {
            if (committed) return;
            committed = true;
            const nextTitle = save ? (input.value.trim() || group.title) : group.title;
            input.replaceWith(titleEl);
            if (save && nextTitle !== group.title) {
                renameGroup(groupId, nextTitle);
            }
        };

        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
                e.preventDefault();
                finish(true);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                finish(false);
            }
        });
        input.addEventListener('blur', () => finish(true));
        input.addEventListener('pointerdown', (e) => e.stopPropagation());
    }

    function renderGroupElement(group) {
        const layer = getGroupsLayer();
        if (!layer) return null;
        let el = groupEls.get(group.id);
        if (el) {
            updateGroupElement(group);
            return el;
        }

        el = documentRef.createElement('div');
        el.id = group.id;
        el.className = 'canvas-group canvas-org-surface';
        el.dataset.groupId = group.id;
        el.dataset.orgColor = normalizeOrgColor(group.color, DEFAULT_GROUP_COLOR);

        el.innerHTML = `
            <div class="canvas-group-header">
                <span class="canvas-group-color-dot" aria-hidden="true"></span>
                <span class="canvas-group-title"></span>
                <span class="canvas-group-meta"></span>
                <button type="button" class="canvas-group-btn" data-group-action="toggle-collapse" title="折叠分组" aria-label="折叠分组">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                </button>
            </div>
            <div class="canvas-group-collapsed-summary">
                <span class="canvas-group-collapsed-badges"></span>
                <span class="canvas-group-collapsed-running" hidden></span>
            </div>
            <span class="canvas-group-anchor anchor-in" aria-hidden="true"></span>
            <span class="canvas-group-anchor anchor-out" aria-hidden="true"></span>
            <div class="canvas-group-resize-handle" data-group-resize="se" aria-hidden="true"></div>
        `;

        const header = el.querySelector('.canvas-group-header');
        const titleEl = el.querySelector('.canvas-group-title');
        const collapseBtn = el.querySelector('[data-group-action="toggle-collapse"]');
        const resizeHandle = el.querySelector('.canvas-group-resize-handle');
        resizeHandle.title = '调整边框越过节点或便签中心时，松开加入或移出分组';

        collapseBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
        collapseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleGroupCollapsed(group.id);
        });

        titleEl.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            startInlineGroupRename(group.id);
        });

        el.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('button, input, textarea')) return;
            e.stopPropagation();
            selectGroup(group.id);

            if (e.target === resizeHandle && !group.collapsed) {
                startResize('group', group.id, e);
                return;
            }
            // Drag group by header (or anywhere on collapsed card)
            if (e.target.closest('.canvas-group-header') || group.collapsed) {
                startDrag('group', group.id, e);
            }
        });

        layer.appendChild(el);
        groupEls.set(group.id, el);
        updateGroupElement(group);
        return el;
    }

    function updateNoteElement(note) {
        const el = noteEls.get(note.id);
        if (!el) return;
        el.dataset.orgColor = normalizeOrgColor(note.color, DEFAULT_NOTE_COLOR);
        el.style.left = `${note.x}px`;
        el.style.top = `${note.y}px`;
        el.style.width = `${note.width}px`;
        el.style.height = `${note.height}px`;
        el.classList.toggle('is-selected', state.selectedNoteId === note.id);
        el.classList.toggle('is-shared-with-agent', note.shareWithAgent === true);

        const shareBtn = el.querySelector('.canvas-note-agent-toggle');
        if (shareBtn) {
            const shared = note.shareWithAgent === true;
            shareBtn.setAttribute('aria-pressed', String(shared));
            shareBtn.classList.toggle('is-active', shared);
            shareBtn.title = shared
                ? 'Agent 每次回答前都会参考这张便签。点击关闭。'
                : '打开后，你每次发消息，Agent 都会读这张便签，结合里面的内容回答你。';
            shareBtn.setAttribute('aria-description', shareBtn.title);
            shareBtn.textContent = shared ? 'Agent 参考中' : '供 Agent';
        }

        const titleInput = el.querySelector('.canvas-note-title');
        if (titleInput && documentRef.activeElement !== titleInput && titleInput.value !== note.title) {
            titleInput.value = note.title || '';
        }
        const bodyTextarea = el.querySelector('.canvas-note-body');
        if (bodyTextarea && documentRef.activeElement !== bodyTextarea && bodyTextarea.value !== note.content) {
            bodyTextarea.value = note.content || '';
        }
    }

    function renderNoteElement(note) {
        const layer = getNotesLayer();
        if (!layer) return null;
        let el = noteEls.get(note.id);
        if (el) {
            updateNoteElement(note);
            return el;
        }

        el = documentRef.createElement('div');
        el.id = note.id;
        el.className = 'canvas-note canvas-org-surface';
        el.dataset.noteId = note.id;
        el.tabIndex = -1;
        el.dataset.orgColor = normalizeOrgColor(note.color, DEFAULT_NOTE_COLOR);

        el.innerHTML = `
            <div class="canvas-note-header">
                <span class="canvas-group-color-dot" aria-hidden="true"></span>
                <input type="text" class="canvas-note-title" placeholder="便签标题（可选）" aria-label="注释便签标题">
                <button type="button" class="canvas-note-agent-toggle" data-note-action="toggle-share-agent" aria-pressed="false" aria-label="供 Agent 参考">供 Agent</button>
            </div>
            <textarea class="canvas-note-body" placeholder="记录创作意图或备注（纯文本）..." aria-label="注释便签正文"></textarea>
            <div class="canvas-note-resize-handle" data-note-resize="se" aria-hidden="true"></div>
        `;

        const titleInput = el.querySelector('.canvas-note-title');
        const shareToggle = el.querySelector('.canvas-note-agent-toggle');
        const bodyTextarea = el.querySelector('.canvas-note-body');
        const resizeHandle = el.querySelector('.canvas-note-resize-handle');

        shareToggle?.addEventListener('pointerdown', (e) => e.stopPropagation());
        shareToggle?.addEventListener('click', (e) => {
            e.stopPropagation();
            selectNote(note.id);
            toggleNoteShareWithAgent(note.id);
        });

        for (const [field, key] of [[titleInput, 'title'], [bodyTextarea, 'content']]) {
            let historyPushed = false;
            const hint = '拖动便签，双击编辑文字';
            field.readOnly = true;
            field.title = hint;
            const edit = () => {
                field.readOnly = false;
                field.title = '';
                field.focus({ preventScroll: true });
            };
            // Canvas mousedown normally claims focus, which would end editing before text selection.
            field.addEventListener('mousedown', (e) => {
                if (e.button === 0) e.stopPropagation();
            });
            field.addEventListener('focus', () => selectNote(note.id));
            field.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                if (field.readOnly) edit();
            });
            field.addEventListener('keydown', (e) => {
                if (e.isComposing) return;
                if (field.readOnly && e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    edit();
                } else if (e.key === 'Escape' || (field === titleInput && e.key === 'Enter')) {
                    e.preventDefault();
                    e.stopPropagation();
                    el.focus({ preventScroll: true });
                }
            });
            field.addEventListener('input', () => {
                if (!historyPushed) {
                    pushHistory();
                    historyPushed = true;
                }
                note[key] = field.value;
                scheduleSave();
            });
            field.addEventListener('blur', () => {
                historyPushed = false;
                field.readOnly = true;
                field.title = hint;
            });
        }

        el.addEventListener('pointerdown', (e) => {
            e.stopPropagation();
            if (e.button !== 0) return;
            if (e.target === titleInput || e.target === bodyTextarea) {
                if (!e.target.readOnly) return;
                // Leave the native scrollbar available on long notes.
                if (e.target === bodyTextarea && e.offsetX >= bodyTextarea.clientWidth) return;
            }
            e.preventDefault();
            el.focus({ preventScroll: true });
            selectNote(note.id);
            if (e.target === resizeHandle) startResize('note', note.id, e);
            else startDrag('note', note.id, e);
        });

        layer.appendChild(el);
        noteEls.set(note.id, el);
        updateNoteElement(note);
        return el;
    }

    function clearDropTargets() {
        previewMembership([]);
    }

    function membershipChanges(ids, isNote = false) {
        const changes = [];
        if (!state.groups.size) return changes;
        for (const id of ids) {
            const item = (isNote ? state.notes : state.nodes).get(id);
            if (!item) continue;
            const center = isNote ? getNoteCenter(item) : getNodeCenter(item);
            const target = findContainingGroupForPoint(state.groups, center);
            const owner = isNote ? findGroupIdForNote : findGroupIdForNode;
            const source = state.groups.get(owner(state.groups, id));
            if (source?.id === target?.id) continue;
            const action = !target ? 'leave' : source ? 'transfer' : 'join';
            const label = !target ? '移出' : source ? '转入' : '加入';
            const text = `${label}「${(target || source).title}」`;
            changes.push({ id, source, target, action, text, el: isNote ? noteEls.get(id) : item.el });
        }
        return changes;
    }

    function previewMembership(changes) {
        const sources = new Set(), targets = new Set(), active = new Set();
        for (const { source, target, action, text, el } of changes) {
            if (source) sources.add(source.id);
            if (target) targets.add(target.id);
            if (!el) continue;
            active.add(el);
            let badge = dragBadges.get(el);
            if (!badge) {
                badge = documentRef.createElement('span');
                badge.className = 'group-drag-badge';
                el.append(badge);
                dragBadges.set(el, badge);
            }
            if (badge.dataset.action !== action) badge.dataset.action = action;
            const message = '松开' + text;
            if (badge.textContent !== message) badge.textContent = message;
        }
        for (const [el, badge] of dragBadges) {
            if (active.has(el)) continue;
            badge.remove();
            dragBadges.delete(el);
        }
        for (const [id, el] of groupEls) {
            el.classList.toggle('is-drop-source', sources.has(id));
            el.classList.toggle('is-drop-target', targets.has(id));
        }
    }

    function startDrag(kind, id, event) {
        const entity = kind === 'group' ? state.groups.get(id) : state.notes.get(id);
        if (!entity) return;
        const startCanvas = viewportApi.screenToCanvas(event.clientX, event.clientY);
        const memberNodeStarts = [];
        const memberNoteStarts = [];
        if (kind === 'group') {
            for (const nid of entity.nodeIds || []) {
                const node = state.nodes.get(nid);
                if (node) memberNodeStarts.push({ node, x: node.x, y: node.y });
            }
            for (const noteId of entity.noteIds || []) {
                const note = state.notes.get(noteId);
                if (note) memberNoteStarts.push({ note, x: note.x, y: note.y });
            }
        }
        activeDrag = {
            kind,
            id,
            entity,
            startCanvas,
            origX: entity.x,
            origY: entity.y,
            memberNodeStarts,
            memberNoteStarts,
            moved: false,
            historyPushed: false
        };
        windowRef.addEventListener('pointermove', onPointerMove);
        windowRef.addEventListener('pointerup', onPointerUp);
        windowRef.addEventListener('pointercancel', onPointerUp);
    }

    function resizeCandidates(group) {
        const candidates = [];
        for (const [items, isNote] of [[state.nodes, false], [state.notes, true]]) {
            const owners = new Map();
            for (const owner of state.groups.values()) {
                for (const id of (isNote ? owner.noteIds : owner.nodeIds)) owners.set(id, owner.id);
            }
            for (const [id, item] of items) {
                const owner = owners.get(id);
                if (owner && owner !== group.id) continue;
                const center = isNote ? getNoteCenter(item) : getNodeCenter(item);
                const inside = Boolean(findContainingGroupForPoint([group], center));
                // A deliberate exclusion inside the old frame survives unrelated edge changes.
                if (inside !== (owner === group.id)) continue;
                candidates.push({ id, isNote, center, inside, el: isNote ? noteEls.get(id) : item.el });
            }
        }
        return candidates;
    }

    function previewGroupResize(resize, width, height) {
        const draft = { ...resize.entity, width, height };
        resize.draft = draft;
        updateGroupElement(draft);
        let added = 0, removed = 0;
        for (const candidate of resize.candidates) {
            const inside = Boolean(findContainingGroupForPoint([draft], candidate.center));
            candidate.changed = inside !== candidate.inside;
            if (candidate.changed) {
                if (inside) added++; else removed++;
                if (!candidate.badge && candidate.el) {
                    const badge = documentRef.createElement('span');
                    badge.className = 'group-resize-badge';
                    badge.textContent = inside ? '＋ 加入' : '− 移出';
                    badge.dataset.action = inside ? 'join' : 'leave';
                    candidate.el.append(badge);
                    candidate.badge = badge;
                }
            } else if (candidate.badge) {
                candidate.badge.remove();
                candidate.badge = null;
            }
        }
        resize.hint.textContent = added || removed ? `松开后 · 加入 ${added} · 移出 ${removed}` : '边框越过中心时改变归属';
    }

    function finishGroupResize(resize, cancelled) {
        resize.hint.remove();
        for (const item of resize.candidates) item.badge?.remove();
        const group = resize.entity;
        if (state.groups.get(group.id) !== group) return;
        const draft = resize.draft;
        if (!cancelled && draft && !group.collapsed && (group.width !== draft.width || group.height !== draft.height)) {
            pushHistory();
            group.width = draft.width;
            group.height = draft.height;
            for (const { id, isNote, changed, inside } of resize.candidates) {
                if (!changed || !(isNote ? state.notes : state.nodes).has(id)) continue;
                const owner = isNote ? findGroupIdForNote(state.groups, id) : findGroupIdForNode(state.groups, id);
                if (inside && owner === group.id) {
                    (isNote ? removeNoteFromAllGroups : removeNodeFromAllGroups)(state.groups, id);
                } else if (!inside && !owner) {
                    (isNote ? assignNotesToGroup : assignNodesToGroup)(state.groups, group.id, [id]);
                }
            }
            syncMemberVisibility();
            updateAllConnections();
            refreshAllAnchorBadges();
            scheduleSave();
        }
        updateGroupElement(group);
    }

    function startResize(kind, id, event) {
        const entity = kind === 'group' ? state.groups.get(id) : state.notes.get(id);
        if (!entity) return;
        const startCanvas = viewportApi.screenToCanvas(event.clientX, event.clientY);
        activeResize = {
            kind,
            id,
            entity,
            startCanvas,
            origWidth: entity.width,
            origHeight: entity.height,
            moved: false,
            historyPushed: false
        };
        if (kind === 'group') {
            activeResize.candidates = resizeCandidates(entity);
            activeResize.hint = documentRef.createElement('div');
            activeResize.hint.className = 'group-resize-hint';
            activeResize.hint.textContent = '边框越过中心时改变归属';
            documentRef.body.append(activeResize.hint);
            placeResizeHint(event);
            windowRef.addEventListener('blur', onPointerUp);
            windowRef.addEventListener('keydown', cancelGroupResize, true);
        }
        windowRef.addEventListener('pointermove', onPointerMove);
        windowRef.addEventListener('pointerup', onPointerUp);
        windowRef.addEventListener('pointercancel', onPointerUp);
    }

    function cancelGroupResize(event) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        onPointerUp(event);
    }

    function placeResizeHint(event) {
        const hint = activeResize.hint;
        hint.style.left = `${Math.max(8, Math.min(event.clientX + 14, windowRef.innerWidth - 210))}px`;
        hint.style.top = `${Math.max(8, Math.min(event.clientY + 16, windowRef.innerHeight - 44))}px`;
    }

    function onPointerMove(event) {
        if (activeDrag) {
            const current = viewportApi.screenToCanvas(event.clientX, event.clientY);
            const dx = Math.round(current.x - activeDrag.startCanvas.x);
            const dy = Math.round(current.y - activeDrag.startCanvas.y);
            if (!activeDrag.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
            if (!activeDrag.historyPushed) {
                pushHistory();
                activeDrag.historyPushed = true;
            }
            activeDrag.moved = true;
            activeDrag.entity.x = activeDrag.origX + dx;
            activeDrag.entity.y = activeDrag.origY + dy;

            if (activeDrag.kind === 'group') {
                updateGroupElement(activeDrag.entity);
                for (const item of activeDrag.memberNodeStarts) {
                    item.node.x = item.x + dx;
                    item.node.y = item.y + dy;
                    if (item.node.el) {
                        item.node.el.style.left = `${item.node.x}px`;
                        item.node.el.style.top = `${item.node.y}px`;
                    }
                }
                for (const item of activeDrag.memberNoteStarts) {
                    item.note.x = item.x + dx;
                    item.note.y = item.y + dy;
                    updateNoteElement(item.note);
                }
                updateAllConnections();
            } else {
                updateNoteElement(activeDrag.entity);
                previewMembership(membershipChanges([activeDrag.id], true));
            }
            return;
        }

        if (activeResize) {
            const current = viewportApi.screenToCanvas(event.clientX, event.clientY);
            const dx = Math.round(current.x - activeResize.startCanvas.x);
            const dy = Math.round(current.y - activeResize.startCanvas.y);
            if (!activeResize.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
            if (activeResize.kind === 'group') {
                activeResize.moved = true;
                placeResizeHint(event);
                previewGroupResize(activeResize, Math.max(MIN_GROUP_WIDTH, activeResize.origWidth + dx),
                    Math.max(MIN_GROUP_HEIGHT, activeResize.origHeight + dy));
                return;
            }
            if (!activeResize.historyPushed) {
                pushHistory();
                activeResize.historyPushed = true;
            }
            activeResize.moved = true;
            activeResize.entity.width = Math.max(MIN_NOTE_WIDTH, activeResize.origWidth + dx);
            activeResize.entity.height = Math.max(MIN_NOTE_HEIGHT, activeResize.origHeight + dy);
            updateNoteElement(activeResize.entity);
        }
    }

    function onPointerUp(event) {
        windowRef.removeEventListener('blur', onPointerUp);
        windowRef.removeEventListener('keydown', cancelGroupResize, true);
        windowRef.removeEventListener('pointermove', onPointerMove);
        windowRef.removeEventListener('pointerup', onPointerUp);
        windowRef.removeEventListener('pointercancel', onPointerUp);

        if (activeDrag) {
            const drag = activeDrag;
            activeDrag = null;
            clearDropTargets();
            if (drag.moved) {
                if (drag.kind === 'note') {
                    const [change] = membershipChanges([drag.id], true);
                    if (change) {
                        if (change.target) assignNotesToGroup(state.groups, change.target.id, [drag.id]);
                        else removeNoteFromAllGroups(state.groups, drag.id);
                        for (const g of state.groups.values()) updateGroupElement(g);
                        showToast('已' + change.text, 'info');
                    }
                    const group = state.groups.get(findGroupIdForNote(state.groups, drag.id));
                    if (group) fitGroup(group);
                }
                scheduleSave();
            }
        }

        if (activeResize) {
            const resize = activeResize;
            activeResize = null;
            if (resize.kind === 'group') {
                finishGroupResize(resize, event.type !== 'pointerup');
            } else if (resize.moved) {
                const group = state.groups.get(findGroupIdForNote(state.groups, resize.entity.id));
                if (group) fitGroup(group);
                scheduleSave();
            }
        }
    }

    function loadGroupsAndNotes(rawGroups = [], rawNotes = []) {
        clearDropTargets();
        const groupsLayer = getGroupsLayer();
        const notesLayer = getNotesLayer();
        groupEls.forEach((el) => el.remove());
        groupEls.clear();
        noteEls.forEach((el) => el.remove());
        noteEls.clear();
        if (groupsLayer) groupsLayer.innerHTML = '';
        if (notesLayer) notesLayer.innerHTML = '';

        state.groups.clear();
        state.notes.clear();
        state.selectedGroupId = null;
        state.selectedNoteId = null;

        const validNodeIds = new Set(state.nodes.keys());
        const { groups, notes } = normalizeGroupsAndNotes(rawGroups, rawNotes, { validNodeIds });
        for (const note of notes) {
            state.notes.set(note.id, note);
            renderNoteElement(note);
        }
        for (const group of groups) {
            state.groups.set(group.id, group);
            renderGroupElement(group);
        }
        syncMemberVisibility();
        refreshAllAnchorBadges();
        syncGroupRunningStates();
    }

    function createGroupFromSelection({ title = '', color = DEFAULT_GROUP_COLOR, position = null, allowEmpty = false } = {}) {
        const selectedNodeIds = Array.from(state.selectedNodes || []).filter((id) => state.nodes.has(id));
        if (selectedNodeIds.length === 0 && !allowEmpty) {
            showToast('请先选中至少一个节点再创建分组', 'warning');
            return null;
        }

        pushHistory();

        let bounds;
        if (selectedNodeIds.length > 0) {
            const rects = selectedNodeIds.map((id) => getNodeRect(state.nodes.get(id))).filter(Boolean);
            bounds = computeGroupBoundsFromRects(rects);
        } else {
            const center = position && Number.isFinite(position.x) && Number.isFinite(position.y)
                ? position
                : getViewportCenterPoint();
            bounds = {
                x: Math.round(center.x - DEFAULT_GROUP_WIDTH / 2),
                y: Math.round(center.y - DEFAULT_GROUP_HEIGHT / 2),
                width: DEFAULT_GROUP_WIDTH,
                height: DEFAULT_GROUP_HEIGHT
            };
        }

        const groupId = createGroupId();
        const nextIndex = state.groups.size + 1;
        const group = {
            id: groupId,
            title: (typeof title === 'string' && title.trim()) ? title.trim().slice(0, 120) : `分组 ${nextIndex}`,
            color: normalizeOrgColor(color, DEFAULT_GROUP_COLOR),
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            collapsed: false,
            nodeIds: [],
            noteIds: []
        };
        state.groups.set(groupId, group);
        if (selectedNodeIds.length > 0) {
            assignNodesToGroup(state.groups, groupId, selectedNodeIds);
        }
        for (const g of state.groups.values()) {
            renderGroupElement(g);
        }
        selectGroup(groupId);
        syncMemberVisibility();
        refreshAllAnchorBadges();
        scheduleSave();
        showToast(`已创建节点分组「${group.title}」`, 'success');
        return group;
    }

    function createNote({ x, y, title = '', content = '', color = DEFAULT_NOTE_COLOR, groupId = undefined } = {}) {
        const pos = Number.isFinite(x) && Number.isFinite(y)
            ? { x: Math.round(x), y: Math.round(y) }
            : (() => {
                const center = getViewportCenterPoint();
                return {
                    x: Math.round(center.x - DEFAULT_NOTE_WIDTH / 2),
                    y: Math.round(center.y - DEFAULT_NOTE_HEIGHT / 2)
                };
            })();

        pushHistory();
        const note = {
            id: createNoteId(),
            title: typeof title === 'string' ? title : '',
            content: typeof content === 'string' ? content : '',
            color: normalizeOrgColor(color, DEFAULT_NOTE_COLOR),
            x: pos.x,
            y: pos.y,
            width: DEFAULT_NOTE_WIDTH,
            height: DEFAULT_NOTE_HEIGHT,
            shareWithAgent: false
        };
        state.notes.set(note.id, note);

        const resolvedGroupId = groupId === undefined
            ? findContainingGroupForPoint(state.groups, getNoteCenter(note))?.id || null
            : groupId;
        if (resolvedGroupId && state.groups.has(resolvedGroupId)) {
            assignNotesToGroup(state.groups, resolvedGroupId, [note.id]);
            updateGroupElement(state.groups.get(resolvedGroupId));
        }

        renderNoteElement(note);
        selectNote(note.id);
        syncMemberVisibility();
        scheduleSave();
        return note;
    }

    function renameGroup(groupId, nextTitle) {
        const group = state.groups.get(groupId);
        if (!group) return false;
        const cleaned = typeof nextTitle === 'string' ? nextTitle.trim().slice(0, 120) : '';
        if (!cleaned || cleaned === group.title) return false;
        pushHistory();
        group.title = cleaned;
        updateGroupElement(group);
        scheduleSave();
        return true;
    }

    function setGroupColor(groupId, color) {
        const group = state.groups.get(groupId);
        if (!group) return false;
        const normalized = normalizeOrgColor(color, DEFAULT_GROUP_COLOR);
        if (group.color === normalized) return false;
        pushHistory();
        group.color = normalized;
        updateGroupElement(group);
        scheduleSave();
        return true;
    }

    function setNoteColor(noteId, color) {
        const note = state.notes.get(noteId);
        if (!note) return false;
        const normalized = normalizeOrgColor(color, DEFAULT_NOTE_COLOR);
        if (note.color === normalized) return false;
        pushHistory();
        note.color = normalized;
        updateNoteElement(note);
        scheduleSave();
        return true;
    }

    function setNoteShareWithAgent(noteId, shareWithAgent, { skipHistory = false } = {}) {
        const note = state.notes.get(noteId);
        if (!note) return false;
        const nextValue = shareWithAgent === true;
        if (Boolean(note.shareWithAgent) === nextValue) return false;
        if (!skipHistory) pushHistory();
        note.shareWithAgent = nextValue;
        updateNoteElement(note);
        scheduleSave();
        return true;
    }

    function toggleNoteShareWithAgent(noteId, options = {}) {
        const note = state.notes.get(noteId);
        if (!note) return false;
        return setNoteShareWithAgent(noteId, note.shareWithAgent !== true, options);
    }

    function toggleGroupCollapsed(groupId, forceState = null) {
        const group = state.groups.get(groupId);
        if (!group) return false;
        const nextCollapsed = typeof forceState === 'boolean' ? forceState : !group.collapsed;
        if (group.collapsed === nextCollapsed) return false;
        pushHistory();
        group.collapsed = nextCollapsed;
        if (nextCollapsed) {
            // Deselect any hidden member nodes so operations target the collapsed group cleanly.
            for (const nid of group.nodeIds) {
                selectionApi?.removeFromSelection?.(nid);
            }
            if (state.selectedNoteId && group.noteIds.includes(state.selectedNoteId)) {
                clearSelection();
            }
        }
        updateGroupElement(group);
        syncMemberVisibility();
        updateAllConnections();
        refreshAllAnchorBadges();
        syncGroupRunningStates();
        scheduleSave();
        return true;
    }

    function ungroup(groupId) {
        const group = state.groups.get(groupId);
        if (!group) return false;
        pushHistory();
        const title = group.title;
        state.groups.delete(groupId);
        groupEls.get(groupId)?.remove();
        groupEls.delete(groupId);
        if (state.selectedGroupId === groupId) state.selectedGroupId = null;
        syncMemberVisibility();
        updateAllConnections();
        refreshAllAnchorBadges();
        scheduleSave();
        showToast(`已解散分组「${title}」，内部节点与便签已保留`, 'info');
        return true;
    }

    async function deleteGroupWithMembers(groupId) {
        const group = state.groups.get(groupId);
        if (!group) return false;
        const memberNodeIds = (group.nodeIds || []).filter((id) => state.nodes.has(id));
        const memberNoteIds = (group.noteIds || []).filter((id) => state.notes.has(id));
        const confirmed = await confirmAction({
            documentRef,
            title: '删除分组及内部内容',
            message: `确定删除分组「${group.title}」及其内部的 ${memberNodeIds.length} 个节点和 ${memberNoteIds.length} 张便签吗？此操作可通过撤销恢复。`,
            confirmLabel: '确认删除',
            danger: true
        });
        if (!confirmed) return false;

        pushHistory();
        state.groups.delete(groupId);
        groupEls.get(groupId)?.remove();
        groupEls.delete(groupId);
        if (state.selectedGroupId === groupId) state.selectedGroupId = null;

        for (const noteId of memberNoteIds) {
            state.notes.delete(noteId);
            noteEls.get(noteId)?.remove();
            noteEls.delete(noteId);
            if (state.selectedNoteId === noteId) state.selectedNoteId = null;
        }

        for (const nodeId of memberNodeIds) {
            deleteNode(nodeId, { skipHistory: true, skipSave: true });
        }

        syncMemberVisibility();
        updateAllConnections();
        updatePortStyles();
        onConnectionsChanged();
        refreshAllAnchorBadges();
        scheduleSave();
        showToast(`已删除分组「${group.title}」及内部内容`, 'info');
        return true;
    }

    function deleteNote(noteId) {
        const note = state.notes.get(noteId);
        if (!note) return false;
        pushHistory();
        removeNoteFromAllGroups(state.groups, noteId);
        state.notes.delete(noteId);
        noteEls.get(noteId)?.remove();
        noteEls.delete(noteId);
        if (state.selectedNoteId === noteId) state.selectedNoteId = null;
        for (const g of state.groups.values()) updateGroupElement(g);
        scheduleSave();
        return true;
    }

    function addNodesToGroup(groupId, nodeIds = []) {
        const group = state.groups.get(groupId);
        const valid = (Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter((id) => state.nodes.has(id));
        if (!group || valid.length === 0) return false;
        pushHistory();
        const changed = assignNodesToGroup(state.groups, groupId, valid);
        if (!changed) return false;
        for (const g of state.groups.values()) updateGroupElement(g);
        syncMemberVisibility();
        updateAllConnections();
        refreshAllAnchorBadges();
        scheduleSave();
        return true;
    }

    function removeNodesFromGroup(nodeIds = []) {
        const valid = (Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter(Boolean);
        if (valid.length === 0) return false;
        const anyInGroup = valid.some((id) => Boolean(findGroupIdForNode(state.groups, id)));
        if (!anyInGroup) return false;
        pushHistory();
        for (const id of valid) removeNodeFromAllGroups(state.groups, id);
        for (const g of state.groups.values()) updateGroupElement(g);
        syncMemberVisibility();
        updateAllConnections();
        refreshAllAnchorBadges();
        scheduleSave();
        return true;
    }

    function addNotesToGroup(groupId, noteIds = []) {
        const group = state.groups.get(groupId);
        const valid = (Array.isArray(noteIds) ? noteIds : [noteIds]).filter((id) => state.notes.has(id));
        if (!group || valid.length === 0) return false;
        pushHistory();
        const changed = assignNotesToGroup(state.groups, groupId, valid);
        if (!changed) return false;
        for (const g of state.groups.values()) updateGroupElement(g);
        syncMemberVisibility();
        scheduleSave();
        return true;
    }

    function removeNotesFromGroup(noteIds = []) {
        const valid = (Array.isArray(noteIds) ? noteIds : [noteIds]).filter(Boolean);
        if (valid.length === 0) return false;
        const anyInGroup = valid.some((id) => Boolean(findGroupIdForNote(state.groups, id)));
        if (!anyInGroup) return false;
        pushHistory();
        for (const id of valid) removeNoteFromAllGroups(state.groups, id);
        for (const g of state.groups.values()) updateGroupElement(g);
        syncMemberVisibility();
        scheduleSave();
        return true;
    }

    function handleNodeDragMove(draggedNodeIds = []) {
        previewMembership(membershipChanges(draggedNodeIds));
    }

    function handleNodeDragEnd(draggedNodeIds = [], { promoteHistory = null } = {}) {
        clearDropTargets();
        if (!Array.isArray(draggedNodeIds) || draggedNodeIds.length === 0 || state.groups.size === 0) {
            return false;
        }
        const pendingUpdates = membershipChanges(draggedNodeIds);
        if (pendingUpdates.length === 0) {
            const dragged = new Set(draggedNodeIds);
            let grew = false;
            for (const group of state.groups.values()) {
                if (!group.nodeIds.some(id => dragged.has(id))) continue;
                const bounds = expandedBounds(group);
                if (!bounds) continue;
                if (!grew) {
                    try { promoteHistory?.(); } catch { return false; }
                }
                fitGroup(group, bounds);
                grew = true;
            }
            if (grew) scheduleSave();
            return grew;
        }

        if (typeof promoteHistory === 'function') {
            try { promoteHistory(); } catch { /* Best effort. */ }
        }
        for (const { id: nodeId, target } of pendingUpdates) {
            if (target) {
                assignNodesToGroup(state.groups, target.id, [nodeId]);
            } else {
                removeNodeFromAllGroups(state.groups, nodeId);
            }
        }
        for (const g of state.groups.values()) updateGroupElement(g);
        syncMemberVisibility();
        updateAllConnections();
        refreshAllAnchorBadges();
        scheduleSave();
        showToast(pendingUpdates.length === 1 ? '已' + pendingUpdates[0].text : `已更新 ${pendingUpdates.length} 个节点的分组`, 'info');
        return true;
    }

    function handleNodeDeleted(nodeId) {
        if (!removeNodeFromAllGroups(state.groups, nodeId)) return false;
        const el = state.nodes.get(nodeId)?.el;
        if (el) memberSizes?.unobserve(el);
        for (const g of state.groups.values()) updateGroupElement(g);
        refreshAllAnchorBadges();
        return true;
    }

    function runGroupOnly(groupId) {
        const group = state.groups.get(groupId);
        if (!group) {
            showToast('未找到指定节点分组', 'warning');
            return Promise.resolve({ started: false, executed: false, reason: 'group-not-found' });
        }
        return runWorkflow({ mode: 'selected-only', groupId });
    }

    function addGroupRecordDirect(group) {
        state.groups.set(group.id, group);
        renderGroupElement(group);
    }

    function addNoteRecordDirect(note) {
        state.notes.set(note.id, note);
        renderNoteElement(note);
    }

    return {
        COLORS: CANVAS_ORG_COLORS,
        COLOR_LABELS: CANVAS_ORG_COLOR_LABELS,
        loadGroupsAndNotes,
        clearSelection,
        selectGroup,
        selectNote,
        createGroupFromSelection,
        createNote,
        renameGroup,
        startInlineGroupRename,
        setGroupColor,
        setNoteColor,
        setNoteShareWithAgent,
        toggleNoteShareWithAgent,
        toggleGroupCollapsed,
        ungroup,
        deleteGroupWithMembers,
        deleteNote,
        addNodesToGroup,
        removeNodesFromGroup,
        addNotesToGroup,
        removeNotesFromGroup,
        handleNodeDragMove,
        handleNodeDragEnd,
        handleNodeDeleted,
        syncMemberVisibility,
        refreshAllAnchorBadges,
        syncGroupRunningStates,
        runGroupOnly,
        addGroupRecordDirect,
        addNoteRecordDirect,
        getGroupForNode: (nodeId) => findGroupForNode(state.groups, nodeId),
        getGroupForNote: (noteId) => findGroupForNote(state.groups, noteId),
        getGroupById: (id) => state.groups.get(id) || null,
        getNoteById: (id) => state.notes.get(id) || null,
        getAllGroups: () => Array.from(state.groups.values()),
        getAllNotes: () => Array.from(state.notes.values()),
        updateGroupElement,
        updateNoteElement
    };
}
