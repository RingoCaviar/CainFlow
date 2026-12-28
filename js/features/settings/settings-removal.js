import { confirmAction } from '../ui/app-dialogs.js';
import { restoreProviderSelection } from '../model-api/index.js';
import { modelUsage, providerModels } from './provider-models.js';
import { saveAuthorizedSettings } from './model-cutover.js';

function modelReferences(node, doc) {
    const data = node.data || {};
    const refs = [{
        type: node.type,
        providerId: doc.getElementById(node.id + '-provider')?.value || node.providerId || data.providerId,
        apiConfigId: doc.getElementById(node.id + '-apiconfig')?.value || node.apiConfigId || data.apiConfigId
    }];
    if (node.type === 'ProductRetouch') {
        const settings = data.productRetouch || {};
        refs.push({ type: 'TextChat', providerId: settings.analysisProviderId, apiConfigId: settings.analysisModelId },
            { type: 'ImageGenerate', providerId: settings.providerId, apiConfigId: settings.modelId });
    } else if (node.type === 'ECommerceImageSet') {
        const settings = data.commerceImageSet || {};
        refs.push({ type: 'TextChat', providerId: settings.plannerProviderId, apiConfigId: settings.plannerModelId },
            { type: 'ImageGenerate', providerId: settings.imageProviderId, apiConfigId: settings.imageModelId });
    } else if (node.type === 'VisualStyle') {
        refs.push({ type: 'TextChat', providerId: data.styleProviderId, apiConfigId: data.styleModelId });
    }
    const binding = data.mediaTaskBinding;
    if (binding) {
        for (const task of [binding, ...(binding.earlier || [])]) {
            if (task.publication !== 'completed' && task.generation !== 'failed') {
                refs.push({ type: node.type, providerId: task.providerId, apiConfigId: task.modelId });
            }
        }
    }
    return refs;
}

