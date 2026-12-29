import { isWebPage, originalPicker, webFileInfo, webFileText, webOriginalUrl } from './web-original-files.js';

const FILE_OUTPUT_LABELS = { text: '文本输出', image: '图片输出', video: '视频输出', audio: '音频输出', file: '原件输出' };
const IMAGE_DISPLAY_TYPES = new Set(['ImagePreview', 'ImageSave', 'ImageCompare', 'ImageMerge']);
const watchedFiles = new Set();
let watchTimer;

export const IMPORT_NODE_TYPE = 'ImageImport';

export function normalizeImportNodeType(type) {
    return type === 'FileImport' ? IMPORT_NODE_TYPE : type;
}

export function isOriginalFileImport(node) {
    return node?.type === 'FileImport' || (node?.type === IMPORT_NODE_TYPE
        && (node.importMode === 'original' || Boolean(node.fileImport ?? node.data?.fileImport)));
}

export function fileImportOutput(fileImport) {
    const kind = Object.hasOwn(FILE_OUTPUT_LABELS, fileImport?.kind) ? fileImport.kind : 'text';
    return { name: kind, type: kind, label: FILE_OUTPUT_LABELS[kind] };
}

export function fileImportOutputs(fileImport) {
    const output = fileImportOutput(fileImport);
    return output.type === 'file' ? [output] : [output, { name: 'file', type: 'file', label: FILE_OUTPUT_LABELS.file }];
}

export function normalizeFileImport(value) {
    if (typeof value?.name !== 'string' || !value.name || /[\\/]/.test(value.name)) return null;
    return {
        name: value.name.slice(0, 255),
        ...(/^[a-f0-9]{32}$/.test(value.id) ? { id: value.id } : {}),
        ...(Object.hasOwn(FILE_OUTPUT_LABELS, value.kind) ? { kind: value.kind } : {}),
        ...(typeof value.mime === 'string' ? { mime: value.mime.slice(0, 150) } : {}),
        ...(Number.isSafeInteger(value.size) && value.size >= 0 ? { size: value.size } : {})
    };
}

export function registerNativeFileDrop(native, file, { workflowId, nodeId, windowRef = window }) {
    return new Promise(resolve => {
        const requestId = windowRef.crypto.randomUUID();
        const finish = result => {
            clearTimeout(timer);
            native.removeEventListener?.('message', listener);
            resolve(result);
        };
        const listener = ({ data }) => {
            if (data?.type !== 'cainflow-file-import-result' || data.nodeId !== nodeId || data.requestId !== requestId) return;
            const fileImport = normalizeFileImport(data.fileImport);
            finish(fileImport?.id ? { id: nodeId, fileImport } : { error: data.error || '无法登记原文件。' });
        };
        const unavailable = () => finish({ error: '无法读取拖入文件的原始位置。' });
        const timer = setTimeout(unavailable, 10000);
        native.addEventListener('message', listener);
        try { native.postMessageWithAdditionalObjects({ type: 'cainflow-file-import', workflowId, nodeId, requestId }, [file]); }
        catch { unavailable(); }
    });
}

export function projectFileImportForShare(node) {
    if (!isOriginalFileImport(node)) return node;
    const fileImport = normalizeFileImport(node.fileImport ?? node.data?.fileImport);
    if (fileImport) delete fileImport.id;
    const shared = { ...node, fileImport };
    if (node.data?.fileImport) {
        const { fileImport: localReference, ...data } = node.data;
        shared.data = data;
    }
    return shared;
}

function fileImportUrl(action, workflowId, nodeId, fileImport, version) {
    if ((!workflowId && !isWebPage()) || !fileImport?.id) throw new Error('请重新定位原文件。');
    if (isWebPage()) return webOriginalUrl(workflowId, nodeId, fileImport, version);
    const query = new URLSearchParams({ workflowId, nodeId, referenceId: fileImport.id });
    if (version) query.set('v', version);
    return `/api/storage/file-imports/${action}?${query}`;
}

export function originalFileValue(workflowId, nodeId, fileImport, info) {
    return {
        ...info,
        url: fileImportUrl('content', workflowId, nodeId, fileImport, info.version),
        mimeType: info.mime,
        fileImport: { workflowId, nodeId, id: fileImport.id }
    };
}

async function fileImportResponse(url, options) {
    const response = await fetch(url, { cache: 'no-store', ...options });
    if (!response.ok) {
        const result = await response.json();
        throw Object.assign(new Error(result.error || '无法读取原文件。'), { fileImportFailure: true, code: result.code });
    }
    return response;
}

