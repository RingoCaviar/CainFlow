import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';

export function createWorkflowSnapshotController({ getDocument, getWorkflowId, isRunning, restore, onDerived, showToast,
    documentRef = document, fetchRef = fetch }) {
    const el = id => documentRef.getElementById(id);
    const modal = el('workflow-snapshots-modal');
    const list = el('workflow-snapshot-list');
    const status = el('snapshot-status');
    let workflowId;
    let busy = false;

    async function request(action, args = {}) {
        const response = await fetchRef('/api/workflow-snapshots', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, workflowId, ...args })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '快照操作失败。');
        return data.result;
    }

    function current() {
        if (getWorkflowId() !== workflowId) throw new Error('工作流已切换，请重新打开快照列表。');
        return getDocument();
    }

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
            status.textContent = '';
            await action();
            await refresh();
        } catch (error) {
            status.textContent = error.message;
            showToast(error.message, 'warning');
        } finally { busy = false; }
    }

    async function refresh() {
        const data = await request('list', { document: current() });
        if (data.manualLimitReached) status.textContent = '手动快照已达到 50 个，可以清理不再需要的里程碑。';
        list.replaceChildren();
        if (!data.snapshots.length) append(list, 'p', '暂无快照');
        for (const item of data.snapshots) {
            const row = append(list, 'article', '', 'prompt-library-card');
            row.dataset.snapshotId = item.id;
            const name = append(row, 'input');
            name.value = item.name;
            name.setAttribute('aria-label', '快照名称');
            const description = append(row, 'input');
            description.value = item.description;
            description.setAttribute('aria-label', '快照备注');
            append(row, 'p', (item.kind === 'manual' ? '手动里程碑' : '自动保护') +
                ' · ' + new Date(item.createdAt).toLocaleString());
            append(row, 'p', `${item.summary.nodeCount} 个节点 · ${item.summary.connectionCount} 条连线 · ${item.summary.groupCount} 个分组 · ${item.summary.noteCount} 张便签`);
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
            button('原地恢复', event => {
                if (isRunning()) { status.textContent = '工作流正在运行，请停止后再恢复。'; return; }
                if (event.currentTarget.dataset.confirm !== 'yes') {
                    event.currentTarget.dataset.confirm = 'yes';
                    event.currentTarget.textContent = '确认恢复';
                    return;
                }
                void perform(async () => {
                    const target = await request('get', { snapshotId: item.id });
                    if (isRunning()) throw new Error('工作流正在运行，请停止后再恢复。');
                    current();
                    const restored = await restore(target.document, () => request('protect', { document: current() }));
                    showToast(restored.missingCount ? '已恢复工作流快照，部分媒体缺失' : '已恢复工作流快照',
                        restored.missingCount ? 'warning' : 'success');
                });
            });
            const derivedName = append(row, 'input');
            derivedName.value = item.name.replace(/[\\/:*?"<>|]/g, '-') + ' 副本';
            derivedName.setAttribute('aria-label', '副本工作流名称');
            button('新建副本', () => perform(async () => {
                const result = await request('derive', { snapshotId: item.id, name: derivedName.value });
                onDerived(result);
                showToast('已新建工作流「' + result.name + '」', 'success');
            }));
            button('删除', event => {
                if (event.currentTarget.dataset.confirm !== 'yes') {
                    event.currentTarget.dataset.confirm = 'yes';
                    event.currentTarget.textContent = '确认删除';
                    return;
                }
                void perform(() => request('delete', { snapshotId: item.id }));
            });
        }
    }

    function close() { modal.classList.add('hidden'); }
    async function open() {
        workflowId = getWorkflowId();
        modal.classList.remove('hidden');
        el('snapshot-name').value = new Date().toLocaleString();
        el('snapshot-description').value = '';
        await perform(async () => {});
    }
    el('btn-workflow-snapshots').addEventListener('click', open);
    el('btn-close-workflow-snapshots').addEventListener('click', close);
    getSurfaceCoordinator(documentRef)?.registerEscape?.(modal, close);
    el('btn-create-snapshot').addEventListener('click', () => perform(() => request('create', {
        document: current(), name: el('snapshot-name').value, description: el('snapshot-description').value
    })));
    return { open };
}
