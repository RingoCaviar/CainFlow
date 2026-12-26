import { historyDeleteEffect } from '../history/history-delete-progress.js';
import { confirmAction } from '../ui/app-dialogs.js';
/**
 * Handles general settings rendering, notification sound, image save warnings, and cache usage.
 */
import { AUTO_UPDATE_CHECK_DISABLED } from '../../core/constants.js';
import { createSystemNotificationService } from '../../services/system-notification-service.js';
import { videoTimeoutMinutesToSeconds } from '../execution/async-media-execution.js';
import { getPromptAgentCacheUsage } from '../prompt-agent/prompt-agent-cache-usage.js';
import { getAvailablePromptAgentModels } from '../prompt-agent/prompt-agent-model.js';
import { getModelProviders } from '../execution/provider-request-utils.js';
import { createPromptAgentModelMenus } from '../prompt-agent/prompt-agent-model-menu.js';
import { canvasMcpSettingsCard, createCanvasMcpSettings } from './canvas-mcp-settings.js';
import { revealSettingsContent } from './settings-navigation.js';
import {
    readAutoCompactTokens, readCompactionModelId, readCompactionProviderId, readDiscardOverLimitContext,
    writeAutoCompactTokens, writeCompactionModelId, writeCompactionProviderId, writeDiscardOverLimitContext
} from '../prompt-agent/auto-compact-preference.js';
import {
    clearLegacyBrowserStorage,
    migrateLegacyBrowserStorage,
    scanLegacyBrowserStorage
} from '../../services/browser-storage-migration.js';