export async function readFileImportText(workflowId, nodeId, fileImport, version) {
    if (isWebPage()) return webFileText(workflowId, nodeId, fileImport, version);
    const response = await fileImportResponse(fileImportUrl('text', workflowId, nodeId, fileImport, version));
    const result = await response.json();
    if (typeof result.text !== 'string') {
        throw new Error(result.error || '无法读取原文件。');
    }
    return result.text;
}

export async function readFileImportInfo(workflowId, nodeId, fileImport, version) {
    if (isWebPage()) return webFileInfo(workflowId, nodeId, fileImport, version);
    return (await fileImportResponse(fileImportUrl('info', workflowId, nodeId, fileImport, version))).json();
}

export async function readOriginalFileBytes(file, signal, failure = message => new Error(message)) {
    if (!isOriginalFileUrl(file.url)) throw failure('文件附件没有可用的原文件引用，请重新定位原件。');
    const response = await fetch(file.url, { cache: 'no-store', signal });
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw failure(error.error || '无法读取原文件。');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== file.size) throw failure('原文件在读取期间发生变化，请重新运行。');
    return bytes;
}

export async function readOriginalImageDataUrl(url) {
    if (!isOriginalFileUrl(url)) throw new Error('无法读取原件图片。');
    const blob = await (await fileImportResponse(url)).blob();
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}

async function readBrowserFileOutput(workflowId, nodeId, reference, port, info, displayImage) {
    if (port === 'text') return readFileImportText(workflowId, nodeId, reference, info.version);
    const value = originalFileValue(workflowId, nodeId, reference, info);
    if (port === 'video' || port === 'audio' || displayImage) {
        const access = await fileImportResponse(value.url, { headers: { Range: 'bytes=0-0' } });
        await access.body?.cancel();
    }
    if (port === 'image') {
        // Display nodes consume the original URL. Provider and processing nodes consume its bytes in memory.
        if (displayImage) return value.url;
        return readOriginalImageDataUrl(value.url);
    }
    return value;
}

export function createFileImportRunReader(workflowId, { readInfo = readFileImportInfo, readOutput = readBrowserFileOutput } = {}) {
    const references = new Map();
    const snapshots = new Map(), values = new Map();
    return (node, port, toNode) => {
        const nodeId = node.id;
        if (!references.has(nodeId)) references.set(nodeId, node.fileImport ?? node.data?.fileImport);
        const reference = references.get(nodeId);
        const displayImage = port === 'image' && IMAGE_DISPLAY_TYPES.has(toNode?.type);
        const output = JSON.stringify([nodeId, port, displayImage]);
        if (!values.has(output)) values.set(output, Promise.resolve().then(async () => {
            if (!reference?.id) throw new Error('请重新定位原文件。');
            if (!fileImportOutputs(reference).some(item => item.name === port)) throw new Error('原文件输出与当前连线不兼容。');
            if (!snapshots.has(nodeId)) snapshots.set(nodeId, Promise.resolve().then(() => readInfo(workflowId, nodeId, reference)));
            const info = await snapshots.get(nodeId);
            if (!info?.version) throw new Error('无法确认原文件版本，请重新运行。');
            if (isWebPage() && port !== 'text') await webFileInfo(workflowId, nodeId, reference, info.version);
            if (port === 'file') return originalFileValue(workflowId, nodeId, reference, info);
            if (info.kind !== port) throw new Error('原文件类型已变化，请检查连线。');
            return readOutput(workflowId, nodeId, reference, port, info, displayImage);
        }).catch(error => { error.fileImportFailure = true; throw error; }));
        return values.get(output);
    };
}

export function findImageFileSource(node, state) {
    const visited = new Set();
    while (['ImagePreview', 'ImageSave', 'ImageCompare'].includes(node?.type) && node.enabled !== false && !visited.has(node.id)) {
        visited.add(node.id);
        const port = node.type === 'ImageCompare' ? 'imageB' : 'image';
        const edge = state.connections.findLast(connection => connection.to.nodeId === node.id
            && connection.to.port === port && state.nodes.get(connection.from.nodeId)?.enabled !== false);
        if (edge?.from.port !== 'image') return null;
        node = state.nodes.get(edge.from.nodeId);
    }
    return isOriginalFileImport(node) && node.enabled !== false && fileImportOutput(node.fileImport ?? node.data?.fileImport).name === 'image' ? node : null;
}

