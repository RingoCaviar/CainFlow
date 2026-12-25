import { getModelsForTask, getModelProviderIds } from '../features/execution/provider-request-utils.js';
import { canUseProviderModel } from '../features/execution/model-runtime.js';

const memory = new WeakMap();

export function mountProviderPicker(state, node, task, modelSelect, providerSelect) {
    const fields = modelSelect?.closest?.('.node-model-settings-fields');
    if (!fields || !providerSelect || !state.models.some(m => m.providerModelId) && !fields.querySelector('.provider-picker')) return;
    if (modelSelect.value === 'default' && !state.models.some(m => m.id === 'default')) {
        modelSelect.replaceChildren(new Option('选择模型', ''));
    }
    const candidates = site => getModelsForTask(state.models, task).filter(m =>
        getModelProviderIds(m).includes(site.id) && canUseProviderModel(m, site));
    renderPicker(fields, state.providers, modelSelect, {
        id: node.id + '-model-picker', providerId: providerSelect.value || node.providerId,
        modelId: modelSelect.value, candidates, choose(site, model) {
            modelSelect.replaceChildren(new Option('选择模型', ''), ...candidates(site).map(m => new Option(m.name, m.id)));
            modelSelect.value = model?.id || '';
            providerSelect.replaceChildren(new Option(site.name, site.id));
            node.providerId = site.id;
            node.apiConfigId = modelSelect.value;
            modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
    });
    return true;
}

// Stage selections belong to their own settings, never to the node's primary model.
export function mountStageProviderPicker(state, node, modelSelect, stage, label, options) {
    const fields = modelSelect.closest('.node-model-settings-fields');
    if (!state.models.some(m => m.providerModelId) && !fields.querySelector('.provider-picker')) return;
    renderPicker(fields, state.providers, modelSelect, {
        id: node.id + '-' + stage + '-picker', label, ...options,
        choose(site, model) {
            if (modelSelect.disabled || node.isClone || state.runningNodeIds?.has(node.id)) return;
            modelSelect.value = model?.id || '';
            modelSelect.dispatchEvent(new CustomEvent('change', { bubbles: true, detail: { providerId: site.id } }));
        }
    });
}

function renderPicker(fields, providers, modelSelect, { id, label, providerId, modelId, candidates, choose }) {
    const doc = fields.ownerDocument;
    const provider = providers.find(p => p.id === providerId);
    const last = memory.get(modelSelect) || new Map();
    memory.set(modelSelect, last);
    const selected = provider && candidates(provider).find(m => m.id === modelId);
    const valid = !!selected;
    if (valid) last.set(providerId, selected.id);
    const previous = fields.querySelector('.provider-picker');
    const picker = doc.createElement('details');
    picker.className = 'provider-picker';
    picker.id = id;
    picker.open = !!previous?.open;
    picker.innerHTML = '<summary></summary><div><div class="picker-sites"></div><div class="picker-models"></div></div>';
    const summary = valid ? (provider.name || provider.id) + ' · ' + (selected.name || selected.modelId) :
        modelId || (providerId && !provider) ? '原选择失效，请重新选择' : '选择供应商与模型';
    picker.querySelector('summary').textContent = label ? label + ' · ' + summary : summary;
    const sites = picker.querySelector('.picker-sites'), choices = picker.querySelector('.picker-models');
    function show(site) {
        choices.replaceChildren();
        for (const button of sites.children) button.setAttribute('aria-pressed', String(button.dataset.site === site.id));
        for (const model of candidates(site)) {
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-ghost';
            button.dataset.choice = model.id;
            button.setAttribute('aria-pressed', String(valid && site.id === providerId && model.id === selected.id));
            button.textContent = model.name || model.modelId;
            button.disabled = modelSelect.disabled;
            button.onclick = () => {
                picker.open = false;
                if (!valid || site.id !== providerId || model.id !== selected.id) choose(site, model);
                fields.querySelector('.provider-picker summary')?.focus({ preventScroll: true });
            };
            choices.append(button);
        }
        if (!choices.childElementCount) choices.textContent = '没有可用模型，请在设置中补充。';
    }
    for (const site of providers) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.dataset.site = site.id;
        button.className = 'btn btn-ghost';
        button.textContent = site.name || site.id;
        button.disabled = modelSelect.disabled;
        button.onclick = () => {
            const prior = candidates(site).find(m => m.id === last.get(site.id));
            if (site.id !== providerId) {
                choose(site, prior);
                const updated = fields.querySelector('.provider-picker');
                if (updated) {
                    updated.open = true;
                    [...updated.querySelectorAll('[data-site]')].find(b => b.dataset.site === site.id)?.focus({ preventScroll: true });
                }
            } else show(site);
        };
        sites.append(button);
    }
    if (provider) show(provider);
    else choices.textContent = '先选择供应商';
    previous?.remove();
    fields.append(picker);
}
