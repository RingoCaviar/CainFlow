import { getModelsForTask, getModelProviderIds } from '../features/execution/provider-request-utils.js';
import { canUseProviderModel } from '../features/execution/model-runtime.js';

const memory = new WeakMap();

export function mountProviderPicker(state, node, task, modelSelect, providerSelect) {
    const fields = modelSelect?.closest?.('.node-model-settings-fields');
    if (!fields || !providerSelect || !state.models.some(m => m.providerModelId) && !fields.querySelector('.provider-picker')) return;
    const doc = fields.ownerDocument;
    if (modelSelect.value === 'default' && !state.models.some(m => m.id === 'default')) {
        modelSelect.replaceChildren(new Option('选择模型', ''));
    }
    const selected = state.models.find(m => m.id === modelSelect.value);
    const providerId = providerSelect.value || node.providerId;
    const provider = state.providers.find(p => p.id === providerId);
    const last = memory.get(modelSelect) || new Map();
    memory.set(modelSelect, last);
    const candidates = site => getModelsForTask(state.models, task).filter(m =>
        getModelProviderIds(m).includes(site.id) && canUseProviderModel(m, site));
    const valid = provider && candidates(provider).includes(selected);
    if (valid) last.set(providerId, selected.id);
    const picker = doc.createElement('details');
    picker.className = 'provider-picker';
    picker.id = node.id + '-model-picker';
    picker.innerHTML = '<summary></summary><div><div class="picker-sites"></div><div class="picker-models"></div></div>';
    picker.querySelector('summary').textContent = valid ? provider.name + ' · ' + selected.name :
        modelSelect.value ? '原选择失效，请重新选择' : '选择供应商与模型';
    const sites = picker.querySelector('.picker-sites'), choices = picker.querySelector('.picker-models');
    function choose(site, model) {
        modelSelect.replaceChildren(new Option('选择模型', ''), ...candidates(site).map(m => new Option(m.name, m.id)));
        modelSelect.value = model?.id || '';
        providerSelect.replaceChildren(new Option(site.name, site.id));
        node.providerId = site.id;
        node.apiConfigId = modelSelect.value;
        modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }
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
            button.onclick = () => choose(site, model);
            choices.append(button);
        }
        if (!choices.childElementCount) choices.textContent = '没有可用模型，请在设置中补充。';
    }
    for (const site of state.providers) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.dataset.site = site.id;
        button.className = 'btn btn-ghost';
        button.textContent = site.name;
        button.onclick = () => {
            const prior = candidates(site).find(m => m.id === last.get(site.id));
            if (site.id !== providerId) {
                choose(site, prior);
                const updated = fields.querySelector('.provider-picker');
                updated.open = true;
            } else show(site);
        };
        sites.append(button);
    }
    if (provider) show(provider);
    else choices.textContent = '先选择供应商';
    fields.querySelector('.provider-picker')?.remove();
    fields.append(picker);
    return true;
}