const FORWARDING_NODES = new Set(['Text', 'TextSplit', 'TextMerge', 'ImagePreview', 'ImageSave', 'ImageCompare', 'ImageMerge', 'CustomParams']);
export function hasOriginalFileInput(node, state) {
    if (!node) return false;
    const visited = new Set();
    function check(id) {
        if (visited.has(id)) return false;
        visited.add(id);
        return (state.connections || []).some(edge => {
            if (edge.to.nodeId !== id) return false;
            const source = state.nodes.get(edge.from.nodeId);
            if (!source || source.enabled === false) return false;
            return isOriginalFileImport(source) || (FORWARDING_NODES.has(source.type) && check(source.id));
        });
    }
    return check(node.id);
}

export function getFileDerivedInputConnection(node, state, port) {
    const edge = state.connections.findLast(connection => connection.to.nodeId === node.id && connection.to.port === port
        && state.nodes.has(connection.from.nodeId) && state.nodes.get(connection.from.nodeId).enabled !== false);
    const source = edge && state.nodes.get(edge.from.nodeId);
    return isOriginalFileImport(source) || hasOriginalFileInput(source, state) ? edge : null;
}

export function originalFileRequestHeaders(node, state) {
    return hasOriginalFileInput(node, state) ? { 'X-Cainflow-Private-Input': '1' } : {};
}

export function stripOriginalFileCopies(node, data) {
    if (node.type === 'TextSplit' && (node.fileDerivedText || node.fileTextPartCount !== undefined)) {
        data.fileTextPartCount = node.fileDerivedText ? node.data?.parts?.length || 0 : node.fileTextPartCount;
        delete data.parts;
    }
    if (node.fileDerivedText || (node.type === 'TextSplit' && node.fileTextPartCount !== undefined)) {
        delete data.text;
        delete data.texts;
    }
    if (node.data?.imageList?.some(isOriginalFileUrl) || isOriginalFileUrl(node.data?.image) || isOriginalFileUrl(node.compareImageB)) {
        for (const key of ['imageAssetKey', 'imageAssetReady', 'imageCount', 'imagePreviewIndex', 'imageData', 'imageDataList',
            'imagePreviewThumbnail', 'compareImageB', 'imageHydratedAt']) delete data[key];
    }
    if (isOriginalFileUrl(data.compareImageA)) delete data.compareImageA;
    if (isOriginalFileUrl(node.data?.video?.url)) delete data.video;
    if (Array.isArray(data.videos)) data.videos = data.videos.filter(video => !isOriginalFileUrl(video?.url));
    if (isOriginalFileUrl(data.videoUrl)) delete data.videoUrl;
    // Forwarded video copies may temporarily share the source's page URL.
    for (const video of [data.video, ...(Array.isArray(data.videos) ? data.videos : [])]) {
        if (!video?.assetKey || !video.url?.startsWith('blob:')) continue;
        delete video.url;
        delete video.managedCopy;
    }
    if (data.videoAssetKey && data.videoUrl?.startsWith('blob:')) delete data.videoUrl;
    return data;
}

export function isOriginalFileUrl(value) {
    return typeof value === 'string' && (value.startsWith('/api/storage/file-imports/content?')
        || (isWebPage() && value.startsWith('blob:') && value.includes('#cainflow-original?')));
}

