import { bindObjectStorage } from './object-storage.js';
import { createHttpBridge } from '../model-api/index.js';
import { clearWebModelGrants } from './provider-import.js';
import { onModelDelivery } from '../execution/model-runtime.js';
import { manualModelEditor, addProviderModels, protocolControl, providerModels, renderProviderModels, updateProviderStatus } from './provider-models.js';
import { revealSettingsContent } from './settings-navigation.js';
import { commitCutover, previewCutover, saveAuthorizedSettings } from './model-cutover.js';
import { bindSettingsCardOrder, createOrderHandle, moveSettingsCard } from './settings-card-order.js';

const catalogOf = provider => provider?.modelAccess?.targets?.find(t => t.operation === 'models');

function importNotice(state, provider) {
    if (!provider) return '';
    const rows = providerModels(state.models, provider.id).flatMap(group => group.rows);
    const repairs = state.modelMigration?.repairs || [];
    const local = repairs.filter(issue => issue.providerId === provider.id);
    const messages = [];
    if (local.some(r => r.code === 'credential_required')) {
        messages.push('无法读取此供应商的密钥，请重新填写。');
    } else if (local.some(r => r.code === 'invalid_target')) {
        messages.push('无法确认服务地址，请核对地址并重新填写密钥。');
    }
    for (const row of rows) {
        if (row.protocolId || !row.imports?.length) continue;
        const conflict = local.some(r => r.code === 'conflicting_protocol' && r.modelId === row.id);
        messages.push(row.modelId + (conflict ? ' 的旧协议冲突' : ' 的旧协议无法匹配') + '，请展开模型选择协议。');
    }
    return messages.join('');
}

