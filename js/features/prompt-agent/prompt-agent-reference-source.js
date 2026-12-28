import { historyReference, readSelectedHistoryImage } from '../history/history-reference.js';
import { latestResultRun } from './prompt-agent-result-order.js';
import { recordedReferenceAssetKey } from './prompt-agent-result-reference.js';
import { setImageDescription } from '../execution/reference-image-description.js';

export function createPromptAgentReferenceSource({
    state, nodeAdapter, getHistoryMetadata, getHistoryEntry, getImageAsset, createImportNode,
    discardImportNode, getWorkflowId = () => state.activeWorkflowId,
    loadImageData, readWebImage, descriptionStorage, scheduleSave = () => {}
}) {
    const descriptionStorageKey = 'cainflow.agent-history-image-descriptions';
    const readDescriptions = () => {
        try { return JSON.parse((descriptionStorage ?? globalThis.localStorage)?.getItem(descriptionStorageKey) || '{}') || {}; }
        catch { return {}; }
    };
    const saveDescription = (candidate, description) => {
        if (!candidate?.historyId) return;
        const descriptions = readDescriptions();
        const value = String(description || '').trim().slice(0, 2000);
        if (value) descriptions[candidate.historyId] = value;
        else delete descriptions[candidate.historyId];
        try { (descriptionStorage ?? globalThis.localStorage)?.setItem(descriptionStorageKey, JSON.stringify(descriptions)); }
        catch { /* Browser storage can be unavailable; the current candidate still keeps the edit. */ }
    };
    const assetKey = node => node?.imageImportAssetKey || node?.data?.imageImportAssetKey || '';
    const reusable = (node, candidate) => node?.type === 'ImageImport' && node.importMode !== 'url'
        && node.agentReferenceSource?.historyId === String(candidate.historyId)
        && (!candidate.historyVersion || node.agentReferenceSource.historyVersion === candidate.historyVersion)
        && node.agentReferenceSource.assetKey === assetKey(node) && assetKey(node);
    async function listHistory() {
        // History metadata exposes local thumbnail URLs, never hydrated originals.
        const entries = await getHistoryMetadata({ includeThumbs: true, throwOnError: true });
        const descriptions = readDescriptions();
        return entries.filter(item => item.mediaType !== 'video').sort((a, b) => Number(b.timestamp) - Number(a.timestamp)).map(item => ({
            ...historyReference(item.id, item.fileVersion),
            name: item.name || item.title || `历史图片 ${item.id}`, prompt: item.prompt || '',
            timestamp: item.timestamp, thumbAssetKey: item.thumbAssetKey, previewUrl: item.thumb || '',
            description: descriptions[item.id] || ''
        }));
    }
    async function readHistory(candidate) {
        const dataUrl = await readSelectedHistoryImage(getHistoryEntry, candidate);
        if (!dataUrl) throw new Error('历史原图缺失或已变化，请刷新后重新选择。');
        return { name: candidate.name, description: candidate.description ?? readDescriptions()[candidate.historyId] ?? '', dataUrl, type: dataUrl.slice(5, dataUrl.indexOf(';')) };
    }
    async function importReference(candidate, { isCurrent, read, onSourceNode = () => {}, signal } = {}) {
        if (!isCurrent()) return null;
        const workflowId = getWorkflowId();
        const directory = /^-?\d+$/.test(candidate.historyId);
        async function verifyDirectory() {
            if (!directory) return;
            const current = candidate.historyVersion && await getHistoryEntry(candidate.historyId,
                { fileVersion: candidate.historyVersion, metadataOnly: true });
            if (!current || current.fileVersion !== candidate.historyVersion) throw new Error('历史图片已变化，请刷新后重新选择。');
        }
        if (directory && !candidate.historyVersion) throw new Error('无法确认历史原图，请重新选择。');
        let node = candidate.nodeId ? state.nodes.get(candidate.nodeId) : null;
        if (!node && candidate.historyId) node = [...state.nodes.values()].find(item => reusable(item, candidate));
        if (node && reusable(node, candidate)) {
            onSourceNode(node.id);
            const writeToken = node.imageImportWriteToken;
            const scene = nodeAdapter.getSceneReferenceImages().find(item => item.sourceNodeId === node.id);
            const result = await nodeAdapter.readSceneReferenceImage(scene);
            await verifyDirectory();
            if (!isCurrent()) return null;
            if (state.nodes.get(node.id) !== node || node.imageImportWriteToken !== writeToken || !reusable(node, candidate)) {
                throw new Error('图片节点已修改，请重新选择。');
            }
            return result;
        }
        const image = (!directory && candidate.resolvedImage) || await (candidate.webImage
            ? readWebImage(candidate.webImage.imageUrl, { signal }).then(dataUrl => ({ name: candidate.name, dataUrl, type: dataUrl.slice(5, dataUrl.indexOf(';')) }))
            : read ? read() : readHistory(candidate));
        if (!isCurrent()) return null;
        candidate.resolvedImage = image;
        if (!image?.dataUrl?.startsWith('data:image/')) throw new Error('无法读取图片。');
        const canDiscard = Boolean(!node && (signal || directory) && discardImportNode);
        if (!node) {
            const id = createImportNode({ name: image.name || candidate.name, provisional: Boolean(signal && canDiscard) });
            if (!id) throw new Error('无法创建图片导入节点。');
            candidate.nodeId = id;
            node = state.nodes.get(id);
            candidate.nodeObject = node;
        } else if (candidate.nodeObject && candidate.nodeObject !== node) {
            throw new Error('图片节点已改变，请移除后重新添加。');
        }
        if (candidate.attempted && assetKey(node) && assetKey(node) !== candidate.savedAssetKey) {
            throw new Error('图片节点已修改，请移除后重新添加。');
        }
        candidate.attempted = true;
        onSourceNode(node.id);
        const initialWriteToken = node.imageImportWriteToken;
        const expectedWriteToken = (parseInt(initialWriteToken || '0', 10) || 0) + 1;
        const initialTitle = node.customTitle;
        const initialPosition = [node.x, node.y];
        let rollback, savedIdentity;
        const discard = () => {
            if (!canDiscard || rollback || state.nodes.get(node.id) !== node || getWorkflowId() !== workflowId
                || savedIdentity && (assetKey(node) !== savedIdentity.key || node.imageImportWriteToken !== savedIdentity.token)
                || node.imageImportWriteToken !== initialWriteToken && node.imageImportWriteToken !== expectedWriteToken
                || node.importMode === 'url' || node.customTitle !== initialTitle || node.x !== initialPosition[0] || node.y !== initialPosition[1]
                || state.connections?.some(connection => connection.from?.nodeId === node.id || connection.to?.nodeId === node.id)) return;
            rollback = Promise.resolve(discardImportNode(node.id)).catch(error => { console.warn('Discarding cancelled Agent image import failed:', error); });
        };
        if (canDiscard) signal?.addEventListener('abort', discard, { once: true });
        try {
            const writing = loadImageData(node.id, image.dataUrl);
            // The media writer claims its token synchronously, before saving and refreshing previews.
            const writeToken = node.imageImportWriteToken;
            const saved = await writing;
            if (!isCurrent()) { discard(); return null; }
            if (state.nodes.get(node.id) !== node || node.imageImportWriteToken !== writeToken) {
                throw new Error('图片节点已修改，请重新选择。');
            }
            if (!saved) throw new Error('图片保存失败，点击重试。');
            savedIdentity = { key: assetKey(node), token: writeToken };
            await verifyDirectory();
            if (!isCurrent()) { discard(); return null; }
            if (state.nodes.get(node.id) !== node || assetKey(node) !== savedIdentity.key
                || node.imageImportWriteToken !== savedIdentity.token || node.importMode === 'url') {
                throw new Error('图片节点已修改，请重新选择。');
            }
            if (candidate.description) setImageDescription(node, candidate.description);
            candidate.savedAssetKey = assetKey(node);
            if (candidate.historyId) node.agentReferenceSource = { historyId: String(candidate.historyId), assetKey: assetKey(node),
                ...(candidate.historyVersion ? { historyVersion: candidate.historyVersion } : {}),
                ...(candidate.webImage ? { web: { ...candidate.webImage } } : {}) };
            scheduleSave();
            const scene = nodeAdapter.getSceneReferenceImages().find(item => item.sourceNodeId === node.id);
            if (!scene) throw new Error('导入节点尚未就绪，请重试。');
            return { ...image, referenceId: scene.referenceId, sourceNodeId: node.id, sourceImageIndex: 0 };
        } catch (error) {
            discard();
            throw error;
        } finally {
            if (canDiscard) signal?.removeEventListener('abort', discard);
            if (rollback) await rollback;
        }
    }
    function getContextReferences(conversation) {
        const latest = latestResultRun(conversation);
        const messageOffset = conversation.messageOffset || 0;
        const scene = nodeAdapter.getSceneReferenceImages().filter(item => {
            const node = state.nodes.get(item.sourceNodeId);
            return node && node.enabled !== false && !state.runningNodeIds?.has(node.id);
        }).map(item => ({ ...item, selectedOnCanvas: state.selectedNodes?.has(item.sourceNodeId) || false, contextOrigin: '当前画布素材' }));
        const results = [...(conversation.archivedMessages || []), ...(conversation.messages || [])].flatMap((message, index) =>
            (message.runs || []).flatMap(run => (run.mediaAssetKeys || []).map((key, resultIndex) => ({
                referenceId: `agent-result:${run.runId}:${resultIndex}`, assetKey: key,
                runId: run.runId, resultNumber: resultIndex + 1, messageNumber: messageOffset + index + 1,
                latestResult: run.runId === latest?.runId,
                name: `第 ${messageOffset + index + 1} 条消息生成结果 ${resultIndex + 1}`,
                prompt: message.promptPlan?.prompt || '', contextOrigin: '对话生成结果'
            })))
        );
        return [...scene, ...results];
    }

    async function hydrateLatestResults(references, { isCurrent }) {
        const hydrated = [];
        for (const reference of references) {
            if (!isCurrent()) return null;
            if (!reference.latestResult) { hydrated.push(reference); continue; }
            let dataUrl;
            try { dataUrl = await getImageAsset(reference.assetKey); }
            catch { throw new Error('最新生成结果读取失败，请恢复原图后重试。'); }
            if (!isCurrent()) return null;
            if (!dataUrl?.startsWith('data:image/')) throw new Error('最新生成结果原图缺失，不能改用旧参考图。');
            hydrated.push({ ...reference, dataUrl });
        }
        return hydrated;
    }

    async function preparePlanReferences(plan, { isCurrent, onSourceNode = () => {} }) {
        const references = [];
        for (const reference of plan.referenceImages || []) {
            if (!isCurrent()) return null;
            const scene = nodeAdapter.getSceneReferenceImages().find(item => item.referenceId === reference.referenceId
                || (reference.referenceId || reference.dataUrl) && item.sourceNodeId === reference.sourceNodeId
                    && item.sourceImageIndex === (reference.sourceImageIndex ?? 0) && !reference.runId);
            let image;
            if (scene) {
                image = await nodeAdapter.readSceneReferenceImage({ ...reference, name: reference.name ?? scene.name,
                    sourceNodeId: reference.sourceNodeId ?? scene.sourceNodeId, sourceImageIndex: reference.sourceImageIndex ?? scene.sourceImageIndex });
                if (nodeAdapter.getSceneReferenceImages().filter(item => item.sourceNodeId === scene.sourceNodeId).length > 1) {
                    const candidate = { name: image.name, description: reference.description ?? image.description ?? '', resolvedImage: image };
                    image = await importReference(candidate, { isCurrent, onSourceNode,
                        read: async () => candidate.resolvedImage });
                }
            } else if (!reference.runId && reference.referenceId?.startsWith('[')) {
                throw new Error('方案参考图来源已变化，请重新选择。');
            } else if (reference.runId || (reference.sourceNodeId && state.nodes.get(reference.sourceNodeId)?.type !== 'ImageImport')) {
                // Freeze one result in an ordinary import: never connect a generator
                // to itself, or accidentally send its entire current batch.
                if (reference.sourceNodeId && !state.nodes.has(reference.sourceNodeId)) throw new Error('参考图来源已删除，请重新选择。');
                const key = recordedReferenceAssetKey(reference);
                const candidate = { name: reference.name, description: reference.description || '', ...(key ? { historyId: `agent-asset:${key}` } : {}) };
                const stored = key ? await getImageAsset(key) : null;
                if (!isCurrent()) return null;
                if (stored && reference.dataUrl && stored !== reference.dataUrl) throw new Error('参考原图已变化，请重新选择。');
                const dataUrl = stored || reference.dataUrl;
                if (!dataUrl?.startsWith('data:image/')) throw new Error('参考原图缺失，请重新选择。');
                candidate.resolvedImage = { name: reference.name, dataUrl };
                image = await importReference(candidate, {
                    isCurrent, onSourceNode,
                    read: async () => candidate.resolvedImage
                });
            } else {
                image = reference;
            }
            if (!isCurrent() || !image) return null;
            references.push({ ...image, description: reference.description ?? image.description ?? '', role: reference.role, imageId: reference.imageId });
        }
        return references;
    }

    return { listHistory, readHistory, saveDescription, importReference, getContextReferences, hydrateLatestResults, preparePlanReferences,
        getReferenceId: candidate => {
            if (!candidate.historyId) return candidate.referenceId;
            const node = [...state.nodes.values()].find(item => reusable(item, candidate));
            return nodeAdapter.getSceneReferenceImages().find(item => item.sourceNodeId === node?.id)?.referenceId || candidate.referenceId;
        },
        loadThumbnail: candidate => candidate.thumbAssetKey ? getImageAsset(candidate.thumbAssetKey) : Promise.resolve('') };
}
