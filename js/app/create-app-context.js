import { createElements } from '../core/elements.js';
import { createInitialState } from '../core/state.js';
import { createProxyHeadersGetter } from '../services/api-client.js';
import { createDiskStorageApi } from '../services/storage-disk.js';
import { createMediaUtils } from '../features/media/media-utils.js';
import { createPanelManager } from '../features/ui/panel-manager.js';
import { createUiUtils } from '../features/ui/ui-utils.js';

/**
 * 创建前端装配阶段共享的基础上下文。
 * 这里只初始化无业务副作用、且可被多个域复用的基础对象。
 */
export function createAppContext({
    runtime,
    createMediaStorage = createDiskStorageApi,
    documentRef = document,
    localStorageRef = localStorage,
    showToast = () => {},
    onNativeClipboardWrite = () => {}
} = {}) {
    const elements = createElements(documentRef);
    const panelManager = createPanelManager(documentRef, elements.canvasContainer);
    const state = createInitialState();
    const dirHandles = new Map();
    const proxyHeadersGetter = createProxyHeadersGetter(() => state);
    const indexedDbApi = createMediaStorage(() => state);
    const mediaUtils = createMediaUtils({
        getImageMaxPixels: () => state.imageMaxPixels,
        useGpuCanvas: () => state.canvasGpuAccelerationEnabled !== false,
        documentRef
    });
    const uiUtils = createUiUtils({
        showToast,
        onNativeClipboardWrite
    });

    return {
        runtime,
        documentRef,
        elements,
        panelManager,
        state,
        dirHandles,
        proxyHeadersGetter,
        indexedDbApi,
        mediaUtils,
        uiUtils
    };
}