export function createGeneralSettings({ ctx, dialogs, systemNotificationApi = createSystemNotificationService() }) {
    const {
        appVersion,
        githubRepo,
        state,
        storeHistoryName,
        storeAssetsName,
        openDB,
        saveHandle,
        getHandle,
        deleteHandle,
        showToast,
        saveState,
        addLog,
        checkUpdate,
        downloadLatestUpdate,
        cancelUpdateDownload,
        updateAllConnections,
        applyGlobalAnimationSetting,
        applyCanvasUiSetting,
        fitNodeToContent,
        getActiveWorkflowId = () => '',
        getPromptAgentCacheState = () => null,
        documentRef,
        windowRef,
        localStorageRef,
        diagnosticClient,
        fetchImpl,
        onNativeClipboardWrite
    } = ctx;
    const canvasMcpSettings = createCanvasMcpSettings({ fetchImpl, windowRef, showToast, onNativeClipboardWrite });
    let compactionModelMenu = null;
    let activeCategory = 'canvas';
    const getCompactionModels = () => getAvailablePromptAgentModels(state.models || [], state.providers || []);

    function renderCompactionModelOptions(selectedId) {
        const models = getCompactionModels();
        return [
            `<option value="" ${selectedId ? '' : 'selected'}>跟随对话模型（默认）</option>`,
            ...models.map(model => `<option value="${dialogs.escapeHtml(model.id)}" ${model.id === selectedId ? 'selected' : ''}>${dialogs.escapeHtml(model.name || model.modelId)}</option>`),
            ...(selectedId && !models.some(model => model.id === selectedId)
                ? [`<option value="${dialogs.escapeHtml(selectedId)}" selected disabled>重新选择压缩模型</option>`] : [])
        ].join('');
    }

    function compactionModelHint() {
        if (readDiscardOverLimitContext(localStorageRef)) return '关闭“不压缩上下文”后使用此配置。';
        return readCompactionModelId(localStorageRef)
            ? '自动压缩与 /compact 共用所选模型和供应商。'
            : '压缩时使用当前对话模型及其供应商。';
    }

    function organizeGeneralSettings(list) {
        const cards = new Map([...list.querySelectorAll('[data-settings-card]')]
            .map(card => [card.dataset.settingsCard, card]));
        const createCard = (id, title) => {
            const card = documentRef.createElement('div');
            card.className = 'api-config-card general-settings-card';
            card.dataset.settingsCard = id;
            const header = documentRef.createElement('div');
            header.className = 'card-header';
            const heading = documentRef.createElement('h3');
            heading.textContent = title;
            header.appendChild(heading);
            const row = documentRef.createElement('div');
            row.className = 'card-row';
            card.append(header, row);
            cards.set(id, card);
            return row;
        };
        const moveField = (controlId, target) => {
            const field = list.querySelector(`#${controlId}`)?.closest('.card-field');
            if (!field || !target) return;
            const divider = field.previousElementSibling;
            if (divider?.classList.contains('general-settings-field-divider')) divider.remove();
            if (target.children.length) {
                const separator = documentRef.createElement('div');
                separator.className = 'general-settings-field-divider';
                separator.setAttribute('aria-hidden', 'true');
                target.appendChild(separator);
            }
            target.appendChild(field);
        };
        moveField('setting-canvas-dense-mode', cards.get('canvas')?.querySelector('.card-row'));
        const agentRow = createCard('agent', 'Agent');
        moveField('setting-agent-discard-over-limit-context', agentRow);
        moveField('setting-agent-auto-compact-tokens', agentRow);
        moveField('setting-agent-compaction-model', agentRow);
        const migrationRow = list.querySelector('#btn-migrate-browser-storage')?.closest('.card-row');
        if (migrationRow) {
            const row = createCard('migration', '旧浏览器数据迁移');
            const divider = migrationRow.previousElementSibling;
            if (divider?.classList.contains('general-settings-field-divider')) divider.remove();
            row.replaceWith(migrationRow);
            migrationRow.querySelector('.general-settings-label-row')?.remove();
        }
        const connectionSelect = list.querySelector('#setting-connection-line-type');
        const connectionRow = connectionSelect?.previousElementSibling;
        if (connectionRow) {
            connectionRow.classList.replace('general-settings-label-row', 'general-settings-control-row');
            connectionRow.appendChild(connectionSelect);
        }

        const categories = [
            { id: 'canvas', label: '外观与画布', columns: [['canvas'], ['canvas-mcp']] },
            { id: 'generation', label: '生成与运行', columns: [['storage', 'image'], ['automation']] },
            { id: 'notifications', label: '通知', columns: [['notifications']] },
            { id: 'advanced', label: '高级', columns: [['agent', 'migration'], ['diagnostics', 'update']] }
        ];
        const note = documentRef.createElement('p');
        note.className = 'general-settings-save-note';
        note.textContent = '修改后自动保存；保存目录需点击“保存路径”确认。';
        const navigation = documentRef.createElement('div');
        navigation.className = 'general-settings-navigation';
        navigation.setAttribute('role', 'tablist');
        navigation.setAttribute('aria-label', '常规设置分类');
        const panels = [];
        for (const category of categories) {
            const button = documentRef.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-ghost general-settings-category-btn';
            button.id = `general-settings-category-${category.id}`;
            button.dataset.settingsCategory = category.id;
            button.textContent = category.label;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-controls', `general-settings-pane-${category.id}`);
            navigation.appendChild(button);
            const panel = documentRef.createElement('section');
            panel.id = `general-settings-pane-${category.id}`;
            panel.className = 'general-settings-category';
            panel.dataset.settingsPane = category.id;
            panel.setAttribute('role', 'tabpanel');
            panel.setAttribute('aria-labelledby', button.id);
            const columns = documentRef.createElement('div');
            columns.className = 'general-settings-category-columns';
            for (const ids of category.columns) {
                const column = documentRef.createElement('div');
                column.className = 'general-settings-column';
                ids.forEach(id => { if (cards.has(id)) column.appendChild(cards.get(id)); });
                if (column.children.length) columns.appendChild(column);
            }
            panel.appendChild(columns);
            panels.push(panel);
        }
        list.replaceChildren(note, navigation, ...panels);
        const buttons = [...navigation.querySelectorAll('button')];
        const activate = (id, focus = false) => {
            const previous = buttons.findIndex(button => button.dataset.settingsCategory === activeCategory);
            const next = buttons.findIndex(button => button.dataset.settingsCategory === id);
            activeCategory = id;
            dialogs.closeGeneralSettingsHelpPopovers(list);
            buttons.forEach(button => {
                const selected = button.dataset.settingsCategory === id;
                button.setAttribute('aria-selected', String(selected));
                button.tabIndex = selected ? 0 : -1;
                if (selected && focus) button.focus();
            });
            panels.forEach(panel => { panel.hidden = panel.dataset.settingsPane !== id; });
            if (next !== previous) revealSettingsContent(panels[next], next > previous ? 'right' : 'left');
            const body = documentRef.getElementById('settings-body');
            if (body) body.scrollTop = 0;
        };
        navigation.addEventListener('click', event => {
            const button = event.target.closest('[data-settings-category]');
            if (button) activate(button.dataset.settingsCategory);
        });
        navigation.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            const current = buttons.indexOf(documentRef.activeElement);
            if (current < 0) return;
            event.preventDefault();
            const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
                : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
            activate(buttons[index].dataset.settingsCategory, true);
        });
        activate(activeCategory);
    }

    function playNotificationSound(isTest = false) {
        if (!isTest && !state.notificationsEnabled) return;

        const soundPath = 'sounds/Sweet_Resolution_notice.mp3';
        const volume = state.notificationVolume !== undefined ? state.notificationVolume : 1.0;

        if (!state.notificationAudio) {
            state.notificationAudio = new Audio();
        }

        const audio = state.notificationAudio;
        try {
            audio.pause();
            audio.muted = false;
            audio.loop = false;
            audio.volume = volume;

            if (audio.src.includes(soundPath)) {
                audio.currentTime = 0;
            } else {
                audio.src = soundPath;
            }

            const promise = audio.play();
            if (promise !== undefined) {
                promise.catch((error) => {
                    console.warn('Audio play failed (interaction required):', error);
                });
            }
        } catch (error) {
            console.error('Audio object reuse failed:', error);
        }
    }

    function renderGeneralSettings() {
        compactionModelMenu?.destroy();
        compactionModelMenu = null;
        const list = documentRef.getElementById('general-settings');
        const currentSide = Math.round(Math.sqrt(state.imageMaxPixels || 4194304));
        const autoResizeEnabled = state.imageAutoResizeEnabled !== false;
        const connectionLineType = state.connectionLineType || 'bezier';
        const toolbarPinned = state.toolbarPinned === true;
        const globalAnimationEnabled = state.globalAnimationEnabled !== false;
        const canvasGpuAccelerationEnabled = state.canvasGpuAccelerationEnabled !== false;
        const denseModeOverride = state.canvasRender?.denseModeOverride || 'auto';
        const autoCheckUpdatesOnLoad = state.autoCheckUpdatesOnLoad !== false;
        const concurrentRequestMode = state.concurrentRequestMode === true;
        const imageSaveUsePromptFilename = state.imageSaveUsePromptFilename === true;
        const updateStatus = localStorageRef.getItem('cainflow_update_status') || 'unknown';
        const lastCheck = localStorageRef.getItem('cainflow_last_update_check');
        const latestVer = localStorageRef.getItem('cainflow_update_version') || '';
        const updateError = localStorageRef.getItem('cainflow_update_error') || '检查失败，请检查网络连接或代理设置';
        const updateDownloadText = localStorageRef.getItem('cainflow_update_download_text') || '';
        let updateDownloadSnapshot = null;
        try {
            const rawDownloadSnapshot = localStorageRef.getItem('cainflow_update_download_snapshot');
            updateDownloadSnapshot = rawDownloadSnapshot ? JSON.parse(rawDownloadSnapshot) : null;
        } catch {
            updateDownloadSnapshot = null;
        }
        const serverVersionText = latestVer || (updateStatus === 'checking' ? '检查中...' : '尚未获取');
        const generalHelpText = {
            updateStatus: '显示本地版本、服务端版本和当前更新状态，也可以在这里执行检查、下载或取消下载。',
            autoCheckUpdatesOnLoad: '默认开启。关闭后，页面加载时不会再自动倒计时检查更新，但仍可手动检查。',
            autoResize: '开启后，超出阈值的大图会在导入时自动缩小；关闭后将保留原图。',
            maxSide: '阈值按边长换算为总像素上限，仅在自动缩放开启时生效。',
            globalSaveDir: [
                '生成的图片和视频自动保存到此目录。',
                '历史记录读取此目录及子文件夹中的全部图片和视频。',
                historyDeleteEffect,
                '切换目录不移动文件；切回原目录即可再次浏览。'
            ].join('\n'),
            promptFilename: '开启后，自动保存的生成结果使用提示词摘要加唯一编号命名。',
            autoRetry: '默认关闭。开启后，工作流中失败的请求会按下方最大重试次数自动补试；已成功的结果会保留。',
            maxRetries: '开启自动重试后，初始失败最多允许再尝试执行多少轮。',
            discardOverLimitContext: '默认开启。超出阈值时，从最早的对话开始减少发送给模型的上下文，界面仍可查看完整记录。关闭后可自动压缩或使用 /compact 手动压缩。',
            autoCompactTokens: '所有工作流共用的估算 Token 阈值。达到阈值时，按上方开关减少旧对话或压缩上下文。',
            compactionModel: '默认跟随当前对话模型及其供应商。也可以选择独立的模型和供应商，用于自动压缩与 /compact。',
            concurrentRequestMode: '默认开启。开启后，节点一旦需要执行多次，会并发发起这些请求；默认不会重试失败项，只把成功结果继续传递到下游。只有手动开启自动重试时，失败项才会按最大重试次数补试。',
            timeout: '图片与普通工作流的请求超时。视频生成使用独立的超时设置，避免长时间排队的视频任务被图片阈值中断。',
            connectionLineType: '切换后会立即更新当前画布中的全部连线，直角连线会在拐点保留小圆角。',
            toolbarPinned: '默认关闭。开启后统一顶部工具栏会一直显示；关闭后靠近顶部时展开。',
            globalAnimation: '默认开启。关闭本开关会禁用连线流动、弹窗渐入渐出、按钮过渡和提示等装饰动画；计时、进度、运行状态与危险操作确认等功能性动画仍会保留。',
            canvasGpuAcceleration: '默认开启，优化拖动、平移和缩放。若出现闪烁或显示异常，可关闭此项。此开关控制画布的额外合成优化，不改变浏览器的全局硬件加速设置。',
            notifications: '开启后，工作流运行结束时发送系统通知并播放完成音效。首次开启会检查通知权限并发送测试通知。',
            notificationVolume: '调整工作流完成时通知音效的播放音量，可用“测试音效”立即预览当前设置。'
        };

        const formatBytes = (bytes) => {
            const value = Number(bytes) || 0;
            if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
            if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)} MB`;
            if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
            return `${value} B`;
        };

        const getDownloadPercent = (snapshot) => {
            const value = snapshot?.percent;
            const explicitPercent = value === null || value === undefined || value === '' ? NaN : Number(value);
            if (Number.isFinite(explicitPercent)) return Math.max(0, Math.min(100, explicitPercent));

            const downloaded = Number(snapshot?.downloadedBytes) || 0;
            const total = Number(snapshot?.totalBytes) || 0;
            if (downloaded >= 0 && total > 0) return Math.max(0, Math.min(100, (downloaded / total) * 100));
            return null;
        };

        const renderUpdateDownloadProgressHtml = (snapshot, fallbackText) => {
            const status = snapshot?.status || updateStatus;
            const percent = getDownloadPercent(snapshot);
            const percentLabel = percent === null ? '计算中' : `${percent.toFixed(percent >= 10 || percent === 0 ? 0 : 1)}%`;
            const trackClass = percent === null ? 'update-download-progress__track is-indeterminate' : 'update-download-progress__track';
            const barStyle = percent === null ? '' : ` style="width:${percent}%"`;
            const title = status === 'downloading' ? '正在下载更新' : (fallbackText || '正在处理更新');
            const detailText = status === 'downloading'
                ? `${formatBytes(snapshot?.downloadedBytes || 0)} / ${snapshot?.totalBytes ? formatBytes(snapshot.totalBytes) : '未知大小'}`
                : (fallbackText || '');
            const speed = Number(snapshot?.speedBytesPerSecond) || 0;
            const speedHtml = status === 'downloading'
                ? `<span>速度：${speed > 0 ? dialogs.escapeHtml(`${formatBytes(speed)}/s`) : '等待数据'}</span>`
                : '';

            return `
                <div class="update-download-progress update-download-progress--settings">
                    <div class="update-download-progress__row">
                        <span class="update-download-progress__title">${dialogs.escapeHtml(title)}</span>
                        <span class="update-download-progress__percent">${dialogs.escapeHtml(percentLabel)}</span>
                    </div>
                    <div class="${trackClass} functional-animation" role="progressbar" aria-label="${dialogs.escapeHtml(title)}" aria-valuemin="0" aria-valuemax="100"${percent === null ? '' : ` aria-valuenow="${percent}"`}>
                        <div class="update-download-progress__bar"${barStyle}></div>
                    </div>
                    <div class="update-download-progress__detail">
                        <span>${dialogs.escapeHtml(detailText)}</span>
                        ${speedHtml}
                    </div>
                </div>
            `;
        };

        let statusHtml = '';
        let updateDownloadProgressHtml = '';
        const timeStr = lastCheck ? new Date(parseInt(lastCheck, 10)).toLocaleString() : '从未检查';

        if (updateStatus === 'checking') {
            statusHtml = '<span class="update-status-loading">正在检查中...</span>';
        } else if (updateStatus === 'downloading') {
            statusHtml = '<span class="update-status-loading">正在下载更新...</span>';
            updateDownloadProgressHtml = renderUpdateDownloadProgressHtml(
                updateDownloadSnapshot || { status: 'downloading', message: updateDownloadText },
                updateDownloadText || '正在下载更新...'
            );
        } else if (updateStatus === 'canceling') {
            statusHtml = '<span class="update-status-loading">正在取消下载...</span>';
            updateDownloadProgressHtml = renderUpdateDownloadProgressHtml(
                updateDownloadSnapshot || { status: 'canceling', message: updateDownloadText },
                updateDownloadText || '正在取消下载...'
            );
        } else if (updateStatus === 'downloaded') {
            statusHtml = '<span class="update-status-latest">✓ 更新已完成，请重启 CainFlow 主程序</span>';
        } else if (updateStatus === 'latest') {
            statusHtml = '<span class="update-status-latest">✓ 当前已是最新版本</span>';
        } else if (updateStatus === 'new_version') {
            statusHtml = `
                <div class="general-settings-status-row">
                    <span class="update-status-new">发现新版本 ${latestVer}</span>
                    <button class="btn btn-secondary btn-sm" data-action="download-update" style="animation: glow-pulse 2.5s infinite">下载并更新</button>
                </div>
            `;
        } else if (updateStatus === 'error') {
            statusHtml = `<span class="update-status-error" title="${dialogs.escapeHtml(updateError)}">✗ ${dialogs.escapeHtml(updateError)}</span>`;
        }

        let updateActionButtonHtml = '<button class="btn btn-secondary" data-action="goto-download" style="width:100%;">前往下载</button>';
        if (updateStatus === 'new_version') {
            updateActionButtonHtml = '<button class="btn btn-primary" data-action="download-update" style="width:100%; animation: glow-pulse 2.5s infinite;">下载并更新</button>';
        } else if (updateStatus === 'downloading') {
            updateActionButtonHtml = '<button class="btn btn-secondary" data-action="cancel-update" style="width:100%;">取消下载</button>';
        } else if (updateStatus === 'canceling') {
            updateActionButtonHtml = '<button class="btn btn-secondary" style="width:100%;" disabled>正在取消...</button>';
        }

        const updateSettingsCardHtml = AUTO_UPDATE_CHECK_DISABLED ? '' : `
            <div class="api-config-card general-settings-card general-settings-card--update" data-settings-card="update" style="flex: 1; margin-top: 0; display: flex; flex-direction: column;">
                <div class="card-header">
                    <h3>系统版本与更新</h3>
                </div>
                <div class="card-row" style="flex: 1; display: flex; flex-direction: column; justify-content: flex-start;">
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('当前版本与检查结果', generalHelpText.updateStatus)}
                        </div>
                        <div style="display:flex; flex-direction:column; gap:12px; width:100%;">
                            <div class="general-settings-update-header" style="display:flex; align-items:center; justify-content:space-between; width:100%;">
                                <span class="version-badge">${appVersion}</span>
                                <div class="update-status-indicator">${statusHtml}</div>
                            </div>
                            <div class="update-version-summary">
                                <span>本地版本</span>
                                <strong>${appVersion}</strong>
                                <span>服务端版本</span>
                                <strong>${serverVersionText}</strong>
                            </div>
                            ${updateDownloadProgressHtml}
                            <div class="general-settings-update-actions" style="display:flex; flex-direction:column; gap:8px; width:100%;">
                                ${updateActionButtonHtml}
                                <button id="btn-check-update" class="btn btn-secondary" style="width:100%;">检查更新</button>
                            </div>
                            <div class="general-settings-field-divider" aria-hidden="true"></div>
                            <div class="card-field">
                                <div class="general-settings-control-row">
                                    ${dialogs.renderGeneralSettingsHelpLabel('加载页面时自动检查更新', generalHelpText.autoCheckUpdatesOnLoad, { emphasis: true, controlId: 'setting-auto-check-updates-on-load' })}
                                    <label class="toggle-switch">
                                        <input type="checkbox" id="setting-auto-check-updates-on-load" ${autoCheckUpdatesOnLoad ? 'checked' : ''}>
                                        <span class="toggle-slider"></span>
                                    </label>
                                </div>
                            </div>
                        </div>
                        <div class="general-settings-meta-text">最后检查: ${timeStr}</div>
                    </div>
                </div>
            </div>
        `;

        list.innerHTML = `
        <div class="general-settings-grid">
            <div class="api-config-card general-settings-card" data-settings-card="image" style="flex: 1; margin-top: 0; display: flex; flex-direction: column;">
                <div class="card-header">
                    <h3>图片处理设置</h3>
                </div>
                <div class="card-row" style="flex: 1; display: flex; flex-direction: column; justify-content: flex-start;">
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('导入时自动缩放', generalHelpText.autoResize, { emphasis: true, controlId: 'setting-auto-resize-enabled' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-auto-resize-enabled" ${autoResizeEnabled ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            <label for="setting-canvas-dense-mode">画布密集模式</label>
                            <select id="setting-canvas-dense-mode" class="ui-select">
                                <option value="auto" ${denseModeOverride === 'auto' ? 'selected' : ''}>自动</option>
                                <option value="on" ${denseModeOverride === 'on' ? 'selected' : ''}>始终开启</option>
                                <option value="off" ${denseModeOverride === 'off' ? 'selected' : ''}>始终关闭</option>
                            </select>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('导入图片最大边长', generalHelpText.maxSide, { controlId: 'setting-max-side' })}
                        </div>
                        <div class="general-settings-inline-input" style="display:flex; align-items:center; gap:8px; opacity:${autoResizeEnabled ? '1' : '0.55'};">
                            <input type="number" id="setting-max-side" value="${currentSide}" placeholder="如: 2048" style="flex:1" ${autoResizeEnabled ? '' : 'disabled'} />
                            <span id="pixels-hint" style="font-size:11px; color:var(--text-dim); min-width:60px;">${(state.imageMaxPixels / 1000000).toFixed(1)} MP</span>
                        </div>
                    </div>
                </div>
            </div>

            <div class="api-config-card general-settings-card" data-settings-card="storage">
                <div class="card-header">
                    <h3>存储设置</h3>
                </div>
                <div class="card-row">
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('图片和视频保存目录', generalHelpText.globalSaveDir, { controlId: 'setting-global-export-dir' })}
                        </div>
                        <div class="general-settings-dir-row">
                            <span id="global-dir-badge" class="${state.globalSaveDirHandle ? 'is-set' : 'is-missing'}">
                                ${state.globalSaveDirHandle ? `当前目录: ${dialogs.escapeHtml(state.globalSaveDirHandle.name)}` : '<span class="general-settings-warning-text">⚠️ 未设置</span>'}
                            </span>
                            <input id="setting-global-export-dir" type="text" aria-label="图片和视频保存目录" value="${dialogs.escapeHtml(state.globalSaveDirHandle?.name || '')}" placeholder="输入绝对路径，留空使用程序旁 exports" style="min-width:0; flex:1 1 100%" />
                            ${windowRef.__cainflowDesktop ? '<button id="btn-choose-global-dir" class="btn btn-secondary btn-xs general-settings-dir-action">选择目录</button>' : ''}
                            <button id="btn-set-global-dir" class="btn btn-secondary btn-xs general-settings-dir-action">保存路径</button>
                            ${state.globalSaveDirHandle ? '<button id="btn-clear-global-dir" class="btn btn-ghost btn-xs general-settings-dir-action">恢复默认</button>' : ''}
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('使用提示词命名生成结果', generalHelpText.promptFilename, { emphasis: true, controlId: 'setting-image-save-use-prompt-filename' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-image-save-use-prompt-filename" ${imageSaveUsePromptFilename ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                </div>
                <div class="general-settings-field-divider" aria-hidden="true"></div>
                <div class="card-row">
                    <div class="card-field">
                        <div class="general-settings-label-row"><strong>旧浏览器数据迁移</strong></div>
                        <div class="general-settings-dir-row">
                            <button id="btn-migrate-browser-storage" class="btn btn-secondary btn-xs">扫描并导入旧数据</button>
                            <button id="btn-clear-browser-storage" class="btn btn-ghost btn-xs general-settings-dir-action--danger">清除浏览器旧数据</button>
                        </div>
                        <div style="font-size:11px;color:var(--text-dim);margin-top:6px;">只读取当前端口 Origin；导入成功后旧数据仍会保留，需手动清除。</div>
                    </div>
                </div>
            </div>

            <div class="api-config-card general-settings-card" data-settings-card="automation">
                <div class="card-header">
                    <h3>自动化与重试</h3>
                </div>
                <div class="card-row">
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('失败时自动重试', generalHelpText.autoRetry, { emphasis: true, controlId: 'toggle-retry' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="toggle-retry" role="switch" aria-label="失败时自动重试" ${state.autoRetry === true ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('最大自动重试次数', generalHelpText.maxRetries, { controlId: 'setting-max-retries' })}
                        </div>
                        <div class="general-settings-inline-input">
                            <div class="retry-input-group">
                                <button class="btn-retry-step" type="button" aria-label="减少自动重试次数" data-step="-1" ${state.autoRetry === true ? '' : 'disabled'}>-</button>
                                <input type="number" id="setting-max-retries" aria-label="最大自动重试次数" aria-describedby="setting-max-retries-hint" value="${state.maxRetries || 15}" min="1" max="100" ${state.autoRetry === true ? '' : 'disabled'} />
                                <button class="btn-retry-step" type="button" aria-label="增加自动重试次数" data-step="1" ${state.autoRetry === true ? '' : 'disabled'}>+</button>
                            </div>
                            <span class="general-settings-unit">轮</span>
                        </div>
                        <small id="setting-max-retries-hint" class="general-settings-field-hint">${state.autoRetry === true ? '初次失败后，最多再尝试这些轮数。' : '开启“失败时自动重试”后生效。'}</small>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('不压缩上下文', generalHelpText.discardOverLimitContext, { emphasis: true, controlId: 'setting-agent-discard-over-limit-context' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-agent-discard-over-limit-context" role="switch" aria-label="不压缩上下文" ${readDiscardOverLimitContext(localStorageRef) ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('上下文阈值（Token）', generalHelpText.autoCompactTokens, { controlId: 'setting-agent-auto-compact-tokens' })}
                        </div>
                        <input type="number" id="setting-agent-auto-compact-tokens" min="1" step="1" value="${readAutoCompactTokens(localStorageRef)}" />
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('上下文压缩模型', generalHelpText.compactionModel, { controlId: 'setting-agent-compaction-model' })}
                        </div>
                        <div class="general-settings-compaction-control">
                            <select id="setting-agent-compaction-model" aria-label="上下文压缩模型与供应商">
                                ${renderCompactionModelOptions(readCompactionModelId(localStorageRef))}
                            </select>
                        </div>
                        <small class="general-settings-compaction-hint">${compactionModelHint()}</small>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('并发请求模式', generalHelpText.concurrentRequestMode, { emphasis: true, controlId: 'setting-concurrent-request-mode' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-concurrent-request-mode" ${concurrentRequestMode ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('图片与普通请求超时', generalHelpText.timeout, { emphasis: true, controlId: 'setting-timeout-enabled' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-timeout-enabled" ${state.requestTimeoutEnabled ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                        <div class="general-settings-inline-input" style="display:flex; align-items:center; gap:8px; opacity:${state.requestTimeoutEnabled ? '1' : '0.55'};">
                            <input type="number" id="setting-timeout-seconds" aria-label="图片与普通请求超时秒数" value="${state.requestTimeoutSeconds || 60}" min="1" step="1" ${state.requestTimeoutEnabled ? '' : 'disabled'} style="flex:1" />
                            <span style="font-size:11px; color:var(--text-dim); min-width:20px;">秒</span>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('视频与方舟生成超时', '适用于视频生成，以及方舟的音频与 3D 生成。', { emphasis: true, controlId: 'setting-video-timeout-enabled' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-video-timeout-enabled" ${state.videoRequestTimeoutEnabled ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                        <div class="general-settings-inline-input" style="display:flex; align-items:center; gap:8px; opacity:${state.videoRequestTimeoutEnabled ? '1' : '0.55'};">
                            <input type="number" id="setting-video-timeout-minutes" aria-label="视频与方舟生成超时分钟数" value="${Math.max(1, Math.ceil((state.videoRequestTimeoutSeconds || 1800) / 60))}" min="1" step="1" ${state.videoRequestTimeoutEnabled ? '' : 'disabled'} style="flex:1" />
                            <span style="font-size:11px; color:var(--text-dim); min-width:20px;">分钟</span>
                        </div>
                    </div>
                </div>
            </div>
            <div class="api-config-card general-settings-card" data-settings-card="canvas" style="flex: 1; margin-top: 0; display: flex; flex-direction: column;">
                <div class="card-header">
                    <h3>画布显示与交互</h3>
                </div>
                <div class="card-row" style="flex: 1; display: flex; flex-direction: column; justify-content: flex-start;">
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('连线类型', generalHelpText.connectionLineType, { controlId: 'setting-connection-line-type' })}
                        </div>
                        <select id="setting-connection-line-type" class="ui-select">
                            <option value="bezier" ${connectionLineType === 'bezier' ? 'selected' : ''}>贝塞尔曲线</option>
                            <option value="orthogonal" ${connectionLineType === 'orthogonal' ? 'selected' : ''}>直角连线（圆角）</option>
                        </select>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('顶部工具栏始终显示', generalHelpText.toolbarPinned, { emphasis: true, controlId: 'setting-toolbar-pinned' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-toolbar-pinned" ${toolbarPinned ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('画布 GPU 加速', generalHelpText.canvasGpuAcceleration, { emphasis: true, controlId: 'setting-canvas-gpu-acceleration' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-canvas-gpu-acceleration" role="switch" aria-label="画布 GPU 加速" ${canvasGpuAccelerationEnabled ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('装饰动画', generalHelpText.globalAnimation, { emphasis: true, controlId: 'setting-global-animation-enabled' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="setting-global-animation-enabled" ${globalAnimationEnabled ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('面板动效跟随系统', '系统开启「减少动态效果」时，直接显示节点参数、菜单和应用面板。关闭跟随后，由上方的「装饰动画」控制。', { emphasis: true, controlId: 'setting-panel-motion-follows-system' })}
                            <label class="toggle-switch">
                                <input type="checkbox" role="switch" id="setting-panel-motion-follows-system" aria-label="面板动效跟随系统" aria-describedby="panel-system-motion-status" ${state.panelMotionFollowsSystem !== false ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                        <small id="panel-system-motion-status" class="general-settings-field-hint">当前系统偏好 · <span class="system-motion-standard">标准动效</span><span class="system-motion-reduced">减少动态效果</span></small>
                    </div>
                </div>
            </div>
            ${canvasMcpSettingsCard}
            <div class="api-config-card general-settings-card" data-settings-card="notifications" style="flex: 1; margin-top: 0; display: flex; flex-direction: column;">
                <div class="card-header">
                    <h3>通知设置</h3>
                </div>
                <div class="card-row" style="flex: 1; display: flex; flex-direction: column; justify-content: flex-start;">
                    <div class="card-field">
                        <div class="general-settings-control-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('运行完成通知', generalHelpText.notifications, { emphasis: true, controlId: 'toggle-notifications' })}
                            <label class="toggle-switch">
                                <input type="checkbox" id="toggle-notifications" role="switch" aria-label="运行完成通知" ${state.notificationsEnabled === true ? 'checked' : ''}>
                                <span class="toggle-slider"></span>
                            </label>
                        </div>
                    </div>
                    <div class="general-settings-field-divider" aria-hidden="true"></div>
                    <div class="card-field">
                        <div class="general-settings-label-row">
                            ${dialogs.renderGeneralSettingsHelpLabel('完成音效音量', generalHelpText.notificationVolume, { controlId: 'setting-notify-volume' })}
                        </div>
                        <div class="general-settings-volume-row" style="display:flex; align-items:center; gap:12px;">
                            <input type="range" id="setting-notify-volume" class="notification-volume-slider" min="0" max="1" step="0.05" value="${state.notificationVolume}" style="flex:1" />
                            <span id="volume-hint" style="font-size:12px; color:var(--text-dim); min-width:40px;">${Math.round(state.notificationVolume * 100)}%</span>
                            <button id="btn-test-sound" class="btn btn-ghost" style="padding:4px 8px; font-size:11px;">测试音效</button>
                        </div>
                    </div>
                </div>
            </div>

            <div class="api-config-card general-settings-card" data-settings-card="diagnostics" style="flex: 1; margin-top: 0; display: flex; flex-direction: column;">
                <div class="card-header"><h3>诊断记录</h3></div>
                <div class="card-row" style="display:flex; flex-direction:column; gap:10px;">
                    <div class="card-field">
                        <label for="setting-diagnostic-level">诊断级别</label>
                        <select id="setting-diagnostic-level" class="ui-select">
                            <option value="compact">精简</option>
                            <option value="standard">标准</option>
                            <option value="detailed">详细</option>
                        </select>
                    </div>
                    <div id="diagnostic-budget-status" style="font-size:12px;color:var(--text-dim);">正在读取占用…</div>
                    <div id="diagnostic-policy-summary" style="font-size:11px;color:var(--text-dim);">错误始终记录；政策由后端统一管理。</div>
                    <div style="font-size:11px;color:var(--text-dim);">模型请求诊断仅在内存中保留最近 100 次尝试。导出包含阶段耗时和追踪 ID，不含提示词、附件或密钥。</div>
                    <button id="btn-export-model-diagnostics" class="btn btn-sm" type="button">导出模型请求诊断</button>
                    <button id="btn-clear-diagnostics" class="btn btn-danger btn-sm" type="button">清空全部诊断记录</button>
                </div>
            </div>

            ${updateSettingsCardHtml}
        </div>
    `;
        organizeGeneralSettings(list);
        canvasMcpSettings.bind(list.querySelector('[data-settings-card="canvas-mcp"]'));
        for (const id of ['setting-max-side', 'setting-max-retries', 'setting-agent-auto-compact-tokens', 'setting-timeout-seconds', 'setting-video-timeout-minutes']) {
            const input = documentRef.getElementById(id);
            const field = input?.closest('.card-field');
            if (!field) continue;
            field.classList.add('general-settings-number-field');
            const control = input.closest('.general-settings-inline-input')
                || (input.parentElement === field ? input : input.parentElement);
            control.classList.add('general-settings-number-control');
        }
        dialogs.initGeneralSettingsHelpInteractions(list);
        dialogs.closeGeneralSettingsHelpPopovers(list);

        const input = documentRef.getElementById('setting-max-side');
        const hint = documentRef.getElementById('pixels-hint');
        const autoResizeInput = documentRef.getElementById('setting-auto-resize-enabled');
        const volInput = documentRef.getElementById('setting-notify-volume');
        const volHint = documentRef.getElementById('volume-hint');
        const testBtn = documentRef.getElementById('btn-test-sound');
        const btnCheckUpdate = documentRef.getElementById('btn-check-update');
        const btnGotoDownloadList = Array.from(documentRef.querySelectorAll('[data-action="goto-download"]'));
        const btnDownloadUpdateList = Array.from(documentRef.querySelectorAll('[data-action="download-update"]'));
        const btnCancelUpdateList = Array.from(documentRef.querySelectorAll('[data-action="cancel-update"]'));
        const timeoutEnabledInput = documentRef.getElementById('setting-timeout-enabled');
        const timeoutSecondsInput = documentRef.getElementById('setting-timeout-seconds');
        const videoTimeoutEnabledInput = documentRef.getElementById('setting-video-timeout-enabled');
        const videoTimeoutMinutesInput = documentRef.getElementById('setting-video-timeout-minutes');
        const concurrentRequestModeInput = documentRef.getElementById('setting-concurrent-request-mode');
        const connectionLineTypeInput = documentRef.getElementById('setting-connection-line-type');
        const toolbarPinnedInput = documentRef.getElementById('setting-toolbar-pinned');
        const globalAnimationInput = documentRef.getElementById('setting-global-animation-enabled');
        const canvasGpuAccelerationInput = documentRef.getElementById('setting-canvas-gpu-acceleration');
        const denseModeInput = documentRef.getElementById('setting-canvas-dense-mode');
        const autoCheckUpdatesOnLoadInput = documentRef.getElementById('setting-auto-check-updates-on-load');
        const imageSaveUsePromptFilenameInput = documentRef.getElementById('setting-image-save-use-prompt-filename');
        const btnSetGlobal = documentRef.getElementById('btn-set-global-dir');
        const btnChooseGlobal = documentRef.getElementById('btn-choose-global-dir');
        const btnClearGlobal = documentRef.getElementById('btn-clear-global-dir');
        const diagnosticLevelInput = documentRef.getElementById('setting-diagnostic-level');
        const diagnosticBudgetStatus = documentRef.getElementById('diagnostic-budget-status');
        const diagnosticPolicySummary = documentRef.getElementById('diagnostic-policy-summary');
        const refreshDiagnosticStatus = async () => {
            try {
                const status = await diagnosticClient.status();
                state.diagnosticStatus = status;
                if (diagnosticLevelInput) diagnosticLevelInput.value = status.level || 'standard';
                if (diagnosticBudgetStatus) {
                    const cleanup = status.lastCleanup;
                    const backend = status.adapters?.backend || {};
                    const canvas = status.adapters?.canvas || {};
                    diagnosticBudgetStatus.textContent = `后端 ${formatBytes(backend.usedBytes)} / ${formatBytes(backend.budgetBytes)}；Canvas ${formatBytes(canvas.usedBytes)} / ${formatBytes(canvas.budgetBytes)}${cleanup ? `；最近清理 ${cleanup.deletedFiles || 0} 个文件` : ''}`;
                }
                if (diagnosticPolicySummary) {
                    const canvas = status.adapters?.canvas || {};
                    diagnosticPolicySummary.textContent = `成功请求采样 ${Math.round((status.sampleRate || 0) * 100)}%；总预算 ${formatBytes(status.totalBudgetBytes)}，Canvas ${formatBytes(canvas.budgetBytes)}，单条 ${formatBytes(canvas.recordBytes)}，最长 ${canvas.retentionDays} 天。`;
                }
            } catch (error) {
                if (diagnosticBudgetStatus) diagnosticBudgetStatus.textContent = `诊断状态读取失败：${error.message}`;
            }
        };
        void refreshDiagnosticStatus();
        const updateVolumeSliderProgress = () => {
            if (!volInput) return;
            const min = parseFloat(volInput.min || '0');
            const max = parseFloat(volInput.max || '1');
            const value = parseFloat(volInput.value || '0');
            const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
            volInput.style.setProperty('--notify-volume-progress', `${Math.max(0, Math.min(100, percent))}%`);
        };
        updateVolumeSliderProgress();

        diagnosticLevelInput?.addEventListener('change', async (event) => {
            const previous = state.diagnosticStatus?.level || 'standard';
            const level = event.target.value;
            if (level === 'detailed' && localStorageRef.getItem('cainflow_detailed_diagnostics_consent') !== '1') {
                const confirmed = await confirmAction({ documentRef, title: '启用详细诊断', message: '详细诊断会保存所有成功请求的截断正文，可能包含提示词和远端响应。', confirmLabel: '启用详细诊断' });
                if (!confirmed) { event.target.value = previous; return; }
                localStorageRef.setItem('cainflow_detailed_diagnostics_consent', '1');
            }
            try {
                await diagnosticClient.setLevel(level);
                showToast('诊断级别已更新', 'success');
                await refreshDiagnosticStatus();
            } catch (error) {
                event.target.value = previous;
                showToast(`诊断级别更新失败：${error.message}`, 'error');
            }
        });

        documentRef.getElementById('btn-export-model-diagnostics')?.addEventListener('click', async () => {
            try {
                const report = await diagnosticClient.modelReport();
                if (!report.attempts.length) return showToast('本次启动后暂无模型请求记录', 'info');
                const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
                const link = documentRef.createElement('a');
                link.download = 'cainflow-model-diagnostics.json';
                link.href = URL.createObjectURL(blob);
                try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
            } catch {
                showToast('模型请求诊断导出失败', 'error');
            }
        });

        documentRef.getElementById('btn-clear-diagnostics')?.addEventListener('click', async () => {
            if (!await confirmAction({ documentRef, title: '清空诊断记录', message: '确定清空全部诊断记录吗？前端运行历史不会被删除。', confirmLabel: '清空记录', danger: true })) return;
            try {
                const result = await diagnosticClient.clear('all');
                const results = Object.fromEntries(Object.entries(result.adapters || {}).map(([name, adapter]) => [name, adapter?.success === true]));
                const completed = Object.entries(results).filter(([, success]) => success).map(([name]) => name);
                const failed = Object.entries(results).filter(([, success]) => !success).map(([name]) => name);
            showToast(failed.length ? `已清空：${completed.join(', ') || '无'}；失败：${failed.join(', ')}` : '全部诊断记录已清空', failed.length ? 'warning' : 'success');
            } catch (error) {
                showToast(`诊断记录清空失败：${error.message}`, 'error');
            }
            await refreshDiagnosticStatus();
        });

        btnGotoDownloadList.forEach((button) => {
            button.addEventListener('click', () => {
                windowRef.open(`https://github.com/${githubRepo}/releases/latest`, '_blank');
            });
        });
        btnDownloadUpdateList.forEach((button) => {
            button.addEventListener('click', () => {
                downloadLatestUpdate();
            });
        });
        btnCancelUpdateList.forEach((button) => {
            button.addEventListener('click', () => {
                cancelUpdateDownload();
            });
        });

        btnSetGlobal?.addEventListener('click', async () => {
            try {
                const directory = documentRef.getElementById('setting-global-export-dir')?.value?.trim() || '';
                const saved = await saveHandle('GLOBAL_SAVE_DIR', directory);
                if (!saved) throw new Error('目录无效、不可写或不是绝对路径');
                state.globalSaveDirHandle = await getHandle('GLOBAL_SAVE_DIR') || { name: directory };
                renderGeneralSettings();
                updateImageSaveWarnings();
                showToast('全局保存目录设置成功', 'success');
                addLog('success', '存储设置已变更', `全局目录已设置为: ${state.globalSaveDirHandle.name}`);
            } catch (error) {
                showToast('设置失败: ' + error.message, 'error');
            }
        });

        btnClearGlobal?.addEventListener('click', async () => {
            await deleteHandle('GLOBAL_SAVE_DIR');
            state.globalSaveDirHandle = await getHandle('GLOBAL_SAVE_DIR');
            renderGeneralSettings();
            updateImageSaveWarnings();
            showToast('已恢复使用程序旁 exports 目录', 'info');
        });

        btnChooseGlobal?.addEventListener('click', async () => {
            try {
                const directory = await windowRef.__cainflowDesktop.chooseDirectory();
                if (!directory) return;
                const input = documentRef.getElementById('setting-global-export-dir');
                if (input) input.value = directory;
            } catch (error) {
                showToast('选择目录失败: ' + error.message, 'error');
            }
        });

        documentRef.getElementById('btn-migrate-browser-storage')?.addEventListener('click', async () => {
            const button = documentRef.getElementById('btn-migrate-browser-storage');
            try {
                button.disabled = true;
                button.textContent = '正在扫描...';
                const scan = await scanLegacyBrowserStorage();
                if (!scan.documentCount && !scan.assetCount && !scan.historyCount) {
                    showToast('当前端口没有发现可迁移的浏览器旧数据', 'info');
                    return;
                }
                const statusResponse = await fetch('/api/storage/migration', { cache: 'no-store' });
                const status = statusResponse.ok ? await statusResponse.json() : {};
                const sizeMB = (scan.assetBytes / 1024 / 1024).toFixed(2);
                const replacementWarning = status.hasUserData ? '\n\n硬盘已有数据，将先备份 SQLite，再用旧会话覆盖对应文档。' : '';
                if (!await confirmAction({ documentRef, title: '导入浏览器旧数据',
                    message: `发现 ${scan.documentCount} 组设置、${scan.assetCount} 个资产（${sizeMB} MB）、${scan.historyCount} 条历史。${replacementWarning}`,
                    confirmLabel: '导入旧数据', danger: status.hasUserData === true
                })) return;
                button.textContent = '正在迁移...';
                await migrateLegacyBrowserStorage(scan, { replace: status.hasUserData === true });
                showToast('浏览器旧数据已迁移到硬盘，页面即将刷新', 'success', 5000);
                windowRef.setTimeout(() => windowRef.location.reload(), 1000);
            } catch (error) {
                showToast(`迁移失败：${error.message}`, 'error', 8000);
            } finally {
                button.disabled = false;
                button.textContent = '扫描并导入旧数据';
            }
        });

        documentRef.getElementById('btn-clear-browser-storage')?.addEventListener('click', async () => {
            if (!await confirmAction({ documentRef, title: '清除浏览器旧数据', message: '只清除当前端口的 localStorage 和 IndexedDB 旧副本，硬盘数据不会删除。', confirmLabel: '清除旧数据', danger: true })) return;
            await clearLegacyBrowserStorage();
            showToast('当前端口的浏览器旧数据已清除', 'success');
        });

        volInput?.addEventListener('input', (event) => {
            const vol = parseFloat(event.target.value);
            state.notificationVolume = vol;
            volHint.textContent = Math.round(vol * 100) + '%';
            updateVolumeSliderProgress();
            saveState();
        });

        documentRef.getElementById('toggle-retry')?.addEventListener('change', (event) => {
            state.autoRetry = event.target.checked;
            const retriesInput = documentRef.getElementById('setting-max-retries');
            if (retriesInput) retriesInput.disabled = !state.autoRetry;
            list.querySelectorAll('.btn-retry-step').forEach(button => { button.disabled = !state.autoRetry; });
            const retriesHint = documentRef.getElementById('setting-max-retries-hint');
            if (retriesHint) retriesHint.textContent = state.autoRetry
                ? '初次失败后，最多再尝试这些轮数。' : '开启“失败时自动重试”后生效。';
            saveState();
        });

        documentRef.getElementById('toggle-notifications')?.addEventListener('change', async (event) => {
            const enabled = event.target.checked;
            const disableNotifications = (message, duration = 5000) => {
                event.target.checked = false;
                const currentInput = documentRef.getElementById('toggle-notifications');
                if (currentInput) currentInput.checked = false;
                state.notificationsEnabled = false;
                showToast(message, 'warning', duration);
                saveState();
            };
            if (enabled && !systemNotificationApi.isSupported()) {
                disableNotifications('当前浏览器环境不支持系统通知，无法开启运行通知');
                return;
            }
            if (enabled && systemNotificationApi.getPermission() !== 'granted') {
                let permission;
                try {
                    permission = await systemNotificationApi.requestPermission();
                } catch (error) {
                    console.warn('Notification permission request failed:', error);
                    permission = 'denied';
                }
                if (permission !== 'granted') {
                    disableNotifications('未开启通知权限，请在浏览器设置中手动允许此网站发送通知');
                    return;
                }
            }
            state.notificationsEnabled = enabled;
            if (enabled) {
                await systemNotificationApi.ensureReady?.();
                const testSent = await systemNotificationApi.showNotification?.('CainFlow 运行通知已开启', {
                    body: '之后工作流运行结束时，你会收到系统通知。',
                    tag: 'cainflow-notification-test'
                });
                if (!testSent) {
                    disableNotifications('系统通知测试失败，请检查 Windows“通知”和“勿扰/专注模式”设置', 7000);
                    return;
                }
            }
            if (!enabled && state.notificationAudio) {
                state.notificationAudio.pause();
                state.notificationAudio.src = '';
                state.notificationAudio = null;
            }
            saveState();
            showToast(enabled ? '运行完成通知已开启' : '运行完成通知已关闭', enabled ? 'success' : 'info');
        });

        documentRef.getElementById('setting-max-retries')?.addEventListener('change', (event) => {
            const val = parseInt(event.target.value, 10);
            if (val >= 1 && val <= 100) {
                state.maxRetries = val;
                saveState();
            } else {
                event.target.value = state.maxRetries;
            }
        });

        documentRef.getElementById('setting-agent-auto-compact-tokens')?.addEventListener('change', (event) => {
            try {
                event.target.value = String(writeAutoCompactTokens(localStorageRef, event.target.value));
            } catch (error) {
                showToast(error.message, 'warning');
                event.target.value = String(readAutoCompactTokens(localStorageRef));
            }
        });

        const compactionHint = list.querySelector('.general-settings-compaction-hint');
        const refreshCompactionHint = () => { if (compactionHint) compactionHint.textContent = compactionModelHint(); };
        documentRef.getElementById('setting-agent-discard-over-limit-context')?.addEventListener('change', (event) => {
            writeDiscardOverLimitContext(localStorageRef, event.target.checked);
            refreshCompactionHint();
        });
        documentRef.getElementById('setting-agent-compaction-model')?.addEventListener('change', (event) => {
            const modelId = event.target.value;
            const model = getCompactionModels().find(item => item.id === modelId);
            const providerId = readCompactionProviderId(localStorageRef, modelId);
            if (modelId && !getModelProviders(model, state.providers || []).some(provider => provider.id === providerId)) {
                showToast('请重新选择压缩模型与供应商', 'warning');
                event.target.value = readCompactionModelId(localStorageRef);
                return;
            }
            writeCompactionModelId(localStorageRef, modelId);
            refreshCompactionHint();
        });
        const compactionSelect = documentRef.getElementById('setting-agent-compaction-model');
        if (compactionSelect) {
            // The model menu sends focus immediately before it reads native options.
            // Rebuild here so edits in the API tab are visible without reopening settings.
            compactionSelect.addEventListener('focus', () => {
                compactionSelect.innerHTML = renderCompactionModelOptions(readCompactionModelId(localStorageRef));
            });
            compactionModelMenu = createPromptAgentModelMenus({ documentRef,
                selects: [{ select: compactionSelect, searchLabel: '压缩模型或供应商', placeholder: '重新选择压缩模型', route: {
                    onlyBoundProviders: true,
                    getModels: getCompactionModels,
                    getProviders: () => state.providers || [],
                    getProviderId: modelId => readCompactionProviderId(localStorageRef, modelId),
                    setProviderId: (modelId, providerId) => writeCompactionProviderId(localStorageRef, modelId, providerId)
                } }] });
            const trigger = compactionSelect.nextElementSibling;
            if (trigger?.classList.contains('prompt-agent-model-trigger')) {
                trigger.id = 'setting-agent-compaction-model-trigger';
                const label = list.querySelector('label[for="setting-agent-compaction-model"]');
                if (label) label.htmlFor = trigger.id;
            }
        }

        documentRef.querySelectorAll('.btn-retry-step').forEach((btn) => {
            btn.onclick = () => {
                const step = parseInt(btn.dataset.step, 10);
                const retriesInput = documentRef.getElementById('setting-max-retries');
                if (!retriesInput) return;
                let val = (parseInt(retriesInput.value, 10) || 0) + step;
                val = Math.max(1, Math.min(100, val));
                retriesInput.value = val;
                state.maxRetries = val;
                saveState();
            };
        });

        concurrentRequestModeInput?.addEventListener('change', (event) => {
            state.concurrentRequestMode = event.target.checked;
            saveState();
        });

        timeoutEnabledInput?.addEventListener('change', (event) => {
            state.requestTimeoutEnabled = event.target.checked;
            if (timeoutSecondsInput) timeoutSecondsInput.disabled = !state.requestTimeoutEnabled;
            const wrapper = timeoutSecondsInput?.parentElement;
            if (wrapper) wrapper.style.opacity = state.requestTimeoutEnabled ? '1' : '0.55';
            saveState();
        });

        timeoutSecondsInput?.addEventListener('change', (event) => {
            const val = parseInt(event.target.value, 10);
            if (!Number.isNaN(val) && val >= 1) {
                state.requestTimeoutSeconds = val;
                saveState();
            } else {
                event.target.value = state.requestTimeoutSeconds;
            }
        });

        videoTimeoutEnabledInput?.addEventListener('change', (event) => {
            state.videoRequestTimeoutEnabled = event.target.checked;
            if (videoTimeoutMinutesInput) videoTimeoutMinutesInput.disabled = !state.videoRequestTimeoutEnabled;
            const wrapper = videoTimeoutMinutesInput?.parentElement;
            if (wrapper) wrapper.style.opacity = state.videoRequestTimeoutEnabled ? '1' : '0.55';
            saveState();
        });

        videoTimeoutMinutesInput?.addEventListener('change', (event) => {
            const seconds = videoTimeoutMinutesToSeconds(event.target.value);
            if (seconds >= 60) {
                state.videoRequestTimeoutSeconds = seconds;
                saveState();
            } else {
                event.target.value = Math.max(1, Math.ceil((state.videoRequestTimeoutSeconds || 1800) / 60));
            }
        });

        connectionLineTypeInput?.addEventListener('change', (event) => {
            state.connectionLineType = event.target.value === 'orthogonal' ? 'orthogonal' : 'bezier';
            updateAllConnections();
            saveState();
        });

        toolbarPinnedInput?.addEventListener('change', (event) => {
            state.toolbarPinned = event.target.checked;
            applyCanvasUiSetting();
            saveState();
        });

        canvasGpuAccelerationInput?.addEventListener('change', (event) => {
            state.canvasGpuAccelerationEnabled = event.target.checked;
            applyCanvasUiSetting();
            saveState();
        });

        documentRef.getElementById('setting-panel-motion-follows-system')?.addEventListener('change', event => {
            state.panelMotionFollowsSystem = event.target.checked;
            applyGlobalAnimationSetting();
            saveState();
        });

        globalAnimationInput?.addEventListener('change', (event) => {
            state.globalAnimationEnabled = event.target.checked;
            state.connectionFlowAnimationEnabled = state.globalAnimationEnabled;
            applyGlobalAnimationSetting();
            updateAllConnections();
            saveState();
        });

        denseModeInput?.addEventListener('change', (event) => {
            state.canvasRender = {
                denseModeOverride: ['auto', 'on', 'off'].includes(event.target.value) ? event.target.value : 'auto'
            };
            documentRef.dispatchEvent(new CustomEvent('cainflow:canvas-transform'));
            saveState();
        });

        autoCheckUpdatesOnLoadInput?.addEventListener('change', (event) => {
            state.autoCheckUpdatesOnLoad = event.target.checked;
            saveState();
        });

        imageSaveUsePromptFilenameInput?.addEventListener('change', (event) => {
            state.imageSaveUsePromptFilename = event.target.checked;
            saveState();
        });

        testBtn?.addEventListener('click', () => {
            playNotificationSound(true);
        });
        btnCheckUpdate?.addEventListener('click', () => {
            checkUpdate(true);
        });
        autoResizeInput?.addEventListener('change', (event) => {
            state.imageAutoResizeEnabled = event.target.checked;
            if (input) input.disabled = !state.imageAutoResizeEnabled;
            const wrapper = input?.parentElement;
            if (wrapper) wrapper.style.opacity = state.imageAutoResizeEnabled ? '1' : '0.55';
            saveState();
        });
        input?.addEventListener('input', (event) => {
            const side = parseInt(event.target.value, 10) || 0;
            const total = side * side;
            state.imageMaxPixels = total;
            hint.textContent = (total / 1000000).toFixed(1) + ' MP';
            saveState();
        });
    }

    function updateImageSaveWarnings() {
        const hasDir = !!state.globalSaveDirHandle;
        for (const [id, node] of state.nodes) {
            if (node.type === 'ImageSave') {
                const warning = documentRef.getElementById(`${id}-path-warning`);
                if (warning) {
                    warning.style.display = hasDir ? 'none' : 'block';
                    windowRef.requestAnimationFrame(() => {
                        fitNodeToContent(id);
                    });
                }
            }
        }
    }

    function formatMB(bytes) {
        return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(2)} MB`;
    }

    function updateAgentCacheUsage(force = false) {
        const sidebar = documentRef.getElementById('cache-sidebar');
        if (!force && sidebar && !sidebar.classList?.contains('active')) return;
        const display = documentRef.getElementById('usage-agent');
        if (!display) return;
        const current = documentRef.getElementById('usage-agent-current');
        const detail = documentRef.getElementById('usage-agent-detail');
        const context = documentRef.getElementById('usage-agent-context');
        const formatBytes = (bytes) => bytes < 1024 ? `${bytes} B`
            : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : formatMB(bytes);
        try {
            const { total, current: active } = getPromptAgentCacheUsage(getPromptAgentCacheState() || {});
            display.textContent = formatBytes(total.bytes);
            if (current) current.textContent = formatBytes(active.bytes);
            if (detail) detail.textContent = `${total.workflowCount} 个场景 · ${total.messageCount} 条消息 · ${total.referenceCount} 张参考图 · ${total.resultCount} 张生成图`;
            if (context) context.textContent = `上下文 ${active.activeMessageCount} 条 · 归档 ${active.archivedMessageCount} 条 · 摘要 ${active.summaryCount} 份`;
        } catch {
            display.textContent = '暂时无法统计';
            if (current) current.textContent = '—';
            if (detail) detail.textContent = '重新打开缓存面板可重试。';
            if (context) context.textContent = '';
        }
    }

    let pendingCacheUsage = null;
    let pendingCacheUsageWorkflowId = '';
    let cacheUsageRevision = 0;
    async function updateCacheUsage(force = false) {
        const cacheSidebar = documentRef.getElementById('cache-sidebar');
        if (!force && cacheSidebar && !cacheSidebar.classList?.contains('active')) return;
        // Local Agent state is current even while the separate disk audit is
        // pending or unavailable. Updating it never triggers a storage write.
        updateAgentCacheUsage(force);
        const workflowId = getActiveWorkflowId();
        if (pendingCacheUsage && !force && pendingCacheUsageWorkflowId === workflowId) return pendingCacheUsage;
        const display = documentRef.getElementById('cache-size-display');
        const historyEl = documentRef.getElementById('usage-history');
        const workflowMediaEl = documentRef.getElementById('usage-workflow-media');
        const importMediaEl = documentRef.getElementById('usage-import-media');
        const allWorkflowsEl = documentRef.getElementById('usage-all-workflows');
        const undoMediaEl = documentRef.getElementById('usage-undo-media');
        const undoMediaRow = documentRef.getElementById('usage-undo-row');
        const unreferencedMediaEl = documentRef.getElementById('usage-unreferenced-media');
        const otherMediaEl = documentRef.getElementById('usage-other-media');
        const thumbnailMediaEl = documentRef.getElementById('usage-thumbnail-media');
        const operationMediaEl = documentRef.getElementById('usage-operation-media');
        const localEl = documentRef.getElementById('usage-local');
        if (!display) return;

        const revision = ++cacheUsageRevision;
        const request = (async () => {
            try {
                if (force) {
                    state.cacheSizes[storeHistoryName] = null;
                    state.cacheSizes[storeAssetsName] = null;
                }

                const query = workflowId ? `?workflowId=${encodeURIComponent(workflowId)}` : '';
                const response = await fetch(`/api/storage/maintenance${query}`, { cache: 'no-store' });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const stats = await response.json();
                if (revision !== cacheUsageRevision || workflowId !== getActiveWorkflowId()) return;
                const localBytes = Number(stats.documentBytes || 0);
                const totalBytes = Number(stats.actualMediaBytes || 0);
                const distribution = stats.mediaReferenceDistribution || {};
                const physical = stats.mediaPhysicalBreakdown || {};
                const formatReference = (ownerType) => {
                    const item = distribution[ownerType] || {};
                    return `${Number(item.assets || 0)} 项 · ${formatMB(Number(item.bytes || 0))}`;
                };
                const formatPhysical = (reason) => {
                    const item = physical[reason] || {};
                    return `${Number(item.assets || 0)} 项 · ${formatMB(Number(item.bytes || 0))}`;
                };

                display.textContent = formatMB(totalBytes);
                if (workflowMediaEl) workflowMediaEl.textContent = formatReference('workflow-node');
                if (importMediaEl) importMediaEl.textContent = formatReference('workflow-import');
                if (allWorkflowsEl) allWorkflowsEl.textContent = formatPhysical('workflows');
                if (undoMediaEl) undoMediaEl.textContent = formatPhysical('undo');
                const undoPending = documentRef.getElementById('usage-undo-pending');
                if (undoPending) {
                    undoPending.textContent = stats.undoSession?.pendingCount ? `已释放引用 · ${stats.undoSession.pendingCount} 项待清理` : '无待清理';
                    undoPending.title = stats.undoSession?.pendingReasons?.includes('cleanup-failed-retry') ? '文件删除失败，将在后续维护或启动时重试' : '仍须通过完整性及安全回收检查，释放引用不等于文件已删除';
                }
                if (undoMediaRow) undoMediaRow.style.display = Number(physical.undo?.assets || 0) > 0 ? '' : 'none';
                if (unreferencedMediaEl) unreferencedMediaEl.textContent = formatPhysical('unreferenced');
                if (otherMediaEl) otherMediaEl.textContent = formatPhysical('other');
                if (historyEl) historyEl.textContent = formatReference('history');
                if (thumbnailMediaEl) thumbnailMediaEl.textContent = formatReference('history-thumbnail');
                if (operationMediaEl) operationMediaEl.textContent = physical.operations
                    ? formatPhysical('operations') : formatReference('workflow-operation');
                if (localEl) localEl.textContent = formatMB(localBytes);
            } catch (error) {
                if (revision !== cacheUsageRevision || workflowId !== getActiveWorkflowId()) return;
                display.textContent = '获取失败';
                console.error('Cache audit failed:', error);
            }
        })();
        pendingCacheUsage = request;
        pendingCacheUsageWorkflowId = workflowId;
        try { return await request; }
        finally { if (pendingCacheUsage === request) pendingCacheUsage = null; }
    }

    return {
        playNotificationSound,
        renderGeneralSettings,
        updateImageSaveWarnings,
        updateAgentCacheUsage,
        updateCacheUsage
    };
}
