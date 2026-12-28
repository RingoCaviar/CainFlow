/**
 * 全局命令面板（Ctrl+K / Cmd+K）与画布快速跳转。
 * 复用节点别名词表、表面协调器模态层、画布聚焦定位与工作流管理器。
 */
import { packageActions } from '../workflow/workflow-package-actions.js';
import { getNodeSearchAliases, listNodeDefinitions } from '../../nodes/registry.js';
import {
    canEnableNodeBypass,
    canEnableNodeFreeze,
    getNodeExecutionMode,
    NODE_EXECUTION_MODES,
    supportsNodeFreeze
} from '../../nodes/execution-mode.js';
import { getSurfaceCoordinator } from './surface-coordinator.js';
import { runToNodesLabel } from './canvas-run-scope.js';

const RECENT_COMMANDS_STORAGE_KEY = 'cainflow.commandPalette.recentIds';
const MAX_RECENT_COMMANDS = 5;
const BLOCKING_MODAL_SELECTOR = [
    '.modal-overlay:not(.hidden)',
    '.modal.active',
    '.fullscreen-overlay:not(.hidden)',
    '.history-fullscreen-overlay:not(.hidden)',
    '.history-download-progress[open]',
    '.painter-overlay:not(.hidden)',
    '.image-compare-advanced-overlay:not(.hidden)',
    '.camera-control-editor-overlay:not(.hidden)',
    '.dialog-style-1:not(.hidden)',
    '.reference-image-count-dialog:not(.hidden)',
    '.provider-models-dialog:not(.hidden)',
    '.api-settings-help-dialog:not(.hidden)'
].join(', ');

const CATEGORY_BADGES = Object.freeze({
    context: '上下文',
    node: '节点',
    create: '创建',
    workflow: '工作流',
    action: '动作'
});

