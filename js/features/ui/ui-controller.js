import { confirmHistoryDeletion, deleteHistoryWithProgress } from '../history/history-delete-progress.js';
import { confirmAction } from './app-dialogs.js';
import { bindWebBackup } from './web-backup-control.js';
import {
    readAutoCompactTokens, readCompactionModelId, readCompactionProviderId, readDiscardOverLimitContext,
    writeAutoCompactTokens, writeCompactionModelId, writeCompactionProviderId, writeDiscardOverLimitContext
} from '../prompt-agent/auto-compact-preference.js';
/**
 * 负责主界面各类面板与按钮的事件装配，是通用 UI 行为的集中控制器。
 */
import { normalizeModelConfig, normalizeProviderType } from '../execution/provider-request-utils.js';
import { boundProviderModels, splitProviderModels, webProviderConfiguration, clearWebModelGrants } from '../settings/provider-import.js';
import {
    createConfigArchiveBlob,
    jsonEntry,
    readConfigArchive,
    readJsonEntry,
    readWorkflowEntries
} from '../settings/config-archive.js';
import {
    clearWorkflowFiles,
    fetchWorkflows,
    loadWorkflowFromFile,
    saveWorkflowToFile
} from '../../services/workflow-api.js';
import { openDialogStyle1 } from './dialog-style-1.js';
import { downloadHistoryBatch } from '../history/history-download.js';
import { createMediaIntegrityDrawerController, renderMediaIntegrityDrawer } from '../media/media-integrity-drawer.js';
import { PROMPT_LIBRARY_STORAGE_KEY, readPromptLibrary, updatePromptLibrary } from '../prompts/prompt-library-store.js';

