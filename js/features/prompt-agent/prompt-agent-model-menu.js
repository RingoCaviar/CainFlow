import { getModelProviders } from '../execution/provider-request-utils.js';
import { getAgentProviderLabel } from './prompt-agent-provider.js';
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { leaveMenu } from '../ui/menu-motion.js';
export function getAgentModelLabel(model, providers = [], providerId = '') {
    return getAgentProviderLabel(model, providers, providerId);
}

function renderModelLabel(element, label, name) {
    if (!name || !label.startsWith(name + ' · ')) {
        element.textContent = label;
        return;
    }
    const doc = element.ownerDocument;
    const model = doc.createElement('span');
    model.className = 'prompt-agent-model-name';
    model.textContent = name;
    const provider = doc.createElement('span');
    provider.className = 'prompt-agent-model-provider';
    const separator = doc.createElement('span');
    separator.className = 'prompt-agent-provider-separator';
    separator.textContent = ' · ';
    provider.append(separator, label.slice(name.length + separator.textContent.length));
    element.replaceChildren(model, provider);
}

// Adapt the node select contract (native value + input/change) without node bindings.
export function createPromptAgentModelMenus({ documentRef, selects, parent = null, placeholder = '请选择模型' }) {
    const windowRef = documentRef.defaultView;
    const surfaces = getSurfaceCoordinator(documentRef);
    let current = null;
    const cleanups = [];
    const refreshers = [];
    const openers = new Map();
    const close = (restoreFocus = false) => {
        if (!current) return;
        const { trigger, menu, overview } = current;
        current = null;
        if (overview) overview.inert = false;
        surfaces?.forgetPopover(menu.id);
        menu.removeAttribute('id');
        leaveMenu(menu);
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus) trigger.focus();
    };
    const position = () => {
        if (!current) return;
        const { trigger, menu, overview } = current;
        const rect = (overview || trigger).getBoundingClientRect();
        const width = Math.min(overview ? rect.width : Math.max(280, rect.width), windowRef.innerWidth - 16);
        const upperEdge = (overview ? overview.closest('header').getBoundingClientRect().top : rect.top) - 4;
        const lowerEdge = overview ? rect.top : rect.bottom + 4;
        const above = Math.max(0, upperEdge - 8);
        const below = Math.max(0, windowRef.innerHeight - lowerEdge - 8);
        menu.style.width = `${width}px`;
        const wanted = Math.min(300, menu.scrollHeight + 2);
        const up = overview ? below < wanted && above > below : above >= wanted || above >= below;
        menu.dataset.placement = up ? 'above' : 'below';
        menu.style.maxHeight = `${Math.min(300, up ? above : below)}px`;
        menu.style.left = `${Math.max(8, Math.min(rect.left, windowRef.innerWidth - width - 8))}px`;
        menu.style.top = `${up ? Math.max(8, upperEdge - menu.offsetHeight) : lowerEdge}px`;
    };
    for (const entry of selects.filter(Boolean)) {
        const { select, route, parent: parentId = parent, placeholder: emptyText = placeholder, searchLabel = route ? '模型或供应商' : '选项', splitLabel = false, overviewTitle } = 'select' in entry ? entry : { select: entry };
        if (!select?.insertAdjacentElement) continue;
        const originalTabIndex = select.getAttribute('tabindex');
        const originalHidden = select.getAttribute('aria-hidden');
        const trigger = documentRef.createElement('button');
        trigger.type = 'button';
        trigger.className = 'prompt-agent-model-trigger';
        trigger.setAttribute('aria-haspopup', 'dialog');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.setAttribute('aria-controls', `${select.id}-menu`);
        select.classList.add('prompt-agent-model-native');
        select.tabIndex = -1;
        select.setAttribute('aria-hidden', 'true');
        select.insertAdjacentElement('afterend', trigger);
        const getOptions = () => [...select.options].flatMap(option => {
            const model = route?.getModels().find(item => item.id === option.value);
            if (!model) {
                if (route?.onlyBoundProviders && option.value) return [];
                return [{ value: option.value, textContent: option.textContent, disabled: option.disabled, selected: option.selected }];
            }
            const selectedProvider = route.getProviderId(model.id);
            const bound = getModelProviders(model, route.getProviders());
            const ids = bound.map(provider => provider.id);
            if (!route.onlyBoundProviders) {
                if (!ids.length && !selectedProvider) ids.push('');
                if (selectedProvider && !ids.includes(selectedProvider)) ids.push(selectedProvider);
            }
            return ids.map(providerId => ({ value: model.id, providerId, name: model.name || model.modelId || model.id,
                textContent: getAgentModelLabel(model, route.getProviders(), providerId),
                disabled: option.disabled || !providerId || !bound.some(provider => provider.id === providerId),
                selected: option.selected && selectedProvider === providerId }));
        });
        const sync = () => {
            if (trigger.disabled !== select.disabled) trigger.disabled = select.disabled;
            let label = select.selectedOptions[0]?.textContent || emptyText;
            const model = route?.getModels().find(item => item.id === select.value);
            if (model) {
                const providers = route.getProviders();
                const providerId = route.getProviderId(model.id);
                const missingProvider = route.onlyBoundProviders
                    && !getModelProviders(model, providers).some(provider => provider.id === providerId);
                label = missingProvider
                    ? emptyText : getAgentModelLabel(model, providers, providerId);
            }
            if (trigger.textContent !== label) {
                const name = model?.name || model?.modelId || model?.id;
                renderModelLabel(trigger, label, splitLabel && name);
            }
            if (trigger.title !== label) trigger.title = label;
            const accessibleLabel = [select.getAttribute('aria-label'), label].filter(Boolean).join('，');
            if (trigger.getAttribute('aria-label') !== accessibleLabel) trigger.setAttribute('aria-label', accessibleLabel);
            if (current?.select === select) {
                const options = getOptions();
                const unchanged = options.length === current.options.length && options.every((option, index) =>
                    ['value', 'providerId', 'textContent', 'disabled', 'selected'].every(key => option[key] === current.options[index][key]));
                if (select.disabled || !unchanged) close();
            }
        };
        const open = () => {
            if (select.disabled) return;
            if (current?.select === select) { close(); return; }
            close();
            // Refresh dynamic model configuration through the existing focus contract.
            select.dispatchEvent(new Event('focus'));
            sync();
            observer.takeRecords();
            if (select.disabled) return;
            const menu = documentRef.createElement('div');
            menu.id = `${select.id}-menu`;
            menu.className = 'prompt-agent-model-menu surface-menu-hinge';
            if (parentId) menu.dataset.agentPopoverParent = parentId;
            menu.setAttribute('role', 'dialog');
            menu.setAttribute('aria-label', select.getAttribute('aria-label'));
            const settings = overviewTitle ? select.closest('.prompt-agent-settings') : null;
            const overview = settings?.checkVisibility() ? settings : null;
            const search = documentRef.createElement('input');
            search.type = 'search';
            search.className = 'prompt-agent-model-search';
            search.placeholder = `搜索${searchLabel}`;
            search.setAttribute('aria-label', `搜索${searchLabel}`);
            search.autocomplete = 'off';
            search.spellcheck = false;
            let back;
            if (overview) {
                const header = documentRef.createElement('div');
                header.className = 'prompt-agent-model-menu-header';
                back = documentRef.createElement('button');
                back.type = 'button';
                back.className = 'prompt-agent-model-back';
                back.textContent = overviewTitle;
                back.setAttribute('aria-label', '返回模型设置，当前为' + overviewTitle);
                back.title = '返回模型设置';
                back.addEventListener('click', () => close(true));
                search.placeholder = '搜索';
                header.append(back, search);
                menu.appendChild(header);
            } else menu.appendChild(search);
            const status = documentRef.createElement('div');
            status.className = 'prompt-agent-model-search-status';
            status.setAttribute('role', 'status');
            status.setAttribute('aria-live', 'polite');
            menu.appendChild(status);
            const list = documentRef.createElement('div');
            list.id = `${select.id}-options`;
            list.className = 'prompt-agent-model-options';
            list.setAttribute('role', 'listbox');
            list.setAttribute('aria-label', select.getAttribute('aria-label'));
            menu.appendChild(list);
            search.setAttribute('aria-controls', list.id);
            const options = getOptions();
            for (const option of options) {
                const item = documentRef.createElement('button');
                item.type = 'button';
                item.className = 'prompt-agent-model-option';
                renderModelLabel(item, option.textContent, option.name);
                if (option.name) {
                    item.classList.add('prompt-agent-model-route');
                    item.setAttribute('aria-label', option.textContent);
                    item.title = option.textContent;
                }
                item.disabled = option.disabled;
                item.setAttribute('role', 'option');
                item.setAttribute('aria-selected', String(option.selected));
                item.tabIndex = -1;
                item.dataset.modelId = option.value;
                if (option.providerId !== undefined) item.dataset.providerId = option.providerId;
                item.addEventListener('click', event => {
                    event.stopPropagation();
                    if (item.disabled || select.disabled) return;
                    close(true);
                    // An inherited display value may still need an explicit persisted choice.
                    const providerId = route?.getExplicitProviderId?.(option.value) ?? route?.getProviderId(option.value);
                    if (select.value !== option.value || (route && option.providerId !== undefined && providerId !== option.providerId)) {
                        select.value = option.value;
                        if (route && option.providerId !== undefined) route.setProviderId(option.value, option.providerId);
                        select.dispatchEvent(new Event('input', { bubbles: true }));
                        select.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                    sync();
                });
                list.appendChild(item);
            }
            const visibleItems = () => [...list.querySelectorAll('button:not([hidden])')];
            const filterOptions = () => {
                const query = search.value.trim().toLocaleLowerCase();
                let count = 0;
                for (const item of list.querySelectorAll('button')) {
                    const matches = !query || item.textContent.toLocaleLowerCase().includes(query);
                    item.hidden = !matches;
                    if (matches) count++;
                }
                status.textContent = count === 0 ? `没有匹配的${searchLabel}` : query ? `${count} 个匹配项` : `${list.children.length} 个选项`;
                status.hidden = route ? !query && count > 0 : !list.children.length;
            };
            search.addEventListener('input', filterOptions);
            filterOptions();
            documentRef.body.appendChild(menu);
            current = { select, trigger, menu, options, overview };
            surfaces?.openPopover(menu.id, { element: menu, trigger, close,
                parent: parentId });
            if (!current) return;
            if (overview) overview.inert = true;
            trigger.setAttribute('aria-expanded', 'true');
            position();
            search.focus();
            menu.addEventListener('keydown', event => {
                const items = visibleItems().filter(item => !item.disabled);
                const index = items.indexOf(documentRef.activeElement);
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
                else if (event.key === 'Tab') {
                    if (back && event.shiftKey && event.target === search) { event.preventDefault(); back.focus(); }
                    else if (back && !event.shiftKey && event.target === back) { event.preventDefault(); search.focus(); }
                    else close(true);
                }
                else if (back && event.target === back) return;
                else if (event.key === 'Enter' || (event.key === ' ' && documentRef.activeElement !== search)) {
                    if (documentRef.activeElement === search) {
                        if (items.length === 1) { event.preventDefault(); event.stopPropagation(); items[0].click(); }
                    } else { event.preventDefault(); event.stopPropagation(); items[index]?.click(); }
                }
                else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                    if (event.target === search && (event.key === 'Home' || event.key === 'End')) return;
                    event.preventDefault();
                    if (!items.length) return;
                    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : documentRef.activeElement === search
                        ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
                        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
                    items[next]?.focus();
                }
            });
            menu.addEventListener('wheel', event => event.stopPropagation(), { passive: true });
        };
        openers.set(select, open);
        trigger.addEventListener('click', open);
        trigger.addEventListener('keydown', event => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); open(); }
        });
        select.addEventListener('change', sync);
        refreshers.push(sync);
        const observer = new windowRef.MutationObserver(sync);
        observer.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'selected', 'value', 'label'] });
        cleanups.push(() => {
            observer.disconnect(); select.removeEventListener('change', sync); trigger.remove();
            select.classList.remove('prompt-agent-model-native');
            for (const [name, value] of [['tabindex', originalTabIndex], ['aria-hidden', originalHidden]]) {
                if (value === null) select.removeAttribute(name); else select.setAttribute(name, value);
            }
        });
        sync();
    }
    const outside = event => {
        if (current && !current.menu.contains(event.target) && !current.trigger.contains(event.target)) close();
    };
    documentRef.addEventListener?.('pointerdown', outside, true);
    windowRef?.addEventListener('resize', position);
    windowRef?.addEventListener('scroll', position, true);
    return { close, open: select => openers.get(select)?.(), refresh: () => refreshers.forEach(sync => sync()), destroy: () => { close(); openers.clear(); cleanups.forEach(cleanup => cleanup()); documentRef.removeEventListener?.('pointerdown', outside, true);
        windowRef?.removeEventListener('resize', position); windowRef?.removeEventListener('scroll', position, true); } };
}
