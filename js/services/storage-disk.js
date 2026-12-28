import { createLargeJsonBody } from './large-json-body.js';

const HISTORY_ASSET_KEY_PREFIX = 'history:';
const IMAGE_IMPORT_ASSET_KEY_PREFIX = 'image-import:';
const IMAGE_LIST_MIME = 'application/x-cainflow-image-list+json';

function assetUrl(key) {
    return `/api/storage/assets/${encodeURIComponent(String(key))}`;
}

export { dataUrlToBlob, blobToDataUrl, createThumbnail, createVideoThumbnail };

function dataUrlToBlob(dataUrl) {
    const source = String(dataUrl || '');
    const comma = source.indexOf(',');
    if (!source.startsWith('data:') || comma < 0) return null;
    const header = source.slice(0, comma);
    const mime = header.match(/^data:([^;,]+)/i)?.[1] || 'application/octet-stream';
    const payload = source.slice(comma + 1);
    try {
        if (/;base64/i.test(header)) {
            const binary = atob(payload);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
            return new Blob([bytes], { type: mime });
        }
        return new Blob([decodeURIComponent(payload)], { type: mime });
    } catch {
        return null;
    }
}

function blobToDataUrl(blob) {
    return new Promise((resolve) => {
        if (!(blob instanceof Blob)) return resolve('');
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(blob);
    });
}

async function putAsset(key, value, kind = 'asset', mediaOwner = null) {
    let blob = value instanceof Blob ? value : dataUrlToBlob(value);
    if (!blob && value && typeof value === 'object') {
        blob = new Blob([JSON.stringify(value)], { type: IMAGE_LIST_MIME });
    }
    if (!blob || blob.size === 0) return false;
    const response = await fetch(assetUrl(key), {
        method: 'PUT',
        headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-CainFlow-Asset-Kind': kind,
            ...(mediaOwner ? { 'X-CainFlow-Media-Owner-Type': mediaOwner.ownerType,
                'X-CainFlow-Media-Owner-Id': mediaOwner.ownerId } : {}) },
        body: blob
    });
    return response.ok;
}

function workflowOperationOwnerId(workflowId, nodeId, operationId) {
    return JSON.stringify([String(workflowId).trim(), String(nodeId).trim(), String(operationId)]);
}

function normalizeOrCreateWorkflowMediaOperationId(value) {
    const operationId = String(value || '').trim();
    return operationId || globalThis.crypto?.randomUUID?.()
        || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function putMediaAsset(value, ownerType, ownerId) {
    const blob = value instanceof Blob ? value : dataUrlToBlob(value);
    if (!blob || blob.size === 0 || !ownerType || !ownerId) return null;
    const response = await fetch('/api/storage/media-assets', {
        method: 'PUT',
        headers: {
            'Content-Type': blob.type || 'application/octet-stream',
            'X-CainFlow-Media-Owner-Type': String(ownerType),
            'X-CainFlow-Media-Owner-Id': String(ownerId)
        },
        body: blob
    });
    if (!response.ok) return null;
    return (await response.json()).asset || null;
}

async function referenceMediaAsset(ownerType, ownerId, assetKey) {
    const response = await fetch('/api/storage/media-assets', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reference', ownerType, ownerId, assetKey })
    });
    return response.ok;
}

async function removeMediaReference(ownerType, ownerId, assetKey, workflowGuard) {
    const response = await fetch('/api/storage/media-assets', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unreference', ownerType, ownerId, assetKey, workflowGuard })
    });
    return response.ok;
}

const mediaWriteCodes = new Set(['cache_limit', 'invalid_media', 'storage_cancelled', 'storage_conflict',
    'storage_full', 'storage_permission', 'storage_database', 'storage_io']);

function mediaWriteError(code) {
    return Object.assign(new Error(code), { code });
}