export function createUiControllerApi({
    state,
    panelManager,
    settingsModal,
    dbName = 'NodeFlowDB',
    clearHistory,
    clearUndoStack = () => {},
    refreshRecoverableMediaNodes = async () => {},
    getActiveWorkflowId = () => '',
    getActiveWorkflowName = () => '',
    handleMissingMediaAction = async () => {},
    getHistory,
    getHistoryMetadata = getHistory,
    getHistoryEntry = async (id) => (await getHistory()).find((item) => item.id === id) || null,
    renderHistoryList,
    renderLogs,
    historyPreviewApi,
    historyFullscreenApi,
    settingsControllerApi,
    logPanelApi = null,
    requestStatisticsApi = null,
    applyHistoryGridCols,
    applyTheme = () => {},
    applyGlobalAnimationSetting = () => {},
    applyCanvasUiSetting = () => {},
    updateAllConnections = () => {},
    saveState,
    showToast,
    copyToClipboard,
    initFeatureModules,
    webArchive,
    syncOpenWorkflowsBeforeConfigExport = () => {},
    onConfigWorkflowsImported = async () => {},
    applyWorkflowSidebarWidth = () => {},
    documentRef = document,
    windowRef = globalThis.window,
    localStorageRef = localStorage,
    indexedDbRef = indexedDB,
    desktopRef = typeof globalThis !== 'undefined' ? globalThis.__cainflowDesktop : null,
    locationRef = location
}) {
    const web = windowRef?.__cainflowRuntime?.target === 'web';
    const CONFIG_SECTION_KEYS = ['providers', 'models', 'settings', 'prompts', 'workflows'];
    const CONFIG_IMPORT_MODES = {
        replace: 'replace',
        append: 'append'
    };
    let pendingConfigImportFile = null;
    let configModalMode = 'export';

    function normalizeConfigSelection(raw = {}) {
        return {
            providers: raw.providers !== false,
            models: raw.models !== false,
            settings: raw.settings !== false,
            prompts: raw.prompts !== false,
            workflows: raw.workflows !== false
        };
    }

    function hasAnySelectedConfigSection(selection) {
        return !!selection && CONFIG_SECTION_KEYS.some((key) => selection[key]);
    }

    function hasAnySelectedConfigDataSection(selection) {
        return !!selection && CONFIG_SECTION_KEYS.some((key) => key !== 'workflows' && selection[key]);
    }

    function getConfigSelectionFromUi() {
        return normalizeConfigSelection({
            providers: documentRef.getElementById('config-export-providers')?.checked,
            models: documentRef.getElementById('config-export-models')?.checked,
            settings: documentRef.getElementById('config-export-settings')?.checked,
            prompts: documentRef.getElementById('config-export-prompts')?.checked,
            workflows: documentRef.getElementById('config-export-workflows')?.checked
        });
    }

    function getConfigImportModeFromUi() {
        return documentRef.querySelector('input[name="config-import-mode"]:checked')?.value === CONFIG_IMPORT_MODES.append
            ? CONFIG_IMPORT_MODES.append
            : CONFIG_IMPORT_MODES.replace;
    }

    function getConfigModalTitle(mode) {
        return mode === 'import' ? '导入配置' : '导出配置';
    }

    function getConfigModalActionText(mode) {
        return mode === 'import' ? '选择文件并导入' : '立即导出';
    }

    function getConfigModalHint(mode) {
        if (web) return '按下方选项处理配置 ZIP。完整站点备份另含历史原件、素材、蓝图、快照与对话，不受下方选项限制。';
        return mode === 'import'
            ? '可选择只导入供应商、模型、通用设置、提示词库或工作流数据，也可任意组合。'
            : '可选择导出全部配置，或只导出供应商 / 模型 / 通用设置 / 提示词库 / 工作流数据中的任意组合。';
    }

    function getConfigModalFileHint(mode) {
        if (web) return '不含 API 密钥和外部文件授权。追加工作流时，同名项自动重命名。';
        return mode === 'import'
            ? '支持新版 ZIP 配置包，也兼容旧版 JSON 配置；导入时会按所选范围处理。'
            : '导出的 ZIP 会按数据类型分目录保存，包含 API 密钥时请妥善保管。';
    }

    function setConfigModalMode(mode) {
        configModalMode = mode;
        const title = documentRef.getElementById('config-modal-title');
        const actionBtn = documentRef.getElementById('config-modal-action');
        const hint = documentRef.getElementById('config-modal-hint');
        const fileHint = documentRef.getElementById('config-modal-file-hint');
        const importModeGroup = documentRef.getElementById('config-import-mode-group');
        const importModeReplace = documentRef.getElementById('config-import-mode-replace');
        const importModeAppend = documentRef.getElementById('config-import-mode-append');
        const fileInput = documentRef.getElementById('input-config-file');

        if (web) bindWebBackup({ documentRef, mode, webArchive, showToast, closeConfigModal, locationRef });
        title.textContent = getConfigModalTitle(mode);
        actionBtn.textContent = getConfigModalActionText(mode);
        hint.textContent = getConfigModalHint(mode);
        fileHint.textContent = getConfigModalFileHint(mode);
        importModeGroup.classList.toggle('hidden', mode !== 'import');
        fileInput.value = '';

        if (mode === 'import') {
            if (web) importModeAppend.checked = true;
            else importModeReplace.checked = true;
        } else {
            importModeReplace.checked = true;
            importModeAppend.checked = false;
        }
    }

    function openConfigModal(mode) {
        const modal = documentRef.getElementById('config-modal');
        if (!modal) return;
        setConfigModalMode(mode);
        modal.classList.remove('hidden');
    }

    function closeConfigModal() {
        documentRef.getElementById('config-modal')?.classList.add('hidden');
    }

    function getWindowRef() {
        return documentRef.defaultView || window;
    }

    function idbRequestToBoolean(request) {
        return new Promise((resolve) => {
            request.onsuccess = () => resolve(true);
            request.onerror = () => resolve(false);
            request.onblocked = () => resolve(false);
        });
    }

    async function unregisterServiceWorkersForOrigin() {
        const serviceWorker = getWindowRef().navigator?.serviceWorker;
        if (!serviceWorker?.getRegistrations) return true;
        try {
            const registrations = await serviceWorker.getRegistrations();
            const results = await Promise.all(registrations.map((registration) => registration.unregister()));
            return results.every(Boolean);
        } catch (error) {
            console.warn('Service Worker cleanup failed:', error);
            return false;
        }
    }

    async function clearCacheStorageForOrigin() {
        const cacheStorage = getWindowRef().caches;
        if (!cacheStorage?.keys || !cacheStorage?.delete) return { deleted: 0, complete: true };
        try {
            const keys = await cacheStorage.keys();
            const results = await Promise.allSettled(keys.map(async key => cacheStorage.delete(key)));
            const deleted = results.filter(result => result.status === 'fulfilled' && result.value).length;
            return { deleted, complete: deleted === keys.length };
        } catch (error) {
            console.warn('Cache Storage cleanup failed:', error);
            return { deleted: 0, complete: false };
        }
    }

    async function deleteIndexedDbDatabase(name) {
        if (!indexedDbRef?.deleteDatabase || !name) return true;
        try {
            return await idbRequestToBoolean(indexedDbRef.deleteDatabase(name));
        } catch (error) {
            console.warn('IndexedDB cleanup failed:', error);
            return false;
        }
    }

    async function deleteIndexedDbDatabasesForOrigin() {
        if (!indexedDbRef?.deleteDatabase) return true;
        try {
            if (typeof indexedDbRef.databases === 'function') {
                const databases = await indexedDbRef.databases();
                const names = Array.from(new Set(
                    (Array.isArray(databases) ? databases : [])
                        .map((database) => database?.name)
                        .filter(Boolean)
                ));
                if (names.length > 0) {
                    const results = await Promise.all(names.map((name) => deleteIndexedDbDatabase(name)));
                    return results.every(Boolean);
                }
            }
            return await deleteIndexedDbDatabase(dbName);
        } catch (error) {
            console.warn('IndexedDB database enumeration failed:', error);
            return await deleteIndexedDbDatabase(dbName);
        }
    }

    async function requestBrowserSiteDataClear() {
        const fetchRef = getWindowRef().fetch || fetch;
        if (!fetchRef) return true;
        try {
            await fetchRef('/api/site-data/clear', {
                method: 'POST',
                cache: 'no-store',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: '{}'
            });
            return true;
        } catch (error) {
            console.warn('Clear-Site-Data request failed:', error);
            return false;
        }
    }

    async function clearOriginStorageForFactoryReset() {
        const win = getWindowRef();
        const results = [];
        results.push(await unregisterServiceWorkersForOrigin());
        results.push((await clearCacheStorageForOrigin()).complete);
        try {
            win.sessionStorage?.clear?.();
        } catch (error) {
            console.warn('sessionStorage cleanup failed:', error);
            results.push(false);
        }
        try {
            await localStorageRef.clear();
        } catch (error) {
            console.warn('localStorage cleanup failed:', error);
            results.push(false);
        }
        results.push(await deleteIndexedDbDatabasesForOrigin());
        results.push(await requestBrowserSiteDataClear());
        return results.every(Boolean);
    }

    function mergeItemsById(currentItems = [], importedItems = []) {
        const merged = currentItems.map((item) => ({ ...item }));
        const indexById = new Map(merged.map((item, index) => [item.id, index]));

        importedItems.forEach((item) => {
            const existingIndex = indexById.get(item.id);
            if (existingIndex !== undefined) {
                merged[existingIndex] = { ...merged[existingIndex], ...item };
                return;
            }
            indexById.set(item.id, merged.length);
            merged.push({ ...item });
        });

        return merged;
    }

    function normalizePromptRecord(raw, index) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(`第 ${index + 1} 条提示词不是有效对象`);
        }
        const content = typeof raw.content === 'string' ? raw.content : '';
        const name = typeof raw.name === 'string' ? raw.name.trim() : '';
        if (!name && !content.trim()) {
            throw new Error(`第 ${index + 1} 条提示词缺少名称和内容`);
        }
        const now = new Date().toISOString();
        return {
            id: typeof raw.id === 'string' && raw.id ? raw.id : `prompt_${Date.now().toString(36)}_${index}`,
            name: name || '未命名提示词',
            content,
            createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now
        };
    }

    function normalizePromptLibrary(rawPrompts) {
        if (!Array.isArray(rawPrompts)) throw new Error('配置文件缺少 prompts 数组');
        return rawPrompts.map((item, index) => normalizePromptRecord(item, index));
    }

    function mergePromptsById(currentPrompts = [], importedPrompts = []) {
        return mergeItemsById(currentPrompts, importedPrompts);
    }

    function applyImportedSettings(settings) {
        if (!settings || typeof settings !== 'object') return;

        if (settings.themeId !== undefined || settings.themeMode !== undefined) {
            applyTheme(settings.themeId !== undefined ? settings.themeId : settings.themeMode);
        }

        if (settings.notificationsEnabled !== undefined) {
            state.notificationsEnabled = !!settings.notificationsEnabled;
            const toggle = documentRef.getElementById('toggle-notifications');
            if (toggle) toggle.checked = state.notificationsEnabled;
        }

        if (settings.notificationVolume !== undefined) {
            const volume = Number(settings.notificationVolume);
            if (!Number.isNaN(volume)) {
                state.notificationVolume = Math.max(0, Math.min(1, volume));
            }
        }

        if (settings.autoRetry !== undefined) {
            state.autoRetry = !!settings.autoRetry;
            const retryToggle = documentRef.getElementById('toggle-retry');
            if (retryToggle) retryToggle.checked = state.autoRetry;
        }

        if (settings.maxRetries !== undefined) {
            const maxRetries = parseInt(settings.maxRetries, 10);
            if (!Number.isNaN(maxRetries) && maxRetries >= 1) {
                state.maxRetries = Math.min(100, maxRetries);
            }
        }

        if (settings.concurrentRequestMode !== undefined) {
            state.concurrentRequestMode = !!settings.concurrentRequestMode;
        }

        if (settings.imageAutoResizeEnabled !== undefined) {
            state.imageAutoResizeEnabled = !!settings.imageAutoResizeEnabled;
        }

        if (settings.imageSaveUsePromptFilename !== undefined) {
            state.imageSaveUsePromptFilename = settings.imageSaveUsePromptFilename === true;
        }

        if (settings.imageMaxPixels !== undefined) {
            const imageMaxPixels = parseInt(settings.imageMaxPixels, 10);
            if (!Number.isNaN(imageMaxPixels) && imageMaxPixels > 0) {
                state.imageMaxPixels = imageMaxPixels;
            }
        }

        if (settings.connectionLineType !== undefined) {
            state.connectionLineType = settings.connectionLineType === 'orthogonal' ? 'orthogonal' : 'bezier';
            updateAllConnections();
        }

        if (settings.toolbarPinned !== undefined) {
            state.toolbarPinned = settings.toolbarPinned === true;
        }

        if (settings.sidebarPinned !== undefined) {
            state.sidebarPinned = settings.sidebarPinned === true;
        }

        if (Array.isArray(settings.workflowOrder)) {
            state.workflowOrder = settings.workflowOrder.filter((name) => typeof name === 'string' && name);
        }

        if (Array.isArray(settings.workflowFolders)) {
            state.workflowFolders = settings.workflowFolders
                .map((folder) => ({
                    id: typeof folder?.id === 'string' ? folder.id : '',
                    name: typeof folder?.name === 'string' ? folder.name : '',
                    collapsed: folder?.collapsed === true,
                    items: Array.isArray(folder?.items) ? folder.items.filter((name) => typeof name === 'string' && name) : []
                }))
                .filter((folder) => folder.id && folder.name);
        }

        if (settings.workflowSidebarWidth !== undefined) {
            const workflowSidebarWidth = Number(settings.workflowSidebarWidth);
            if (Number.isFinite(workflowSidebarWidth) && workflowSidebarWidth > 0) {
                state.workflowSidebarWidth = Math.round(workflowSidebarWidth);
                applyWorkflowSidebarWidth(state.workflowSidebarWidth);
            }
        }

        if (settings.canvasGpuAccelerationEnabled !== undefined) {
            state.canvasGpuAccelerationEnabled = settings.canvasGpuAccelerationEnabled !== false;
        }
        applyCanvasUiSetting();

        if (settings.panelMotionFollowsSystem !== undefined) state.panelMotionFollowsSystem = settings.panelMotionFollowsSystem !== false;
        if (settings.globalAnimationEnabled !== undefined || settings.connectionFlowAnimationEnabled !== undefined) {
            state.globalAnimationEnabled = settings.globalAnimationEnabled !== undefined
                ? settings.globalAnimationEnabled !== false
                : settings.connectionFlowAnimationEnabled !== false;
            state.connectionFlowAnimationEnabled = state.globalAnimationEnabled;
            updateAllConnections();
        }
        applyGlobalAnimationSetting();

        if (settings.canvasRender && typeof settings.canvasRender === 'object') {
            state.canvasRender = {
                denseModeOverride: ['auto', 'on', 'off'].includes(settings.canvasRender.denseModeOverride)
                    ? settings.canvasRender.denseModeOverride
                    : 'auto'
            };
            documentRef.dispatchEvent(new CustomEvent('cainflow:canvas-transform'));
        }

        if (settings.agent && typeof settings.agent === 'object') {
            const { tokens, discard, modelId, providerId } = settings.agent;
            if (Number.isSafeInteger(tokens) && tokens > 0) writeAutoCompactTokens(localStorageRef, tokens);
            if (typeof discard === 'boolean') writeDiscardOverLimitContext(localStorageRef, discard);
            if (typeof modelId === 'string') {
                writeCompactionModelId(localStorageRef, modelId);
                if (modelId && typeof providerId === 'string') writeCompactionProviderId(localStorageRef, modelId, providerId);
            }
        }
        if (!web && Object.prototype.hasOwnProperty.call(settings, 'proxy')) {
            state.proxy = settings.proxy && typeof settings.proxy === 'object'
                ? { ...settings.proxy }
                : null;
        }

        if (settings.requestTimeoutEnabled !== undefined) {
            state.requestTimeoutEnabled = !!settings.requestTimeoutEnabled;
        }

        if (settings.requestTimeoutSeconds !== undefined) {
            const timeoutSeconds = parseInt(settings.requestTimeoutSeconds, 10);
            if (!Number.isNaN(timeoutSeconds) && timeoutSeconds >= 1) {
                state.requestTimeoutSeconds = timeoutSeconds;
            }
        }
        if (settings.videoRequestTimeoutEnabled !== undefined) {
            state.videoRequestTimeoutEnabled = !!settings.videoRequestTimeoutEnabled;
        }

        if (settings.videoRequestTimeoutSeconds !== undefined) {
            const timeoutSeconds = parseInt(settings.videoRequestTimeoutSeconds, 10);
            if (!Number.isNaN(timeoutSeconds) && timeoutSeconds >= 1) {
                state.videoRequestTimeoutSeconds = timeoutSeconds;
            }
        }

        if (!web && settings.autoCheckUpdatesOnLoad !== undefined) {
            state.autoCheckUpdatesOnLoad = settings.autoCheckUpdatesOnLoad !== false;
        }

        if (settings.historyGridCols !== undefined) {
            applyHistoryGridCols(settings.historyGridCols);
        }

        settingsControllerApi?.renderGeneralSettings();
        settingsControllerApi?.syncProxyToServer();
    }

    async function buildConfigPayload(selection = normalizeConfigSelection()) {
        const payload = {
            type: 'cainflow-config',
            version: '1.0',
            exportedAt: new Date().toISOString()
        };

        if (selection.providers) payload.providers = state.providers.map((provider) => ({ ...provider }));
        if (selection.models) payload.models = boundProviderModels(state.models, state.providers).map((model) => ({ ...model }));
        if (selection.settings) {
            payload.settings = {
                themeId: state.themeId,
                notificationsEnabled: state.notificationsEnabled,
                notificationVolume: state.notificationVolume,
                autoRetry: state.autoRetry,
                maxRetries: state.maxRetries,
                concurrentRequestMode: state.concurrentRequestMode,
                imageAutoResizeEnabled: state.imageAutoResizeEnabled,
                imageSaveUsePromptFilename: state.imageSaveUsePromptFilename === true,
                imageMaxPixels: state.imageMaxPixels,
                connectionLineType: state.connectionLineType,
                toolbarPinned: state.toolbarPinned === true,
                sidebarPinned: state.sidebarPinned === true,
                panelMotionFollowsSystem: state.panelMotionFollowsSystem !== false,
                globalAnimationEnabled: state.globalAnimationEnabled,
                canvasGpuAccelerationEnabled: state.canvasGpuAccelerationEnabled !== false,
                connectionFlowAnimationEnabled: state.globalAnimationEnabled,
                canvasRender: { denseModeOverride: state.canvasRender?.denseModeOverride || 'auto' },
                agent: {
                    tokens: readAutoCompactTokens(localStorageRef),
                    discard: readDiscardOverLimitContext(localStorageRef),
                    modelId: readCompactionModelId(localStorageRef),
                    providerId: readCompactionProviderId(localStorageRef, readCompactionModelId(localStorageRef))
                },
                proxy: web ? undefined : state.proxy ? { ...state.proxy } : null,
                requestTimeoutEnabled: state.requestTimeoutEnabled,
                requestTimeoutSeconds: state.requestTimeoutSeconds,
                videoRequestTimeoutEnabled: state.videoRequestTimeoutEnabled,
                videoRequestTimeoutSeconds: state.videoRequestTimeoutSeconds,
                autoCheckUpdatesOnLoad: web ? undefined : state.autoCheckUpdatesOnLoad !== false,
                historyGridCols: state.historyGridCols,
                workflowOrder: Array.isArray(state.workflowOrder) ? state.workflowOrder.filter((name) => typeof name === 'string' && name) : [],
                workflowFolders: Array.isArray(state.workflowFolders)
                    ? state.workflowFolders
                        .map((folder) => ({
                            id: typeof folder?.id === 'string' ? folder.id : '',
                            name: typeof folder?.name === 'string' ? folder.name : '',
                            collapsed: folder?.collapsed === true,
                            items: Array.isArray(folder?.items) ? folder.items.filter((name) => typeof name === 'string' && name) : []
                        }))
                        .filter((folder) => folder.id && folder.name)
                    : [],
                workflowSidebarWidth: Number.isFinite(Number(state.workflowSidebarWidth)) && Number(state.workflowSidebarWidth) > 0
                    ? Math.round(Number(state.workflowSidebarWidth))
                    : 320
            };
        }

        if (selection.prompts) {
            payload.promptLibrary = {
                storageKey: PROMPT_LIBRARY_STORAGE_KEY,
                prompts: await readPromptLibrary(localStorageRef)
            };
        }

        return payload;
    }

    function getSafeArchiveWorkflowFileName(name, fallbackIndex = 0) {
        const safeName = String(name || '')
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            .replace(/^\.+$/, '')
            .trim();
        return safeName || `workflow_${fallbackIndex + 1}`;
    }

    function validateWorkflowImportName(name) {
        const value = String(name || '').trim();
        if (!value) throw new Error('工作流名称不能为空');
        if (value === '.' || value === '..' || /[\\/:*?"<>|]/.test(value)) {
            throw new Error(`工作流名称包含非法字符：${value}`);
        }
        return value;
    }

    async function collectWorkflowArchiveItems() {
        syncOpenWorkflowsBeforeConfigExport();
        const names = await fetchWorkflows();
        const workflowMap = new Map();
        for (const name of names) {
            const data = await loadWorkflowFromFile(name);
            if (data?.ok === false) throw new Error(data.message || `读取工作流失败：${name}`);
            workflowMap.set(name, { name, data });
        }
        (state.workflowTabs || []).forEach((tab) => {
            if (tab?.name && tab?.data && typeof tab.data === 'object') {
                workflowMap.set(tab.name, { name: tab.name, data: tab.data });
            }
        });
        return Array.from(workflowMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    }

    async function buildConfigArchiveEntries(selection = normalizeConfigSelection()) {
        const exportedAt = new Date().toISOString();
        const entries = [];
        const includedSections = [];

        if (selection.providers) {
            includedSections.push('providers');
            entries.push(jsonEntry('providers/providers.json', web ? state.providers.map(webProviderConfiguration) : state.providers));
        }
        if (selection.models) {
            includedSections.push('models');
            const models = boundProviderModels(state.models, state.providers);
            const exported = web ? structuredClone(models) : models;
            if (web) clearWebModelGrants(exported);
            entries.push(jsonEntry('models/models.json', exported));
        }
        if (selection.settings) {
            includedSections.push('settings');
            const payload = await buildConfigPayload({ providers: false, models: false, settings: true, prompts: false, workflows: false });
            entries.push(jsonEntry('settings/settings.json', payload.settings || {}));
        }
        if (selection.prompts) {
            includedSections.push('prompts');
            entries.push(jsonEntry('prompts/prompt-library.json', {
                storageKey: PROMPT_LIBRARY_STORAGE_KEY,
                prompts: await readPromptLibrary(localStorageRef)
            }));
        }
        if (selection.workflows) {
            includedSections.push('workflows');
            if (web) await webArchive.settle();
            const workflows = web ? await webArchive.collect(entries) : await collectWorkflowArchiveItems();
            const fileFor = (workflow, index) => web ? (index + 1) + '.json' :
                getSafeArchiveWorkflowFileName(workflow.name, index) + '.json';
            entries.push(jsonEntry('workflows/index.json', workflows.map((workflow, index) => ({
                name: workflow.name,
                file: fileFor(workflow, index)
            }))));
            workflows.forEach((workflow, index) => {
                entries.push(jsonEntry(`workflows/${fileFor(workflow, index)}`, workflow.data));
            });
        }

        entries.unshift(jsonEntry('manifest.json', {
            type: 'cainflow-config-archive',
            version: '2.0',
            exportedAt,
            includedSections,
            layout: {
                providers: 'providers/providers.json',
                models: 'models/models.json',
                settings: 'settings/settings.json',
                prompts: 'prompts/prompt-library.json',
                workflows: 'workflows/*.json'
            }
        }));

        return entries;
    }

    function normalizeProviders(providers) {
        if (!Array.isArray(providers)) throw new Error('配置文件缺少 providers 数组');

        if (web) return providers.map(webProviderConfiguration);
        return providers.map((provider, index) => ({
            id: String(provider?.id || `prov_import_${index + 1}`),
            name: typeof provider?.name === 'string' && provider.name.trim() ? provider.name.trim() : `导入供应商 ${index + 1}`,
            type: normalizeProviderType(provider?.type, provider),
            ...(state.modelMigration || provider?.modelAccess !== undefined ? { modelAccess: { targets: [] } } : {}),
            apikey: !state.modelMigration && provider?.modelAccess === undefined && typeof provider?.apikey === 'string' ? provider.apikey : '',
            endpoint: typeof provider?.endpoint === 'string' ? provider.endpoint : '',
            responsesEndpoint: typeof provider?.responsesEndpoint === 'string' ? provider.responsesEndpoint : '',
            autoComplete: provider?.autoComplete !== false
        }));
    }

    function normalizeModels(models, providers) {
        if (!Array.isArray(models)) throw new Error('配置文件缺少 models 数组');

        const providersById = new Map((providers || []).map((provider) => [provider.id, provider]));
        return boundProviderModels(models, providers).map((model, index) => {
            const normalized = normalizeModelConfig(structuredClone(model), index, providersById);
            for (const binding of Object.values(normalized.modelApi?.bindings ?? {})) delete binding.authorization;
            return normalized;
        });
    }

    function ensureUniqueIds(items, label) {
        const seen = new Set();
        items.forEach((item) => {
            if (seen.has(item.id)) {
                throw new Error(`${label}存在重复 ID：${item.id}`);
            }
            seen.add(item.id);
        });
    }

    function availableSelection(selection, configData) {
        const selected = normalizeConfigSelection(selection);
        if (web) {
            for (const section of ['providers', 'models', 'settings']) {
                if (!Object.hasOwn(configData, section)) selected[section] = false;
            }
            if (!configData.promptLibrary && !configData.prompts) selected.prompts = false;
        }
        return selected;
    }

    async function applyImportedConfig(configData, { selection, importMode, beforeApply } = {}) {
        if (!configData || typeof configData !== 'object') {
            throw new Error('配置文件格式无效');
        }

        const finalSelection = availableSelection(selection, configData);
        if (!hasAnySelectedConfigSection(finalSelection)) {
            throw new Error('请至少选择一个要导入的数据块');
        }

        const importedProvidersRaw = finalSelection.providers ? normalizeProviders(configData.providers) : [];
        const importedProviders = finalSelection.providers ? importedProvidersRaw : [];
        const nextProviders = finalSelection.providers
            ? (importMode === CONFIG_IMPORT_MODES.append
                ? mergeItemsById(state.providers, importedProviders)
                : importedProviders)
            : state.providers.map((provider) => ({ ...provider }));
        const importedModels = finalSelection.models
            ? normalizeModels(configData.models, nextProviders)
            : [];
        const nextModels = finalSelection.models
            ? (importMode === CONFIG_IMPORT_MODES.append
                ? mergeItemsById(state.models, importedModels)
                : importedModels)
            : state.models.map((model) => ({ ...model }));
        const settings = finalSelection.settings && configData.settings && typeof configData.settings === 'object'
            ? configData.settings
            : {};
        const importedPromptLibrary = finalSelection.prompts
            ? normalizePromptLibrary(configData.promptLibrary?.prompts || configData.prompts || [])
            : [];

        if (finalSelection.providers) {
            ensureUniqueIds(importedProviders, '供应商配置');
        }
        if (finalSelection.models) {
            ensureUniqueIds(importedModels, '模型配置');
        }
        if (finalSelection.prompts) {
            ensureUniqueIds(importedPromptLibrary, '提示词预设');
        }

        if (beforeApply) await beforeApply();
        if (finalSelection.prompts) {
            await updatePromptLibrary(localStorageRef, current => importMode === CONFIG_IMPORT_MODES.append
                ? mergePromptsById(current, importedPromptLibrary)
                : importedPromptLibrary);
        }
        if (finalSelection.providers) {
            if (web) {
                const replaced = importMode === CONFIG_IMPORT_MODES.append ? importedProviders : state.providers;
                for (const provider of replaced) {
                    settingsControllerApi.revokeProviderAccess(provider.id);
                    clearWebModelGrants(nextModels, provider.id);
                }
            }
            state.providers = nextProviders;
        }
        if (finalSelection.providers || finalSelection.models) {
            state.models = splitProviderModels(nextModels, nextProviders).models;
        }
        applyImportedSettings(settings);

        settingsControllerApi?.updateAllNodeModelDropdowns();
        settingsControllerApi?.renderProviders();
        settingsControllerApi?.renderModels();
        saveState();
    }

    async function applyImportedWorkflows(workflows, importMode = CONFIG_IMPORT_MODES.replace) {
        if (!Array.isArray(workflows)) return 0;
        const validWorkflows = workflows
            .filter((workflow) => workflow?.name && workflow?.data && typeof workflow.data === 'object')
            .map((workflow) => ({
                name: validateWorkflowImportName(workflow.name),
                data: workflow.data
            }));
        if (validWorkflows.length === 0) return 0;

        if (importMode === CONFIG_IMPORT_MODES.replace) {
            const result = await clearWorkflowFiles();
            if (result !== true) throw new Error(result?.message || '清空工作流文件夹失败');
        }

        for (const workflow of validWorkflows) {
            const result = await saveWorkflowToFile(workflow.name, workflow.data);
            if (result !== true) throw new Error(result?.message || `保存工作流失败：${workflow.name}`);
        }

        await onConfigWorkflowsImported(validWorkflows, importMode);
        return validWorkflows.length;
    }

    function buildConfigDataFromArchiveEntries(entries) {
        const configData = { type: 'cainflow-config', version: '2.0' };
        const providers = readJsonEntry(entries, 'providers/providers.json');
        const models = readJsonEntry(entries, 'models/models.json');
        const settings = readJsonEntry(entries, 'settings/settings.json');
        const promptLibrary = readJsonEntry(entries, 'prompts/prompt-library.json');

        if (providers !== null) configData.providers = providers;
        if (models !== null) configData.models = models;
        if (settings !== null) configData.settings = settings;
        if (promptLibrary !== null) configData.promptLibrary = promptLibrary;

        return configData;
    }

    async function applyImportedConfigArchive(file, { selection, importMode } = {}) {
        const entries = await readConfigArchive(file);
        const finalSelection = normalizeConfigSelection(selection);
        const configData = buildConfigDataFromArchiveEntries(entries);
        const workflowItems = finalSelection.workflows ? readWorkflowEntries(entries) : [];
        const nonWorkflowSelection = availableSelection({ ...finalSelection, workflows: false }, configData);

        let imported = [], importBatch;
        if (web) {
            const manifest = readJsonEntry(entries, 'manifest.json');
            if (manifest?.type !== 'cainflow-config-archive' || manifest.version !== '2.0') {
                throw new Error('请选择 CainFlow 配置 ZIP');
            }
            const index = finalSelection.workflows && readJsonEntry(entries, 'workflows/index.json');
            if (index && (!Array.isArray(index) || index.length !== workflowItems.length)) {
                throw new Error('工作流索引或文件不完整');
            }
            for (const item of workflowItems) item.name.split('/').forEach(validateWorkflowImportName);
            if (workflowItems.length) {
                const replace = importMode === CONFIG_IMPORT_MODES.replace;
                if (replace && !await confirmAction({ documentRef, title: '替换全部工作流', danger: true,
                    message: '即将用 ' + workflowItems.length + ' 个工作流替换当前全部工作流和快照，请先备份。', confirmLabel: '替换' })) return null;
                importBatch = async () => {
                    await webArchive.settle();
                    imported = await webArchive.importBatch(entries, workflowItems, replace);
                };
            } else if (!hasAnySelectedConfigDataSection(nonWorkflowSelection)) throw new Error('压缩包中没有选中的数据');
        }

        if (hasAnySelectedConfigDataSection(nonWorkflowSelection)) {
            await applyImportedConfig(configData, {
                selection: nonWorkflowSelection,
                importMode,
                beforeApply: importBatch
            });
        } else if (importBatch) await importBatch();

        if (imported.length) await onConfigWorkflowsImported(imported, importMode);
        const workflowCount = web ? imported.length : await applyImportedWorkflows(workflowItems, importMode);
        saveState();
        return { workflowCount };
    }

    async function exportConfig(selection = normalizeConfigSelection()) {
        try {
            if (!hasAnySelectedConfigSection(selection)) {
                throw new Error('请至少选择一个要导出的数据块');
            }
            const blob = createConfigArchiveBlob(await buildConfigArchiveEntries(selection));
            const time = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const filename = `CainFlow_Config_${time}.zip`;

            if (!web && desktopRef?.saveFile) {
                const destination = await desktopRef.saveFile(filename, blob.type, blob);
                if (!destination) return;
                showToast('配置 ZIP 已保存，请妥善保管文件（包含 API 密钥）', 'success', 5000);
                return;
            }

            const url = URL.createObjectURL(blob);
            const link = documentRef.createElement('a');

            link.href = url;
            link.download = filename;
            link.style.display = 'none';
            documentRef.body?.appendChild(link);
            link.click();
            link.remove?.();
            setTimeout(() => URL.revokeObjectURL(url), 0);
            showToast(web ? '已开始下载配置 ZIP，不含 API 密钥和连接授权。' : '配置 ZIP 已导出，请妥善保管文件（包含 API 密钥）', 'success', 5000);
        } catch (error) {
            showToast('导出配置失败: ' + error.message, 'error');
        }
    }

    async function importConfig(file, selection = normalizeConfigSelection(), importMode = CONFIG_IMPORT_MODES.replace) {
        if (!file) return;

        const isZip = /\.zip$/i.test(file.name || '') || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
        if (isZip) {
            try {
                const result = await applyImportedConfigArchive(file, { selection, importMode });
                if (!result) return;
                const workflowText = result.workflowCount > 0 ? `，已导入 ${result.workflowCount} 个工作流` : '';
                showToast(`配置 ZIP 已导入并生效${workflowText}`, 'success', 5000);
            } catch (error) {
                showToast('导入配置失败: ' + error.message, 'error', 5000);
            }
            return;
        }

        if (selection.workflows && !hasAnySelectedConfigDataSection(selection)) {
            showToast('旧版 JSON 配置不包含工作流数据，请选择 CainFlow 配置 ZIP', 'warning', 5000);
            return;
        }

        const reader = new FileReader();
        reader.onload = async () => {
            try {
                const data = JSON.parse(reader.result);
                await applyImportedConfig(data, {
                    selection: {
                        ...selection,
                        workflows: false
                    },
                    importMode
                });
                showToast('配置已导入并生效', 'success');
            } catch (error) {
                showToast('导入配置失败: ' + error.message, 'error', 5000);
            }
        };
        reader.onerror = () => {
            showToast('读取配置文件失败', 'error');
        };
        reader.readAsText(file, 'utf-8');
    }

    function initUI() {
        panelManager.bindCanvasBlankClose?.();

        const btnHistory = documentRef.getElementById('btn-history');
        const sidebar = documentRef.getElementById('history-sidebar');
        const logDrawer = documentRef.getElementById('log-drawer');
        const statisticsSidebar = documentRef.getElementById('statistics-sidebar');
        const btnImportConfig = documentRef.getElementById('btn-import-config');
        const btnExportConfig = documentRef.getElementById('btn-export-config');
        const inputConfigFile = documentRef.getElementById('input-config-file');

        if (btnHistory && sidebar) {
            btnHistory.addEventListener('click', () => {
                panelManager.toggle('history', () => {
                    renderHistoryList().catch((err) => console.error('Failed to render history:', err));
                });
            });
        } else {
            console.warn('History UI elements missing:', { btnHistory: !!btnHistory, sidebar: !!sidebar });
        }

        const btnLogs = documentRef.getElementById('btn-logs');
        if (btnLogs && logDrawer) {
            btnLogs.addEventListener('click', () => {
                panelManager.toggle('logs', () => {
                    btnLogs.classList.remove('has-new-error');
                    renderLogs();
                });
            });
        }

        const btnStatistics = documentRef.getElementById('btn-toggle-statistics');
        if (btnStatistics && statisticsSidebar) {
            btnStatistics.addEventListener('click', () => {
                panelManager.toggle('statistics', () => {
                    const retentionSelect = documentRef.getElementById('statistics-retention-days');
                    if (retentionSelect && requestStatisticsApi?.getRetentionDays) {
                        retentionSelect.value = String(requestStatisticsApi.getRetentionDays());
                    }
                    requestStatisticsApi?.render?.();
                });
            });
        }

        documentRef.getElementById('btn-close-history')?.addEventListener('click', () => {
            panelManager.close?.('history');
        });

        documentRef.getElementById('btn-expand-history')?.addEventListener('click', () => {
            panelManager.close?.('history');
            historyFullscreenApi?.open();
        });

        documentRef.getElementById('btn-clear-history')?.addEventListener('click', async () => {
            const entries = await getHistoryMetadata({ throwOnError: true });
            if (await confirmHistoryDeletion(documentRef, '当前保存目录及子文件夹中的全部图片和视频')) {
                try { await deleteHistoryWithProgress(entries, entry => clearHistory([entry]), documentRef); } catch (error) { showToast(error.message, 'error'); renderHistoryList(); return; }
                renderHistoryList();
                historyFullscreenApi?.refresh();
                showToast('历史记录已清空', 'info');
            }
        });

        documentRef.getElementById('btn-close-logs')?.addEventListener('click', () => {
            panelManager.close?.('logs');
        });

        documentRef.getElementById('btn-close-statistics')?.addEventListener('click', () => {
            panelManager.close?.('statistics');
        });

        documentRef.getElementById('statistics-retention-days')?.addEventListener('change', (e) => {
            const retentionDays = parseInt(e.target.value, 10);
            if (!Number.isNaN(retentionDays) && retentionDays >= 1) {
                const nextDays = requestStatisticsApi?.setRetentionDays?.(retentionDays);
                if (nextDays) {
                    showToast(`统计信息保留时长已更新为 ${nextDays} 天`, 'success');
                }
            }
        });

        documentRef.getElementById('statistics-ranking-sort')?.addEventListener('change', (e) => {
            requestStatisticsApi?.setSortBy?.(e.target.value);
        });

        documentRef.getElementById('statistics-prev-day')?.addEventListener('click', () => {
            requestStatisticsApi?.shiftSelectedDay?.(-1);
        });

        documentRef.getElementById('statistics-next-day')?.addEventListener('click', () => {
            requestStatisticsApi?.shiftSelectedDay?.(1);
        });

        documentRef.getElementById('btn-col-decrease')?.addEventListener('click', () => {
            applyHistoryGridCols(state.historyGridCols - 1);
            saveState();
        });

        documentRef.getElementById('btn-col-increase')?.addEventListener('click', () => {
            applyHistoryGridCols(state.historyGridCols + 1);
            saveState();
        });

        documentRef.getElementById('btn-clear-logs')?.addEventListener('click', () => {
            logPanelApi?.clearLogs?.();
            showToast('日志已清空', 'info');
        });

        documentRef.getElementById('btn-copy-error')?.addEventListener('click', () => {
            const title = documentRef.getElementById('error-modal-title').textContent;
            const msg = documentRef.getElementById('error-modal-msg').textContent;
            const detail = documentRef.getElementById('error-modal-detail').textContent;
            const suggestionItems = Array.from(documentRef.querySelectorAll('#error-modal-suggestions li'))
                .map((item) => `- ${item.textContent}`);
            const suggestionText = suggestionItems.length > 0
                ? `\n\n建议操作：\n${suggestionItems.join('\n')}`
                : '';
            const detailText = detail ? `\n\n技术详情：\n${detail}` : '';
            const fullText = `【${title}】\n${msg}${suggestionText}${detailText}`;
            copyToClipboard(fullText);
        });

        function setHistorySelectionMode(enabled) {
            state.historySelectionMode = enabled;
            state.selectedHistoryIds.clear();
            documentRef.getElementById('history-batch-toolbar').classList.toggle('hidden', !enabled);
            const button = documentRef.getElementById('btn-history-batch');
            button?.setAttribute('aria-pressed', String(enabled));
            button?.setAttribute('title', enabled ? '退出多选' : '批量选择');
            button?.setAttribute('aria-label', enabled ? '退出多选' : '批量选择');
            renderHistoryList();
            historyFullscreenApi?.refresh();
        }

        documentRef.getElementById('btn-history-batch')?.addEventListener('click', () => {
            setHistorySelectionMode(!state.historySelectionMode);
        });

        documentRef.getElementById('btn-batch-select-all')?.addEventListener('click', async () => {
            const items = await getHistoryMetadata();
            items.forEach((item) => state.selectedHistoryIds.add(item.id));
            renderHistoryList();
        });

        documentRef.getElementById('btn-batch-cancel')?.addEventListener('click', () => {
            setHistorySelectionMode(false);
        });

        documentRef.getElementById('btn-batch-download')?.addEventListener('click', async () => {
            if (await downloadHistoryBatch([...state.selectedHistoryIds], { getHistoryEntry, showToast, documentRef, windowRef })) {
                setHistorySelectionMode(false);
            }
        });

        documentRef.getElementById('btn-batch-delete')?.addEventListener('click', async () => {
            if (state.selectedHistoryIds.size === 0) {
                showToast('请先选择要删除的记录', 'warn');
                return;
            }

            const items = (state.historyVisibleItems || []).filter(item => state.selectedHistoryIds.has(item.id));
            if (items.length !== state.selectedHistoryIds.size) { renderHistoryList(); return; }
            if (!await confirmHistoryDeletion(documentRef, `选中的 ${items.length} 项媒体`)) return;
            if (await historyPreviewApi.deleteHistoryItems(items) === false) { renderHistoryList(); return; }

            setHistorySelectionMode(false);
            showToast(`已成功删除 ${items.length} 条记录`, 'success');
        });

        documentRef.getElementById('btn-close-config-modal')?.addEventListener('click', closeConfigModal);

        documentRef.getElementById('config-modal')?.addEventListener('click', (event) => {
            if (event.target?.id === 'config-modal') {
                closeConfigModal();
            }
        });

        btnExportConfig?.addEventListener('click', () => {
            openConfigModal('export');
        });

        btnImportConfig?.addEventListener('click', () => {
            openConfigModal('import');
        });

        documentRef.getElementById('config-modal-action')?.addEventListener('click', async () => {
            const selection = getConfigSelectionFromUi();
            if (configModalMode === 'export') {
                await exportConfig(selection);
                closeConfigModal();
                return;
            }

            if (!hasAnySelectedConfigSection(selection)) {
                showToast('请至少选择一个要导入的数据块', 'warn');
                return;
            }

            pendingConfigImportFile = { selection, importMode: getConfigImportModeFromUi() };
            inputConfigFile?.click();
        });

        inputConfigFile?.addEventListener('change', (event) => {
            const file = event.target.files?.[0];
            if (!file || !pendingConfigImportFile) return;
            void importConfig(file, pendingConfigImportFile.selection, pendingConfigImportFile.importMode);
            pendingConfigImportFile = null;
            closeConfigModal();
        });

        documentRef.getElementById('btn-factory-reset')?.addEventListener('click', async () => {
            if (web) return;
            const confirmed = await confirmAction({
                documentRef, title: '恢复出厂设置', confirmLabel: '恢复出厂设置', danger: true,
                message: '这将清空硬盘中的画布、API 配置和历史媒体，并清理当前浏览器站点数据。',
                note: 'workflows、exports 和 log 会保留。此操作无法撤销。'
            });
            if (!confirmed) return;

            let notice;
            try {
                const ok = await clearOriginStorageForFactoryReset();
                if (!ok) {
                    notice = { title: '部分缓存可能未清理', message: '浏览器可能阻止了部分缓存清理。页面刷新后如仍异常，请在浏览器设置中手动清除此站点数据。' };
                }
            } catch (error) {
                console.error('Factory reset failed:', error);
                notice = { title: '恢复出厂设置失败', message: '请检查 data 目录权限后重试。' };
            }
            if (notice) await openDialogStyle1({
                documentRef, id: 'factory-reset-notice', ...notice,
                actions: [{ id: 'confirm', label: '刷新页面', variant: 'primary', autofocus: true }]
            });
            locationRef.reload();
        });

        initFeatureModules();
    }

    function initCache() {
        const btnToggle = documentRef.getElementById('btn-toggle-cache');
        const cacheSidebar = documentRef.getElementById('cache-sidebar');
        const btnClose = documentRef.getElementById('btn-close-cache');
        const assetsButton = documentRef.getElementById('btn-clear-unused-assets');
        const tempButton = documentRef.getElementById('btn-clear-temporary-cache');
        const undoButton = documentRef.getElementById('btn-clear-cache-undo');
        if (!btnToggle || !cacheSidebar || !assetsButton || !tempButton || !undoButton) return;
        const assetsResult = documentRef.getElementById('cache-assets-result');
        const tempResult = documentRef.getElementById('cache-temp-result');
        const undoResult = documentRef.getElementById('cache-undo-result');
        const undoHint = documentRef.getElementById('cache-undo-hint');
        const tempHint = documentRef.getElementById('cache-temp-hint');
        const defaultTempHint = tempHint.textContent;
        let cleaning = false;
        let hasOldMenus = false;
        let menuScan = null;

        function undoCount() {
            return (state.undoStack?.length || 0) + (state.redoStack?.length || 0);
        }

        function syncUndoAction() {
            const count = undoCount();
            undoButton.disabled = cleaning || Boolean(state.historyTransitionInProgress) || !count;
            undoHint.textContent = count ? `这张画布有 ${count} 条记录，清空后无法找回。`
                : '这张画布还没有撤销记录。';
        }
        documentRef.addEventListener?.('cainflow:undo-records-changed', () => {
            if (!cleaning) undoResult.textContent = '';
            syncUndoAction();
        });
        syncUndoAction();

        async function checkOldMenus() {
            const api = globalThis.__cainflowDesktop?.canvasJumpLists;
            if (!api || menuScan) return;
            try {
                menuScan = api.scan();
                const result = await menuScan;
                hasOldMenus = Boolean(result.matched || result.errors);
            } catch {
                hasOldMenus = false;
            } finally {
                menuScan = null;
                tempHint.textContent = hasOldMenus
                    ? defaultTempHint + ' 旧版任务栏菜单会先备份再清理。' : defaultTempHint;
            }
        }

        const integrityRoot = documentRef.getElementById('media-integrity-panel');
        let lastIntegrityViewKey = '';
        const integrityController = createMediaIntegrityDrawerController({
            getNodes: () => [...state.nodes.values()],
            getWorkflowId: getActiveWorkflowId,
            getWorkflowName: getActiveWorkflowName,
            isActive: () => cacheSidebar.classList.contains('active'),
            shouldPoll: () => !documentRef.hidden,
            onMissingAction: handleMissingMediaAction,
            onChange: (integrityState) => {
                const viewKey = JSON.stringify([
                    integrityState.model.state, integrityState.model.items, integrityState.error
                ]);
                if (viewKey === lastIntegrityViewKey) return;
                lastIntegrityViewKey = viewKey;
                renderMediaIntegrityDrawer(integrityRoot, integrityState, {
                    onAction: async (action, item) => {
                        const node = state.nodes.get(item.nodeId);
                        if (action === 'locate') { node?.el?.scrollIntoView?.({ block: 'center' }); return; }
                        const result = await integrityController.runMissingAction(action, item, node);
                        await refreshRecoverableMediaNodes();
                        if (!result.error) await refreshCachePanel({ recheck: true });
                    },
                    onBatchRecover: async () => {
                        const files = integrityState.model.items.filter(candidate => candidate.recoverable);
                        if (!files.length || !await confirmAction({
                            documentRef, title: '恢复缺失媒体', message: `重新下载这 ${files.length} 个文件？`, confirmLabel: '重新下载'
                        })) return;
                        for (const item of files) {
                            await integrityController.runMissingAction('remote-recover', item, state.nodes.get(item.nodeId));
                        }
                        await refreshRecoverableMediaNodes();
                        if (!integrityController.getState().error) await refreshCachePanel({ recheck: true });
                    }
                });
            }
        });

        const refreshCachePanel = async ({ recheck = false } = {}) => {
            await integrityController.refresh({ recheck });
            await settingsControllerApi?.updateCacheUsage(true);
        };
        const cleanFiles = async (request) => {
            const response = await fetch('/api/storage/maintenance', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(request)
            });
            if (!response.ok) throw new Error('清理失败');
            const result = await response.json();
            if (!result.success) throw new Error('清理未完成');
            return result;
        };
        let usageMonitorId = null;
        const stopCacheMonitoring = () => {
            integrityController.stopMonitoring();
            if (usageMonitorId !== null) clearInterval(usageMonitorId);
            usageMonitorId = null;
        };
        const startCacheMonitoring = () => {
            if (!cleaning) {
                for (const result of [assetsResult, tempResult, undoResult]) result.textContent = '';
            }
            syncUndoAction();
            void checkOldMenus();
            btnClose?.focus?.({ preventScroll: true });
            void settingsControllerApi?.updateCacheUsage(true);
            void integrityController.startMonitoring();
            if (usageMonitorId !== null) return;
            usageMonitorId = setInterval(() => {
                if (!cacheSidebar.classList.contains('active')) { stopCacheMonitoring(); return; }
                if (!documentRef.hidden) settingsControllerApi?.updateCacheUsage();
            }, 20000);
        };

        btnToggle.addEventListener('click', () => {
            panelManager.toggle('cache', startCacheMonitoring);
            if (!cacheSidebar.classList.contains('active')) stopCacheMonitoring();
        });

        btnClose?.addEventListener('click', () => {
            stopCacheMonitoring();
            panelManager.close('cache');
            documentRef.getElementById('toolbar-workflow-more')?.querySelector('summary')?.focus();
        });

        async function runCleanup(button, resultNote, operation) {
            if (cleaning || button.disabled) return;
            cleaning = true;
            for (const action of [assetsButton, tempButton, undoButton]) action.disabled = true;
            try {
                resultNote.textContent = await operation();
            } catch {
                resultNote.textContent = '清理未完成，请再试一次。';
            } finally {
                cleaning = false;
                assetsButton.disabled = false;
                tempButton.disabled = false;
                syncUndoAction();
                await settingsControllerApi?.updateCacheUsage(true);
            }
        }

        async function cleanUnusedAssets() {
            assetsResult.textContent = '正在检查哪些素材还在用…';
            const request = { action: 'clear-assets', mode: 'unused' };
            const count = value => Number(value.assetsDeleted || 0) + Number(value.orphanFilesDeleted || 0);
            let result = await cleanFiles(request);
            let removed = count(result);
            if (result.gcSuspended) {
                const checked = await integrityController.refresh({ recheck: true });
                if (!checked.error && checked.safety?.state === 'healthy') {
                    try {
                        result = await cleanFiles(request);
                        removed += count(result);
                    } catch {
                        return removed ? `已清理 ${removed} 项素材，其余文件请再试一次。` : '素材清理未完成，请再试一次。';
                    }
                }
            }
            const pending = Number(result.candidatesRetained || 0) + Number(result.orphanFilesFailed || 0);
            const done = removed ? `已清理 ${removed} 项素材。` : '';
            if (pending) return done + `还有 ${pending} 项未清理，请稍后再试。`;
            if (result.gcSuspended) return done + '部分文件还需检查，请稍后再试。';
            return done || '检查完了，没有闲置素材。';
        }

        async function cleanTemporaryFiles() {
            tempResult.textContent = '正在清理临时文件…';
            const menus = hasOldMenus && globalThis.__cainflowDesktop?.canvasJumpLists;
            const messages = [];
            let removed = 0;
            try {
                const files = await cleanFiles({ action: 'clear-temporary-files' });
                removed += Number(files.temporaryDeleted || 0);
                if (files.temporaryFailed) messages.push(`有 ${files.temporaryFailed} 个临时文件未能删除。`);
            } catch {
                messages.push('临时文件未能清理，请再试一次。');
            }
            const browser = await clearCacheStorageForOrigin();
            removed += browser.deleted;
            if (!browser.complete) messages.push('浏览器缓存未清理完，请再试一次。');
            if (menus) {
                try {
                    const result = await menus.clean();
                    if (result.moved) {
                        messages.push(`已清理 ${result.moved} 项旧菜单。`);
                        if (result.backup) messages.push(`备份在 ${result.backup}`);
                    }
                    if (result.errors) messages.push(`有 ${result.errors} 项旧菜单未能清理。`);
                    await checkOldMenus();
                } catch {
                    messages.push('旧菜单未能清理，请再试一次。');
                }
            }
            if (removed) messages.unshift(`已清理 ${removed} 项。`);
            return messages.join(' ') || '没有需要清理的临时文件。';
        }

        async function clearUndoRecords() {
            const workflowId = getActiveWorkflowId();
            const choice = await openDialogStyle1({
                id: 'cache-clear-undo-dialog', documentRef,
                title: '清空当前画布的撤销记录？',
                message: '清空后，之前的编辑无法再撤销或重做。只为这些记录保留的文件也会清理。',
                actions: [{ id: 'cancel', label: '取消', autofocus: true },
                    { id: 'confirm', label: '清空撤销记录', variant: 'danger' }]
            });
            if (choice !== 'confirm' || workflowId !== getActiveWorkflowId()
                    || state.historyTransitionInProgress || !undoCount()) return '';
            undoResult.textContent = '正在清空撤销记录…';
            await clearUndoStack();
            return '已清空当前画布的撤销记录。';
        }

        assetsButton.addEventListener('click', () => runCleanup(assetsButton, assetsResult, cleanUnusedAssets));
        tempButton.addEventListener('click', () => runCleanup(tempButton, tempResult, cleanTemporaryFiles));
        undoButton.addEventListener('click', () => runCleanup(undoButton, undoResult, clearUndoRecords));
    }

    return {
        initUI,
        initCache
    };
}
