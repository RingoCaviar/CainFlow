import { confirmAction } from '../ui/app-dialogs.js';
/**
 * 负责工作流项目的导入导出与恢复加载，是前端项目 IO 的统一入口。
 */
import { normalizeModelConfig, normalizeProviderType } from '../execution/provider-request-utils.js';
import { boundProviderModels, splitProviderModels, webProviderConfiguration, clearWebModelGrants } from '../settings/provider-import.js';
import { normalizeNodeDefaults } from '../../core/state.js';
import { webProviderSession } from '../model-api/index.js';
import { readWorkflowJson } from '../workflow/workflow-json.js';
import {
    buildWorkflowModelWarningMessage,
    resolveWorkflowModelReferences
} from './workflow-model-resolver.js';
import { migrateLegacyWorkflowData } from './legacy-node-migration.js';
import { normalizeWorkspaceMode } from '../ui/workspace-mode-controller.js';

export function createProjectIoApi({
    state,
    localServices = true,
    replaceCanvas,
    storageKey,
    nodeSerializer,
    localStorageRef = localStorage,
    documentRef = document,
    windowRef = window,
    getHandle,
    addLog,
    addNode,
    applyHistoryGridCols,
    connectionProjectionMaintenance,
    updatePortStyles,
    onConnectionsChanged = () => {},
    viewportApi,
    showToast,
    applyTheme = () => {},
    applyGlobalAnimationSetting = () => {},
    applyCanvasUiSetting = () => {},
    applyWorkflowSidebarWidth = () => {},
    applyWorkspaceMode = () => {},
    clearOrphanedNodeAssets = async () => true,
    clearOrphanedImageImportAssets = async () => true,
    trimHistoryCache = async () => true,
    cleanupRecoverableNodeAssetCache = null,
    updateCacheUsage = () => {},
    beginMediaRestoreBatch = () => {},
    endMediaRestoreBatch = () => {},
    finalizeMediaRestoreBatch = async () => {},
    activateRestoredWorkflowState = null
}) {
    if (typeof activateRestoredWorkflowState !== 'function') {
        throw new TypeError('Atomic workflow activator is required');
    }
    function isImageImportAssetKey(key) {
        return typeof key === 'string' && key.startsWith('image-import:');
    }

    function getImageImportAssetKeyFromNode(node) {
        const key = node?.imageImportAssetKey || node?.data?.imageImportAssetKey || '';
        if (isImageImportAssetKey(key)) return key;
        return '';
    }

    function collectWorkflowImageImportAssetKeys(workflowData) {
        const keys = new Set();
        if (!Array.isArray(workflowData?.nodes)) return keys;
        workflowData.nodes.forEach((node) => {
            const key = getImageImportAssetKeyFromNode(node);
            if (key) keys.add(key);
        });
        return keys;
    }

    function collectActiveImageImportAssetKeys(data = null) {
        const keys = new Set();
        state.nodes.forEach((node) => {
            const key = getImageImportAssetKeyFromNode(node);
            if (key) keys.add(key);
        });

        const addWorkflowKeys = (workflowData) => {
            collectWorkflowImageImportAssetKeys(workflowData).forEach((key) => keys.add(key));
        };

        if (data) addWorkflowKeys(data);
        (state.workflowTabs || []).forEach((tab) => addWorkflowKeys(tab?.data));
        return keys;
    }

    function scheduleIdleTask(callback, { delayMs = 0, timeoutMs = 5000 } = {}) {
        const run = () => {
            if (typeof windowRef.requestIdleCallback === 'function') {
                windowRef.requestIdleCallback(callback, { timeout: timeoutMs });
                return;
            }
            windowRef.setTimeout(callback, 0);
        };
        windowRef.setTimeout(run, delayMs);
    }

    function scheduleStartupCacheCleanup(data) {
        if (!localServices) return;
        scheduleIdleTask(() => {
            const cleanup = typeof cleanupRecoverableNodeAssetCache === 'function'
                ? cleanupRecoverableNodeAssetCache
                : () => clearOrphanedNodeAssets(new Set(state.nodes.keys()));
            cleanup({ refresh: true }).catch((error) => {
                console.warn('Clear stale node assets after load failed:', error);
            }).finally(() => {
                updateCacheUsage();
            });
        }, { delayMs: 1000, timeoutMs: 6000 });

        scheduleIdleTask(() => {
            clearOrphanedImageImportAssets(collectActiveImageImportAssetKeys(data)).catch((error) => {
                console.warn('Clear stale image import assets after load failed:', error);
            }).finally(() => {
                updateCacheUsage();
            });
        }, { delayMs: 2500, timeoutMs: 10000 });

        scheduleIdleTask(() => {
            trimHistoryCache().catch((error) => {
                console.warn('Trim stale history cache after load failed:', error);
            }).finally(() => {
                updateCacheUsage();
            });
        }, { delayMs: 3500, timeoutMs: 10000 });
    }

    function normalizeStoredProvider(provider, index) {
        return {
            ...provider,
            id: String(provider?.id || `prov_import_${index + 1}`),
            name: typeof provider?.name === 'string' && provider.name.trim() ? provider.name.trim() : `导入供应商 ${index + 1}`,
            type: normalizeProviderType(provider?.type, provider),
            apikey: provider?.modelAccess === undefined && typeof provider?.apikey === 'string' ? provider.apikey : '',
            endpoint: typeof provider?.endpoint === 'string' ? provider.endpoint : '',
            autoComplete: provider?.autoComplete !== false
        };
    }

    function normalizeStoredModels(models = [], providers = []) {
        const providersById = new Map(providers.map((provider) => [provider.id, provider]));
        const rows = boundProviderModels(models, providers)
            .map((model, index) => normalizeModelConfig(model, index, providersById));
        return splitProviderModels(rows, providers).models;
    }

    async function exportWorkflow() {
        try {
            const data = nodeSerializer.buildWorkflowExport('1.3');
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const time = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const filename = `CainFlow_Project_${time}.json`;
            if (localServices && windowRef.__cainflowDesktop?.saveFile) {
                if (!await windowRef.__cainflowDesktop.saveFile(filename, blob.type, blob)) return;
            } else {
                const url = URL.createObjectURL(blob);
                const a = documentRef.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                documentRef.body?.appendChild(a);
                a.click();
                a.remove?.();
                setTimeout(() => URL.revokeObjectURL(url), 0);
            }
            showToast('工作流已导出，API 供应商、模型配置与图片原始数据不会写入文件', 'success');
        } catch (e) {
            showToast('导出失败: ' + e.message, 'error');
        }
    }

    function importWorkflow(file) {
        const reader = new FileReader();
        reader.onload = async (event) => {
            try {
                const importedData = migrateLegacyWorkflowData(readWorkflowJson(event.target.result));
                if (!await confirmAction({ documentRef, title: '导入工作流', message: '导入将覆盖当前画布节点和连线，当前 API 供应商与模型配置会保留。', confirmLabel: '覆盖画布', danger: true })) {
                    return;
                }

                const modelResolution = resolveWorkflowModelReferences(importedData, state);
                const warningMessage = buildWorkflowModelWarningMessage(modelResolution);
                if (warningMessage && !await confirmAction({ documentRef, title: '导入警告', message: warningMessage, confirmLabel: '继续导入' })) {
                    return;
                }

                if (!await replaceCanvas(importedData, modelResolution)) throw new Error('无法切换画布');
                const remapText = modelResolution.remappedModels.length > 0
                    ? `，已自动匹配 ${modelResolution.remappedModels.length} 个模型引用`
                    : '';
                showToast(`导入成功，当前 API 设置已保留${remapText}`, 'success');
            } catch (err) {
                showToast('导入失败: ' + err.message, 'error');
            }
        };
        reader.onerror = () => showToast('读取工作流失败，当前画布已保留', 'error');
        reader.readAsText(file);
    }

    async function restoreHandles() {
        if (!localServices) return null;
        try {
            const globalHandle = await getHandle('GLOBAL_SAVE_DIR');
            if (!globalHandle) return null;
            state.globalSaveDirHandle = globalHandle;
            return globalHandle;
        } catch (error) {
            console.warn('Restore global save dir handle failed:', error);
            return null;
        }
    }

    async function loadState() {
        try {
            const raw = localStorageRef.getItem(storageKey);
            if (!raw) {
                await restoreHandles();
                scheduleStartupCacheCleanup(null);
                return false;
            }
            const data = migrateLegacyWorkflowData(JSON.parse(raw));
            if (data.providers) {
                state.providers = data.providers.map(localServices ? normalizeStoredProvider : webProviderConfiguration);
            }
            state.models = normalizeStoredModels(data.models, state.providers);
            if (!localServices) {
                // Only the site's own session may restore a grant. Imports stay untrusted.
                for (const [index, provider] of state.providers.entries()) {
                    const restored = await webProviderSession.restore(provider, data.providers?.[index]?.modelAccess);
                    if (!restored) clearWebModelGrants(state.models, provider.id);
                }
            }
            state.modelLibrary = data.modelLibrary;
            state.modelMigration = data.modelMigration;
            state.nodeDefaults = normalizeNodeDefaults(data.nodeDefaults);
            if (data.themeId !== undefined || data.themeMode !== undefined) {
                applyTheme(data.themeId !== undefined ? data.themeId : data.themeMode);
            } else {
                applyTheme(state.themeId);
            }
            if (data.notificationsEnabled !== undefined) {
                state.notificationsEnabled = data.notificationsEnabled;
                const toggle = documentRef.getElementById('toggle-notifications');
                if (toggle) toggle.checked = state.notificationsEnabled;
            }
            if (data.notificationVolume !== undefined) {
                state.notificationVolume = data.notificationVolume;
            }
            if (data.autoRetry !== undefined) {
                state.autoRetry = data.autoRetry;
                const toggle = documentRef.getElementById('toggle-retry');
                if (toggle) toggle.checked = state.autoRetry;
            }
            if (data.maxRetries !== undefined) {
                state.maxRetries = data.maxRetries;
            }
            if (data.concurrentRequestMode !== undefined) {
                state.concurrentRequestMode = !!data.concurrentRequestMode;
            }
            if (data.imageAutoResizeEnabled !== undefined) {
                state.imageAutoResizeEnabled = !!data.imageAutoResizeEnabled;
            }
            if (data.imageSaveUsePromptFilename !== undefined) {
                state.imageSaveUsePromptFilename = data.imageSaveUsePromptFilename === true;
            }
            if (data.imageMaxPixels !== undefined) {
                state.imageMaxPixels = data.imageMaxPixels;
            }
            if (data.connectionLineType !== undefined) {
                state.connectionLineType = data.connectionLineType === 'orthogonal' ? 'orthogonal' : 'bezier';
            }
            if (data.toolbarPinned !== undefined) {
                state.toolbarPinned = data.toolbarPinned === true;
            }
            if (data.sidebarPinned !== undefined) {
                state.sidebarPinned = data.sidebarPinned === true;
            }
            state.canvasGpuAccelerationEnabled = data.canvasGpuAccelerationEnabled !== false;
            applyCanvasUiSetting();
            if (data.panelMotionFollowsSystem !== undefined) state.panelMotionFollowsSystem = data.panelMotionFollowsSystem !== false;
            if (data.globalAnimationEnabled !== undefined || data.connectionFlowAnimationEnabled !== undefined) {
                state.globalAnimationEnabled = data.globalAnimationEnabled !== undefined
                    ? data.globalAnimationEnabled !== false
                    : data.connectionFlowAnimationEnabled !== false;
                state.connectionFlowAnimationEnabled = state.globalAnimationEnabled;
            }
            applyGlobalAnimationSetting();
            if (data.canvasRender && typeof data.canvasRender === 'object') {
                state.canvasRender = {
                    denseModeOverride: ['auto', 'on', 'off'].includes(data.canvasRender.denseModeOverride)
                        ? data.canvasRender.denseModeOverride
                        : 'auto'
                };
            }
            if (data.proxy !== undefined) {
                state.proxy = data.proxy;
            }
            if (data.requestTimeoutEnabled !== undefined) {
                state.requestTimeoutEnabled = !!data.requestTimeoutEnabled;
            }
            if (data.requestTimeoutSeconds !== undefined) {
                const timeoutSeconds = parseInt(data.requestTimeoutSeconds, 10);
                if (!Number.isNaN(timeoutSeconds) && timeoutSeconds >= 1) {
                    state.requestTimeoutSeconds = timeoutSeconds;
                }
            }
            if (data.videoRequestTimeoutEnabled !== undefined) {
                state.videoRequestTimeoutEnabled = !!data.videoRequestTimeoutEnabled;
            }
            if (data.videoRequestTimeoutSeconds !== undefined) {
                const timeoutSeconds = parseInt(data.videoRequestTimeoutSeconds, 10);
                if (!Number.isNaN(timeoutSeconds) && timeoutSeconds >= 1) {
                    state.videoRequestTimeoutSeconds = timeoutSeconds;
                }
            }
            if (data.autoCheckUpdatesOnLoad !== undefined) {
                state.autoCheckUpdatesOnLoad = data.autoCheckUpdatesOnLoad !== false;
            }
            if (data.historyGridCols !== undefined) {
                applyHistoryGridCols(data.historyGridCols);
            }
            const restoredWorkflowState = {
                workflowTabs: Array.isArray(data.workflowTabs)
                ? data.workflowTabs
                    .filter((tab) => tab?.name && tab?.data)
                    .map((tab, index) => ({
                        workflowId: typeof tab.workflowId === 'string' ? tab.workflowId : (tab.data?.workflowId || ''),
                        name: String(tab.name),
                        data: tab.data,
                        dirty: tab.dirty === true,
                        identityPendingSave: tab.identityPendingSave === true,
                        colorIndex: Number.isInteger(tab.colorIndex) ? tab.colorIndex : index,
                        running: false,
                        runResult: tab.runResult === 'success' || tab.runResult === 'error' ? tab.runResult : ''
                    }))
                : [],
                activeWorkflowName: typeof data.activeWorkflowName === 'string' ? data.activeWorkflowName : '',
                activeWorkflowId: typeof data.activeWorkflowId === 'string' ? data.activeWorkflowId : '',
                workflowOrder: Array.isArray(data.workflowOrder)
                    ? data.workflowOrder.filter((name) => typeof name === 'string' && name)
                    : [],
                workflowFolders: Array.isArray(data.workflowFolders)
                    ? data.workflowFolders
                        .map((folder) => ({
                            id: typeof folder?.id === 'string' ? folder.id : '',
                            name: typeof folder?.name === 'string' ? folder.name : '',
                            collapsed: folder?.collapsed === true,
                            items: Array.isArray(folder?.items) ? folder.items.filter((name) => typeof name === 'string' && name) : []
                        }))
                        .filter((folder) => folder.id && folder.name)
                    : [],
                workflowData: {
                    canvas: {
                        x: data.canvas?.x || 0,
                        y: data.canvas?.y || 0,
                        zoom: data.canvas?.zoom || 1
                    },
                    nodes: Array.isArray(data.nodes) ? data.nodes : [],
                    connections: Array.isArray(data.connections) ? data.connections : [],
                    groups: Array.isArray(data.groups) ? data.groups : [],
                    notes: Array.isArray(data.notes) ? data.notes : []
                }
            };
            if (data.workflowSidebarWidth !== undefined) {
                const workflowSidebarWidth = Number(data.workflowSidebarWidth);
                if (Number.isFinite(workflowSidebarWidth) && workflowSidebarWidth > 0) {
                    state.workflowSidebarWidth = Math.round(workflowSidebarWidth);
                    applyWorkflowSidebarWidth(state.workflowSidebarWidth);
                }
            }
            state.workspaceMode = normalizeWorkspaceMode(data.workspaceMode);
            applyWorkspaceMode(state.workspaceMode);
            await restoreHandles();
            if (!await activateRestoredWorkflowState(restoredWorkflowState)) {
                if (!localServices) throw new Error('未能恢复网页草稿');
                return false;
            }
            scheduleStartupCacheCleanup(data);
            return data.nodes?.length > 0;
        } catch (e) {
            console.warn('Load failed:', e);
            if (!localServices) throw e;
            scheduleStartupCacheCleanup(null);
            return false;
        }
    }

    return {
        exportWorkflow,
        importWorkflow,
        loadState,
        restoreHandles
    };
}
