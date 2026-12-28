import { getMimeFromDataUri, resolveSaveFilename } from '../core/save-filename.js';

let runtimeInfo = null;
let taskbarFocusHandlersInstalled = false;
const LARGE_ZIP_BYTES = 4 * 1024 * 1024;
const ZIP_DATA_URL_PREFIX = 'data:application/zip;base64,';

function getReadyApi() {
    const api = globalThis.pywebview?.api;
    return typeof api?.get_runtime_info === 'function' ? api : null;
}

function bytesToBase64(bytes) {
    const chunkSize = 0x8000;
    let binary = '';
    for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
    }
    return btoa(binary);
}

function readZipBase64(blob) {
    return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => {
            const dataUrl = reader.result;
            resolve(typeof dataUrl === 'string' && dataUrl.startsWith(ZIP_DATA_URL_PREFIX)
                ? dataUrl.slice(ZIP_DATA_URL_PREFIX.length) : null);
        };
        reader.onerror = reader.onabort = () => resolve(null);
        reader.readAsDataURL(blob);
    }).catch(() => null);
}

async function getSavePayload(source) {
    let blob = source;
    if (!(blob instanceof Blob)) {
        const response = await fetch(String(source));
        if (!response.ok) throw new Error(`读取保存内容失败: HTTP ${response.status}`);
        blob = await response.blob();
    }
    if (blob.type === 'application/zip' && blob.size >= LARGE_ZIP_BYTES && typeof FileReader === 'function') {
        const data = await readZipBase64(blob);
        if (data !== null) return { mime: blob.type, payload: { encoding: 'base64', data } };
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { mime: blob.type, payload: { encoding: 'base64', data: bytesToBase64(bytes) } };
}

async function waitForDesktopApi(timeoutMs = 2500) {
    if (getReadyApi()) return getReadyApi();
    const desktopExpected = new URLSearchParams(globalThis.location?.search || '').get('desktop') === '1';
    if (!globalThis.pywebview && !desktopExpected) return null;
    return new Promise((resolve) => {
        let settled = false;
        let timeoutId = null;
        const finish = ({ allowMissing = false } = {}) => {
            if (settled) return;
            const api = getReadyApi();
            if (!api && !allowMissing) return;
            settled = true;
            if (timeoutId !== null) globalThis.clearTimeout?.(timeoutId);
            globalThis.removeEventListener?.('pywebviewready', onReady);
            resolve(api);
        };
        const onReady = () => finish();
        globalThis.addEventListener?.('pywebviewready', onReady);
        timeoutId = globalThis.setTimeout(
            () => finish({ allowMissing: true }),
            timeoutMs
        );
    });
}

export async function initializeDesktopBridge() {
    const api = await waitForDesktopApi();
    if (!api) return null;
    runtimeInfo = await api.get_runtime_info();
    globalThis.__cainflowDesktop = {
        info: runtimeInfo,
        canvasJumpLists: runtimeInfo.platform === 'win32' && typeof api.clean_canvas_jumplists === 'function'
            && typeof api.scan_canvas_jumplists === 'function' ? {
                scan: () => api.scan_canvas_jumplists(),
                clean: () => api.clean_canvas_jumplists(),
            } : null,
        restartAfterUpdate: runtimeInfo.updateRestart === true && typeof api.restart_after_update === 'function'
            ? jobId => api.restart_after_update(jobId) : null,
        chooseDirectory: () => api.choose_directory(),
        openDirectory: (path) => api.open_directory(path),
        openExternal: (url) => api.open_external(url),
        openFileImport: (workflowId, nodeId, referenceId) => api.open_file_import(workflowId, nodeId, referenceId),
        chooseFileImport: (workflowId, nodeId) => api.choose_file_import(workflowId, nodeId),
        chooseAgentImages: workflowId => api.choose_agent_images(workflowId),
        stageAgentImages: (workflowId, selectionId) => api.stage_agent_images(workflowId, selectionId),
        verifyAgentImages: selectionId => api.verify_agent_images(selectionId),
        finishAgentImages: (selectionId, committed) => api.finish_agent_images(selectionId, committed),
        chooseAssetKitFiles: (group, entryId = null) => api.choose_asset_kit_files(group, entryId),
        setTaskbarStatus: async (status) => {
            const documentRef = globalThis.document;
            if (!documentRef?.hidden && documentRef?.hasFocus?.()) return false;
            try {
                const applied = await api.set_taskbar_status(status);
                if (!documentRef?.hidden && documentRef?.hasFocus?.()) {
                    await api.clear_taskbar_status();
                    return false;
                }
                return applied;
            } catch (error) {
                console.warn('Taskbar status update failed:', error);
                return false;
            }
        },
        clearTaskbarStatus: async () => {
            try {
                return await api.clear_taskbar_status();
            } catch (error) {
                console.warn('Taskbar status clear failed:', error);
                return false;
            }
        },
        ...(runtimeInfo.platform === 'win32' ? {
            copyImage: async (blob) => {
                const bytes = new Uint8Array(await blob.arrayBuffer());
                return api.copy_image({ encoding: 'base64', data: bytesToBase64(bytes) });
            }
        } : {}),
        ...(typeof api.begin_directory_save === 'function' &&
            typeof api.save_file_to_directory === 'function' && typeof api.end_directory_save === 'function' ? {
            beginDirectorySave: () => api.begin_directory_save(),
            saveFileToDirectory: async (token, name, source) => {
                const { mime: sourceMime, payload } = await getSavePayload(source);
                const resolvedName = resolveSaveFilename(name, { source, mime: sourceMime });
                return api.save_file_to_directory(token, resolvedName, payload);
            },
            endDirectorySave: token => api.end_directory_save(token)
        } : {}),
        saveFile: async (name, mime, source) => {
            const { mime: sourceMime, payload } = await getSavePayload(source);
            const effectiveMime = mime || sourceMime || '';
            const resolvedName = resolveSaveFilename(name, { source, mime: effectiveMime });
            return api.save_file(resolvedName, effectiveMime, payload);
        }
    };
    installTaskbarFocusHandlers();
    installDesktopNavigationHandlers();
    return runtimeInfo;
}

function installTaskbarFocusHandlers() {
    if (taskbarFocusHandlersInstalled) return;
    taskbarFocusHandlersInstalled = true;
    const clear = () => {
        if (!globalThis.document?.hidden) {
            void globalThis.__cainflowDesktop?.clearTaskbarStatus();
        }
    };
    globalThis.addEventListener?.('focus', clear);
    globalThis.document?.addEventListener?.('visibilitychange', clear);
}

function installDesktopNavigationHandlers() {
    globalThis.document?.addEventListener('click', async (event) => {
        const anchor = event.target?.closest?.('a');
        if (!anchor) return;
        if (anchor.hasAttribute('download')) {
            event.preventDefault();
            event.stopImmediatePropagation();
            const href = anchor.href || '';
            const inferredMime = getMimeFromDataUri(href);
            const name = resolveSaveFilename(anchor.download || 'CainFlow-export', {
                source: href,
                mime: inferredMime
            });
            try {
                await globalThis.__cainflowDesktop.saveFile(name, inferredMime, href);
            } catch (error) {
                console.error('Desktop save failed:', error);
            }
            return;
        }
        if (anchor.target === '_blank') {
            event.preventDefault();
            event.stopImmediatePropagation();
            await globalThis.__cainflowDesktop.openExternal(anchor.href);
        }
    }, true);

    const nativeOpen = globalThis.open?.bind(globalThis);
    globalThis.open = (url, target, features) => {
        if (target === '_blank') {
            try {
                const resolved = new URL(String(url || ''), globalThis.location?.href);
                if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
                    void globalThis.__cainflowDesktop.openExternal(resolved.href);
                    return null;
                }
            } catch (_) {
                // Leave unsupported URLs to the native WebView handler.
            }
        }
        return nativeOpen?.(url, target, features) || null;
    };
}

export function isDesktopRuntime() {
    return runtimeInfo?.desktop === true;
}
