import { confirmAction } from '../ui/app-dialogs.js';
import { getModelProviderIds } from '../execution/provider-request-utils.js';
import { restoreProviderSelection } from '../model-api/index.js';
import { providerModels } from './provider-models.js';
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

export function createSettingsRemoval({ state, documentRef: doc, saveState, showToast }, store, refresh) {
    const menu = doc.getElementById('provider-manage');
    const bar = doc.getElementById('provider-batch');
    const selected = new Set();
    let scope, busy = false;
    const controls = () => doc.querySelectorAll('#providers-list button, #provider-connection button, ' +
        '#provider-connection input, #models-list button, #models-list select, #models-list input:not(.bulk-pick), ' +
        '#btn-add-provider, #provider-search');

    function reset() {
        selected.clear();
        scope = undefined;
        menu.value = '';
        bar.hidden = true;
        bar.replaceChildren();
        doc.querySelectorAll('.bulk-pick').forEach(input => input.remove());
        controls().forEach(field => { field.disabled = false; });
    }

    function preview() {
        const deletingSites = scope.kind === 'provider';
        const providers = state.providers.filter(p => deletingSites && selected.has(p.id));
        const groups = (deletingSites ? providers.flatMap(p => providerModels(state.models, p.id)) :
            providerModels(state.models, scope.site).filter(group => selected.has(group.id)));
        const ids = new Set(groups.flatMap(group => group.rows.map(row => row.id)));
        const nodes = [...state.nodes.values()].filter(n => modelReferences(n, doc).some(reference => {
            const { providerId, apiConfigId } = restoreProviderSelection(reference, state.models);
            return deletingSites ? selected.has(providerId) : ids.has(apiConfigId) && (!providerId || providerId === scope.site);
        })).map(n => n.name || n.title || n.id);
        const keys = providers.filter(p => p.apikey || p.modelAccess?.targets?.length).length;
        return { providers, groups, nodes, keys };
    }

    async function remove() {
        if (busy || !selected.size) return;
        busy = true;
        menu.disabled = true;
        try {
            let plan;
            do {
                plan = preview();
                const { providers, groups, nodes, keys } = plan;
                const accepted = await confirmAction({ documentRef: doc, danger: true,
                    title: '删除所选配置？',
                    message: [providers.map(p => p.name).join('、'), keys + ' 个密钥，' + groups.length + ' 个模型',
                        groups.map(group => group.name + ' (' + group.modelId + ')').join('、')].filter(Boolean).join('\\n'),
                    note: '当前画布受影响节点 ' + nodes.length + ' 个 ' + nodes.join('、') +
                        '。保留节点、连线与历史成果。删除后无法撤销。',
                    confirmLabel: '删除所选' });
                if (!accepted || !scope) return;
            } while (JSON.stringify(plan) !== JSON.stringify(preview()));
            const old = { providers: state.providers, models: state.models, modelMigration: state.modelMigration };
            const removed = new Set(plan.providers.map(p => p.id));
            const affected = new Set(plan.groups.flatMap(group => group.rows));
            state.providers = state.providers.filter(p => !removed.has(p.id));
            state.models = state.models.flatMap(row => {
                if (!affected.has(row)) return [row];
                const providerIds = getModelProviderIds(row).filter(id => !removed.has(id) && id !== scope.site);
                if (!providerIds.length) return [];
                const remaining = structuredClone(row);
                remaining.providerIds = providerIds;
                remaining.providerId = providerIds[0];
                for (const id of Object.keys(remaining.modelApi?.bindings || {})) {
                    if (!providerIds.includes(id)) delete remaining.modelApi.bindings[id];
                }
                return [remaining];
            });
            const remaining = new Set(state.models.map(row => row.providerModelId || row.id));
            const tombstones = new Set([...(state.modelMigration?.removed || []), ...removed]);
            for (const group of plan.groups) {
                if (!remaining.has(group.id)) tombstones.add(group.id);
                if (scope.site) tombstones.add(JSON.stringify([scope.site, group.id]));
            }
            state.modelMigration = { schemaVersion: 1, ...state.modelMigration, removed: [...tombstones] };
            try {
                if (!await saveAuthorizedSettings(saveState)) throw new Error('save_failed');
            } catch {
                Object.assign(state, old);
                showToast('删除未能保存，已保留原配置。', 'error');
                return;
            }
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
        controls().forEach(field => { field.disabled = true; });
        bar.hidden = false;
        bar.innerHTML = '<label><input type="checkbox"> 全选</label><span></span>' +
            '<button class="btn btn-secondary btn-sm">取消</button><button class="btn btn-danger btn-sm">删除所选</button>';
        const all = bar.querySelector('input');
        const records = [...doc.querySelectorAll(kind === 'provider' ? '#providers-list button' : '#models-list .model-config-card')];
        const boxes = [];
        const update = () => {
            bar.querySelector('span').textContent = '已选 ' + selected.size;
            bar.lastElementChild.disabled = !selected.size;
            all.checked = selected.size > 0 && selected.size === records.length;
        };
        for (const row of records) {
            const id = row.dataset[kind + 'Id'];
            const box = doc.createElement('input');
            box.type = 'checkbox';
            box.className = 'bulk-pick';
            box.setAttribute('aria-label', row.textContent);
            box.onchange = () => {
                if (box.checked) selected.add(id);
                else selected.delete(id);
                update();
            };
            row.before(box);
            boxes.push(box);
        }
        all.onchange = () => {
            const checked = all.checked;
            for (const box of boxes) { box.checked = checked; box.onchange(); }
        };
        bar.querySelector('button').onclick = reset;
        bar.lastElementChild.onclick = remove;
        update();
    };
    return { reset };
}