async function postMediaAssetAction(action, extra = {}, requireReceipt = false) {
    const json = JSON.stringify({ action, ...extra });
    const body = requireReceipt && json.length > 65536 ? await createLargeJsonBody(json) : json;
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
    // Only this local write is idempotent by operation owner and ordered keys.
    const canReplay = requireReceipt && action === 'materialize-owner-list';
    for (let attempt = 0; ; attempt++) {
        try {
            const response = await fetch('/api/storage/media-assets', options);
            if (!response.ok) {
                if (!requireReceipt) return null;
                const result = await response.json().catch(() => null);
                throw mediaWriteError(mediaWriteCodes.has(result?.error) ? result.error : 'storage_failed');
            }
            const payload = await response.json();
            if (requireReceipt && (!Array.isArray(payload?.assets) || payload.assets.length !== extra.values.length
                || payload.assets.some(asset => !asset?.asset_key))) throw mediaWriteError('storage_receipt');
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
            delete payload.success;
            return payload;
        } catch (error) {
            if (!canReplay || !(error instanceof TypeError || error instanceof SyntaxError)) throw error;
            if (attempt > 0) throw mediaWriteError(error instanceof TypeError ? 'storage_connection' : 'storage_receipt');
        }
    }
}

async function getAssetBlob(key) {
    try {
        const response = await fetch(assetUrl(key), { cache: 'no-store' });
        return response.ok ? await response.blob() : null;
    } catch {
        return null;
    }
}

async function postMaintenance(action, extra = {}, { detailed = false } = {}) {
    const response = await fetch('/api/storage/maintenance', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...extra })
    });
    if (!detailed) return response.ok;
    return response.ok ? await response.json() : { success: false };
}

function createThumbnail(source, size = 256) {
    return new Promise((resolve) => {
        const loaded = typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement;
        const image = loaded ? source : new Image();
        const finish = () => {
            try {
                const width = image.naturalWidth;
                const height = image.naturalHeight;
                if (!width || !height) return resolve('');
                const canvas = document.createElement('canvas');
                canvas.width = size;
                canvas.height = size;
                const side = Math.min(width, height);
                canvas.getContext('2d').drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, size, size);
                resolve(canvas.toDataURL('image/webp', 0.8));
            } catch { resolve(''); }
        };
        if (loaded) { finish(); return; }
        const timer = setTimeout(() => { image.src = ''; resolve(''); }, 5000);
        image.onload = () => { clearTimeout(timer); finish(); };
        image.onerror = () => { clearTimeout(timer); resolve(''); };
        image.src = source;
    });
}

function getStableVideoThumbnailPosition(seed) {
    let hash = 2166136261;
    for (const char of String(seed || 'video-thumbnail')) {
        hash ^= char.charCodeAt(0);
        hash = Math.imul(hash, 16777619);
    }
    return 0.1 + ((hash >>> 0) / 0xffffffff) * 0.8;
}

function isNearBlackVideoFrame(context, size) {
    try {
        const pixels = context.getImageData(0, 0, size, size).data;
        for (let index = 0; index < pixels.length; index += 16) {
            if (pixels[index] > 12 || pixels[index + 1] > 12 || pixels[index + 2] > 12) return false;
        }
        return true;
    } catch {
        return false;
    }
}

function createVideoThumbnail(videoSource, size = 256, seed = '') {
    return new Promise((resolve) => {
        const video = document.createElement('video');
        let objectUrl = '';
        let finished = false;
        let seekingFrame = false;
        let capturePoints = [];
        let captureIndex = 0;
        let renderedFrameTimeout = null;
        const timeout = setTimeout(() => finish(''), 8000);
        const finish = (value = '') => {
            if (finished) return;
            finished = true;
            clearTimeout(timeout);
            clearTimeout(renderedFrameTimeout);
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            resolve(value);
        };
        const captureFrame = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = size;
                canvas.height = size;
                const context = canvas.getContext('2d');
                context.drawImage(video, 0, 0, size, size);
                if (isNearBlackVideoFrame(context, size)) {
                    captureNextFrame();
                    return;
                }
                const thumbnail = canvas.toDataURL('image/webp', 0.8);
                if (thumbnail) finish(thumbnail);
                else captureNextFrame();
            } catch { captureNextFrame(); }
        };
        const captureNextFrame = () => {
            const captureAt = capturePoints[captureIndex++];
            if (!Number.isFinite(captureAt)) {
                finish('');
                return;
            }
            try {
                seekingFrame = true;
                video.currentTime = captureAt;
            } catch { captureNextFrame(); }
        };
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.onloadedmetadata = () => {
            const duration = Number(video.duration);
            if (!Number.isFinite(duration) || duration <= 0) {
                captureFrame();
                return;
            }
            try {
                const primaryPosition = getStableVideoThumbnailPosition(seed);
                const alternatePosition = 0.1 + ((primaryPosition - 0.1 + 0.4) % 0.8);
                capturePoints = [duration * primaryPosition, duration * alternatePosition];
                captureNextFrame();
            } catch { captureFrame(); }
        };
        video.onseeked = () => {
            if (typeof video.requestVideoFrameCallback === 'function') {
                const captureRenderedFrame = () => {
                    clearTimeout(renderedFrameTimeout);
                    captureFrame();
                };
                video.requestVideoFrameCallback(captureRenderedFrame);
                // A paused video can dispatch `seeked` without scheduling a
                // compositor frame. Do not leave history hydration waiting
                // for the overall timeout in that case.
                renderedFrameTimeout = setTimeout(captureRenderedFrame, 100);
            } else {
                captureFrame();
            }
        };
        video.onloadeddata = () => { if (!seekingFrame) captureFrame(); };
        video.onerror = () => finish('');
        if (videoSource instanceof Blob) {
            objectUrl = URL.createObjectURL(videoSource);
            video.src = objectUrl;
        } else video.src = String(videoSource || '');
    });
}

