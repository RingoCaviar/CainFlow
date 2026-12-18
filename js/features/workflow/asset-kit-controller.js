import { fileImportOutputs, normalizeFileImport, registerNativeFileDrop } from './file-import.js';
import { confirmAction, promptInput } from '../ui/app-dialogs.js';
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';

export const ASSET_KIT_DRAG = 'application/x-cainflow-asset-kit';

export async function assetKitRequest(action, args = {}) {
    const response = await fetch('/api/asset-kit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...args })
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || '素材夹操作失败。');
    return body.result;
}

export async function prepareAssetKitNode(id, workflowId, nodeId, position, request = assetKitRequest) {
    const prepared = await request('prepare', { id, workflowId, nodeId });
    const fileImport = normalizeFileImport(prepared.fileImport);
    if (!fileImport?.id) throw new Error('素材不可用。');
    return { id: nodeId, type: 'ImageImport', importMode: 'original', fileImport, ...position,
        ...(prepared.assetKey ? { mediaAssetKeys: [prepared.assetKey] } : {}) };
}

export function assetKitPorts(node) {
    return fileImportOutputs(node.fileImport);
}

export function createAssetKitController({ panelManager, state, getWorkflowId, insert, showToast,
    documentRef = document, windowRef = window }) {
    const byId = id => documentRef.getElementById(id);
    const drawer = byId('asset-kit-drawer');
    const surfaces = getSurfaceCoordinator(documentRef);
    surfaces?.registerModeless(drawer, { isOpen: () => drawer.classList.contains('active'),
        close: () => panelManager.close('assetKit'), opener: () => byId('btn-asset-kit') });
    const list = byId('asset-kit-items');
    const group = byId('asset-kit-group');
    const selected = new Set();
    let entries = [];
    let generation = 0;
    let signature = '';
    const report = message => { byId('asset-kit-status').textContent = message; };
    const guard = async action => {
        try { await action(); }
        catch (error) { report(error.message); showToast(error.message, 'warning'); }
    };
    function button(label, callback) {
        const el = documentRef.createElement('button');
        el.type = 'button'; el.className = 'btn btn-ghost'; el.textContent = label;
        el.addEventListener('click', () => void guard(callback));
        return el;
    }
    async function refresh() {
        const current = ++generation;
        const all = await assetKitRequest('list');
        if (current !== generation) return;
        const filter = byId('asset-kit-filter');
        const previous = filter.value;
        filter.replaceChildren(new Option('全部分组', '*'), ...[...new Set(all.map(entry => entry.group))]
            .map(value => new Option(value || '未分组', value)));
        filter.value = [...filter.options].some(option => option.value === previous) ? previous : '*';
        const query = byId('asset-kit-search').value.trim().toLowerCase();
        entries = all.filter(entry => (filter.value === '*' || entry.group === filter.value)
            && `${entry.name} ${entry.tags.join(' ')}`.toLowerCase().includes(query));
        for (const id of selected) if (!entries.some(entry => entry.id === id && entry.available)) selected.delete(id);
        const nextSignature = JSON.stringify(entries);
        if (signature !== nextSignature) { signature = nextSignature; render(); }
    }
    function render() {
        list.replaceChildren();
        for (const entry of entries) {
            const item = documentRef.createElement('article');
            item.className = `asset-kit-item${selected.has(entry.id) ? ' selected' : ''}`;
            item.dataset.assetKitId = entry.id;
            item.draggable = entry.available;
            item.addEventListener('dragstart', event => {
                if (!entry.available) { event.preventDefault(); return; }
                if (!selected.has(entry.id)) { selected.clear(); selected.add(entry.id); }
                event.dataTransfer.setData(ASSET_KIT_DRAG, JSON.stringify([...selected]));
                event.dataTransfer.effectAllowed = 'copy';
            });
            const thumbnail = documentRef.createElement(entry.kind === 'image' && entry.available ? 'img' : 'span');
            if (thumbnail.tagName === 'IMG') {
                thumbnail.alt = ''; thumbnail.loading = 'lazy';
                void assetKitRequest('preview', { id: entry.id }).then(url => { thumbnail.src = url; }).catch(() => {});
            } else thumbnail.textContent = entry.available ? '文件' : '缺失';
            const label = documentRef.createElement('label');
            const checkbox = documentRef.createElement('input');
            checkbox.type = 'checkbox'; checkbox.checked = selected.has(entry.id); checkbox.disabled = !entry.available;
            checkbox.addEventListener('change', () => {
                if (checkbox.checked) selected.add(entry.id); else selected.delete(entry.id);
                item.classList.toggle('selected', checkbox.checked);
            });
            const detail = documentRef.createElement('small');
            detail.textContent = `${entry.group || '未分组'} · ${entry.kind}${entry.available ? '' : ' · 不可用'} ${entry.tags.join(' ')}`;
            label.append(checkbox, entry.name, detail);
            const actions = documentRef.createElement('div'); actions.className = 'asset-kit-item-actions';
            actions.append(button(entry.pinned ? '取消置顶' : '置顶', async () => {
                await assetKitRequest('update', { id: entry.id, pinned: !entry.pinned }); await refresh();
            }), button('编辑', async () => {
                const name = await promptInput({ documentRef, title: '素材名称', value: entry.name }); if (name === null) return;
                const targetGroup = await promptInput({ documentRef, title: '素材分组', message: '分组（留空为未分组）', value: entry.group }); if (targetGroup === null) return;
                const tags = await promptInput({ documentRef, title: '素材标签', message: '标签（逗号分隔）', value: entry.tags.join(',') }); if (tags === null) return;
                await assetKitRequest('update', { id: entry.id, name, group: targetGroup, tags: tags.split(',') }); await refresh();
            }), button('移除', async () => {
                if (!await confirmAction({ documentRef, title: '移除素材', message: `移除「${entry.name}」？`, confirmLabel: '移除', danger: true })) return;
                await assetKitRequest('delete', { id: entry.id }); selected.delete(entry.id); await refresh();
            }));
            if (!entry.available && windowRef.__cainflowDesktop?.chooseAssetKitFiles) actions.append(button('重新定位', async () => {
                await windowRef.__cainflowDesktop.chooseAssetKitFiles('', entry.id); await refresh();
            }));
            item.append(thumbnail, label, actions); list.append(item);
        }
        if (!entries.length) report('没有匹配的素材。可以选择或拖入本机文件。');
    }
    async function highlight(results) {
        if (!results?.length) return;
        if (!drawer.classList.contains('active')) panelManager.toggle('assetKit');
        byId('asset-kit-search').value = ''; byId('asset-kit-filter').value = '*';
        await refresh();
        selected.clear();
        results.forEach(result => { if (result.entry?.available) selected.add(result.entry.id); });
        render();
        const first = results[0].entry;
        if (first) list.querySelector(`[data-asset-kit-id="${first.id}"]`)?.scrollIntoView({ block: 'nearest' });
        const message = results.some(result => result.duplicate) ? '已在素材夹中' : '已收入素材夹';
        report(message); showToast(message, 'success');
    }
    async function receive(args, chooseGroup = true) {
        await guard(async () => {
            const destination = chooseGroup ? await promptInput({ documentRef, title: '收入素材夹', message: '分组（留空为未分组）', value: group.value }) : group.value;
            if (destination === null) return;
            await highlight([await assetKitRequest('add', { ...args, group: destination })]);
        });
    }
    function sourceForNode(node) {
        const key = node?.data?.mediaAssetKeys?.[node.imagePreviewIndex || 0] || node?.data?.imageAssetKey || node?.imageImportAssetKey;
        if (key?.startsWith('media:')) return { assetKey: key, name: node.customTitle || node.type };
        if (node?.fileImport?.id && node.importMode === 'original') return { source: { workflowId: getWorkflowId(), nodeId: node.id, referenceId: node.fileImport.id } };
        return null;
    }
    byId('btn-asset-kit').addEventListener('click', () => panelManager.toggle('assetKit', () => void guard(refresh)));
    byId('asset-kit-close').addEventListener('click', () => panelManager.close('assetKit'));
    byId('asset-kit-search').addEventListener('input', () => void guard(refresh));
    byId('asset-kit-filter').addEventListener('change', () => void guard(refresh));
    windowRef.setInterval(() => {
        if (drawer.classList.contains('active') && !documentRef.hidden) void refresh().catch(() => {});
    }, 1500);
    byId('asset-kit-add').addEventListener('click', () => void guard(async () => {
        const choose = windowRef.__cainflowDesktop?.chooseAssetKitFiles;
        if (!choose) throw new Error('请在桌面版选择本机原文件。');
        await highlight(await choose(group.value));
    }));
    byId('asset-kit-insert').addEventListener('click', () => void guard(async () => {
        if (!selected.size) throw new Error('请选择可用素材。');
        await insert([...selected]);
    }));
    drawer.addEventListener('dragover', event => { event.preventDefault(); });
    drawer.addEventListener('drop', event => {
        if (!event.dataTransfer?.files?.length) return;
        event.preventDefault(); event.stopPropagation();
        void guard(async () => {
            const native = windowRef.chrome?.webview;
            if (!native?.postMessageWithAdditionalObjects) throw new Error('请在桌面版拖入本机原文件。');
            const destination = group.value;
            const results = await Promise.allSettled([...event.dataTransfer.files].map(async file => {
                const nodeId = windowRef.crypto.randomUUID();
                const result = await registerNativeFileDrop(native, file, { workflowId: 'asset-kit-drop', nodeId, windowRef });
                if (!result.fileImport) throw new Error(`${file.name}：${result.error}`);
                return assetKitRequest('add', { source: { workflowId: 'asset-kit-drop', nodeId, referenceId: result.fileImport.id }, group: destination });
            }));
            await highlight(results.filter(result => result.status === 'fulfilled').map(result => result.value));
            const failures = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
            if (failures.length) showToast(failures.join('\n'), 'warning');
        });
    });
    return { receive, sourceForNode, receiveNode: id => { const source = sourceForNode(state.nodes.get(id)); if (source) return receive(source); } };
}
