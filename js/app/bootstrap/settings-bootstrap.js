import { createSettingsModalApi } from '../../features/settings/settings-modal.js';
import { createSettingsControllerApi } from '../../features/settings/settings-controller.js';
import { webProviderSession } from '../../features/model-api/index.js';
import { loadProtocols } from '../../features/execution/protocols/index.js';

export function createProtocolRegistryRefreshHandler({
    renderModels,
    updateAllNodeModelDropdowns,
    refreshVideoGenerateNodes = null
}) {
    return () => {
        renderModels();
        updateAllNodeModelDropdowns();
        refreshVideoGenerateNodes?.();
    };
}

/**
 * Creates the settings feature bootstrap wiring without leaking setup details into the main app bootstrap.
 */
export function createSettingsFeature({
    localServices = true,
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
    onNativeClipboardWrite,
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
    floatingNoticesApi,
    refreshImageGenerateNodes = null,
    refreshVideoGenerateNodes = null,
    diagnosticClient,
    documentRef = document,
    localStorageRef
}) {
    const settingsModal = documentRef.getElementById('settings-modal');
    const providersList = documentRef.getElementById('providers-list');
    const modelsList = documentRef.getElementById('models-list');
    let protocolsLoaded = false;
    let protocolsLoadPromise = null;

    const settingsControllerApi = createSettingsControllerApi({
        providerSession: localServices ? null : webProviderSession,
        appVersion,
        githubRepo,
        state,
        settingsModal,
        providersList,
        modelsList,
        storeHistoryName,
        storeAssetsName,
        openDB,
        saveHandle,
        getHandle,
        deleteHandle,
        showToast,
        onNativeClipboardWrite,
        saveState,
        addLog,
        checkUpdate,
        downloadLatestUpdate,
        cancelUpdateDownload,
        updateAllConnections,
        applyGlobalAnimationSetting,
        applyCanvasUiSetting,
        fitNodeToContent,
        getActiveWorkflowId,
        floatingNoticesApi,
        diagnosticClient,
        documentRef,
        localStorageRef
    });

    const refreshProtocolConsumers = createProtocolRegistryRefreshHandler({
        renderModels: settingsControllerApi.renderModels,
        updateAllNodeModelDropdowns: settingsControllerApi.updateAllNodeModelDropdowns,
        refreshVideoGenerateNodes
    });

    function ensureProtocolsLoaded() {
        if (protocolsLoaded) return Promise.resolve(true);
        if (!protocolsLoadPromise) {
            protocolsLoadPromise = loadProtocols()
                .then(() => {
                    protocolsLoaded = true;
                    return true;
                })
                .catch((error) => {
                    console.error('加载协议失败:', error);
                    showToast?.('协议加载失败，兼容格式名称可能不是最新', 'warning');
                    return false;
                })
                .finally(() => {
                    protocolsLoadPromise = null;
                });
        }
        return protocolsLoadPromise;
    }

    function refreshProtocolConsumersAfterLoad() {
        ensureProtocolsLoaded().then((loaded) => {
            if (loaded) refreshProtocolConsumers();
        });
    }

    const settingsModalApi = createSettingsModalApi({
        settingsModal,
        onOpen: () => {
            settingsControllerApi.renderProviders();
            if (!localServices) return;
            settingsControllerApi.renderGeneralSettings();
            settingsControllerApi.initProxyPanel();
            refreshProtocolConsumersAfterLoad();
        }
    });

    function initSettingsFeature() {
        if (!localServices) {
            for (const tab of settingsModal.querySelectorAll('.modal-tab-btn:not([data-tab=api])')) tab.remove();
            documentRef.getElementById('btn-api-settings-help')?.remove();
        }
        settingsControllerApi.initSettingsUI({ settingsModalApi });
        if (localServices) refreshProtocolConsumersAfterLoad();
    }

    return {
        settingsControllerApi,
        initSettingsFeature,
        syncProxyToServer: (...args) => settingsControllerApi.syncProxyToServer(...args),
        checkNetworkConnectivity: (...args) => settingsControllerApi.checkNetworkConnectivity(...args),
        checkNetworkProxyMismatch: (...args) => settingsControllerApi.checkNetworkProxyMismatch(...args)
    };
}