export function createHistoryImageList(getHistoryPage) {
    return async function listHistoryImages({ id, offset = 0, limit = 20 } = {}) {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 40
            || (id !== undefined && (!Number.isSafeInteger(id) || id === 0))) throw new Error('历史图片读取参数无效');
        const page = await getHistoryPage({ id, offset, limit, imagesOnly: true, includeThumbs: false, thumbnailUrls: true, throwOnError: true });
        const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
        const items = page.items.map(item => ({
            id: item.id,
            fileVersion: item.fileVersion,
            note: text(item.note, 160),
            prompt: text(item.prompt, 1000),
            model: text(item.model, 200),
            timestamp: Number.isFinite(item.timestamp) ? item.timestamp : null,
            filename: text(item.relativePath?.split(/[\\/]/).at(-1), 240),
            nodeId: text(item.nodeId, 200),
            generationDurationSeconds: Number.isFinite(item.generationDurationSeconds ?? item.generationDuration)
                ? (item.generationDurationSeconds ?? item.generationDuration) : null
        }));
        return { items, total: page.count, nextOffset: page.nextOffset !== undefined ? page.nextOffset : (offset + items.length < page.count ? offset + items.length : null) };
    };
}

export function createDiskStorageApi(getState) {
    const pendingMediaCancellationsKey = 'cainflow_pending_media_operation_cancellations';
    function readPendingMediaCancellations() {
        try {
            const value = JSON.parse(globalThis.localStorage?.getItem?.(pendingMediaCancellationsKey) || '[]');
            return Array.isArray(value) ? value.filter((ownerId) => typeof ownerId === 'string' && ownerId) : [];
        } catch { return []; }
    }
    function writePendingMediaCancellations(ownerIds) {
        try {
            globalThis.localStorage?.setItem?.(pendingMediaCancellationsKey, JSON.stringify([...new Set(ownerIds)]));
        } catch { /* The caller still receives failure and can retry while this session remains alive. */ }
    }
    async function flushPendingMediaCancellations(additionalOwnerIds = []) {
        const failed = [];
        for (const ownerId of [...new Set([...readPendingMediaCancellations(), ...additionalOwnerIds])]) {
            try {
                const result = await postMediaAssetAction('cancel-operation-owner', { ownerId });
                if (result?.cancelled !== true) failed.push(ownerId);
            } catch { failed.push(ownerId); }
        }
        writePendingMediaCancellations(failed);
        return failed.length === 0;
    }
    function createBackendDirectoryHandle(directory) {
        return {
            kind: 'directory',
            name: directory,
            directory,
            queryPermission: async () => 'granted',
            requestPermission: async () => 'granted',
            async getFileHandle(filename, options = {}) {
                if (options.create === false) throw new DOMException('File lookup is handled by the backend', 'NotFoundError');
                return {
                    name: filename,
                    async createWritable() {
                        const chunks = [];
                        return {
                            async write(value) { chunks.push(value instanceof Blob ? value : new Blob([value])); },
                            async close() {
                                const blob = new Blob(chunks);
                                const response = await fetch('/api/storage/export-media', {
                                    method: 'POST',
                                    headers: {
                                        'Content-Type': blob.type || 'application/octet-stream',
                                        'X-CainFlow-Filename': filename
                                    },
                                    body: blob
                                });
                                if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '保存文件失败');
                            }
                        };
                    }
                };
            }
        };
    }
    async function getHandle(key) {
        if (key !== 'GLOBAL_SAVE_DIR') return null;
        const response = await fetch('/api/storage/export-directory', { cache: 'no-store' });
        if (!response.ok) return null;
        const directory = (await response.json()).directory || '';
        return directory ? createBackendDirectoryHandle(directory) : null;
    }
    async function saveHandle(key, value) {
        if (key !== 'GLOBAL_SAVE_DIR') return false;
        const directory = typeof value === 'string' ? value : value?.directory || value?.name || '';
        const response = await fetch('/api/storage/export-directory', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ directory })
        });
        if (response.ok) globalThis.dispatchEvent?.(new Event('cainflow:media-directory-changed'));
        return response.ok;
    }
    async function deleteHandle(key) { return key === 'GLOBAL_SAVE_DIR' ? saveHandle(key, '') : true; }
    async function saveWorkflowNodeMediaAsset(value, workflowId, nodeId, requestedOperationId = '', { isCurrent = () => true, requireReceipt = false } = {}) {
        const operationId = normalizeOrCreateWorkflowMediaOperationId(requestedOperationId);
        const ownerId = workflowOperationOwnerId(workflowId || '', nodeId || '', operationId);
        if (!workflowId || !nodeId) return null;
        const encoded = value instanceof Blob ? await blobToDataUrl(value) : value;
        if (!encoded || !isCurrent()) return null;
        const result = await postMediaAssetAction('materialize-owner-list', {
            ownerType: 'workflow-operation', ownerId, values: [encoded]
        }, requireReceipt);
        const asset = Array.isArray(result?.assets) && result.assets.length === 1 ? result.assets[0] : null;
        return asset ? { ...asset, mediaOperationId: operationId, mediaTemporaryOwnerId: ownerId } : null;
    }
    async function saveWorkflowNodeMediaAssets(values, workflowId, nodeId, operationId = '', { requireReceipt = false } = {}) {
        const items = Array.isArray(values) ? values.filter(Boolean) : [];
        const stableOperationId = normalizeOrCreateWorkflowMediaOperationId(operationId);
        if (!workflowId || !nodeId || items.length === 0) return [];
        const ownerId = workflowOperationOwnerId(workflowId, nodeId, stableOperationId);
        const encoded = await Promise.all(items.map(value => value instanceof Blob ? blobToDataUrl(value) : value));
        if (encoded.some(value => !value)) return [];
        const result = await postMediaAssetAction('materialize-owner-list', {
            ownerType: 'workflow-operation', ownerId, values: encoded
        }, requireReceipt);
        return Array.isArray(result?.assets) && result.assets.length === items.length
            ? result.assets.map((asset) => ({ ...asset, mediaOperationId: stableOperationId, mediaTemporaryOwnerId: ownerId }))
            : [];
    }
    async function releaseWorkflowNodeMediaAssets(keys, workflowId, nodeId) {
        const ownerId = `${String(workflowId || '').trim()}:${String(nodeId || '').trim()}`;
        if (!workflowId || !nodeId) return false;
        const results = await Promise.all((Array.isArray(keys) ? keys : []).filter(Boolean)
            .map((item) => item?.mediaTemporaryOwnerId
                ? removeMediaReference('workflow-operation', item.mediaTemporaryOwnerId, item.asset_key)
                : removeMediaReference('workflow-node', ownerId, item)));
        return results.every(Boolean);
    }
    async function cancelWorkflowNodeMediaOperation(workflowId, nodeId, operationId) {
        if (!workflowId || !nodeId || !operationId) return false;
        const ownerId = workflowOperationOwnerId(workflowId, nodeId, operationId);
        writePendingMediaCancellations([...readPendingMediaCancellations(), ownerId]);
        return flushPendingMediaCancellations([ownerId]);
    }
    async function releaseWorkflowMediaAssets(workflowId) {
        if (!workflowId) return false;
        return postMaintenance('release-workflow-media', { workflowId });
    }
    async function getStorageSafetyStatus() {
        const response = await fetch('/api/storage/safety-status', { cache: 'no-store' });
        return response.ok ? (await response.json()).safety || null : null;
    }
    async function getMediaOwnerReferenceList(workflowId, ownerType, ownerId) {
        const query = new URLSearchParams({ workflowId, ownerType, ownerId });
        const response = await fetch(`/api/storage/media-owner?${query}`, { cache: 'no-store' });
        return response.ok ? (await response.json()).owner || null : null;
    }
    async function listMediaOwnerReferenceLists(workflowId) {
        const query = new URLSearchParams({ workflowId });
        const response = await fetch(`/api/storage/media-owners?${query}`, { cache: 'no-store' });
        return response.ok ? (await response.json()).owners || [] : null;
    }
    async function recordMediaWorkflowRevision(workflowId, documentRevision, storageEpoch, ownerReferenceLists) {
        const result = await postMediaAssetAction('record-workflow-revision', {
            workflowId, documentRevision, storageEpoch, ownerReferenceLists
        });
        return result?.documentRevision === documentRevision;
    }
    async function replaceMediaOwnerReferenceList(request) {
        return postMediaAssetAction('replace-owner-reference-list', request);
    }
    async function transitionMediaOwner(intent) {
        return postMediaAssetAction('transition-owner', intent);
    }
    async function saveWorkflowImportMediaAsset(value, workflowId, nodeId, operationId = '') {
        const stableOperationId = normalizeOrCreateWorkflowMediaOperationId(operationId);
        const ownerId = workflowOperationOwnerId(workflowId || '', nodeId || '', stableOperationId);
        if (!workflowId || !nodeId) return null;
        const asset = await putMediaAsset(value, 'workflow-operation', ownerId);
        return asset ? { ...asset, mediaOperationId: stableOperationId, mediaTemporaryOwnerId: ownerId } : null;
    }
    async function getImageAsset(key) { return blobToDataUrl(await getAssetBlob(key)); }
    async function mediaAssetExists(key) {
        const response = await fetch(`/api/storage/media-assets/${encodeURIComponent(String(key))}`, { cache: 'no-store' });
        if (response.status === 404) return false;
        if (!response.ok) throw new Error(`Media asset lookup failed: HTTP ${response.status}`);
        return Boolean((await response.json()).asset);
    }
    async function getImageAssetBlob(key) { return getAssetBlob(key); }
    async function getImageAssetList(key) {
        const blob = await getAssetBlob(key);
        if (!blob) return [];
        if (blob.type === IMAGE_LIST_MIME) {
            try { return (JSON.parse(await blob.text()).images || []).filter(Boolean); } catch { return []; }
        }
        const value = await blobToDataUrl(blob);
        return value ? [value] : [];
    }
    async function deleteImageAsset(key) {
        return (await fetch(assetUrl(key), { method: 'DELETE' })).ok;
    }
    async function saveHistoryEntry(data) {
        const mediaType = data?.mediaType === 'video' || data?.videoBlob || data?.video instanceof Blob ? 'video' : 'image';
        const media = mediaType === 'video' ? (data.videoBlob || data.video) : data.image;
        const mediaBlob = media instanceof Blob ? media : dataUrlToBlob(media);
        if (!mediaBlob) throw new Error('媒体内容为空，无法保存到本地');
        // New originals receive their identity from the shared library transaction.
        // A client clock/random suffix can collide within a concurrent batch.
        const entry = { ...data, timestamp: Date.now(), usePromptFilename: getState()?.imageSaveUsePromptFilename === true, mediaType, mimeType: mediaBlob.type || data.videoMimeType || (mediaType === 'video' ? 'video/mp4' : 'image/png') };
        delete entry.id; delete entry.image; delete entry.video; delete entry.videoBlob; delete entry.thumb;
        const metadata = new TextEncoder().encode(JSON.stringify(entry));
        const size = new Uint8Array(4);
        new DataView(size.buffer).setUint32(0, metadata.length);
        const response = await fetch('/api/storage/library', {
            method: 'POST', body: new Blob([size, metadata, mediaBlob], { type: 'application/octet-stream' })
        });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '本地保存失败');
        const result = await response.json();
        if (mediaType === 'image') {
            const previewUrl = URL.createObjectURL(mediaBlob);
            try {
                const thumb = await createThumbnail(previewUrl);
                if (thumb) await updateHistoryThumb(result.item.id, thumb, result.item);
            } catch (error) {
                console.warn('Saved original; history thumbnail will be retried on browsing:', error);
            } finally { URL.revokeObjectURL(previewUrl); }
        }
        // The archive is authoritative. A cache quota failure cannot discard the saved original.
        return { success: true, assetKey: data.mediaAssetKey || '', fileId: result.item.id };
    }
    async function requestLibrary(url, options) {
        try { return await fetch(url, options); }
        catch (error) {
            globalThis.dispatchEvent?.(new CustomEvent('cainflow:storage-error', {
                detail: { message: `无法访问本地媒体服务：${error.message}` }
            }));
            throw error;
        }
    }
    async function getHistoryPage(options = {}) {
        const limit = Number.isFinite(options.limit) ? options.limit : 0;
        const query = new URLSearchParams({ limit: Math.max(0, limit || 0) });
        if (options.thumbnailUrls) query.set('thumbnailUrls', '1');
        if (options.imagesOnly) query.set('imagesOnly', '1');
        if (options.offset) query.set('offset', String(options.offset));
        if (options.id !== undefined) query.set('id', String(options.id));
        const response = await requestLibrary(`/api/storage/library?${query}`, { cache: 'no-store' });
        if (!response.ok) {
            const message = (await response.json().catch(() => ({}))).error || `读取保存目录失败：HTTP ${response.status}`;
            globalThis.dispatchEvent?.(new CustomEvent('cainflow:storage-error', { detail: { message } }));
            if (options.throwOnError) throw new Error(message);
            return { items: [], count: 0 };
        }
        const result = await response.json();
        if (result.migrationErrors?.length) globalThis.dispatchEvent?.(new CustomEvent('cainflow:storage-error', {
            detail: { message: `有 ${result.migrationErrors.length} 项旧历史迁移失败，原文件已保留，请检查保存目录后重试。` }
        }));
        const items = result.items || [];
        return { items: options.includeThumbs === false ? items.map(({ thumb, ...item }) => item) : items, count: result.count ?? items.length,
            nextOffset: result.nextOffset };
    }
    async function getHistoryMetadata(options = {}) { return (await getHistoryPage(options)).items; }

    const listHistoryImages = createHistoryImageList(getHistoryPage);

    async function annotateHistoryImage({ id, fileVersion, note }, { isCurrent = () => true } = {}) {
        if (!Number.isSafeInteger(id) || id === 0) throw new Error('历史图片 ID 无效');
        if (typeof fileVersion !== 'string' || !/^[0-9]{1,20}:-?[0-9]{1,20}(?::[0-9a-f]{64})?$/.test(fileVersion)) {
            throw new Error('请提供本次读取的历史图片版本');
        }
        if (typeof note !== 'string' || [...note.trim()].length > 80 || /[\x00-\x1f\x7f]/.test(note)) {
            throw new Error('备注必须是 80 字以内的单行文字');
        }
        if (!isCurrent()) throw new Error('操作范围已变化，请重新选择历史图片');
        const response = await requestLibrary(`/api/storage/library/${encodeURIComponent(id)}/note`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note, fileVersion })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.item) throw new Error(result.error || '备注保存失败，请刷新历史后重试');
        return result.item;
    }

    async function hydrateHistory(entry, { fileVersion } = {}) {
        if (!entry) return null;
        if (fileVersion && (!entry.fileUrl || entry.fileVersion !== fileVersion)) return null;
        const key = entry.videoAssetKey || entry.imageAssetKey;
        const response = entry.fileUrl ? await fetch(entry.fileUrl, {
            cache: 'no-store', ...(fileVersion ? { headers: { 'X-Media-Version': fileVersion } } : {})
        }) : null;
        const blob = response ? (response.ok ? await response.blob() : null) : await getAssetBlob(key);
        if (entry.mediaType === 'video') return { ...entry, video: blob, videoBlob: blob };
        return { ...entry, image: await blobToDataUrl(blob) };
    }
    async function getHistory() { return Promise.all((await getHistoryMetadata()).map(hydrateHistory)); }
    async function getHistoryCount() { return (await getHistoryPage({ limit: 1, includeThumbs: false })).count; }
    async function getHistoryEntry(id, options = {}) {
        const metadata = async verify => {
            const response = await requestLibrary(`/api/storage/library/${encodeURIComponent(id)}`, { cache: 'no-store',
                ...(verify && options.fileVersion ? { headers: { 'X-Media-Version': options.fileVersion } } : {}) });
            return response.ok ? (await response.json()).item : null;
        };
        const entry = await metadata(options.metadataOnly);
        if (!entry || options.fileVersion && entry.fileVersion !== options.fileVersion) return null;
        if (options.metadataOnly) return entry;
        const original = await hydrateHistory(entry, options);
        if (options.fileVersion && (await metadata(true))?.fileVersion !== options.fileVersion) return null;
        return original;
    }
    async function updateHistoryThumb(id, thumb, entry) {
        const response = await requestLibrary(`/api/storage/library/${encodeURIComponent(id)}/thumbnail`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ thumb, fileVersion: entry?.fileVersion })
        });
        return response.ok;
    }
    async function deleteHistoryEntry(id, entry) {
        const response = await requestLibrary(`/api/storage/library/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'X-Media-Version': entry?.fileVersion || '' } });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.success !== true) {
            const message = result.error || '删除文件失败，请刷新历史后重试';
            globalThis.dispatchEvent?.(new CustomEvent('cainflow:storage-error', { detail: { message } }));
            throw new Error(message);
        }
        return true;
    }
    async function clearDirectoryHistory(entries) {
        if (!Array.isArray(entries)) throw new Error('请刷新历史并确认要删除的文件');
        for (const entry of entries) await deleteHistoryEntry(entry.id, entry);
        return { historyDeleted: entries.length };
    }
    async function getHistoryImageBlob(id, { fileVersion } = {}) {
        if (fileVersion !== undefined) {
            if (!Number.isSafeInteger(id) || id === 0 || typeof fileVersion !== 'string'
                || !/^[0-9]{1,20}:-?[0-9]{1,20}(?::[0-9a-f]{64})?$/.test(fileVersion)) return null;
            try {
                const response = await requestLibrary('/api/storage/library/' + encodeURIComponent(id) + '/file', {
                    cache: 'no-store', redirect: 'error', headers: { 'X-Media-Version': fileVersion }
                });
                const mime = (response.headers.get('Content-Type') || '').split(';')[0];
                if (!response.ok || !/^image\/(?:png|jpeg|webp|gif|bmp|avif|svg\+xml)$/.test(mime)) return null;
                const blob = await response.blob();
                const current = await getHistoryEntry(id, { fileVersion, metadataOnly: true });
                return current ? blob : null;
            } catch {
                return null;
            }
        }
        const entry = await getHistoryEntry(id);
        return entry?.mediaType === 'image' ? dataUrlToBlob(entry.image) : null;
    }
    void flushPendingMediaCancellations();
    return {
        openDB: async () => ({ diskBacked: true }), saveHandle, getHandle, deleteHandle,
        getImageAsset, getImageAssetBlob, getImageAssetList, mediaAssetExists,
        saveWorkflowNodeMediaAsset,
        saveWorkflowNodeMediaAssets,
        cancelWorkflowNodeMediaOperation,
        releaseWorkflowNodeMediaAssets,
        releaseWorkflowMediaAssets,
        getStorageSafetyStatus,
        getMediaOwnerReferenceList,
        listMediaOwnerReferenceLists,
        recordMediaWorkflowRevision,
        replaceMediaOwnerReferenceList,
        transitionMediaOwner,
        saveWorkflowImportMediaAsset,
        putMediaAsset, referenceMediaAsset, removeMediaReference,
        deleteImageAsset, deleteImageImportAsset: deleteImageAsset,
        clearImageImportAssets: (options = {}) => postMaintenance('clear-assets', { mode: 'image-import' }, options),
        clearOrphanedImageImportAssets: () => postMaintenance('clear-assets', { mode: 'image-import-orphans' }),
        clearImageAssets: ({ preserveHistory = true, detailed = false } = {}) => postMaintenance('clear-assets', { mode: preserveHistory ? 'nodes' : 'all' }, { detailed }),
        clearOrphanedHistoryAssets: (options = {}) => postMaintenance('clear-assets', { mode: 'orphans' }, options),
        clearOrphanedNodeAssets: (_keepKeys, options = {}) => postMaintenance('clear-assets', { mode: 'node-orphans' }, options),
        trimHistoryCache: () => getHistoryMetadata({ includeThumbs: false }), createThumbnail, createVideoThumbnail,
        saveHistoryEntry, getHistory, getHistoryMetadata, getHistoryPage, getHistoryCount, getHistoryEntry, getHistoryImageBlob,
        updateHistoryThumb, listHistoryImages, annotateHistoryImage, clearHistory: clearDirectoryHistory, deleteHistoryEntry
    };
}