function tokenizeQuery(raw) {
    return String(raw || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
}

export function scoreCommandItem(item, tokens) {
    if (!tokens.length) return 1;
    const title = String(item.title || '').toLocaleLowerCase();
    const aliases = (item.aliases || []).map(a => String(a || '').toLocaleLowerCase());
    const subtitle = String(item.subtitle || '').toLocaleLowerCase();
    const keywords = String(item.keywords || '').toLocaleLowerCase();
    const combined = `${title} ${aliases.join(' ')} ${subtitle} ${keywords}`;
    if (!tokens.every(token => combined.includes(token))) return 0;

    let score = 0;
    for (const token of tokens) {
        if (title.startsWith(token) || aliases.some(a => a.startsWith(token))) {
            score += 300;
        } else if (title.includes(token) || aliases.some(a => a.includes(token))) {
            score += 200;
        } else {
            score += 100;
        }
    }
    return score;
}

function getNodePromptSnippet(node, documentRef) {
    const raw = documentRef?.getElementById?.(`${node.id}-prompt`)?.value
        ?? documentRef?.getElementById?.(`${node.id}-text`)?.value
        ?? node.data?.prompt
        ?? node.data?.text
        ?? '';
    const trimmed = String(raw || '').replace(/\s+/g, ' ').trim();
    return trimmed.length > 60 ? `${trimmed.slice(0, 60)}…` : trimmed;
}

export function createCommandPalette({
    recentStorage,
    state,
    canvasContainer,
    viewportApi,
    getVisibleCenterPoint = null,
    addNode,
    focusCanvasNode,
    zoomToFit,
    runWorkflow,
    stopWorkflow,
    undo,
    redo,
    exportWorkflow,
    importWorkflow,
    copySelectedNode,
    removeSelectedNodes,
    renameNodePrompt,
    toggleNodesEnabled,
    toggleNodesExecutionMode,
    listWorkflowNames,
    getActiveWorkflowName,
    openWorkflow,
    createNewWorkflow,
    getThemes = () => [],
    applyTheme = () => {},
    openHistoryPanel = () => {},
    openAgentPanel = () => {},
    openSettingsModal = () => {},
    openHelpPanel = () => {},
    getExtraSelectionCommands = () => [],
    getCanvasOrgApi = () => null,
    getBlueprintApi = () => null,
    showToast = () => {},
    documentRef = document
}) {
    const windowRef = documentRef.defaultView;
    const surfaces = getSurfaceCoordinator(documentRef);
    const definitions = listNodeDefinitions();

    let overlay = null;
    let dialog = null;
    let searchInput = null;
    let listEl = null;
    let isOpen = false;
    let previousFocus = null;
    let renderedItems = [];
    let activeIndex = 0;
    let workflowNames = [];
    let workflowRequestSerial = 0;
    let recentIds = loadRecentIds();

    function loadRecentIds() {
        try {
            const raw = (recentStorage ?? windowRef?.localStorage)?.getItem(RECENT_COMMANDS_STORAGE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string').slice(0, MAX_RECENT_COMMANDS) : [];
        } catch {
            return [];
        }
    }

    function recordRecent(commandId) {
        if (!commandId) return;
        const idx = recentIds.indexOf(commandId);
        if (idx >= 0) recentIds.splice(idx, 1);
        recentIds.unshift(commandId);
        recentIds.length = Math.min(recentIds.length, MAX_RECENT_COMMANDS);
        try {
            (recentStorage ?? windowRef?.localStorage)?.setItem(RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(recentIds));
        } catch {
            // Ignore storage write errors.
        }
    }

    function hasBlockingModalOpen() {
        const top = surfaces?.topModal?.();
        if (top && top !== overlay) return true;
        const candidates = documentRef.querySelectorAll(BLOCKING_MODAL_SELECTOR);
        for (const el of candidates) {
            if (el === overlay) continue;
            if (el.isConnected && !el.hidden && !el.classList.contains('hidden')) {
                const style = windowRef?.getComputedStyle?.(el);
                if (!style || (style.display !== 'none' && style.visibility !== 'hidden')) {
                    return true;
                }
            }
        }
        return false;
    }

    function getViewportCenterCanvasPoint() {
        if (typeof getVisibleCenterPoint === 'function') {
            const point = getVisibleCenterPoint();
            if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) return point;
        }
        const rect = canvasContainer?.getBoundingClientRect?.();
        if (!rect) return { x: 200, y: 200 };
        return viewportApi.screenToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2);
    }

    function buildSelectionContextCommands() {
        const orgApi = getCanvasOrgApi?.();
        const commands = [];
        if (state.selectedGroupId && orgApi) {
            const group = orgApi.getGroupById(state.selectedGroupId);
            if (group) {
                commands.push({
                    id: `ctx:run-group:${group.id}`,
                    category: 'context',
                    title: `只运行该分组：${group.title}`,
                    aliases: ['分组', '运行分组', 'group', 'run'],
                    run: () => orgApi.runGroupOnly(group.id)
                });
                commands.push({
                    id: `ctx:toggle-group:${group.id}`,
                    category: 'context',
                    title: group.collapsed ? `展开分组：${group.title}` : `折叠分组：${group.title}`,
                    aliases: ['折叠', '展开', '分组', 'collapse', 'expand'],
                    run: () => orgApi.toggleGroupCollapsed(group.id)
                });
                commands.push({
                    id: `ctx:ungroup:${group.id}`,
                    category: 'context',
                    title: `解散分组：${group.title}`,
                    aliases: ['解散', '取消分组', 'ungroup'],
                    shortcut: 'Ctrl+Shift+G',
                    run: () => orgApi.ungroup(group.id)
                });
            }
        }
        const selectedIds = Array.from(state.selectedNodes || []).filter(id => state.nodes.has(id));
        if (!selectedIds.length) return commands;
        const selectedNodes = selectedIds.map(id => state.nodes.get(id)).filter(Boolean);
        const multi = selectedNodes.length > 1;
        if (orgApi) {
            commands.push({
                id: 'ctx:create-group-from-selection',
                category: 'context',
                title: '创建节点分组',
                aliases: ['建组', '分组', 'group'],
                shortcut: 'Ctrl+G',
                run: () => orgApi.createGroupFromSelection()
            });
        }

        if (!multi) {
            const node = selectedNodes[0];
            const mode = getNodeExecutionMode(node);
            const title = node.customTitle || node.defaultTitle || node.type;
            commands.push({
                id: 'ctx:run-single',
                category: 'context',
                title: `运行此节点：${title}`,
                aliases: ['运行', '执行', 'run'],
                run: () => runWorkflow?.({ mode: 'target-node', targetNodeId: node.id })
            });
            commands.push({
                id: 'ctx:locate-single',
                category: 'context',
                title: `定位到画布中心：${title}`,
                aliases: ['定位', '聚焦', 'focus'],
                run: () => focusCanvasNode?.(node.id, { selectOnFocus: true, zoomThreshold: 0.6, minZoom: 0.85, highlight: true })
            });
            commands.push({
                id: 'ctx:copy-single',
                category: 'context',
                title: '复制选中节点',
                aliases: ['复制', 'copy'],
                shortcut: 'Ctrl+C',
                run: () => copySelectedNode?.()
            });
            if (!node.isClone) {
                commands.push({
                    id: 'ctx:rename-single',
                    category: 'context',
                    title: '重命名选中节点',
                    aliases: ['重命名', '改名', 'rename'],
                    run: () => renameNodePrompt?.(node.id)
                });
            }
            if (canEnableNodeBypass(node).ok || mode === NODE_EXECUTION_MODES.BYPASS) {
                commands.push({
                    id: 'ctx:bypass-single',
                    category: 'context',
                    title: mode === NODE_EXECUTION_MODES.BYPASS ? '取消跳过 (Bypass)' : '跳过节点 (Bypass)',
                    aliases: ['跳过', 'bypass', '直通'],
                    shortcut: 'B',
                    run: () => toggleNodesExecutionMode?.([node.id], NODE_EXECUTION_MODES.BYPASS, node.id)
                });
            }
            if (supportsNodeFreeze(node.type)) {
                const isFrozen = mode === NODE_EXECUTION_MODES.FREEZE;
                const freezeCheck = canEnableNodeFreeze(node);
                if (isFrozen || freezeCheck.ok) {
                    commands.push({
                        id: 'ctx:freeze-single',
                        category: 'context',
                        title: isFrozen ? '解除结果锁定 (Freeze)' : '锁定结果 (Freeze)',
                        aliases: ['锁定', 'freeze', '固定'],
                        shortcut: 'L',
                        run: () => toggleNodesExecutionMode?.([node.id], NODE_EXECUTION_MODES.FREEZE, node.id)
                    });
                }
            }
            commands.push({
                id: 'ctx:disable-single',
                category: 'context',
                title: mode === NODE_EXECUTION_MODES.DISABLED ? '启用节点' : '停用节点 (Disabled)',
                aliases: ['停用', '禁用', '启用', 'disabled'],
                shortcut: 'M',
                run: () => toggleNodesEnabled?.([node.id], node.id)
            });
            commands.push({
                id: 'ctx:delete-single',
                category: 'context',
                title: '删除选中节点',
                aliases: ['删除', '移除', 'delete'],
                shortcut: 'Del',
                run: () => removeSelectedNodes?.()
            });
        } else {
            const count = selectedNodes.length;
            commands.push({
                id: 'ctx:run-batch',
                category: 'context',
                title: `批量运行所选 ${count} 个节点`,
                aliases: ['批量运行', '运行', 'run'],
                run: () => runWorkflow?.({ mode: 'selected-only', selectedNodeIds: selectedIds })
            });
            commands.push({
                id: 'ctx:run-to-selected',
                category: 'context',
                title: runToNodesLabel(count),
                aliases: ['运行到', '上游', 'run to'],
                run: () => runWorkflow?.({ mode: 'target-node', targetNodeIds: selectedIds })
            });
            commands.push({
                id: 'ctx:copy-batch',
                category: 'context',
                title: `批量复制所选 ${count} 个节点`,
                aliases: ['批量复制', '复制', 'copy'],
                shortcut: 'Ctrl+C',
                run: () => copySelectedNode?.()
            });
            commands.push({
                id: 'ctx:bypass-batch',
                category: 'context',
                title: `批量跳过所选 ${count} 个节点 (Bypass)`,
                aliases: ['批量跳过', '跳过', 'bypass'],
                shortcut: 'B',
                run: () => toggleNodesExecutionMode?.(selectedIds, NODE_EXECUTION_MODES.BYPASS)
            });
            commands.push({
                id: 'ctx:freeze-batch',
                category: 'context',
                title: `批量锁定所选 ${count} 个节点 (Freeze)`,
                aliases: ['批量锁定', '锁定', 'freeze'],
                shortcut: 'L',
                run: () => toggleNodesExecutionMode?.(selectedIds, NODE_EXECUTION_MODES.FREEZE)
            });
            commands.push({
                id: 'ctx:fit-selected',
                category: 'context',
                title: `适应所选 ${count} 个节点视图`,
                aliases: ['适应视图', '聚焦所选', 'fit'],
                shortcut: 'F',
                run: () => zoomToFit?.(selectedNodes)
            });
            commands.push({
                id: 'ctx:delete-batch',
                category: 'context',
                title: `批量删除所选 ${count} 个节点`,
                aliases: ['批量删除', '删除', 'delete'],
                shortcut: 'Del',
                run: () => removeSelectedNodes?.()
            });
        }

        const extra = getExtraSelectionCommands?.(selectedNodes) || [];
        for (const cmd of extra) {
            commands.push({ category: 'context', ...cmd });
        }
        return commands;
    }

    function buildCanvasNodeJumpCommands() {
        const items = [];
        for (const node of state.nodes.values()) {
            const displayTitle = node.customTitle || node.defaultTitle || node.type;
            const snippet = getNodePromptSnippet(node, documentRef);
            items.push({
                id: `node:${node.id}`,
                category: 'node',
                title: displayTitle,
                subtitle: snippet ? `${node.type} · ${snippet}` : node.type,
                aliases: [node.type, node.defaultTitle || '', ...getNodeSearchAliases(node.type)],
                keywords: snippet,
                run: () => {
                    focusCanvasNode?.(node.id, {
                        selectOnFocus: true,
                        zoomThreshold: 0.6,
                        minZoom: 0.85,
                        highlight: true
                    });
                }
            });
        }
        return items;
    }

    function buildCreateNodeCommands() {
        return definitions.map(def => ({
            id: `create:${def.type}`,
            category: 'create',
            title: `创建：${def.title}`,
            subtitle: def.type,
            aliases: [def.title, def.type, ...getNodeSearchAliases(def.type)],
            run: () => {
                const pos = getViewportCenterCanvasPoint();
                const created = addNode?.(def.type, pos.x, pos.y);
                if (!created) showToast?.('创建节点失败', 'error');
            }
        }));
    }

    function buildWorkflowCommands() {
        const activeName = getActiveWorkflowName?.() || '';
        const names = Array.from(new Set([
            ...(activeName ? [activeName] : []),
            ...(workflowNames || [])
        ])).filter(Boolean);
        const items = names.map(name => ({
            id: `workflow:open:${name}`,
            category: 'workflow',
            title: name,
            subtitle: name === activeName ? '当前工作流' : '切换工作流',
            badgeExtra: name === activeName ? '当前' : '',
            aliases: ['工作流', '切换工作流', 'workflow'],
            run: () => {
                if (name !== activeName) return openWorkflow?.(name);
            }
        }));
        items.push({
            id: 'workflow:new',
            category: 'workflow',
            title: '新建工作流',
            subtitle: '创建空白本地工作流',
            aliases: ['新建', '工作流', 'new workflow'],
            run: () => createNewWorkflow?.()
        });
        return items;
    }

    function buildGlobalActionCommands() {
        const orgApi = getCanvasOrgApi?.();
        const groupRunActions = orgApi
            ? orgApi.getAllGroups().map((group) => ({
                id: `action:run-group:${group.id}`,
                category: 'action',
                title: `只运行该分组：${group.title}`,
                aliases: ['只运行分组', '分组运行', 'group', group.title],
                run: () => orgApi.runGroupOnly(group.id)
            }))
            : [];
        const orgCreateActions = orgApi
            ? [
                {
                    id: 'action:create-sticky-note',
                    category: 'action',
                    title: '新建注释便签',
                    aliases: ['便签', '注释', 'note', 'sticky'],
                    run: () => orgApi.createNote()
                },
                {
                    id: 'action:create-node-group',
                    category: 'action',
                    title: '新建节点分组',
                    aliases: ['分组', '建组', 'group'],
                    shortcut: 'Ctrl+G',
                    run: () => orgApi.createGroupFromSelection({ allowEmpty: state.selectedNodes.size === 0 })
                }
            ]
            : [];
        const blueprintApi = getBlueprintApi?.();
        const blueprintActions = blueprintApi
            ? [
                {
                    id: 'action:open-blueprint-library',
                    category: 'action',
                    title: '打开工作流片段库',
                    aliases: ['工作流片段', '片段库', '蓝图', 'blueprint', 'subflow'],
                    run: () => blueprintApi.openLibrary()
                },
                ...(blueprintApi.hasSaveableSelection?.()
                    ? [{
                        id: 'action:save-subflow-blueprint',
                        category: 'action',
                        title: state.selectedGroupId ? '将当前分组保存为工作流片段' : '将当前选区保存为工作流片段',
                        aliases: ['保存片段', '保存工作流片段', 'save blueprint', 'subflow'],
                        run: () => blueprintApi.openSaveDialog()
                    }]
                    : []),
                ...(blueprintApi.getCachedBlueprints?.() || []).map((bp) => ({
                    id: `action:insert-blueprint:${bp.id}`,
                    category: 'create',
                    title: `插入片段：${bp.name}`,
                    subtitle: bp.description || `${bp.summary?.nodeCount || 0} 节点`,
                    aliases: ['插入片段', '工作流片段', 'blueprint', bp.name, ...(bp.tags || [])],
                    run: () => blueprintApi.insertBlueprint(bp.id)
                }))
            ]
            : [];
        const actions = [
            ...orgCreateActions,
            ...groupRunActions,
            ...blueprintActions,
            {
                id: 'action:open-asset-kit',
                category: 'action',
                title: '打开素材夹',
                aliases: ['素材夹', '参考素材', 'asset kit'],
                run: () => {
                    if (!documentRef.getElementById('asset-kit-drawer').classList.contains('active')) {
                        documentRef.getElementById('btn-asset-kit').click();
                    }
                }
            },
            {
                id: 'action:open-workflow-snapshots',
                category: 'action',
                title: '打开工作流快照',
                aliases: ['工作流快照', '里程碑', 'snapshot'],
                run: () => documentRef.getElementById('btn-workflow-snapshots')?.click()
            },
            {
                id: 'action:create-workflow-snapshot',
                category: 'action',
                title: '创建工作流快照',
                aliases: ['保存快照', '新建里程碑', 'create snapshot'],
                run: () => {
                    documentRef.getElementById('btn-workflow-snapshots')?.click();
                    documentRef.getElementById('snapshot-name')?.focus();
                }
            },
            {
                id: 'action:run-workflow',
                category: 'action',
                title: state.isRunning ? '停止当前工作流' : '运行当前工作流',
                aliases: state.isRunning ? ['停止', '中断', 'stop'] : ['运行', '执行', 'run'],
                shortcut: state.isRunning ? '' : 'Ctrl+Enter',
                common: true,
                run: () => (state.isRunning ? stopWorkflow?.() : runWorkflow?.())
            },
            {
                id: 'action:zoom-fit',
                category: 'action',
                title: '适应画布',
                aliases: ['适应', '居中', '缩放', 'fit'],
                shortcut: 'F',
                common: true,
                run: () => zoomToFit?.(Array.from(state.nodes.values()))
            },
            {
                id: 'action:undo',
                category: 'action',
                title: '撤销上一步',
                aliases: ['撤销', '撤回', 'undo'],
                shortcut: 'Ctrl+Z',
                common: true,
                run: () => undo?.()
            },
            {
                id: 'action:redo',
                category: 'action',
                title: '重做上一步',
                aliases: ['重做', '恢复', 'redo'],
                shortcut: 'Ctrl+Y',
                common: true,
                run: () => redo?.()
            },
            {
                id: 'action:export-workflow',
                category: 'action',
                title: '导出当前工作流',
                aliases: ['导出', 'export'],
                shortcut: 'Ctrl+E',
                common: true,
                run: () => exportWorkflow?.()
            },
            {
                id: 'action:import-workflow',
                category: 'action',
                title: '导入工作流',
                aliases: ['导入', 'import'],
                shortcut: 'Ctrl+O',
                run: () => importWorkflow?.()
            },
            ...packageActions.map(({ id, title, alias }) => ({
                id: 'action:' + id, category: 'action', title, aliases: [alias],
                run: () => documentRef.getElementById('btn-' + id)?.click()
            })),
            {
                id: 'action:open-history',
                category: 'action',
                title: '打开生成历史',
                aliases: ['历史', '历史记录', 'history'],
                common: true,
                run: () => openHistoryPanel?.()
            },
            {
                id: 'action:open-agent',
                category: 'action',
                title: '打开 Agent 面板',
                aliases: ['agent', '助手', '智能体'],
                common: true,
                run: () => openAgentPanel?.()
            },
            {
                id: 'action:open-settings',
                category: 'action',
                title: '打开设置',
                aliases: ['设置', '模型设置', 'settings'],
                run: () => openSettingsModal?.()
            },
            {
                id: 'action:open-help',
                category: 'action',
                title: '打开操作帮助与快捷键',
                aliases: ['帮助', '快捷键', 'help'],
                run: () => openHelpPanel?.()
            }
        ];

        for (const theme of getThemes() || []) {
            actions.push({
                id: `action:theme:${theme.id}`,
                category: 'action',
                title: `切换主题：${theme.label || theme.name || theme.id}`,
                aliases: ['主题', '配色', 'theme', theme.id],
                run: () => applyTheme?.(theme.id)
            });
        }
        return actions;
    }

    function collectAllCommands() {
        return [
            ...buildSelectionContextCommands(),
            ...buildCanvasNodeJumpCommands(),
            ...buildCreateNodeCommands(),
            ...buildWorkflowCommands(),
            ...buildGlobalActionCommands()
        ];
    }

    async function executeItem(item) {
        if (!item) return;
        recordRecent(item.id);
        close({ restoreFocus: false });
        try {
            await item.run();
        } catch (error) {
            showToast?.(`执行命令失败：${error?.message || error}`, 'error');
        }
    }

    function updateHighlight() {
        const buttons = listEl?.querySelectorAll('.command-palette-item') || [];
        buttons.forEach((btn, idx) => {
            const active = idx === activeIndex;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', String(active));
        });
        const current = buttons[activeIndex];
        if (current) {
            searchInput.setAttribute('aria-activedescendant', current.id);
            current.scrollIntoView({ block: 'nearest' });
        } else {
            searchInput.removeAttribute('aria-activedescendant');
        }
    }

    function render() {
        if (!listEl) return;
        const query = searchInput?.value || '';
        const tokens = tokenizeQuery(query);
        const all = collectAllCommands();
        listEl.replaceChildren();
        renderedItems = [];

        const appendGroup = (groupTitle, items) => {
            if (!items.length) return;
            const group = documentRef.createElement('div');
            group.className = 'command-palette-group';
            group.setAttribute('role', 'group');
            group.setAttribute('aria-label', groupTitle);
            if (groupTitle) {
                const heading = documentRef.createElement('div');
                heading.className = 'command-palette-group-title';
                heading.textContent = groupTitle;
                group.append(heading);
            }
            for (const item of items) {
                const idx = renderedItems.length;
                const btn = documentRef.createElement('button');
                btn.type = 'button';
                btn.className = 'command-palette-item';
                btn.id = `command-palette-option-${idx}`;
                btn.dataset.commandId = item.id;
                btn.dataset.category = item.category;
                btn.setAttribute('role', 'option');

                const main = documentRef.createElement('span');
                main.className = 'command-palette-item-main';
                const titleEl = documentRef.createElement('span');
                titleEl.className = 'command-palette-item-title';
                titleEl.textContent = item.title;
                main.append(titleEl);
                if (item.subtitle) {
                    const subEl = documentRef.createElement('span');
                    subEl.className = 'command-palette-item-subtitle';
                    subEl.textContent = item.subtitle;
                    main.append(subEl);
                }

                const meta = documentRef.createElement('span');
                meta.className = 'command-palette-item-meta';
                if (item.badgeExtra) {
                    const currentBadge = documentRef.createElement('span');
                    currentBadge.className = 'command-palette-badge command-palette-badge--current';
                    currentBadge.textContent = item.badgeExtra;
                    meta.append(currentBadge);
                }
                const typeBadge = documentRef.createElement('span');
                typeBadge.className = `command-palette-badge command-palette-badge--${item.category}`;
                typeBadge.textContent = CATEGORY_BADGES[item.category] || item.category;
                meta.append(typeBadge);
                if (item.shortcut) {
                    const kbd = documentRef.createElement('kbd');
                    kbd.className = 'command-palette-kbd';
                    kbd.textContent = item.shortcut;
                    meta.append(kbd);
                }

                btn.append(main, meta);
                btn.addEventListener('click', () => executeItem(item));
                btn.addEventListener('mouseenter', () => {
                    activeIndex = idx;
                    updateHighlight();
                });
                group.append(btn);
                renderedItems.push(item);
            }
            listEl.append(group);
        };

        if (!tokens.length) {
            const seen = new Set();
            const contextItems = all.filter(item => item.category === 'context');
            contextItems.forEach(item => seen.add(item.id));
            appendGroup('选中节点上下文', contextItems);

            const byId = new Map(all.map(item => [item.id, item]));
            const recentItems = recentIds
                .map(id => byId.get(id))
                .filter(item => item && !seen.has(item.id));
            recentItems.forEach(item => seen.add(item.id));
            appendGroup('最近执行', recentItems);

            const commonActions = all.filter(item => item.common && !seen.has(item.id));
            appendGroup('常用画布动作', commonActions);
        } else {
            const scored = all
                .map(item => ({ item, score: scoreCommandItem(item, tokens) }))
                .filter(entry => entry.score > 0)
                .sort((a, b) => b.score - a.score);
            appendGroup('搜索结果', scored.map(entry => entry.item));
        }

        if (!renderedItems.length) {
            const empty = documentRef.createElement('div');
            empty.className = 'command-palette-empty';
            empty.setAttribute('role', 'status');
            empty.textContent = '没有匹配的命令、节点或工作流';
            listEl.append(empty);
        }

        activeIndex = 0;
        listEl.scrollTop = 0;
        updateHighlight();
    }

    function mount() {
        if (overlay) return;
        overlay = documentRef.createElement('div');
        overlay.id = 'command-palette-overlay';
        overlay.className = 'modal-overlay command-palette-overlay hidden';
        overlay.innerHTML = `
            <section class="command-palette-dialog" role="dialog" aria-modal="true" aria-label="命令面板">
                <div class="command-palette-search-bar">
                    <svg class="command-palette-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                    </svg>
                    <input type="search" class="command-palette-input" role="combobox"
                        aria-label="搜索节点、命令、创建节点或工作流" aria-autocomplete="list"
                        aria-controls="command-palette-list" aria-expanded="true"
                        placeholder="输入节点名称、别名、工作流或命令…" autocomplete="off" />
                    <kbd class="command-palette-kbd">Esc</kbd>
                </div>
                <div class="command-palette-list" id="command-palette-list" role="listbox" aria-label="命令列表"></div>
                <footer class="command-palette-footer">
                    <span>↑ ↓ 选择</span><span>Enter 执行</span><span>Ctrl+K / Esc 关闭</span>
                </footer>
            </section>
        `;
        documentRef.body.append(overlay);
        dialog = overlay.querySelector('.command-palette-dialog');
        searchInput = overlay.querySelector('.command-palette-input');
        listEl = overlay.querySelector('.command-palette-list');

        overlay.addEventListener('mousedown', (event) => {
            if (event.target === overlay) {
                event.preventDefault();
                close({ restoreFocus: true });
            }
        });
        searchInput.addEventListener('input', () => {
            if (isOpen) render();
        });
        dialog.addEventListener('keydown', (event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close({ restoreFocus: true });
                return;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                event.stopPropagation();
                if (!renderedItems.length) return;
                activeIndex = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + renderedItems.length) % renderedItems.length;
                updateHighlight();
                return;
            }
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                executeItem(renderedItems[activeIndex]);
            }
        });

        surfaces?.registerEscape?.(overlay, (event) => {
            event?.preventDefault?.();
            event?.stopPropagation?.();
            close({ restoreFocus: true });
        });
    }

    function open() {
        if (isOpen) return;
        if (hasBlockingModalOpen()) return;
        mount();
        previousFocus = documentRef.activeElement;
        isOpen = true;
        recentIds = loadRecentIds();
        searchInput.value = '';
        overlay.classList.remove('hidden');
        render();
        searchInput.focus({ preventScroll: true });

        const serial = ++workflowRequestSerial;
        Promise.resolve(listWorkflowNames?.()).then((names) => {
            if (!isOpen || serial !== workflowRequestSerial) return;
            if (Array.isArray(names)) {
                workflowNames = names;
                render();
            }
        }).catch(() => {});
    }

    function close({ restoreFocus = true } = {}) {
        if (!isOpen) return;
        isOpen = false;
        overlay?.classList.add('hidden');
        const target = previousFocus;
        previousFocus = null;
        if (restoreFocus) {
            if (target?.isConnected && typeof target.focus === 'function' && !target.disabled && !target.closest?.('[inert]')) {
                target.focus({ preventScroll: true });
            } else {
                canvasContainer?.focus?.({ preventScroll: true });
            }
        }
    }

    function toggle() {
        if (isOpen) close({ restoreFocus: true });
        else open();
    }

    function handleGlobalKeydown(event) {
        if (event.isComposing || event.keyCode === 229) return;
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
            if (isOpen) {
                event.preventDefault();
                event.stopPropagation();
                close({ restoreFocus: true });
                return;
            }
            if (hasBlockingModalOpen()) return;
            event.preventDefault();
            event.stopPropagation();
            open();
        }
    }

    windowRef?.addEventListener('keydown', handleGlobalKeydown, true);

    return {
        open,
        close,
        toggle,
        isOpen: () => isOpen,
        destroy() {
            windowRef?.removeEventListener('keydown', handleGlobalKeydown, true);
            overlay?.remove();
        }
    };
}
