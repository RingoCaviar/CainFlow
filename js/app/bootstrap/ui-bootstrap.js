import { createUiControllerApi } from '../../features/ui/ui-controller.js';

/**
 * Creates the UI bootstrap wiring without leaking controller assembly details
 * into the main app bootstrap.
 */
export function createUiFeature({
    registry,
    state,
    panelManager,
    settingsModal,
    dbName,
    clearHistory,
    clearUndoStack = () => {},
    refreshRecoverableMediaNodes = async () => {},
    getActiveWorkflowId = () => '',
    getActiveWorkflowName = () => '',
    handleMissingMediaAction = async () => {},
    getHistory,
    getHistoryMetadata = getHistory,
    getHistoryEntry,
    renderHistoryList,
    renderLogs,
    historyPreviewApi,
    getHistoryFullscreenApi,
    settingsControllerApi,
    getLogPanelApi,
    getRequestStatisticsApi,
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
    getSystemNotificationApi,
    documentRef = document,
    localStorageRef
}) {
    function getUiControllerApi() {
        if (!registry.uiControllerApi) {
            registry.uiControllerApi = createUiControllerApi({
                state,
                panelManager,
                settingsModal,
                dbName,
                clearHistory,
                clearUndoStack,
                refreshRecoverableMediaNodes,
                getActiveWorkflowId,
                getActiveWorkflowName,
                handleMissingMediaAction,
                getHistory,
                getHistoryMetadata,
                getHistoryEntry,
                renderHistoryList,
                renderLogs,
                historyPreviewApi,
                historyFullscreenApi: getHistoryFullscreenApi(),
                settingsControllerApi,
                logPanelApi: getLogPanelApi(),
                requestStatisticsApi: getRequestStatisticsApi(),
                applyHistoryGridCols,
                applyTheme,
                applyGlobalAnimationSetting,
                applyCanvasUiSetting,
                updateAllConnections,
                saveState,
                showToast,
                copyToClipboard,
                initFeatureModules,
                webArchive,
                syncOpenWorkflowsBeforeConfigExport,
                onConfigWorkflowsImported,
                applyWorkflowSidebarWidth,
                systemNotificationApi: getSystemNotificationApi(),
                documentRef,
                localStorageRef
            });
        }
        return registry.uiControllerApi;
    }

    function initUI() {
        return getUiControllerApi().initUI();
    }

    function initCache() {
        return getUiControllerApi().initCache();
    }

    return {
        getUiControllerApi,
        initUI,
        initCache
    };
}