export function bindFileImportNode({ node, getWorkflowId, windowRef, isCurrent, onReplace, onStatus, onPreviewChanged, onImageChanged, getImageAssetBlob }) {
    const surface = node.el.querySelector('.original-file-preview');
    const summary = node.el.querySelector('.original-file-summary');
    const preview = node.el.querySelector('[data-file-import-preview]');
    const image = node.el.querySelector('[data-file-import-image]');
    const video = node.el.querySelector('[data-file-import-video]');
    const name = node.el.querySelector('[data-file-import-name]');
    const actions = node.parameterRoot?.querySelector('.original-file-actions') || node.el.querySelector('.original-file-actions');
    const details = actions.querySelector('[data-file-import-details]');
    const status = node.el.querySelector('[data-file-import-status]');
    const recover = node.el.querySelector('[data-file-import-recover]');
    const open = actions.querySelector('[data-file-import-open]');
    const replace = actions.querySelector('[data-file-import-replace]');
    const replaceLabel = replace.querySelector('.image-import-action-label');
    let previewKind;
    const updateReferenceImage = url => {
        if ((node.originalImagePreviewUrl || '') === url) return;
        node.originalImagePreviewUrl = url;
        onImageChanged?.();
    };
    const report = (state, message) => {
        if (!isCurrent() || !isOriginalFileImport(node)) return;
        node.fileImportStatus = state;
        updateReferenceImage(state === 'ready' && previewKind === 'image' ? image.getAttribute('src') || '' : '');
        const text = [message, onStatus?.(state)].filter(Boolean).join(' ');
        if (status.textContent !== text) status.textContent = text;
        const appearance = state === 'ready' && ['image', 'video', 'text'].includes(previewKind) ? previewKind : 'summary';
        status.hidden = !text;
        const canLocate = originalPicker(windowRef) && (['unbound', 'missing'].includes(state)
            || (isWebPage(windowRef) && state === 'unavailable'));
        if (!canLocate && recover === recover.ownerDocument.activeElement) node.el.focus({ preventScroll: true });
        recover.hidden = !canLocate;
        name.hidden = appearance !== 'summary' || !node.fileImport?.name;
        summary.hidden = name.hidden && status.hidden;
        if (node.el.dataset.originalFilePreview !== appearance) {
            surface.hidden = appearance === 'summary';
            preview.hidden = appearance !== 'text';
            image.hidden = appearance !== 'image';
            video.hidden = appearance !== 'video';
            node.el.dataset.originalFilePreview = appearance;
            onPreviewChanged?.();
        }
        const label = state === 'ready' || state === 'loading' ? '更换本地原件' : '重新定位原件';
        if (replaceLabel.textContent !== label) replaceLabel.textContent = label;
    };
    let mediaError;
    for (const media of [image, video].filter(Boolean)) {
        media.addEventListener('error', () => {
            if (media.getAttribute('src')) {
                mediaError = '无法读取当前版本的媒体，请重试或打开原件。';
                report('unavailable', mediaError);
            }
        });
    }
    let version;
    let inFlight = false;
    let failed;
    let openError = '';
    let textPreviewError = '';
    let currentReference;
    let copyKey;
    let copyUrl;
    const releaseCopy = () => {
        copyKey = null;
        if (!copyUrl) return;
        URL.revokeObjectURL(copyUrl);
        copyUrl = null;
        if (node.data?.video?.managedCopy) delete node.data.video;
        video.removeAttribute('src');
        video.load();
    };
    (node.el._cleanupFns ||= []).push(releaseCopy);
    node.releaseVideoPreview = releaseCopy;
    const resetPreview = fileImport => {
        updateReferenceImage('');
        version = undefined;
        previewKind = undefined;
        mediaError = '';
        failed = undefined;
        openError = '';
        textPreviewError = '';
        const filename = fileImport?.name || '原文件';
        name.textContent = filename;
        name.title = filename;
        open.textContent = filename;
        open.classList.toggle('hidden', !fileImport?.name);
        open.title = fileImport?.name ? `打开原文件：${filename}` : '打开原文件';
        open.disabled = isWebPage(windowRef) || !fileImport?.id;
        if (isWebPage(windowRef)) open.title = filename;
        details.textContent = '';
        details.removeAttribute('title');
        details.hidden = true;
        preview.value = '';
        for (const media of [image, video]) {
            media.hidden = true;
            media.removeAttribute('src');
        }
        video.load();
    };
    const refresh = async () => {
        if (!isCurrent()) return;
        const audio = !!node.data?.audioAssetKey;
        const key = node.data?.audioAssetKey || node.data?.videoAssetKey;
        if (key && !isOriginalFileImport(node)) {
            if (key === copyKey) return;
            releaseCopy();
            resetPreview(null);
            currentReference = undefined;
            copyKey = key;
            const blob = await getImageAssetBlob?.(key).catch(() => null);
            if (!isCurrent() || key !== copyKey || key !== (node.data.audioAssetKey || node.data.videoAssetKey)) return;
            const ready = blob?.type.startsWith(audio ? 'audio/' : 'video/');
            surface.hidden = video.hidden = !ready;
            summary.hidden = status.hidden = !!ready;
            status.textContent = ready ? '' : audio ? '音频副本不可用，请重新导入。' : '视频副本不可用，请重新导入。';
            name.hidden = true;
            node.el.dataset.originalFilePreview = ready ? 'video' : 'summary';
            if (ready) {
                copyUrl = URL.createObjectURL(blob);
                if (!audio) node.data.video = { assetKey: key, url: copyUrl, managedCopy: true };
                video.setAttribute('aria-label', audio ? '音频预览' : '视频预览');
                video.src = copyUrl;
            }
            onPreviewChanged?.();
            return;
        }
        if (copyKey) releaseCopy();
        if (!isOriginalFileImport(node)) {
            if (currentReference !== undefined || node.el.dataset.originalFilePreview) {
                resetPreview(null);
                currentReference = undefined;
                delete node.fileImportStatus;
                delete node.el.dataset.originalFilePreview;
                watchedFiles.delete(watch);
                onPreviewChanged?.();
            }
            return;
        }
        if (inFlight) return;
        watchedFiles.add(watch);
        watchTimer ??= setInterval(() => {
            for (const listener of watchedFiles) {
                if (!listener.isCurrent()) watchedFiles.delete(listener);
                else if (!listener.windowRef.document.hidden) void listener.refresh();
            }
            if (!watchedFiles.size) { clearInterval(watchTimer); watchTimer = undefined; }
        }, 1250);
        const workflowId = getWorkflowId();
        if (!workflowId && !isWebPage(windowRef)) return;
        const fileImport = node.fileImport;
        if (fileImport !== currentReference) {
            currentReference = fileImport;
            resetPreview(fileImport);
            if (fileImport?.id) report('loading', '正在读取原文件…');
        }
        if (!fileImport?.id) {
            report('unbound', isWebPage(windowRef) ? '请重新选择本机原文件。' : originalPicker(windowRef)
                ? '尚未关联本地原件。' : '请在 CainFlow 桌面定位原文件。');
            return;
        }
        inFlight = true;
        try {
            const info = await readFileImportInfo(workflowId, node.id, fileImport);
            if (!isCurrent() || node.fileImport !== fileImport || getWorkflowId() !== workflowId) return;
            if (info.version !== version || failed) {
                mediaError = '';
                textPreviewError = '';
                let text = '';
                if (info.kind === 'text') {
                    try {
                        text = await readFileImportText(workflowId, node.id, fileImport, info.version);
                    } catch (error) {
                        if (error.code !== 'text_encoding') throw error;
                        textPreviewError = '无法预览此文本编码。原件仍可连接「文件附件」。';
                    }
                }
                if (!isCurrent() || node.fileImport !== fileImport || getWorkflowId() !== workflowId) return;
                previewKind = textPreviewError ? 'file' : info.kind === 'audio' ? 'video' : info.kind;
                preview.value = text;
                const url = ['image', 'video', 'audio'].includes(info.kind)
                    ? fileImportUrl('content', workflowId, node.id, fileImport, info.version) : '';
                if (info.kind === 'image') image.src = url;
                if (info.kind === 'video' || info.kind === 'audio') video.src = url;
                const size = Number.isSafeInteger(info.size) ? `${new Intl.NumberFormat().format(info.size)} B` : '';
                details.textContent = size || info.mime || '';
                details.title = [info.mime, size].filter(Boolean).join(' · ');
                details.hidden = !details.textContent;
                version = info.version;
            }
            failed = false;
            report(mediaError ? 'unavailable' : 'ready', mediaError || openError || textPreviewError);
        } catch (error) {
            if (isCurrent() && node.fileImport === fileImport) {
                failed = true;
                preview.value = '';
                if (image) { image.hidden = true; image.removeAttribute('src'); }
                if (video) { video.hidden = true; video.removeAttribute('src'); }
                report(error.code || 'unavailable', error.message);
            }
        } finally {
            inFlight = false;
            if (isCurrent() && node.fileImport !== fileImport) void refresh();
        }
    };
    const watch = { refresh, isCurrent: () => isCurrent() && isOriginalFileImport(node), windowRef };
    if (node.fileImport?.id) report('loading', '正在读取原文件…');
    void refresh();
    node.refreshFileImport = refresh;
    node.chooseOriginalFile = () => onReplace?.();
    replace.addEventListener('click', node.chooseOriginalFile);
    recover.addEventListener('mousedown', event => event.stopPropagation());
    recover.addEventListener('click', event => {
        event.stopPropagation();
        if (!recover.hidden && isCurrent() && isOriginalFileImport(node)) void node.chooseOriginalFile();
    });
    open.addEventListener('click', async () => {
        try {
            openError = '';
            if (!await windowRef.__cainflowDesktop?.openFileImport?.(getWorkflowId(), node.id, node.fileImport.id)) {
                openError = '请在 CainFlow 桌面应用打开原文件。';
                report(node.fileImportStatus, openError);
            }
        } catch (error) {
            openError = error.message || '系统无法打开原文件。';
            report(node.fileImportStatus, openError);
        }
    });
}
