/**
 * Manages settings-owned floating panels, help overlays, and dialogs.
 */
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { recommendProtocol } from '../model-api/index.js';

export function createSettingsDialogs({ ctx, store, getDeps }) {
    const {
        state,
        settingsModal,
        documentRef,
        windowRef
    } = ctx;
    const surfaces = getSurfaceCoordinator(documentRef);

    const {
        modelFetchDialogState,
        networkProxyStatusState
    } = store;

    function escapeHtml(value) {
        return String(value || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatGeneralSettingsHelpContent(value) {
        return escapeHtml(value).replace(/\n/g, '<br>');
    }

    function renderGeneralSettingsHelpLabel(title, description, options = {}) {
        const labelClass = options.emphasis ? 'general-settings-toggle-title' : 'general-settings-label-text';
        const safeTitle = escapeHtml(title);
        const safeDescriptionAttr = escapeHtml(description).replace(/\n/g, '&#10;');
        const titleMarkup = options.controlId
            ? `<label class="${labelClass}" for="${escapeHtml(options.controlId)}">${safeTitle}</label>`
            : `<span class="${labelClass}">${safeTitle}</span>`;
        return `
            <div class="general-settings-label-main">
                ${titleMarkup}
                <div class="general-settings-help">
                    <button
                        type="button"
                        class="general-settings-help-trigger"
                        aria-expanded="false"
                        aria-label="查看“${safeTitle}”说明"
                        data-help-title="${safeTitle}"
                        data-help-description="${safeDescriptionAttr}"
                    >?</button>
                </div>
            </div>
        `;
    }

    function ensureGeneralSettingsHelpOverlay() {
        if (store.generalSettingsHelpOverlay?.isConnected) return store.generalSettingsHelpOverlay;

        const overlay = documentRef.createElement('div');
        overlay.className = 'general-settings-floating-help hidden';
        overlay.setAttribute('role', 'tooltip');
        overlay.setAttribute('aria-hidden', 'true');
        overlay.innerHTML = `
            <strong class="general-settings-floating-help-title"></strong>
            <span class="general-settings-floating-help-body"></span>
        `;
        (documentRef.body || documentRef.documentElement).appendChild(overlay);
        store.generalSettingsHelpOverlay = overlay;
        return overlay;
    }

    function syncGeneralSettingsHelpState(container, activeTrigger = null) {
        if (!container) return;
        container.querySelectorAll('.general-settings-help').forEach((helpRoot) => {
            const trigger = helpRoot.querySelector('.general-settings-help-trigger');
            const shouldOpen = !!trigger && trigger === activeTrigger;
            helpRoot.classList.toggle('is-open', shouldOpen);
            if (trigger) trigger.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
        });
    }

    function positionGeneralSettingsHelpOverlay(trigger, overlay) {
        if (!trigger || !overlay) return;

        const triggerRect = trigger.getBoundingClientRect();
        const viewportWidth = Math.max(windowRef.innerWidth || 0, documentRef.documentElement?.clientWidth || 0);
        const viewportHeight = Math.max(windowRef.innerHeight || 0, documentRef.documentElement?.clientHeight || 0);
        const margin = 12;
        const gap = 10;
        const maxWidth = Math.min(320, Math.max(220, viewportWidth - (margin * 2)));

        overlay.style.maxWidth = `${maxWidth}px`;
        overlay.style.left = '0px';
        overlay.style.top = '0px';

        const overlayRect = overlay.getBoundingClientRect();
        const preferTop = triggerRect.bottom + gap + overlayRect.height > viewportHeight - margin
            && triggerRect.top - gap - overlayRect.height >= margin;
        const naturalTop = preferTop
            ? triggerRect.top - overlayRect.height - gap
            : triggerRect.bottom + gap;
        const top = Math.min(
            Math.max(margin, naturalTop),
            Math.max(margin, viewportHeight - overlayRect.height - margin)
        );
        const preferredLeft = triggerRect.left - 10;
        const left = Math.min(
            Math.max(margin, preferredLeft),
            Math.max(margin, viewportWidth - overlayRect.width - margin)
        );
        const arrowLeft = Math.min(
            Math.max(20, (triggerRect.left + (triggerRect.width / 2)) - left),
            overlayRect.width - 20
        );

        overlay.dataset.placement = preferTop ? 'top' : 'bottom';
        overlay.style.left = `${left}px`;
        overlay.style.top = `${top}px`;
        overlay.style.setProperty('--general-settings-floating-help-arrow-left', `${arrowLeft}px`);
    }

    function closeGeneralSettingsHelpPopovers(container) {
        surfaces?.forgetPopover('settings-help');
        store.activeGeneralSettingsHelpTrigger = null;
        syncGeneralSettingsHelpState(container, null);
        if (!store.generalSettingsHelpOverlay) return;
        store.generalSettingsHelpOverlay.classList.add('hidden');
        store.generalSettingsHelpOverlay.setAttribute('aria-hidden', 'true');
    }

    function openGeneralSettingsHelpPopover(trigger, container) {
        if (!trigger || !container) return;

        const overlay = ensureGeneralSettingsHelpOverlay();
        const title = trigger.getAttribute('data-help-title') || '';
        const description = trigger.getAttribute('data-help-description') || '';
        const titleEl = overlay.querySelector('.general-settings-floating-help-title');
        const bodyEl = overlay.querySelector('.general-settings-floating-help-body');

        if (titleEl) titleEl.textContent = title;
        if (bodyEl) bodyEl.innerHTML = formatGeneralSettingsHelpContent(description);

        overlay.classList.remove('hidden');
        overlay.setAttribute('aria-hidden', 'false');
        surfaces?.openPopover('settings-help', { element: overlay, trigger, owner: settingsModal,
            close: () => closeGeneralSettingsHelpPopovers(container) });
        store.activeGeneralSettingsHelpTrigger = trigger;
        syncGeneralSettingsHelpState(container, trigger);
        positionGeneralSettingsHelpOverlay(trigger, overlay);
    }

    function refreshGeneralSettingsHelpPopoverPosition() {
        if (
            !store.activeGeneralSettingsHelpTrigger ||
            !store.generalSettingsHelpOverlay ||
            store.generalSettingsHelpOverlay.classList.contains('hidden')
        ) {
            return;
        }
        if (!store.activeGeneralSettingsHelpTrigger.isConnected) {
            closeGeneralSettingsHelpPopovers(documentRef.getElementById('general-settings'));
            return;
        }
        positionGeneralSettingsHelpOverlay(store.activeGeneralSettingsHelpTrigger, store.generalSettingsHelpOverlay);
    }

    function initGeneralSettingsHelpInteractions(container) {
        if (!container || container.dataset.generalSettingsHelpBound === '1') return;

        container.addEventListener('click', (event) => {
            const trigger = event.target.closest('.general-settings-help-trigger');
            if (!trigger || !container.contains(trigger)) return;

            event.preventDefault();
            event.stopPropagation();

            const shouldOpen = (
                store.activeGeneralSettingsHelpTrigger !== trigger ||
                !store.generalSettingsHelpOverlay ||
                store.generalSettingsHelpOverlay.classList.contains('hidden')
            );

            if (!shouldOpen) {
                closeGeneralSettingsHelpPopovers(container);
                return;
            }

            openGeneralSettingsHelpPopover(trigger, container);
        });

        if (!store.generalSettingsHelpDismissBound) {
            documentRef.addEventListener('click', (event) => {
                const activeContainer = documentRef.getElementById('general-settings');
                if (!activeContainer) return;

                const helpRoot = event.target.closest('.general-settings-help');
                if (helpRoot && activeContainer.contains(helpRoot)) return;
                if (store.generalSettingsHelpOverlay?.contains(event.target)) return;

                closeGeneralSettingsHelpPopovers(activeContainer);
            });
            windowRef.addEventListener('resize', refreshGeneralSettingsHelpPopoverPosition);
            store.generalSettingsHelpDismissBound = true;
        }

        container.dataset.generalSettingsHelpBound = '1';
    }

    function getProviderModelsDialog() {
        let dialog = documentRef.getElementById('provider-models-dialog');
        if (dialog) return dialog;

        dialog = documentRef.createElement('div');
        dialog.id = 'provider-models-dialog';
        dialog.className = 'provider-models-dialog hidden';
        (documentRef.body || settingsModal).appendChild(dialog);
        return dialog;
    }

    function closeProviderModelsDialog() {
        const dialog = getProviderModelsDialog();
        dialog.classList.add('hidden');
        modelFetchDialogState.selected.clear();
        modelFetchDialogState.task = '';
        modelFetchDialogState.providerId = '';
        modelFetchDialogState.models = [];
        modelFetchDialogState.query = '';
        modelFetchDialogState.loading = false;
        modelFetchDialogState.error = '';
        modelFetchDialogState.warning = '';
        modelFetchDialogState.status = '';
    }

    function getApiSettingsHelpDialog() {
        let dialog = documentRef.getElementById('api-settings-help-dialog');
        if (dialog) return dialog;

        dialog = documentRef.createElement('div');
        dialog.id = 'api-settings-help-dialog';
        dialog.className = 'api-settings-help-dialog hidden';
        (documentRef.body || settingsModal).appendChild(dialog);
        return dialog;
    }

    function closeApiSettingsHelpDialog() {
        getApiSettingsHelpDialog().classList.add('hidden');
    }

    function getNetworkProxyHintDialog() {
        let dialog = documentRef.getElementById('network-proxy-hint-dialog');
        if (dialog) return dialog;

        dialog = documentRef.createElement('div');
        dialog.id = 'network-proxy-hint-dialog';
        dialog.className = 'api-settings-help-dialog hidden';
        (documentRef.body || settingsModal).appendChild(dialog);
        return dialog;
    }

    function closeNetworkProxyHintDialog() {
        getNetworkProxyHintDialog().classList.add('hidden');
    }

    function openSettingsProxyTab() {
        const settingsModalApi = windowRef.__cainflowSettingsModalApi;
        settingsModalApi?.openSettingsModal();
        const targetBtn = documentRef.querySelector('.modal-tab-btn[data-tab="proxy"]');
        targetBtn?.click();
    }

    function getNetworkProxyAttemptSummary(attempts = []) {
        if (!Array.isArray(attempts) || attempts.length === 0) return '';
        return attempts.map((attempt) => {
            const label = String(attempt?.name || attempt?.url || '检测目标').trim();
            if (attempt?.success) {
                const latencyText = Number.isFinite(attempt?.latency) && attempt.latency > 0 ? `，${attempt.latency}ms` : '';
                return `• ${label}：可访问${latencyText}`;
            }
            return `• ${label}：${attempt?.detail || '访问失败'}`;
        }).join('<br>');
    }

    function renderNetworkProxyHintDialog() {
        const dialog = getNetworkProxyHintDialog();
        const result = networkProxyStatusState.result || {};
        const attemptsSummary = getNetworkProxyAttemptSummary(result.attempts);

        dialog.innerHTML = `
            <div class="api-settings-help-backdrop" data-close-network-proxy-hint="true"></div>
            <div class="api-settings-help-panel network-proxy-hint-panel" role="dialog" aria-modal="true" aria-labelledby="network-proxy-hint-title">
                <div class="api-settings-help-header">
                    <div>
                        <h3 id="network-proxy-hint-title">网络设置提醒</h3>
                        <div class="api-settings-help-subtitle">当前检测结果显示，请求链路和设置中的代理开关状态可能并不一致。</div>
                    </div>
                    <button type="button" class="api-settings-help-close" data-close-network-proxy-hint="true" title="关闭">×</button>
                </div>
                <div class="api-settings-help-body">
                    <section class="api-settings-help-section">
                        <h4>详细说明</h4>
                        <p>当前检测到后端发出的请求可以访问常见境外探测目标，但是设置中的代理选项没有打开。你可能是开启了代理软件的 <code>TUN</code> 模式或者虚拟网卡模式，或者配置了软路由，也可能是其他透明代理规则让请求实际走了代理链路。</p>
                        <p>此时向 API 供应商发出的请求，可能会被代理软件判定为需要走代理，从而导致链接不稳定。有些国内中转站会更容易出现这种情况。</p>
                        <p>建议关闭 <code>TUN</code> 模式，或者在代理软件中添加规则解决此问题。</p>
                    </section>
                    ${attemptsSummary ? `
                    <section class="api-settings-help-section">
                        <h4>本次检测目标</h4>
                        <p>${attemptsSummary}</p>
                    </section>` : ''}
                </div>
                <div class="modal-footer network-proxy-hint-footer">
                    <button type="button" class="btn btn-secondary" data-close-network-proxy-hint="true">我知道了</button>
                    <button type="button" class="btn btn-primary" id="btn-open-proxy-settings-from-hint">打开代理设置</button>
                </div>
            </div>
        `;

        dialog.classList.remove('hidden');
        dialog.querySelectorAll('[data-close-network-proxy-hint="true"]').forEach((element) => {
            element.addEventListener('click', closeNetworkProxyHintDialog);
        });
        dialog.querySelector('#btn-open-proxy-settings-from-hint')?.addEventListener('click', () => {
            closeNetworkProxyHintDialog();
            openSettingsProxyTab();
        });
    }

    function renderApiSettingsHelpDialog() {
        const dialog = getApiSettingsHelpDialog();
        const web = !!ctx.providerSession;
        dialog.innerHTML = `
            <div class="api-settings-help-backdrop" data-close-api-help="true"></div>
            <div class="api-settings-help-panel" role="dialog" aria-modal="true" aria-labelledby="api-settings-help-title">
                <div class="api-settings-help-header">
                    <div>
                        <h3 id="api-settings-help-title">供应商与模型帮助</h3>
                        <div class="api-settings-help-subtitle">保存配置不会试运行。使用节点或助手时才会调用模型。</div>
                    </div>
                    <button type="button" class="api-settings-help-close" data-close-api-help="true" title="关闭">×</button>
                </div>
                <div class="api-settings-help-body">
                    <section class="api-settings-help-section">
                        <h4>1. 创建或复制 API 密钥</h4>
                        <p>先到你的模型服务商控制台创建 API Key。常见位置是“API Keys”“开发者”“密钥管理”或“令牌”。复制后粘贴到 CainFlow 的“API 密钥”输入框。</p>
                        <p>查看后 15 秒自动隐藏。能操作已打开应用的人可以查看和复制密钥。分享屏幕前请收起密钥，复制后注意清理剪贴板。</p>
                    </section>
                    <section class="api-settings-help-section">
                        <h4>2. 设置 API 供应商</h4>
                        <ul>
                            <li><strong>供应商名称</strong> 建议用能区分服务站点的名字，例如公司网关。</li>
                            <li><strong>服务地址</strong> ${web ? '请使用 HTTPS。仅本机回环地址支持 HTTP' : '填写完整的 HTTP 或 HTTPS 地址'}，例如 <code>https://api.openai.com</code>。</li>
                            <li><strong>API 密钥</strong> ${web ? '离开输入框后默认在此浏览器记住密钥。共用设备请取消勾选，密钥仅当前页面可用。站点备份和配置导出不含密钥。' : '离开输入框后自动保存到本机，默认打码。'}更换服务地址时请重新填写。</li>
                        </ul>
                    </section>
                    <section class="api-settings-help-section">
                        <h4>3. 在当前供应商下添加模型</h4>
                        <p>点击“获取模型列表”后勾选并确认。关闭列表会放弃本次选择。没有目录时点“手动添加”，输入完整模型 ID，选择用途与协议，再点“添加模型”。请保留大小写和标点。</p>
                        <p>展开一个模型，为对话、生图、视频分别勾选用途并选择协议。改动会自动保存。待补充的用途可以稍后再选。</p>
                    </section>
                    <section class="api-settings-help-section">
                        <h4>4. 在节点和助手中选用</h4>
                        <p>先选供应商，再选该用途下的模型。遇到同名模型，请核对站点。电商套图和产品精修的不同步骤可以分别选站点。</p>
                        <ul>
                            <li>获取列表只读取目录。“可选用”表示本地配置齐全。“调用成功”按站点、模型和用途分别记录交付时间。</li>
                            <li>供应商拒绝所选值时，检查错误并自行修改后再运行。协议更新后，旧参数失效时需手动取消或改选。协议缺失时，回到模型设置为对应用途重选。</li>
                            <li>停止等待后，远程任务可能继续计费。已有任务请优先恢复原任务，提交结果未知时先到原站点核对。</li>
                        </ul>
                    </section>
                    <section class="api-settings-help-section">
                        <h4>5. 升级与维护</h4>
                        <p>${web ? '清除站点数据会删除已保存的配置和密钥。请先做好站点备份，恢复后重新填写密钥。' : '升级时会自动导入可确认的配置。按提示为个别站点补填密钥或重选内置协议。相同协议提供相同的参数选项。原工作流、历史和归档会保留。'}请保留在途任务的原站点和模型，直到结果保存完成。</p>
                        <p>在“批量管理”中选择管理供应商或当前供应商的模型。删除供应商会一并移除已保存的密钥和名下模型。仅删除模型会保留连接。确认前请检查受影响的节点。</p>
                    </section>
                    <section class="api-settings-help-section">
                        <h4>6. 常见问题</h4>
                        <ul>
                            <li>请求失败或超时时，检查 API 地址、密钥、供应商后台余额或权限。</li>
                            <li>${web ? '网页由浏览器直连供应商，服务端需允许本站跨域访问（CORS）。连接失败时请确认网络和跨域权限。' : '本地或局域网接口无法访问时，确认服务已启动，检查地址、端口和防火墙。需要直连时，在“代理设置”关闭“启用代理”。'}</li>
                            <li>节点找不到模型时，在设置中按名称或模型 ID 搜索，检查供应商连接、模型用途和对应协议。删除配置后需重新选择。</li>
                        </ul>
                    </section>
                </div>
            </div>
        `;
        dialog.classList.remove('hidden');
        dialog.querySelectorAll('[data-close-api-help="true"]').forEach((element) => {
            element.addEventListener('click', closeApiSettingsHelpDialog);
        });
    }

    function renderProviderModelsDialog(options = {}) {
        const dialog = getProviderModelsDialog();
        const previousListScrollTop = options.preserveListScroll
            ? dialog.querySelector('.provider-models-list')?.scrollTop || 0
            : 0;
        const deps = getDeps();
        const provider = state.providers.find((candidate) => candidate.id === modelFetchDialogState.providerId);
        if (!provider) {
            dialog.classList.add('hidden');
            return;
        }

        const query = modelFetchDialogState.query.trim().toLowerCase();
        const { task, selected } = modelFetchDialogState;
        const filteredModels = modelFetchDialogState.models.filter(model =>
            (!task || model.taskType === task) && (!query || model.id.toLowerCase().includes(query) ||
                model.name.toLowerCase().includes(query)));
        const totalCount = modelFetchDialogState.models.length;
        const visibleCount = filteredModels.length;
        const countText = modelFetchDialogState.loading
            ? (totalCount ? `已获取 ${totalCount} 个模型` : (modelFetchDialogState.status || '正在获取模型列表...'))
            : query || task
                ? `匹配 ${visibleCount} 个 / 共 ${totalCount} 个模型`
                : `共获取 ${totalCount} 个模型`;
        const modelRows = filteredModels.map((model) => {
            const recommendation = recommendProtocol(model.id);
            const exists = deps.modelAlreadyExists(provider.id, model.id);
            return `
                <label class="provider-models-row">
                    <input type="checkbox" class="catalog-check" data-model-id="${escapeHtml(model.id)}" aria-label="${exists ? '已添加' : '选择'} ${escapeHtml(model.id)}" ${exists ? 'checked disabled' : selected.has(model.id) ? 'checked' : ''} />
                    <span class="provider-models-row-main">
                        ${model.name && model.name !== model.id ? `<span class="provider-models-row-name">${escapeHtml(model.name)}</span>` : ''}
                        <span class="provider-models-row-id">${escapeHtml(model.id)}</span>
                    </span>
                    <span class="provider-models-badge">${escapeHtml(deps.getFetchedModelTaskTypeLabel(model.taskType))} · ${escapeHtml(recommendation?.name || '待补充协议')}</span>
                    ${exists ? '<span class="catalog-existing">已添加</span>' : ''}
                </label>
            `;
        }).join('');

        const emptyText = modelFetchDialogState.loading
            ? (modelFetchDialogState.status || '正在获取模型列表...')
            : modelFetchDialogState.error
                ? modelFetchDialogState.error
                : query || task
                    ? '没有匹配的模型'
                    : '暂无可显示的模型';

        dialog.innerHTML = `
            <div class="provider-models-backdrop" data-close-models="true"></div>
            <div class="provider-models-panel" role="dialog" aria-modal="true" aria-labelledby="provider-models-title">
                <div class="provider-models-header">
                    <div>
                        <h3 id="provider-models-title">选择要添加的模型</h3>
                        <div class="provider-models-subtitle">${escapeHtml(deps.getSafeProviderName(provider))}</div>
                    </div>
                    <button type="button" class="provider-models-close" data-close-models="true" title="关闭">×</button>
                </div>
                <div class="provider-models-search-row">
                    <input id="provider-models-search" type="search" value="${escapeHtml(modelFetchDialogState.query)}" placeholder="搜索模型 ID 或名称" autocomplete="off" />
                    <select id="catalog-task" class="ui-select" aria-label="按模型用途筛选">
                        ${['', 'chat', 'image', 'video', 'inference'].map(value =>
                            `<option value="${value}" ${value === task ? 'selected' : ''}>${value ? escapeHtml(deps.getFetchedModelTaskTypeLabel(value)) : '全部用途'}</option>`).join('')}
                    </select>
                    <button type="button" class="btn btn-secondary btn-sm" id="provider-models-refresh" ${modelFetchDialogState.loading ? 'disabled' : ''}>重新获取</button>
                </div>
                <div class="provider-models-count">
                    <label class="catalog-select"><input type="checkbox" id="catalog-all">全选当前结果</label>
                    <span role="status">${escapeHtml(countText)}${modelFetchDialogState.warning ? ` · ${escapeHtml(modelFetchDialogState.warning)}` : ''}</span>
                </div>
                <div class="provider-models-list">
                    ${modelRows || `<div class="provider-models-empty">${escapeHtml(emptyText)}</div>`}
                </div>
                <div class="catalog-actions">
                    <button type="button" class="btn btn-secondary btn-sm" id="catalog-manual">手动添加</button>
                    <span role="status"></span>
                    <button type="button" id="catalog-add" class="btn btn-accent btn-sm">确认添加</button>
                </div>
            </div>
        `;
        dialog.classList.remove('hidden');

        dialog.querySelectorAll('[data-close-models="true"]').forEach((element) => {
            element.addEventListener('click', closeProviderModelsDialog);
        });
        dialog.querySelector('#provider-models-refresh')?.addEventListener('click', () => {
            deps.fetchProviderModels(provider.id);
        });
        dialog.querySelector('#provider-models-search')?.addEventListener('input', (event) => {
            modelFetchDialogState.query = event.target.value;
            renderProviderModelsDialog({ keepSearchFocus: true });
        });
        dialog.querySelector('#catalog-task').onchange = event => {
            modelFetchDialogState.task = event.target.value;
            renderProviderModelsDialog();
            dialog.querySelector('#catalog-task').focus();
        };
        const add = dialog.querySelector('#catalog-add');
        const all = dialog.querySelector('#catalog-all');
        const available = [...dialog.querySelectorAll('.catalog-check:enabled')];
        all.disabled = !available.length || modelFetchDialogState.loading;
        all.onchange = () => {
            for (const input of available) {
                input.checked = all.checked;
                if (all.checked) selected.add(input.dataset.modelId);
                else selected.delete(input.dataset.modelId);
            }
            update();
        };
        const update = () => {
            const checked = available.filter(input => input.checked).length;
            all.checked = checked > 0 && checked === available.length;
            all.indeterminate = checked > 0 && checked < available.length;
            dialog.querySelector('.catalog-actions span').textContent = `已选择 ${selected.size} 个`;
            add.disabled = !selected.size || modelFetchDialogState.loading;
        };
        dialog.querySelector('.provider-models-list').onchange = event => {
            const input = event.target;
            if (!input.matches('.catalog-check')) return;
            if (input.checked) selected.add(input.dataset.modelId);
            else selected.delete(input.dataset.modelId);
            update();
        };
        update();
        dialog.querySelector('#catalog-manual').onclick = () => deps.setup.manual(provider.id);
        add.onclick = () => deps.setup.addSelected(provider.id,
            modelFetchDialogState.models.filter(model => selected.has(model.id)));

        if (options.keepSearchFocus) {
            const searchInput = dialog.querySelector('#provider-models-search');
            searchInput?.focus();
            searchInput?.setSelectionRange(searchInput.value.length, searchInput.value.length);
        }
        if (options.preserveListScroll) {
            const list = dialog.querySelector('.provider-models-list');
            if (list) list.scrollTop = previousListScrollTop;
        }
    }

    function closeAllSettingsOverlays() {
        closeApiSettingsHelpDialog();
        closeProviderModelsDialog();
        closeNetworkProxyHintDialog();
        closeGeneralSettingsHelpPopovers(documentRef.getElementById('general-settings'));
    }

    function closeTopSettingsOverlay() {
        if (store.generalSettingsHelpOverlay && !store.generalSettingsHelpOverlay.classList.contains('hidden')) {
            closeGeneralSettingsHelpPopovers(documentRef.getElementById('general-settings'));
            return true;
        }
        const overlayClosers = [
            ['provider-models-dialog', closeProviderModelsDialog],
            ['network-proxy-hint-dialog', closeNetworkProxyHintDialog],
            ['api-settings-help-dialog', closeApiSettingsHelpDialog]
        ];
        for (const [id, closeOverlay] of overlayClosers) {
            const overlay = documentRef.getElementById(id);
            if (!overlay || overlay.classList.contains('hidden')) continue;
            closeOverlay();
            return true;
        }
        return false;
    }

    return {
        escapeHtml,
        renderGeneralSettingsHelpLabel,
        initGeneralSettingsHelpInteractions,
        closeGeneralSettingsHelpPopovers,
        refreshGeneralSettingsHelpPopoverPosition,
        renderApiSettingsHelpDialog,
        closeApiSettingsHelpDialog,
        renderProviderModelsDialog,
        closeProviderModelsDialog,
        renderNetworkProxyHintDialog,
        closeNetworkProxyHintDialog,
        closeTopSettingsOverlay,
        openSettingsProxyTab,
        getNetworkProxyAttemptSummary,
        closeAllSettingsOverlays
    };
}
