import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { confirmAction } from '../ui/app-dialogs.js';

export function createWorkflowSnapshotController({ getDocument, getWorkflowId, isRunning, restore, onDerived, showToast,
    documentRef = document, fetchRef = fetch, snapshotRequest }) {
    const el = id => documentRef.getElementById(id);
    const modal = el('workflow-snapshots-modal');
    const list = el('workflow-snapshot-list');
    const status = el('snapshot-status');
    let workflowId;
    let busy = false;

    async function request(action, args = {}, sourceId = workflowId) {
        if (snapshotRequest) return snapshotRequest(action, args, sourceId);
        const response = await fetchRef('/api/workflow-snapshots', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, workflowId: sourceId, ...args })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '快照操作失败。');
        return data.result;
    }

    function current() {
        if (getWorkflowId() !== workflowId) throw new Error('工作流已切换，请重新打开快照列表。');
        return getDocument();
    }

    async function applyRestore(sourceId, snapshotId, currentDocument, isCurrent, expectedHash) {
        if (!isCurrent()) throw new Error('工作流已切换，请重新查看快照差异。');
        if (isRunning()) throw new Error('工作流正在运行，请停止后再恢复。');
        const target = await request('get', { snapshotId }, sourceId);
        if (!isCurrent()) throw new Error('工作流已切换，请重新查看快照差异。');
        if (isRunning()) throw new Error('工作流正在运行，请停止后再恢复。');
        let protectedSignature;
        const signature = document => JSON.stringify({
            nodes: document.nodes, connections: document.connections,
            groups: document.groups, notes: document.notes, version: document.version
        });
        const verify = () => {
            if (!isCurrent() || signature(currentDocument()) !== protectedSignature) {
                throw new Error('画布内容已变化，请重新查看快照差异。');
            }
            if (isRunning()) throw new Error('工作流正在运行，请停止后再恢复。');
        };
        return restore(target.document, async () => {
            if (!isCurrent()) throw new Error('工作流已切换，请重新查看快照差异。');
            const document = currentDocument();
            protectedSignature = signature(document);
            await request('protect', { snapshotId, document, expectedHash }, sourceId);
            verify();
        }, verify);
    }

    const automation = {
        async dispatch(method, args, { context, isCurrent }) {
            const sourceId = context.workflowId;
            const active = () => isCurrent() && getWorkflowId() === sourceId;
            const currentDocument = () => {
                if (!active()) throw new Error('工作流已切换，请重新发起快照操作。');
                return getDocument();
            };
            if (method === 'prepare_restore_snapshot') {
                const page = await request('list_snapshots', {
                    snapshotId: args.snapshotId, document: currentDocument()
                }, sourceId);
                if (!active()) throw new Error('工作流已切换，请重新查看快照差异。');
                const item = page.snapshots[0];
                if (!item) throw new Error('找不到工作流快照。');
                return { ...item, apply: confirmed => {
                    const stillCurrent = () => confirmed() && getWorkflowId() === sourceId;
                    return applyRestore(sourceId, item.id, () => {
                        if (!stillCurrent()) throw new Error('工作流已切换，请重新查看快照差异。');
                        return getDocument();
                    }, stillCurrent, page.currentHash);
                } };
            }
            if (!['list_snapshots', 'create_snapshot', 'derive_snapshot'].includes(method)) throw new Error('未知的快照操作。');
            const document = currentDocument();
            const result = await request(method, { ...args, document }, sourceId);
            if (method === 'derive_snapshot') await onDerived(result);
            return result;
        }
    };

    function append(parent, tag, text, className) {
        const node = documentRef.createElement(tag);
        if (text) node.textContent = text;
        if (className) node.className = className;
        parent.append(node);
        return node;
    }

    async function perform(action) {
        if (busy) return;
        busy = true;
        try {
            status.textContent = action ? '' : '正在读取快照…';
            if (action) await action();
            await refresh();
        } catch (error) {
            status.textContent = error.message;
            showToast(error.message, 'warning');
        } finally { busy = false; }
    }

    async function refresh() {
        const data = await request('list', { document: current() });
        status.textContent = data.manualLimitReached ? '手动快照已达到 50 个，可以清理不再需要的里程碑。' : '';
        list.replaceChildren();
        if (!data.snapshots.length) append(list, 'p', '暂无快照');
        for (const item of data.snapshots) {
            const row = append(list, 'article', '', 'prompt-card');
            row.dataset.snapshotId = item.id;
            const name = append(row, 'input');
            name.value = item.name;
            name.setAttribute('aria-label', '快照名称');
            const description = append(row, 'input');
            description.value = item.description;
            description.setAttribute('aria-label', '快照备注');
            append(row, 'p', (item.kind === 'manual' ? '手动里程碑' : '自动保护') +
                ' · ' + new Date(item.createdAt).toLocaleString());
            append(row, 'p', `${item.summary.nodeCount} 个节点 · ${item.summary.connectionCount} 条连线 · ${item.summary.groupCount} 个分组 · ${item.summary.noteCount} 张便签 · ${item.summary.resultCount} 个结果`);
            append(row, 'p', `当前画布差异 · 新增 ${item.diff.added} · 删除 ${item.diff.removed} · 变更 ${item.diff.changed}`);
            const actions = append(row, 'div', '', 'prompt-library-actions');
            function button(label, click) {
                const node = append(actions, 'button', label, 'btn btn-secondary');
                node.type = 'button';
                node.addEventListener('click', click);
                return node;
            }
            button('保存名称及备注', () => perform(() => request('update', { snapshotId: item.id, name: name.value, description: description.value })));
            if (item.kind === 'auto_safety') button('转为手动快照', () => perform(() => request('update', { snapshotId: item.id, kind: 'manual' })));
            button('原地恢复', async () => {
                if (isRunning()) { status.textContent = '工作流正在运行，请停止后再恢复。'; return; }
                if (!await confirmAction({ documentRef, danger: true, title: '恢复工作流快照',
                    message: '将当前画布恢复到「' + item.name + '」。', note: '未归档改动将创建自动保护快照，本次恢复可撤销。',
                    confirmLabel: '确认恢复' })) return;
                void perform(async () => {
                    const sourceId = workflowId;
                    const restored = await applyRestore(sourceId, item.id, current,
                        () => workflowId === sourceId && getWorkflowId() === sourceId);
                    showToast(restored.missingCount ? '已恢复工作流快照，部分媒体缺失' : '已恢复工作流快照',
                        restored.missingCount ? 'warning' : 'success');
                });
            });
            const derivedName = append(row, 'input');
            derivedName.value = item.name.replace(/[\\/:*?"<>|]/g, '-') + ' 副本';
            derivedName.setAttribute('aria-label', '副本工作流名称');
            button('新建副本', () => perform(async () => {
                const result = await request('derive', { snapshotId: item.id, name: derivedName.value });
                await onDerived(result);
                showToast('已新建工作流「' + result.name + '」', 'success');
            }));
            button('删除', async () => {
                if (!await confirmAction({ documentRef, danger: true, title: '删除工作流快照',
                    message: '删除「' + item.name + '」？', confirmLabel: '删除' })) return;
                void perform(() => request('delete', { snapshotId: item.id }));
            });
        }
    }

    function close() { modal.classList.add('hidden'); }
    async function open() {
        if (busy) return;
        workflowId = getWorkflowId();
        list.replaceChildren();
        modal.classList.remove('hidden');
        el('snapshot-name').value = new Date().toLocaleString();
        el('snapshot-description').value = '';
        await perform();
    }
    el('btn-workflow-snapshots').addEventListener('click', open);
    el('btn-close-workflow-snapshots').addEventListener('click', close);
    getSurfaceCoordinator(documentRef)?.registerEscape?.(modal, event => {
        if (modal.classList.contains('hidden')) return;
        event?.preventDefault?.();
        event?.stopPropagation?.();
        close();
    });
    el('btn-create-snapshot').addEventListener('click', () => perform(() => request('create', {
        document: current(), name: el('snapshot-name').value, description: el('snapshot-description').value
    })));
    return { open, automation };
}