export function createSettingsRemoval({ state, documentRef: doc, saveState, showToast, providerSession, localStorageRef }, store, refresh) {
    const menu = doc.getElementById('provider-manage');
    const bar = doc.getElementById('provider-batch');
    const selected = new Set();
    let scope, busy = false;
    let disabledByBatch = [];

    function reset() {
        selected.clear();
        scope = undefined;
        menu.value = '';
        bar.hidden = true;
        bar.replaceChildren();
        for (const choice of doc.querySelectorAll('.provider-bulk-row')) {
            const row = choice.lastElementChild;
            row.inert = false;
            choice.replaceWith(row);
        }
        for (const field of disabledByBatch) field.disabled = false;
        disabledByBatch = [];
    }

    function preview() {
        const deletingSites = scope.kind === 'provider';
        const sites = state.providers.filter(p => deletingSites ? selected.has(p.id) : p.id === scope.site)
            .map(p => ({
                id: p.id, name: p.name || p.id,
                hasKey: Boolean(p.apikey || p.modelAccess?.targets?.length),
                groups: providerModels(state.models, p.id).filter(group => deletingSites || selected.has(group.id))
            }));
        const groups = sites.flatMap(site => site.groups);
        const ids = new Set(groups.flatMap(group => group.rows.map(row => row.id)));
        const nodes = [...state.nodes.values()].filter(n => modelReferences(n, doc).some(reference => {
            const { providerId, apiConfigId } = restoreProviderSelection(reference, state.models);
            return deletingSites ? selected.has(providerId) : ids.has(apiConfigId) && (!providerId || providerId === scope.site);
        })).map(n => ({ id: n.id, label: n.customTitle || n.name || n.title || n.id }));
        return { deletingSites, sites, nodes };
    }

    function describe({ deletingSites, sites, nodes }) {
        const count = sites.reduce((sum, site) => sum + site.groups.length, 0);
        const keys = sites.filter(site => site.hasKey).length;
        const lines = [
            deletingSites ? `删除 ${sites.length} 家供应商、${keys} 个密钥和 ${count} 个模型。` :
                `删除 ${count} 个模型，保留供应商连接和密钥。`,
            `当前画布受影响节点 ${nodes.length} 个` + (nodes.length ? '（' + nodes.map(n => n.label).join('、') + '）' : '')
        ];
        for (const site of sites) {
            lines.push('', '供应商 ' + site.name + (deletingSites ? `（${site.groups.length} 个模型）` : ''));
            for (const group of site.groups) {
                const model = group.name && group.name !== group.modelId ? `${group.name}（${group.modelId}）` : group.modelId;
                lines.push(`${model} · ${modelUsage(group)}`);
            }
        }
        return lines.join('\n');
    }

    async function remove() {
        if (busy || !selected.size) return;
        busy = true;
        menu.disabled = true;
        try {
            let plan = preview();
            let snapshot;
            do {
                if (!plan.sites.length || (!plan.deletingSites && !plan.sites[0].groups.length)) return;
                // Rows can change in place while the confirmation is open.
                snapshot = JSON.stringify(plan);
                const accepted = await confirmAction({ documentRef: doc, danger: true,
                    title: plan.deletingSites ? '删除所选供应商？' : '删除所选模型？',
                    message: describe(plan),
                    note: '保留节点、连线与历史成果。受影响的节点需重新选择模型才能运行。删除后无法撤销。',
                    confirmLabel: '删除所选' });
                if (!accepted || !scope || !selected.size) return;
                plan = preview();
            } while (snapshot !== JSON.stringify(plan));
            const old = { providers: state.providers, models: state.models, modelMigration: state.modelMigration };
            const removed = new Set(plan.deletingSites ? plan.sites.map(site => site.id) : []);
            const groups = plan.sites.flatMap(site => site.groups);
            const affected = new Set(groups.flatMap(group => group.rows));
            state.providers = state.providers.filter(p => !removed.has(p.id));
            state.models = state.models.filter(row => !affected.has(row) && !removed.has(row.providerId));
            const remaining = new Set(state.models.map(row => row.providerModelId));
            const tombstones = new Set([...(state.modelMigration?.removed || []), ...removed]);
            for (const group of groups) {
                if (!remaining.has(group.id)) tombstones.add(group.id);
                if (scope.site) tombstones.add(JSON.stringify([scope.site, group.id]));
            }
            state.modelMigration = { schemaVersion: 1, ...state.modelMigration, removed: [...tombstones] };
            const imported = state.modelMigration.providerImport;
            if (imported) {
                const owners = new Map(state.models.map(row => [row.id, row.providerId]));
                state.modelMigration.providerImport = { ...imported, mapping: imported.mapping.filter(entry =>
                    owners.get(entry.to) === entry.providerId) };
            }
            try {
                if (!await saveAuthorizedSettings(saveState, providerSession ? localStorageRef : undefined)) throw new Error('save_failed');
            } catch {
                Object.assign(state, old);
                showToast('删除未能保存，已保留原配置。', 'error');
                return;
            }
            for (const id of removed) providerSession?.revoke(id);
            reset();
            refresh();
        } finally {
            busy = false;
            menu.disabled = false;
        }
    }

    menu.onchange = () => {
        const kind = menu.value;
        reset();
        if (!kind) return;
        menu.value = kind;
        scope = { kind, site: kind === 'model' ? store.activeProviderId : null };
        disabledByBatch = [...doc.querySelectorAll('#settings-tab-api :is(#providers-list, #provider-connection, #models-list) :enabled, ' +
            '#btn-add-provider:enabled, #provider-search:enabled')];
        for (const field of disabledByBatch) field.disabled = true;
        bar.hidden = false;
        const target = kind === 'model' ? '模型' : '供应商';
        bar.innerHTML = '<label><input type="checkbox"> 全选' + target + '</label><span aria-live="polite"></span>' +
            '<button class="btn btn-secondary btn-sm">取消</button><button class="btn btn-danger btn-sm">删除所选</button>';
        const all = bar.querySelector('input');
        const list = doc.getElementById(kind === 'provider' ? 'providers-list' : 'models-list');
        const records = [...list.children].filter(row => row.dataset.orderId);
        const boxes = new Map();
        const update = () => {
            bar.querySelector('span').textContent = '已选 ' + selected.size + ' / ' + records.length;
            bar.lastElementChild.disabled = !selected.size;
            all.checked = selected.size > 0 && selected.size === records.length;
            all.indeterminate = selected.size > 0 && !all.checked;
            all.disabled = !records.length;
        };
        for (const row of records) {
            const id = row.dataset.orderId;
            const box = doc.createElement('input');
            box.type = 'checkbox';
            box.className = 'bulk-pick';
            box.setAttribute('aria-label', row.querySelector('.card-header')?.textContent || row.textContent);
            box.onchange = () => {
                if (box.checked) selected.add(id);
                else selected.delete(id);
                update();
            };
            const choice = doc.createElement('label');
            choice.className = 'provider-bulk-row';
            row.inert = true;
            row.before(choice);
            choice.append(box, row);
            boxes.set(id, box);
        }
        all.onchange = () => {
            const checked = all.checked;
            selected.clear();
            for (const [id, box] of boxes) {
                box.checked = checked;
                if (checked) selected.add(id);
            }
            update();
        };
        bar.querySelector('button').onclick = reset;
        bar.lastElementChild.onclick = remove;
        update();
    };
    return { reset };
}
