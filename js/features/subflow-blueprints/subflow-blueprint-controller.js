/**
 * 工作流片段（Subflow Blueprint）前端控制器与轻量片段库管理（ADR-0030）。
 * 复用于命令面板、画布右键、节点/分组右键与提示词库同级轻量片段库弹窗。
 */
import {
    extractSubflowBlueprintGraph,
    expandSubflowBlueprintGraph,
    parseBlueprintImportBundle
} from './subflow-blueprint-model.js';
import { validateBlueprintGraph } from './subflow-blueprint-actions.js';
import { createNodeSerializer } from '../../nodes/node-serializer.js';
import { createSelectionApi } from '../../canvas/selection.js';
import { serializeGroupRecord, serializeNoteRecord } from '../canvas-organization/group-note-model.js';
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { confirmAction } from '../ui/app-dialogs.js';
import { getNodeModelConfigurationIssue } from '../execution/model-configuration-readiness.js';

const API_BASE = '/api/subflow-blueprints';

function parseTagsInput(raw) {
    return [...new Set(
        String(raw || '')
            .split(/[,，、\s]+/)
            .map(item => item.trim().slice(0, 32))
            .filter(Boolean)
    )].slice(0, 12);
}

function formatSummaryBadges(summary = {}) {
    const badges = [];
    badges.push(`${summary.nodeCount || 0} 节点`);
    if (summary.connectionCount > 0) badges.push(`${summary.connectionCount} 连线`);
    if (summary.hasGroup) badges.push('含分组');
    if (summary.hasNotes) badges.push(`${summary.noteCount || 1} 便签`);
    if (summary.hasUnboundFileImports) badges.push('待定位原文件');
    return badges;
}

function formatNodeTypesSummary(nodeTypes = {}) {
    return Object.entries(nodeTypes)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([type, count]) => `${type} ×${count}`)
        .join(' · ');
}

