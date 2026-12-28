import { createProjectIoApi } from '../../features/persistence/project-io.js';

/**
 * Creates the project IO bootstrap wiring without leaking import/export/load-state setup
 * details into the main app bootstrap.
 */
export function createProjectIoFeature({
    registry,
    localServices = true,
    state,
    replaceCanvas,
    storageKey,
    nodeSerializer,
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
    activateRestoredWorkflowState,
    localStorageRef
}) {
    function getProjectIoApi() {
        if (!registry.projectIoApi) {
            registry.projectIoApi = createProjectIoApi({
                localServices,
                state,
                replaceCanvas,
                storageKey,
                nodeSerializer,
                getHandle,
                addLog,
                addNode,
                applyHistoryGridCols,
                connectionProjectionMaintenance,
                updatePortStyles,
                onConnectionsChanged,
                viewportApi,
                showToast,
                applyTheme,
                applyGlobalAnimationSetting,
                applyCanvasUiSetting,
                applyWorkflowSidebarWidth,
                applyWorkspaceMode,
                clearOrphanedNodeAssets,
                clearOrphanedImageImportAssets,
                trimHistoryCache,
                cleanupRecoverableNodeAssetCache,
                updateCacheUsage,
                beginMediaRestoreBatch,
                endMediaRestoreBatch,
                finalizeMediaRestoreBatch,
                activateRestoredWorkflowState,
                localStorageRef
            });
        }
        return registry.projectIoApi;
    }

    function exportWorkflow(...args) {
        return getProjectIoApi().exportWorkflow(...args);
    }

    function importWorkflow(...args) {
        return getProjectIoApi().importWorkflow(...args);
    }

    function loadState(...args) {
        return getProjectIoApi().loadState(...args);
    }

    return {
        getProjectIoApi,
        exportWorkflow,
        importWorkflow,
        loadState
    };
}
