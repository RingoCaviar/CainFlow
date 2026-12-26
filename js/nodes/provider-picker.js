import { providerTaskOptions } from '../features/execution/model-configuration-readiness.js';
import { getSurfaceCoordinator } from '../features/ui/surface-coordinator.js';

const memory = new WeakMap();

function supportsPicker(state, fields) {
    if (!fields) return false;
    if (fields.querySelector('.provider-picker')) return true;
    return state.models.length ? state.models.some(model => model.providerModelId) : state.providers?.length > 0;
}

export function mountProviderPicker(state, node, task, modelSelect, providerSelect) {
    const fields = modelSelect?.closest?.('.node-model-settings-fields');
    if (!fields || !providerSelect || !supportsPicker(state, fields)) return;
    if (modelSelect.value === 'default' && !state.models.some(m => m.id === 'default')) {
        modelSelect.replaceChildren(new Option('选择模型', ''));
    }
    const options = site => providerTaskOptions(state, task, site);
    renderPicker(fields, state.providers, modelSelect, {
        savedModels: task === 'image' && node.data?.imageSizeDrafts?.lastModelByProvider,
        id: node.id + '-model-picker', providerId: providerSelect.value || node.providerId,
        modelId: modelSelect.value, options, choose(site, model, choices) {
            modelSelect.replaceChildren(new Option('选择模型', ''), ...choices.map(m => new Option(m.name || m.modelId, m.id)));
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
    if (!supportsPicker(state, fields)) return;
    renderPicker(fields, state.providers, modelSelect, {
        id: node.id + '-' + stage + '-picker', label, providerId: options.providerId, modelId: options.modelId,
        options(site) {
            const choices = options.candidates(site);
            const problem = providerTaskOptions(state, options.taskType, site).issue;
            if (problem.selectModel && !choices.length) {
                return { choices, issue: { message: '请选择支持参考图的模型或检查相关协议', target: { providerId: site.id, field: 'addModel' } } };
            }
            return { choices, issue: problem };
        },
        choose(site, model) {
            if (modelSelect.disabled || node.isClone || state.runningNodeIds?.has(node.id)) return;
            modelSelect.value = model?.id || '';
            modelSelect.dispatchEvent(new CustomEvent('change', { bubbles: true, detail: { providerId: site.id } }));
        }
    });
}

function renderPicker(fields, providers, modelSelect, { id, label, providerId, modelId, savedModels, options, choose }) {
    const doc = fields.ownerDocument;
    const provider = providers.find(p => p.id === providerId);
    const last = memory.get(modelSelect) || new Map();
    memory.set(modelSelect, last);
    const selectedGroup = provider && options(provider);
    const selected = selectedGroup?.choices.find(m => m.id === modelId);
    const valid = !!selected;
    if (valid) last.set(providerId, selected.id);
    const previous = fields.querySelector('.provider-picker');
    const picker = doc.createElement('details');
    picker.className = 'provider-picker';
    picker.id = id;
    picker.open = !!previous?.open;
    picker.innerHTML = '<summary></summary><div><div class="picker-sites"></div><div class="picker-models"></div></div>';
    const siteName = site => site.name || site.id;
    const summary = valid ? siteName(provider) + ' · ' + (selected.name || selected.modelId) :
        modelId || (providerId && !provider) ? '原选择失效，请重新选择' :
            provider ? siteName(provider) + ' · 选择模型' : '选择供应商与模型';
    const heading = picker.querySelector('summary');
    heading.textContent = label ? label + ' · ' + summary : summary;
    heading.title = heading.textContent;
    const sites = picker.querySelector('.picker-sites'), choices = picker.querySelector('.picker-models');
    const status = doc.createElement('p');
    status.className = 'picker-status';
    status.setAttribute('role', 'status');
    picker.append(status);
    picker.addEventListener('keydown', event => {
        const button = event.target.closest('button');
        if (!button?.closest('.picker-sites, .picker-models')) return;
        const list = button.parentElement;
        const active = container => container.querySelector('[aria-pressed=true]') || container.firstElementChild;
        const target = {
            ArrowRight: active(choices), ArrowLeft: active(sites),
            ArrowUp: button.previousElementSibling, ArrowDown: button.nextElementSibling,
            Home: list.firstElementChild, End: list.lastElementChild
        }[event.key];
        if (target === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        target?.focus();
    });
    function show(site) {
        const { choices: available, issue } = selectedGroup;
        choices.replaceChildren();
        for (const button of sites.children) button.setAttribute('aria-pressed', String(button.dataset.site === site.id));
        for (const model of available) {
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-ghost';
            button.dataset.choice = model.id;
            button.setAttribute('aria-pressed', String(valid && site.id === providerId && model.id === selected.id));
            button.textContent = model.name || model.modelId;
            button.setAttribute('aria-label', siteName(site) + ' · ' + button.textContent);
            button.disabled = modelSelect.disabled;
            button.onclick = () => {
                picker.open = false;
                if (!valid || site.id !== providerId || model.id !== selected.id) choose(site, model, available);
                fields.querySelector('.provider-picker summary')?.focus({ preventScroll: true });
            };
            choices.append(button);
        }
        status.textContent = valid ? '' : issue.message;
        if (!available.length && issue.target) {
            const repair = doc.createElement('button');
            repair.type = 'button';
            repair.className = 'btn btn-link';
            repair.textContent = '前往设置';
            repair.disabled = modelSelect.disabled;
            repair.onclick = () => picker.dispatchEvent(new CustomEvent('cainflow:configure-provider-model', {
                bubbles: true, detail: issue.target
            }));
            status.append(repair);
        }
    }
    for (const site of providers) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.dataset.site = site.id;
        button.className = 'btn btn-ghost';
        button.textContent = site.name || site.id;
        button.disabled = modelSelect.disabled;
        button.onclick = () => {
            if (site.id !== providerId) {
                const { choices } = options(site);
                const remembered = last.get(site.id) ?? savedModels?.[site.id];
                const prior = choices.find(m => m.id === remembered);
                const scroll = sites.scrollTop;
                choose(site, prior, choices);
                const updated = fields.querySelector('.provider-picker');
                if (updated) {
                    updated.open = true;
                    updated.querySelector('.picker-sites').scrollTop = scroll;
                    [...updated.querySelectorAll('[data-site]')].find(b => b.dataset.site === site.id)?.focus({ preventScroll: true });
                }
            } else show(site);
        };
        sites.append(button);
    }
    if (provider) show(provider);
    else status.textContent = '先选择供应商';
    previous?.remove();
    fields.append(picker);
    getSurfaceCoordinator(doc)?.registerDisclosure(picker);
}