export function createSubflowBlueprintController({
    state,
    canvasContainer,
    viewportApi,
    selectionApi = createSelectionApi({ state }),
    addNode,
    getWorkflowId,
    applyCanvasBatch,
    updateAllConnections = () => {},
    updatePortStyles = () => {},
    onConnectionsChanged = () => {},
    showToast = () => {},
    getCanvasOrgApi = () => null,
    documentRef = document,
    windowRef = window,
    fetchRef = fetch
} = {}) {
    const nodeSerializer = createNodeSerializer({ state, documentRef });
    let blueprints = [];
    const recentIds = [];
    function getRecentBlueprints() {
        const byId = new Map(blueprints.map(bp => [bp.id, bp]));
        return [...new Set([...recentIds, ...byId.keys()])].map(id => byId.get(id)).filter(Boolean).slice(0, 5);
    }
    let searchQuery = '';
    let activeTag = '';
    let editorMode = null; // null | 'create' | 'edit'
    let editingBlueprintId = null;
    let pendingSaveSource = null; // { sourceKind, sourceGroupId }
    let loadedOnce = false;
    let initialized = false;

    function getEls() {
        return {
            openButton: documentRef.getElementById('btn-blueprint-library'),
            modal: documentRef.getElementById('blueprint-library-modal'),
            closeButton: documentRef.getElementById('btn-close-blueprint-library'),
            saveSelectionButton: documentRef.getElementById('btn-save-selection-blueprint'),
            exportAllButton: documentRef.getElementById('btn-export-all-blueprints'),
            importButton: documentRef.getElementById('btn-import-blueprints'),
            importFileInput: documentRef.getElementById('blueprint-import-file-input'),
            count: documentRef.getElementById('blueprint-library-count'),
            search: documentRef.getElementById('blueprint-library-search'),
            clearSearch: documentRef.getElementById('btn-clear-blueprint-search'),
            tagBar: documentRef.getElementById('blueprint-library-tags'),
            grid: documentRef.getElementById('blueprint-library-grid'),
            editor: documentRef.getElementById('blueprint-editor'),
            editorTitle: documentRef.getElementById('blueprint-editor-title'),
            nameInput: documentRef.getElementById('blueprint-name-input'),
            descInput: documentRef.getElementById('blueprint-desc-input'),
            tagsInput: documentRef.getElementById('blueprint-tags-input'),
            saveEditorButton: documentRef.getElementById('btn-save-blueprint-editor'),
            cancelEditorButton: documentRef.getElementById('btn-cancel-blueprint-editor')
        };
    }

    async function apiJson(url, options = {}) {
        const response = await fetchRef(url, {
            cache: 'no-store',
            ...options,
            headers: {
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                ...(options.headers || {})
            }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(data?.error || `请求失败 (${response.status})`);
        }
        return data;
    }

    function listBlueprints(args) {
        return apiJson(`${API_BASE}?${new URLSearchParams(args)}`);
    }

    async function getBlueprint(blueprintId, publicIds = false) {
        const url = `${API_BASE}/${encodeURIComponent(blueprintId)}`;
        return (await apiJson(publicIds ? url + '?publicIds=1' : url)).blueprint;
    }

    async function loadBlueprints() {
        const data = await listBlueprints({ limit: 100 });
        blueprints = Array.isArray(data.blueprints) ? data.blueprints : [];
        loadedOnce = true;
        renderLibrary();
        return blueprints;
    }

    function getCachedBlueprints() {
        return blueprints.slice();
    }

    function hasSaveableSelection() {
        return Boolean(
            (state.selectedNodes && state.selectedNodes.size > 0)
            || (state.selectedGroupId && state.groups?.has(state.selectedGroupId))
        );
    }

    function resolveCurrentSelectionSource(explicitSource = null) {
        if (explicitSource?.sourceKind === 'group' && explicitSource.sourceGroupId) {
            return { sourceKind: 'group', sourceGroupId: explicitSource.sourceGroupId };
        }
        if (explicitSource?.sourceKind === 'selection' && explicitSource.selectedNodeIds?.length) {
            return {
                sourceKind: 'selection',
                selectedNodeIds: explicitSource.selectedNodeIds,
                selectedNoteIds: explicitSource.selectedNoteIds || []
            };
        }
        if (state.selectedGroupId && state.groups?.has(state.selectedGroupId)) {
            return { sourceKind: 'group', sourceGroupId: state.selectedGroupId };
        }
        const selectedNodeIds = Array.from(state.selectedNodes || []).filter(id => state.nodes.has(id));
        const selectedNoteIds = state.selectedNoteId && state.notes?.has(state.selectedNoteId)
            ? [state.selectedNoteId]
            : [];
        if (selectedNodeIds.length > 0) {
            return { sourceKind: 'selection', selectedNodeIds, selectedNoteIds };
        }
        return null;
    }

    function extractGraphFromCanvas(source = null) {
        const resolved = resolveCurrentSelectionSource(source);
        if (!resolved) {
            throw new Error('请先在画布上选中至少一个节点或一个节点分组。');
        }
        const serializedNodes = nodeSerializer.serializeNodes();
        const serializedGroups = Array.from(state.groups?.values?.() || []).map(serializeGroupRecord);
        const serializedNotes = Array.from(state.notes?.values?.() || []).map(serializeNoteRecord);
        return extractSubflowBlueprintGraph({
            nodes: serializedNodes,
            connections: state.connections || [],
            groups: serializedGroups,
            notes: serializedNotes,
            ...resolved
        });
    }

    async function saveSelectionAsBlueprint({ name, description = '', tags = [], source = null } = {}) {
        const graph = extractGraphFromCanvas(source);
        const normalizedName = String(name || '').trim();
        if (!normalizedName) throw new Error('请输入工作流片段名称。');
        const data = await apiJson(API_BASE, {
            method: 'POST',
            body: JSON.stringify({
                name: normalizedName,
                description: String(description || '').trim(),
                tags: Array.isArray(tags) ? tags : parseTagsInput(tags),
                graph
            })
        });
        await loadBlueprints();
        showToast(`已保存工作流片段「${data.blueprint.name}」`, 'success');
        return data.blueprint;
    }

    async function updateBlueprintMeta(id, { name, description = '', tags = [] } = {}) {
        const normalizedName = String(name || '').trim();
        if (!normalizedName) throw new Error('请输入工作流片段名称。');
        const data = await apiJson(`${API_BASE}/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: JSON.stringify({
                name: normalizedName,
                description: String(description || '').trim(),
                tags: Array.isArray(tags) ? tags : parseTagsInput(tags)
            })
        });
        await loadBlueprints();
        showToast(`已更新工作流片段「${data.blueprint.name}」`, 'success');
        return data.blueprint;
    }

    async function overwriteBlueprintFromSelection(id, source = null) {
        const graph = extractGraphFromCanvas(source);
        const data = await apiJson(`${API_BASE}/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: JSON.stringify({ graph })
        });
        await loadBlueprints();
        showToast(`已用当前选区覆盖更新「${data.blueprint.name}」`, 'success');
        return data.blueprint;
    }

    async function deleteBlueprint(id) {
        const target = blueprints.find(bp => bp.id === id);
        if (!target || !await confirmAction({
            documentRef, title: '删除工作流片段', message: `确定删除工作流片段「${target.name}」吗？`,
            note: '已插入到画布中的节点不会受影响。', confirmLabel: '删除', danger: true
        })) return false;
        await apiJson(`${API_BASE}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        await loadBlueprints();
        showToast('已删除工作流片段', 'info');
        return true;
    }

    function attachModelWarningBadge(nodeId, warningText) {
        const node = state.nodes.get(nodeId);
        if (!node?.el || !warningText) return;
        node.data.blueprintModelWarning = warningText;
        let badge = node.el.querySelector('.blueprint-model-warning-badge');
        if (!badge) {
            badge = documentRef.createElement('div');
            badge.className = 'blueprint-model-warning-badge';
            badge.setAttribute('role', 'status');
            const header = node.el.querySelector('.node-header');
            if (header) header.insertAdjacentElement('afterend', badge);
            else node.el.prepend(badge);
        }
        badge.textContent = `⚠ ${warningText}`;
        badge.title = warningText;
        const fields = ['apiconfig', 'provider'].map(key => documentRef.getElementById(`${nodeId}-${key}`));
        function recheck() {
            if (getNodeModelConfigurationIssue({ state, node, documentRef })) return;
            delete node.data.blueprintModelWarning;
            badge.remove();
            for (const field of fields) field?.removeEventListener('change', recheck);
        }
        for (const field of fields) field?.addEventListener('change', recheck);
    }

    function getViewportCenterCanvasPoint() {
        const rect = canvasContainer?.getBoundingClientRect?.();
        if (rect && viewportApi?.screenToCanvas) {
            return viewportApi.screenToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2);
        }
        return { x: 140, y: 140 };
    }

    function expandBlueprint(blueprint, { anchor = null, exactAnchor = false } = {}) {
        if (!blueprint?.graph) throw new Error('找不到指定的工作流片段。');

        const existingNodes = Array.from(state.nodes.values()).map(node => ({
            id: node.id,
            x: node.x,
            y: node.y,
            width: node.width || node.el?.offsetWidth || 260,
            height: node.height || node.el?.offsetHeight || 160
        }));
        const targetAnchor = anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y)
            ? anchor
            : getViewportCenterCanvasPoint();

        return expandSubflowBlueprintGraph({
            graph: blueprint.graph,
            anchor: targetAnchor,
            exactAnchor,
            existingNodes,
            models: state.models || [],
            providers: state.providers || []
        });
    }

    function addExpandedGraph(expanded) {
        const orgApi = getCanvasOrgApi?.();
        selectionApi.clearSelection();
        orgApi?.clearSelection?.();

        const insertedNodeIds = [];
        for (const nodeSpec of expanded.nodes) {
            const { id, type, x, y, blueprintModelWarning, ...restData } = nodeSpec;
            const createdId = addNode(type, x, y, { ...restData, id }, true);
            if (createdId && state.nodes.has(createdId)) {
                insertedNodeIds.push(createdId);
                if (blueprintModelWarning) {
                    attachModelWarningBadge(createdId, blueprintModelWarning);
                }
            }
        }

        const insertedSet = new Set(insertedNodeIds);
        for (const edge of expanded.connections) {
            if (!insertedSet.has(edge.from.nodeId) || !insertedSet.has(edge.to.nodeId)) continue;
            state.connections.push({ ...edge });
        }

        for (const note of expanded.notes) {
            if (orgApi?.addNoteRecordDirect) {
                orgApi.addNoteRecordDirect(note);
            } else {
                state.notes?.set(note.id, note);
            }
        }

        const insertedGroupIds = [];
        for (const group of expanded.groups) {
            if (orgApi?.addGroupRecordDirect) {
                orgApi.addGroupRecordDirect(group);
            } else {
                state.groups?.set(group.id, group);
            }
            insertedGroupIds.push(group.id);
        }

        orgApi?.syncMemberVisibility?.();
        orgApi?.refreshAllAnchorBadges?.();
        updateAllConnections();
        updatePortStyles();
        onConnectionsChanged({ addedNodeIds: insertedNodeIds });

        // Auto-select newly inserted entities
        if (insertedGroupIds.length === 1 && orgApi?.selectGroup) {
            orgApi.selectGroup(insertedGroupIds[0]);
        }
        if (insertedNodeIds.length > 0) {
            selectionApi.setSelection(insertedNodeIds);
        }

        return { insertedNodeIds, insertedGroupIds };
    }

    function applyBlueprint(expanded, isCurrent) {
        return applyCanvasBatch(() => {
            if (!isCurrent()) throw new Error('工作流已变化，请重新插入。');
            const inserted = addExpandedGraph(expanded);
            if (inserted.insertedNodeIds.length !== expanded.nodes.length) throw new Error('片段节点创建失败。');
            return inserted;
        });
    }

    async function insertBlueprint(blueprintId, options) {
        const workflowId = getWorkflowId();
        const isCurrent = () => getWorkflowId() === workflowId;
        let blueprint, expanded, inserted;
        try {
            blueprint = await getBlueprint(blueprintId);
            if (!isCurrent()) throw new Error('工作流已变化，请重新插入。');
            validateBlueprintGraph(blueprint.graph);
            expanded = expandBlueprint(blueprint, options);
            inserted = await applyBlueprint(expanded, isCurrent);
            const index = recentIds.indexOf(blueprintId);
            if (index >= 0) recentIds.splice(index, 1);
            recentIds.unshift(blueprintId);
            if (recentIds.length > 5) recentIds.pop();
        } catch (error) {
            showToast(error.message || '工作流片段插入失败', 'error');
            return null;
        }
        const { insertedNodeIds, insertedGroupIds } = inserted;

        // Non-blocking summary toast
        const notices = [];
        if (expanded.degradedNodes.length > 0) {
            const names = expanded.degradedNodes.slice(0, 3).map(item => item.title).join('、');
            const more = expanded.degradedNodes.length > 3 ? ` 等 ${expanded.degradedNodes.length} 个节点` : '';
            notices.push(`${names}${more} 的原选择不可用，请检查供应商与模型`);
        }
        if (expanded.unboundFileNodeIds.length > 0) {
            notices.push(`${expanded.unboundFileNodeIds.length} 个文件导入节点待定位原文件`);
        }
        if (notices.length > 0) {
            showToast(`已插入「${blueprint.name}」（${notices.join('；')}）`, 'warning');
        } else {
            showToast(`已插入工作流片段「${blueprint.name}」（${insertedNodeIds.length} 个节点）`, 'success');
        }

        return {
            blueprintId: blueprint.id,
            nodeIds: insertedNodeIds,
            groupIds: insertedGroupIds,
            noteIds: expanded.notes.map(n => n.id),
            degradedNodes: expanded.degradedNodes,
            unboundFileNodeIds: expanded.unboundFileNodeIds
        };
    }

    async function exportBlueprints(ids = null) {
        const bundle = await apiJson(`${API_BASE}/export`, {
            method: 'POST',
            body: JSON.stringify(ids ? { ids } : {})
        });
        if (!bundle.blueprints?.length) {
            showToast('当前没有可导出的工作流片段', 'warning');
            return bundle;
        }
        const filename = ids?.length === 1
            ? `cainflow-blueprint-${bundle.blueprints[0].name.replace(/[\\/:*?"<>|]/g, '_')}.json`
            : `cainflow-blueprints-${new Date().toISOString().slice(0, 10)}.json`;
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = documentRef.createElement('a');
        link.href = url;
        link.download = filename;
        documentRef.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast(`已导出 ${bundle.blueprints.length} 个脱敏工作流片段`, 'success');
        return bundle;
    }

    async function importBlueprintsFromText(jsonText) {
        // Validate client-side first for fast clear errors, then persist via backend safe-merge
        const parsed = parseBlueprintImportBundle(jsonText);
        const payload = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
        const result = await apiJson(`${API_BASE}/import`, {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        await loadBlueprints();
        const extra = result.renamedCount > 0 ? `（${result.renamedCount} 项同名已安全后缀合并）` : '';
        showToast(`已导入 ${result.added?.length || parsed.length} 个工作流片段${extra}`, 'success');
        return result;
    }

    function openEditor(mode, { blueprint = null, source = null } = {}) {
        const els = getEls();
        if (!els.editor) return;
        editorMode = mode;
        editingBlueprintId = blueprint?.id || null;
        pendingSaveSource = source;
        if (mode === 'create') {
            const resolved = resolveCurrentSelectionSource(source);
            const groupTitle = resolved?.sourceKind === 'group'
                ? state.groups?.get(resolved.sourceGroupId)?.title
                : '';
            els.editorTitle.textContent = '保存为工作流片段';
            els.nameInput.value = groupTitle || `工作流片段 ${blueprints.length + 1}`;
            els.descInput.value = '';
            els.tagsInput.value = '';
        } else if (mode === 'edit' && blueprint) {
            els.editorTitle.textContent = '编辑工作流片段元信息';
            els.nameInput.value = blueprint.name || '';
            els.descInput.value = blueprint.description || '';
            els.tagsInput.value = (blueprint.tags || []).join(', ');
        }
        els.editor.classList.remove('hidden');
        els.nameInput?.focus();
        els.nameInput?.select?.();
    }

    function closeEditor() {
        const els = getEls();
        editorMode = null;
        editingBlueprintId = null;
        pendingSaveSource = null;
        els.editor?.classList.add('hidden');
    }

    async function submitEditor() {
        const els = getEls();
        const name = els.nameInput?.value?.trim() || '';
        const description = els.descInput?.value?.trim() || '';
        const tags = parseTagsInput(els.tagsInput?.value || '');
        if (!name) {
            showToast('请输入工作流片段名称', 'warning');
            els.nameInput?.focus();
            return;
        }
        try {
            if (editorMode === 'create') {
                await saveSelectionAsBlueprint({ name, description, tags, source: pendingSaveSource });
            } else if (editorMode === 'edit' && editingBlueprintId) {
                await updateBlueprintMeta(editingBlueprintId, { name, description, tags });
            }
            closeEditor();
        } catch (error) {
            showToast(error.message || '保存工作流片段失败', 'error');
        }
    }

    function renderLibrary() {
        const els = getEls();
        if (!els.grid) return;

        if (els.count) els.count.textContent = String(blueprints.length);
        if (els.saveSelectionButton) {
            els.saveSelectionButton.disabled = !hasSaveableSelection();
        }
        if (els.exportAllButton) {
            els.exportAllButton.disabled = blueprints.length === 0;
        }

        // Render tag filter pills
        if (els.tagBar) {
            const allTags = [...new Set(blueprints.flatMap(bp => bp.tags || []))].slice(0, 20);
            els.tagBar.innerHTML = '';
            if (allTags.length > 0) {
                const addChip = (label, value) => {
                    const btn = documentRef.createElement('button');
                    btn.type = 'button';
                    btn.className = `blueprint-tag-chip${activeTag === value ? ' is-active' : ''}`;
                    btn.dataset.blueprintTag = value;
                    btn.textContent = label;
                    btn.addEventListener('click', () => {
                        activeTag = activeTag === value ? '' : value;
                        renderLibrary();
                    });
                    els.tagBar.appendChild(btn);
                };
                addChip('全部', '');
                allTags.forEach(tag => addChip(`#${tag}`, tag));
                els.tagBar.classList.remove('hidden');
            } else {
                els.tagBar.classList.add('hidden');
            }
        }

        const needle = searchQuery.trim().toLowerCase();
        const filtered = blueprints.filter(bp => {
            if (activeTag && !(bp.tags || []).includes(activeTag)) return false;
            if (!needle) return true;
            const text = `${bp.name}\n${bp.description || ''}\n${(bp.tags || []).join(' ')}`.toLowerCase();
            return text.includes(needle);
        });

        els.grid.innerHTML = '';
        if (!filtered.length) {
            const empty = documentRef.createElement('div');
            empty.className = 'blueprint-library-empty';
            empty.textContent = blueprints.length
                ? '没有匹配当前搜索条件的工作流片段。'
                : '还没有保存的工作流片段。可在画布选中节点或右键节点分组后选择「保存为工作流片段」。';
            els.grid.appendChild(empty);
            return;
        }

        const canOverwrite = hasSaveableSelection();
        for (const bp of filtered) {
            const card = documentRef.createElement('article');
            card.className = 'blueprint-card';
            card.dataset.blueprintId = bp.id;

            const header = documentRef.createElement('div');
            header.className = 'blueprint-card-header';
            const title = documentRef.createElement('h3');
            title.className = 'blueprint-card-title';
            title.textContent = String(bp.name || '');
            header.appendChild(title);
            card.appendChild(header);

            if (bp.description) {
                const desc = documentRef.createElement('p');
                desc.className = 'blueprint-card-desc';
                desc.textContent = String(bp.description);
                card.appendChild(desc);
            }

            const badgesEl = documentRef.createElement('div');
            badgesEl.className = 'blueprint-card-badges';
            for (const label of formatSummaryBadges(bp.summary)) {
                const span = documentRef.createElement('span');
                span.className = 'blueprint-summary-badge';
                span.textContent = label;
                badgesEl.appendChild(span);
            }
            card.appendChild(badgesEl);

            const typesText = formatNodeTypesSummary(bp.summary?.nodeTypes);
            if (typesText) {
                const typesEl = documentRef.createElement('div');
                typesEl.className = 'blueprint-card-types';
                typesEl.textContent = typesText;
                card.appendChild(typesEl);
            }

            if (bp.tags?.length) {
                const tagsEl = documentRef.createElement('div');
                tagsEl.className = 'blueprint-card-tags';
                for (const tag of bp.tags) {
                    const span = documentRef.createElement('span');
                    span.className = 'blueprint-card-tag';
                    span.textContent = `#${tag}`;
                    tagsEl.appendChild(span);
                }
                card.appendChild(tagsEl);
            }

            const actions = documentRef.createElement('div');
            actions.className = 'blueprint-card-actions';

            const addActionBtn = (label, action, className = 'btn btn-ghost', disabled = false) => {
                const btn = documentRef.createElement('button');
                btn.type = 'button';
                btn.className = className;
                btn.dataset.blueprintAction = action;
                btn.dataset.blueprintId = bp.id;
                btn.textContent = label;
                btn.disabled = disabled;
                actions.appendChild(btn);
            };
            addActionBtn('插入画布', 'insert', 'btn btn-primary');
            addActionBtn('编辑', 'edit', 'btn btn-secondary');
            addActionBtn('用选区更新', 'overwrite', 'btn btn-ghost', !canOverwrite);
            addActionBtn('导出', 'export-one', 'btn btn-ghost');
            addActionBtn('删除', 'delete', 'btn btn-danger');
            card.appendChild(actions);
            els.grid.appendChild(card);
        }
    }

    async function openLibrary({ mode = null, source = null } = {}) {
        const els = getEls();
        if (!els.modal) return;
        els.modal.classList.remove('hidden');
        try {
            await loadBlueprints();
        } catch (error) {
            showToast(error.message || '加载工作流片段库失败', 'error');
        }
        if (mode === 'create') {
            openEditor('create', { source });
        } else {
            closeEditor();
            els.search?.focus();
        }
    }

    function closeLibrary() {
        const els = getEls();
        closeEditor();
        els.modal?.classList.add('hidden');
    }

    async function openSaveDialog(source = null) {
        if (!resolveCurrentSelectionSource(source)) {
            showToast('请先选中节点或节点分组后再保存为工作流片段', 'warning');
            return;
        }
        await openLibrary({ mode: 'create', source });
    }

    function init() {
        if (initialized) return;
        initialized = true;
        const els = getEls();

        els.openButton?.addEventListener('click', () => {
            els.openButton.closest('details')?.removeAttribute('open');
            void openLibrary();
        });
        els.closeButton?.addEventListener('click', closeLibrary);
        els.modal?.addEventListener('click', (event) => {
            if (event.target === els.modal) closeLibrary();
        });
        if (els.modal) {
            getSurfaceCoordinator(documentRef)?.registerEscape?.(els.modal, (event) => {
                if (els.modal.classList.contains('hidden')) return;
                event?.preventDefault?.();
                event?.stopPropagation?.();
                if (editorMode) closeEditor();
                else closeLibrary();
            });
        }
        els.saveSelectionButton?.addEventListener('click', () => openEditor('create'));
        els.exportAllButton?.addEventListener('click', () => void exportBlueprints(null));
        els.importButton?.addEventListener('click', () => els.importFileInput?.click());
        els.importFileInput?.addEventListener('change', async (event) => {
            const file = event.target?.files?.[0];
            if (!file) return;
            try {
                const text = await file.text();
                await importBlueprintsFromText(text);
            } catch (error) {
                showToast(error.message || '导入工作流片段失败', 'error');
            } finally {
                event.target.value = '';
            }
        });

        els.search?.addEventListener('input', () => {
            searchQuery = els.search.value || '';
            renderLibrary();
        });
        els.clearSearch?.addEventListener('click', () => {
            searchQuery = '';
            activeTag = '';
            if (els.search) els.search.value = '';
            renderLibrary();
        });

        els.saveEditorButton?.addEventListener('click', () => void submitEditor());
        els.cancelEditorButton?.addEventListener('click', closeEditor);
        els.nameInput?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                void submitEditor();
            }
        });

        els.grid?.addEventListener('click', async (event) => {
            const btn = event.target?.closest?.('[data-blueprint-action]');
            if (!btn || btn.disabled) return;
            const action = btn.dataset.blueprintAction;
            const id = btn.dataset.blueprintId;
            if (!id) return;
            try {
                if (action === 'insert') {
                    closeLibrary();
                    await insertBlueprint(id);
                } else if (action === 'edit') {
                    const bp = blueprints.find(item => item.id === id);
                    if (bp) openEditor('edit', { blueprint: bp });
                } else if (action === 'overwrite') {
                    await overwriteBlueprintFromSelection(id);
                } else if (action === 'export-one') {
                    await exportBlueprints([id]);
                } else if (action === 'delete') {
                    await deleteBlueprint(id);
                }
            } catch (error) {
                showToast(error.message || '工作流片段操作失败', 'error');
            }
        });

        // Pre-warm cache quietly so command palette and context menu have blueprints ready
        if (!loadedOnce) {
            void loadBlueprints().catch(() => {});
        }
    }

    return {
        init,
        automation: {
            listBlueprints: args => listBlueprints({ ...args, publicIds: 1 }),
            getBlueprint: ({ blueprintId }) => getBlueprint(blueprintId, true),
            saveSelectionAsBlueprint, expandBlueprint, applyBlueprint
        },
        loadBlueprints,
        getCachedBlueprints,
        getRecentBlueprints,
        openLibrary,
        closeLibrary,
        openSaveDialog,
        saveSelectionAsBlueprint,
        updateBlueprintMeta,
        overwriteBlueprintFromSelection,
        deleteBlueprint,
        insertBlueprint,
        exportBlueprints,
        importBlueprintsFromText,
        hasSaveableSelection
    };
}