export function createProviderWorkspace(ctx, store, dialogs, models) {
    const { state, documentRef: doc, providersList, modelsList } = ctx;
    const panel = doc.getElementById('provider-connection');
    const detail = panel.closest('.provider-detail');
    const session = ctx.providerSession;
    const bridge = session ? null : createHttpBridge(ctx.fetchImpl);
    const storage = session ? ctx.localStorageRef : undefined;
    const connected = provider => !!catalogOf(provider) && (!session || session.active(provider));
    onModelDelivery(({ id, providerId, success }) => {
        const row = state.models.find(m => m.id === id && m.providerId === providerId);
        const site = state.providers.find(p => p.id === providerId);
        if (!row || row.protocolId !== success.protocolId || site?.connectionVersion !== success.connection) return;
        row.lastSuccess = success;
        ctx.saveState();
    });
    let expanded, proposedRows;
    let editing = false, draft, revision = 0, pending = Promise.resolve(true), writing = 0;
    const current = () => state.providers.find(p => p.id === store.activeProviderId);
    const search = doc.getElementById('provider-search');
    const matches = doc.getElementById('provider-matches');
    let cursor = -1;
    search.oninput = () => {
        const query = search.value.trim().toLowerCase();
        cursor = -1;
        matches.replaceChildren();
        matches.hidden = !query;
        if (!query) return;
        function result(label, providerId, modelId) {
            const button = doc.createElement('button');
            button.className = 'btn btn-ghost';
            button.textContent = label;
            button.onclick = () => {
                if (writing) return;
                const filter = search.value;
                select(providerId, modelId);
                search.value = filter;
                if (modelId) focusModel(modelId);
                else panel.querySelector('input')?.focus();
            };
            matches.append(button);
        }
        for (const provider of state.providers) {
            if (provider.name.toLowerCase().includes(query)) result(provider.name, provider.id);
            for (const group of providerModels(state.models, provider.id)) {
                if ([group.name, group.modelId].some(value => value?.toLowerCase().includes(query))) {
                    result([group.name, group.modelId, provider.name].join(' · '), provider.id, group.id);
                }
            }
        }
        if (!matches.childElementCount) matches.textContent = '无匹配结果';
    };
    search.onclick = () => { if (search.value && matches.hidden) search.oninput(); };
    search.onkeydown = event => {
        const items = matches.children;
        if (event.key === 'Escape' && !matches.hidden) {
            event.stopPropagation();
            matches.hidden = true;
        }
        if (matches.hidden || !items.length) return;
        if (event.key === 'Enter') return items[Math.max(cursor, 0)].click();
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        cursor = (Math.max(cursor, event.key === 'ArrowUp' ? 0 : -1) +
            (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        for (const item of items) item.classList.toggle('btn-secondary', item === items[cursor]);
        items[cursor].scrollIntoView({ block: 'nearest' });
    };
    const message = text => { panel.querySelector('output').textContent = text; };

    function queue(write) {
        writing++;
        pending = pending.then(write).catch(() => {
            message(session ? '保存失败，请检查浏览器存储并重新填写密钥。' : '保存失败，请检查本机存储后重试。');
            return false;
        }).finally(() => writing--);
        return pending;
    }

    function bindOrder(list, field, keyOf) {
        const manage = doc.getElementById('provider-manage');
        const busy = () => writing > 0 || !!proposedRows || !!manage.value;
        return bindSettingsCardOrder(list, busy, (from, to, after) => {
            const previous = state[field];
            const next = moveSettingsCard(previous, keyOf, from, to, after);
            if (previous === next) return;
            manage.disabled = true;
            queue(async () => {
                try {
                    state[field] = next;
                    if (!await saveAuthorizedSettings(ctx.saveState, storage)) throw new Error('storage');
                } catch {
                    if (state[field] === next) state[field] = previous;
                    ctx.showToast('排序未能保存，请重试。', 'error');
                    return false;
                } finally {
                    manage.disabled = false;
                }
                const cards = [...list.children];
                const source = cards.find(card => card.dataset.orderId === from);
                const target = cards.find(card => card.dataset.orderId === to);
                if (source && target) {
                    const anchor = after ? target.nextElementSibling : target;
                    const focused = source.contains(doc.activeElement) && doc.activeElement;
                    if (list.moveBefore) list.moveBefore(source, anchor);
                    else list.insertBefore(source, anchor);
                    if (focused) {
                        focused.focus({ preventScroll: true });
                        focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                    }
                }
                if (search.value && !matches.hidden) search.oninput();
                models.updateAllNodeModelDropdowns({ orderOnly: true });
                return true;
            });
        });
    }
    const cancelProviderOrder = bindOrder(providersList, 'providers', provider => provider.id);
    const cancelModelOrder = bindOrder(modelsList, 'models', row => row.providerId === store.activeProviderId && row.providerModelId);
    const cancelOrder = () => cancelProviderOrder() || cancelModelOrder();

    async function persist(provider, proposed, key = '') {
        const providers = state.providers.filter(p => p.id !== provider.id);
        const index = state.providers.findIndex(p => p.id === provider.id);
        providers.splice(index < 0 ? providers.length : index, 0, provider);
        const next = { providers, models: state.models, modelMigration: state.modelMigration };
        const plan = previewCutover(next, models.getProviderModelListUrl, provider.id, false, proposed);
        const catalog = plan.batches[0]?.targets.find(t => t.operation === 'models');
        if (!catalog || plan.batches[0].targets.some(t => new URL(t.url).origin !== new URL(provider.endpoint).origin)) {
            throw new Error('invalid_target');
        }
        const authorization = session?.prepare(provider, key ? key.value.trim() : '',
            panel.querySelector('#remember-provider-key')?.checked ?? false);
        if (session && key) key.value = '';
        await commitCutover(next, plan, authorization?.bridge ?? bridge, async () => {
            const previous = { providers: state.providers, models: state.models, modelMigration: state.modelMigration };
            Object.assign(state, next);
            try {
                if (!await saveAuthorizedSettings(ctx.saveState, storage)) throw new Error('storage');
                return true;
            } catch (error) {
                Object.assign(state, previous);
                throw error;
            }
        }, session ? '' : key, { guided: true, atomic: true });
        try {
            await authorization?.commit();
        } catch {
            ctx.showToast('浏览器未能记住密钥。当前页面仍可使用，重开后请重新填写。', 'warning');
        }
        models.updateAllNodeModelDropdowns();
    }

    function saveConnection() {
        if (!editing) return pending;
        const id = store.activeProviderId;
        const { endpoint, name } = draft;
        const input = panel.querySelector('[data-field=apikey]');
        const apikey = session ? (input.value.trim() ? input : null) : draft.apikey;
        if (!/^https?:\/\//i.test(endpoint) || !URL.canParse(endpoint) || /[?#\\\s]/.test(endpoint) ||
            new URL(endpoint).username || new URL(endpoint).password) {
            message('请填写完整的 HTTP 或 HTTPS 服务地址。');
            return Promise.resolve(false);
        }
        if (!apikey && (!connected(current()) || current().endpoint !== endpoint)) {
            message('请为此地址填写 API 密钥。');
            return Promise.resolve(false);
        }
        const version = revision;
        return queue(async () => {
            if (version !== revision || !editing) return true;
            const old = current();
            const type = new URL(endpoint).hostname === 'generativelanguage.googleapis.com' ? 'google' : 'openai';
            const provider = { type, autoComplete: true, ...old, id, name: name || new URL(endpoint).host,
                endpoint, connectionVersion: (old?.connectionVersion || 0) + (apikey || old?.endpoint !== endpoint ? 1 : 0) };
            if (old?.endpoint !== endpoint) {
                Object.assign(provider, { type, autoComplete: true });
                delete provider.responsesEndpoint;
                delete provider.authMethod;
            }
            await persist(provider, state.models, apikey);
            if (version === revision) {
                editing = false;
                draft = undefined;
                render();
                if (session && !session.remembered(id)) message('密钥仅在当前页面有效。');
            }
            return true;
        });
    }

    let revealTimer, revealSequence = 0;
    function hideKey() {
        revealSequence++;
        clearTimeout(revealTimer);
        const input = panel.querySelector('[data-field=apikey]');
        if (!input?.readOnly || input.type !== 'text') return;
        input.value = '••••••••';
        input.type = 'password';
        panel.querySelector('.key-reveal use').setAttribute('href', '#icon-eye');
        panel.querySelector('.key-reveal span').textContent = '查看';
    }
    ctx.windowRef.addEventListener('blur', hideKey);
    ctx.windowRef.addEventListener('pagehide', hideKey);
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) hideKey(); });

    async function reveal(copy, event) {
        // Saving a model replaces its provider's authorization without rebuilding this form.
        const provider = current();
        if (editing || !connected(provider) || !panel.contains(event.currentTarget) || (session && !event.isTrusted)) return;
        const request = ++revealSequence;
        const { version, ...catalog } = catalogOf(provider);
        const { result, error } = session ? session.revealProviderKey(provider, event)
            : await bridge({ action: 'revealProviderKey', data: { providerId: provider.id, catalog, version } });
        if (request !== revealSequence || provider !== current() || editing) return;
        if (error || !result) return message('无法读取密钥，请重新填写。');
        if (copy) {
            await ctx.windowRef.navigator.clipboard.writeText(result);
            ctx.showToast('密钥已复制到剪贴板。', 'success');
            return;
        }
        const input = panel.querySelector('[data-field=apikey]');
        input.type = 'text';
        input.value = result;
        panel.querySelector('.key-reveal use').setAttribute('href', '#icon-eye-off');
        panel.querySelector('.key-reveal span').textContent = '隐藏';
        revealTimer = setTimeout(hideKey, 15000);
    }

    function renderConnection(provider) {
        hideKey();
        const ready = connected(provider);
        editing = editing || !ready;
        if (editing && !draft) draft = { endpoint: provider?.endpoint || '', name: provider?.name || '', apikey: '' };
        panel.innerHTML = `
            <section class="provider-connection-card">
            <div class="provider-section-header">
                <h3>${provider ? '连接设置' : '添加供应商'}</h3>
                <button class="btn btn-ghost btn-sm key-replace" ${editing ? 'hidden' : ''}>
                    <svg class="icon-sm" aria-hidden="true"><use href="#icon-pencil"/></svg>编辑连接
                </button>
            </div>
            <div class="provider-fields">
                <label>供应商名称<input data-field="name" autocomplete="off" placeholder="默认使用站点名称"></label>
                <label>服务地址<input data-field="endpoint" type="url" placeholder="https://example.com" autocomplete="off"></label>
                <div class="provider-key">
                    <label>API 密钥<input data-field="apikey" type="password" autocomplete="new-password"></label>
                    <div class="provider-controls" ${editing ? 'hidden' : ''}>
                        <button class="btn btn-secondary btn-sm key-reveal"><svg class="icon-sm" aria-hidden="true"><use href="#icon-eye"/></svg><span>查看</span></button>
                        <button class="btn btn-secondary btn-sm key-copy">复制</button>
                    </div>
                </div>
            </div>
            ${session ? '<label class="provider-remember"><input id="remember-provider-key" type="checkbox"> 在此浏览器记住密钥 <small>共用设备请取消勾选。更换地址需重新填写密钥。</small></label>' : ''}
            <output role="alert"></output>
            ${ready && !editing ? '<details class="object-storage"></details>' : ''}
            </section>
            <div class="provider-section-header provider-model-tools">
                <h3>模型</h3>
                <div class="provider-controls">
                    <button class="btn btn-accent btn-sm card-btn-fetch-models">获取模型列表</button>
                    <button class="btn btn-secondary btn-sm" id="btn-add-model">手动添加</button>
                </div>
            </div>`;
        bindObjectStorage(panel, provider);
        if (session) {
            const remember = panel.querySelector('#remember-provider-key');
            remember.checked = session.remembered(store.activeProviderId) ?? draft?.remember ?? true;
            remember.onblur = () => {
                if (editing && !writing && panel.querySelector('[data-field=apikey]').value.trim()) saveConnection();
            };
            remember.onchange = async () => {
                if (draft) draft.remember = remember.checked;
                if (editing && panel.querySelector('[data-field=apikey]').value.trim()) {
                    await saveConnection();
                    return;
                }
                const selected = current();
                if (!connected(selected)) return;
                remember.disabled = true;
                try {
                    await session.setRemembered(selected.id, remember.checked);
                } catch {
                    remember.checked = !remember.checked;
                    message('未能更改密钥保存方式，请检查浏览器存储后重试。');
                } finally {
                    remember.disabled = false;
                }
            };
        }
        for (const input of panel.querySelectorAll('input[data-field]')) {
            const field = input.dataset.field;
            input.dataset.id = store.activeProviderId;
            input.readOnly = !editing;
            input.value = editing ? draft[field] : field === 'apikey' ? '••••••••' : provider[field];
            if (editing) {
                if (field === 'apikey' && ready) input.placeholder = '留空保留原密钥';
                input.oninput = () => {
                    revision++;
                    if (field === 'endpoint' && draft.endpoint !== input.value.trim()) {
                        if (session) {
                            session.revoke(store.activeProviderId);
                            if (catalogOf(provider)) {
                                provider.modelAccess = { targets: [] };
                                clearWebModelGrants(state.models, provider.id);
                                updateProviderStatus(modelsList, state.models, provider);
                                models.updateAllNodeModelDropdowns();
                            }
                        }
                        draft.apikey = '';
                        panel.querySelector('[data-field=apikey]').value = '';
                    }
                    if (!session || field !== 'apikey') draft[field] = input.value.trim();
                };
                input.onblur = event => {
                    if (event.relatedTarget?.id !== 'remember-provider-key') saveConnection();
                };
            }
        }
        panel.querySelector('.key-replace').onclick = () => {
            editing = true;
            renderConnection(current());
            panel.querySelector('[data-field=apikey]').focus();
        };
        // Both actions save the draft themselves. Keep focus in the input until
        // click so a fast blur-save cannot replace the pressed button first.
        if (editing) panel.querySelector('.provider-model-tools').onmousedown = event => {
            if (event.button === 0 && event.target.closest('button')
                && doc.activeElement?.matches('input[data-field]')) event.preventDefault();
        };
        panel.querySelector('#btn-add-model').onclick = () => manual(store.activeProviderId);
        panel.querySelector('.card-btn-fetch-models').onclick = () => fetchList(store.activeProviderId);
        panel.querySelector('.key-reveal').onclick = event => panel.querySelector('[data-field=apikey]').type === 'text'
            ? hideKey() : reveal(false, event).catch(() => message('密钥读取失败'));
        panel.querySelector('.key-copy').onclick = event => reveal(true, event).catch(() => message('无法访问剪贴板，请查看后手动复制。'));
    }

    async function fetchList(id) {
        if (await saveConnection() && id === current()?.id && !editing) await models.fetchProviderModels(id);
    }

    function focusModel(id) {
        const card = modelsList.querySelector(`[data-model-id="${CSS.escape(id)}"]`);
        card?.querySelector('.card-header')?.focus({ preventScroll: true });
        card?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    function renderModels() {
        const providerId = store.activeProviderId;
        renderProviderModels({ doc, list: modelsList, rows: proposedRows || state.models, providerId, expanded,
            provider: current(),
            toggle(id) {
                expanded = expanded === id ? null : id;
                renderModels();
                if (expanded) revealSettingsContent(modelsList.querySelector('.provider-model-editor'), 'in-place');
                focusModel(id);
            },
            change(group, replacement, task) {
                if (session && !connected(current())) {
                    message('请先为当前地址填写 API 密钥。');
                    renderModels();
                    return;
                }
                const ids = new Set(group.rows.map(row => row.id));
                // Keep the edited card in place even when its capabilities were interleaved on import.
                const rows = proposedRows || state.models;
                const next = rows.filter(row => !ids.has(row.id));
                next.splice(rows.indexOf(group.rows[0]), 0, ...replacement);
                writeModels(providerId, next);
                renderModels();
                if (task) protocolControl(modelsList, task)?.focus({ preventScroll: true });
            }
        });
    }

    function writeModels(id, next) {
        proposedRows = next;
        modelsList.setAttribute('aria-busy', 'true');
        message('');
        return queue(async () => {
            if (next !== proposedRows) return true;
            try {
                if (current()?.id !== id) return false;
                await persist(current(), next);
                if (next === proposedRows) {
                    proposedRows = undefined;
                    updateProviderStatus(modelsList, state.models, current());
                }
                return true;
            } finally {
                if (!proposedRows || next === proposedRows) modelsList.setAttribute('aria-busy', 'false');
            }
        });
    }

    async function addSelected(id, selected, expand = false) {
        if (id !== current()?.id || !selected.length) return;
        const rows = proposedRows || state.models;
        const next = addProviderModels(rows, id, selected);
        if ((proposedRows || next.length !== rows.length) && !await writeModels(id, next)) return;
        dialogs.closeProviderModelsDialog();
        if (expand) expanded = providerModels(next, id).find(group => group.modelId === selected[0].id)?.id;
        renderModels();
        if (expand && expanded) focusModel(expanded);
    }

    async function manual(id) {
        if (!await saveConnection() || id !== current()?.id || editing) return;
        dialogs.closeProviderModelsDialog();
        if (modelsList.querySelector('#manual-model-id')) return;
        const editor = manualModelEditor(doc, id, entry => addSelected(id, [entry], true));
        modelsList.prepend(editor);
        editor.querySelector('#manual-model-id').focus();
    }

    function reset() {
        hideKey();
        cancelOrder();
        search.value = '';
        matches.hidden = true;
        store.activeModelFetchRequestId++;
        dialogs.closeProviderModelsDialog();
        expanded = proposedRows = undefined;
        revision++;
        editing = false;
        draft = undefined;
        // Keep the outgoing form's geometry through dismissal, but discard its key immediately.
        const key = panel.querySelector('[data-field=apikey]');
        if (key) {
            key.type = 'password';
            key.value = key.value ? '••••••••' : '';
        }
    }

    function select(id, modelId) {
        if (writing) return;
        const previous = state.providers.findIndex(provider => provider.id === store.activeProviderId);
        const next = state.providers.findIndex(provider => provider.id === id);
        reset();
        store.activeProviderId = id;
        expanded = modelId;
        render();
        if (next !== previous) revealSettingsContent(detail, next > previous ? 'below' : 'above');
    }

    function render() {
        if (!current() && !editing) store.activeProviderId = state.providers[0]?.id || '';
        providersList.replaceChildren();
        for (const provider of state.providers) {
            const button = doc.createElement('button');
            button.className = 'provider-config-card';
            button.dataset.providerId = provider.id;
            button.innerHTML = '<svg aria-hidden="true"><use href="#icon-provider"/></svg>';
            button.append(provider.name || provider.endpoint);
            button.setAttribute('aria-current', String(provider === current()));
            button.onclick = () => {
                if (writing || provider === current()) return;
                const restoreFocus = doc.activeElement === button;
                select(provider.id);
                if (restoreFocus) providersList.querySelector('[aria-current="true"]')?.focus({ preventScroll: true });
            };
            const row = doc.createElement('div');
            row.className = 'provider-order-row';
            row.dataset.orderId = provider.id;
            row.append(button, createOrderHandle(doc, '供应商「' + (provider.name || provider.endpoint) + '」', state.providers.length < 2));
            providersList.append(row);
        }
        modelsList.replaceChildren();
        if (!current() && !editing) {
            panel.textContent = session ? '添加供应商后，默认在此浏览器记住密钥。共用设备请取消勾选。' :
                '添加供应商，填写服务地址和 API 密钥。';
            return;
        }
        renderConnection(current());
        message(importNotice(state, current()));
        renderModels();
    }

    function addProvider() {
        if (writing) return;
        reset();
        editing = true;
        store.activeProviderId = crypto.randomUUID();
        render();
        revealSettingsContent(detail, 'below');
        panel.querySelector('input').focus();
    }

    return { render, reset, hideKey, select, addProvider, manual, fetchList, addSelected, cancelOrder, get busy() { return writing > 0; } };
}
