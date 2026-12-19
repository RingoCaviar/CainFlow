import { hasKeyedCanvasSnapshot } from './prompt-agent-result-reference.js';
import { findConfirmedCreativeRequest, restoreCreativeTask } from './prompt-agent-task.js';
import { normalizePromptAgentChoices } from './prompt-agent-choices.js';
import { sizeFields } from './prompt-agent-size.js';
import { stampResultCompletion } from './prompt-agent-result-order.js';
import { normalizeAgentSearch } from './prompt-agent-search-data.js';
import { restoreCanvasPlan } from './prompt-agent-canvas-plan.js';
import { normalizeAgentRequestFailure } from './prompt-agent-request.js';

function clone(value) {
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value));
}

// Store entries have already been normalized to JSON data. Detach their
// containers without re-encoding immutable strings (including large images)
// whenever canvas selection or persistence requests a conversation snapshot.
function copySnapshot(value) {
    if (Array.isArray(value)) return value.map(item => copySnapshot(item) ?? null);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .map(([key, item]) => [key, copySnapshot(item)]));
    }
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
}

function normalizeContextSummary(summary) {
    if (typeof summary !== 'string' || !summary.trim()) throw new Error('上下文摘要不能为空。');
    const normalized = summary.trim();
    if (normalized.length > 3000) throw new Error('上下文摘要不能超过 3000 字符。');
    return normalized;
}

function latestPromptPlan(messages) {
    return messages.findLast((message) => message.promptPlan)?.promptPlan || null;
}

export function getPromptAgentReferenceKey(image) {
    return image?.referenceId || image?.dataUrl || `${image?.sourceNodeId || ''}:${image?.sourcePort || ''}:${image?.name || ''}`;
}

function normalizeReferenceImages(images = []) {
    const seen = new Set();
    return images
        .filter((image) => typeof image?.dataUrl === 'string' && image.dataUrl.startsWith('data:image/'))
        .map((image) => ({
            name: String(image.name || '参考图'),
            type: String(image.type || 'image/*'),
            dataUrl: image.dataUrl,
            ...(image.description ? { description: String(image.description).trim().slice(0, 2000) } : {}),
            ...(image.referenceId ? { referenceId: String(image.referenceId) } : {}),
            ...(image.visualReviewTarget ? { visualReviewTarget: true, ...(image.historyId ? { historyId: String(image.historyId), historyVersion: String(image.historyVersion || ''), historyPrompt: String(image.historyPrompt || ''), historyModel: String(image.historyModel || '') } : {}), ...(image.resultId ? { resultId: String(image.resultId), roundId: String(image.roundId || '') } : {}) } : {}),
            ...(image.visualReviewReference ? { visualReviewReference: true } : {}),
            ...(typeof image.assetKey === 'string' && image.assetKey.startsWith('media:') ? { assetKey: image.assetKey } : {}),
            ...(/^@图片\d+$/.test(image.mentionToken || '') ? {
                mentionToken: image.mentionToken,
                ...(image.mentionOnly === true ? { mentionOnly: true } : {}),
                ...(['upstream', 'scene'].includes(image.mentionMode) ? { mentionMode: image.mentionMode } : {}),
                ...(typeof image.mentionCandidateId === 'string' && image.mentionCandidateId ? { mentionCandidateId: image.mentionCandidateId } : {})
            } : {}),
            ...(image.sourceNodeId ? { sourceNodeId: String(image.sourceNodeId), sourceImageIndex: Number(image.sourceImageIndex) || 0 } : {})
        }))
        .filter((image) => {
            const key = getPromptAgentReferenceKey(image);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

function normalizePromptPlan(plan) {
    const normalized = clone(plan);
    if (!normalized || typeof normalized !== 'object') return normalized;
    if (!Array.isArray(normalized.referenceImages)) return normalized;
    normalized.referenceImages = normalized.referenceImages
        .filter((image) => image && typeof image === 'object')
        .map((image) => {
            const safe = {};
            ['name', 'description', 'type', 'referenceId', 'sourceNodeId', 'sourceImageIndex', 'sourcePort', 'targetPort', 'assetKey', 'assetKeys', 'runId', 'resultNumber', 'imageId', 'role', 'purpose', 'imageCount'].forEach((key) => {
                if (image[key] !== undefined && image[key] !== null) safe[key] = clone(image[key]);
            });
            if (image.sourceNodeId && (!image.referenceId || image.referenceId.startsWith('canvas:'))
                && Number.isInteger(image.sourceImageIndex) && !image.targetPort && !image.images
                && /^data:image\/[^;,]+;base64,/i.test(image.dataUrl)) safe.dataUrl = image.dataUrl;
            if (Array.isArray(image.images)) safe.imageCount = image.images.length;
            return safe;
        });
    return normalized;
}

const RUN_STATUSES = new Set(['pending', 'running', 'completed', 'failed', 'stopped', 'interrupted']);
const PERSISTENCE_STATUSES = new Set(['pending', 'retained', 'failed', 'saved']);

function normalizeAssetKeys(keys) {
    return Array.isArray(keys) ? keys.filter((key) => typeof key === 'string' && key.startsWith('media:')) : [];
}

function normalizeRun(run, { interruptRunning = false, isRunActive } = {}) {
    if (!run || typeof run.runId !== 'string' || !run.runId.trim()) return null;
    let status = RUN_STATUSES.has(run.status) ? run.status : 'running';
    if (interruptRunning && (status === 'running' || status === 'pending')) status = 'interrupted';
    if (isRunActive && ['running', 'pending'].includes(run.status) && !isRunActive(run.runId.trim())) status = 'interrupted';
    const owners = Array.isArray(run.mediaOwnershipTemporaryOwners)
        ? run.mediaOwnershipTemporaryOwners.filter((owner) => typeof owner?.ownerId === 'string' && owner.ownerId)
            .map((owner) => ({ ownerId: owner.ownerId, assetKeys: normalizeAssetKeys(owner.assetKeys) }))
        : [];
    return {
        runId: run.runId.trim(),
        targetNodeId: typeof run.targetNodeId === 'string' ? run.targetNodeId : '',
        status,
        ...(Number.isSafeInteger(run.completionOrder) && run.completionOrder > 0 ? { completionOrder: run.completionOrder } : {}),
        mediaAssetKeys: normalizeAssetKeys(run.mediaAssetKeys),
        ...(typeof run.error === 'string' && run.error ? { error: run.error } : {}),
        ...(PERSISTENCE_STATUSES.has(run.persistenceStatus) ? { persistenceStatus: run.persistenceStatus } : {}),
        ...(typeof run.persistenceError === 'string' && run.persistenceError ? { persistenceError: run.persistenceError } : {}),
        ...(owners.length ? { mediaOwnershipTemporaryOwners: owners } : {})
    };
}

function normalizeCanvasPlan(plan, { interruptRunning, isCanvasPlanRunning }) {
    if (interruptRunning) return restoreCanvasPlan(plan);
    const copy = clone(plan);
    if (!isCanvasPlanRunning) return copy;
    const restore = value => {
        delete value.historyId;
        if (!isCanvasPlanRunning(value.id)) {
            for (const attempt of value.runs || []) {
                if (attempt.status !== 'running') continue;
                attempt.status = 'interrupted';
                for (const step of attempt.steps || []) {
                    if (['pending', 'running'].includes(step.status)) step.status = 'interrupted';
                }
            }
        }
        (value.instances || []).forEach(restore);
    };
    restore(copy);
    return copy;
}

function normalizeMessage(message = {}, options = {}) {
    const choices = message.role === 'agent' && message.intent === 'clarify' && normalizePromptAgentChoices(message.choices);
    const requestFailure = message.role === 'agent' && normalizeAgentRequestFailure(message.requestFailure);
    const answer = message.role === 'user' && message.choiceAnswer;
    const request = message.role === 'user' && message.requestSnapshot;
    return {
        role: message.role === 'agent' ? 'agent' : 'user',
        text: String(message.text || ''),
        ...(message.search ? { search: normalizeAgentSearch(message.search) } : {}),
        ...(typeof message.intent === 'string' ? { intent: message.intent } : {}),
        ...(choices ? { choices } : {}),
        ...(requestFailure ? { requestFailure } : {}),
        ...(typeof request?.text === 'string' && Array.isArray(request.selectedIds) && Array.isArray(request.targets) ? {
            requestSnapshot: {
                text: request.text,
                selectedIds: request.selectedIds.filter(id => typeof id === 'string' && id),
                contextNodeId: typeof request.contextNodeId === 'string' ? request.contextNodeId : '',
                targets: request.targets.filter(target => typeof target?.id === 'string' && target.id)
                    .map(({ id, name }) => ({ id, name: typeof name === 'string' && name ? name : id }))
            }
        } : {}),
        ...(answer && typeof answer.question === 'string' && answer.choice === message.text
            ? { choiceAnswer: { question: answer.question, choice: answer.choice } } : {}),
        ...(Array.isArray(message.referenceImages) ? {
            referenceImages: normalizeReferenceImages(message.referenceImages)
        } : {}),
        ...(Array.isArray(message.contextImages) ? { contextImages: normalizeReferenceImages(message.contextImages) } : {}),
        ...(Array.isArray(message.workSummary) ? { workSummary: message.workSummary.map(String) } : {}),
        ...(message.promptPlan ? { promptPlan: normalizePromptPlan(message.promptPlan) } : {}),
        ...(message.canvasPlan ? { canvasPlan: normalizeCanvasPlan(message.canvasPlan, options) } : {}),
        ...(message.proposalGroup?.version === 1 && Array.isArray(message.proposalGroup.candidates) ? { proposalGroup: clone(message.proposalGroup) } : {}),
        ...(message.visualReview?.snapshot && message.visualReview?.diagnosis ? { visualReview: clone(message.visualReview) } : {}),
        ...(message.nodeMentions ? { nodeMentions: clone(message.nodeMentions) } : {}),
        ...(Array.isArray(message.runs) ? { runs: message.runs.map((run) => normalizeRun(run, options)).filter(Boolean) } : {})
    };
}

export function createPromptAgentConversationStore() {
    let memory = '';
    let creativeTask = null;
    let contextSummary = '';
    let messages = [];
    let archivedMessages = [];
    let compactedMessageCount = 0;
    let discardedMessageCount = 0;
    let imageModelId = '';
    let sizeSettings = {};
    let thinkingSettings = { chat: {}, image: {} };
    let providerSettings = { chat: {}, image: {}, search: {} };
    let searchSettings = { mode: 'auto', modelId: '' };
    let referenceImages = [];
    let draft = { text: '', referenceImages: [] };
    let chatModelId = '';
    let previousPromptPlan = null;

    function append(message) {
        const normalized = normalizeMessage(message);
        if (!normalized.text && !normalized.promptPlan && !normalized.canvasPlan && !normalized.proposalGroup && !normalized.referenceImages?.length && !normalized.runs?.length) return;
        messages.push(normalized);
        return archivedMessages.length + messages.length - 1;
    }

    function setDraft(value) {
        const next = { text: typeof value?.text === 'string' ? value.text : '',
            referenceImages: normalizeReferenceImages(Array.isArray(value?.referenceImages) ? value.referenceImages : []) };
        if (draft.text === next.text && draft.referenceImages.length === next.referenceImages.length
            && draft.referenceImages.every((image, index) => {
                const other = next.referenceImages[index];
                return Object.keys(image).length === Object.keys(other).length
                    && Object.entries(image).every(([key, item]) => other[key] === item);
            })) return false;
        draft = next;
        return true;
    }

    function getDraft() { return copySnapshot(draft); }

    function getMessage(index) {
        if (!Number.isInteger(index) || index < 0) return undefined;
        return clone(index < archivedMessages.length ? archivedMessages[index] : messages[index - archivedMessages.length]);
    }

    function bindPromptPlanTarget(messageIndex, targetNodeId) {
        if (!Number.isInteger(messageIndex) || messageIndex < 0 || !targetNodeId) return false;
        const message = messageIndex < archivedMessages.length
            ? archivedMessages[messageIndex] : messages[messageIndex - archivedMessages.length];
        const plan = message?.promptPlan;
        if (!plan || (plan.targetNodeId && plan.targetNodeId !== targetNodeId)) return false;
        plan.targetNodeId = targetNodeId;
        if (messageIndex < archivedMessages.length && latestPromptPlan(archivedMessages) === plan) {
            previousPromptPlan = normalizePromptPlan(plan);
        }
        return true;
    }

    function findRun(runId) {
        if (typeof runId !== 'string' || !runId) return null;
        for (const message of [...archivedMessages, ...messages]) {
            const run = message.runs?.find((candidate) => candidate.runId === runId);
            if (run) return run;
        }
        return null;
    }

    function getRun(runId) {
        return clone(findRun(runId));
    }

    function getRuns() {
        return copySnapshot([...archivedMessages, ...messages].flatMap(message => message.runs || []));
    }

    function beginRun(messageIndex, run) {
        if (!Number.isInteger(messageIndex) || messageIndex < 0) return false;
        const normalized = normalizeRun(run);
        if (!normalized || findRun(normalized.runId)) return false;
        const message = messageIndex < archivedMessages.length
            ? archivedMessages[messageIndex] : messages[messageIndex - archivedMessages.length];
        if (!message || message.role !== 'agent') return false;
        (message.runs ||= []).push(normalized);
        return true;
    }

    function finishRun(runId, outcome = {}) {
        const run = findRun(runId);
        if (!run) return false;
        // Once captured, a batch belongs to this attempt forever. Saving may
        // retry, but a later generation must use a separate run identity.
        if (run.mediaAssetKeys.length && Array.isArray(outcome.mediaAssetKeys)
            && JSON.stringify(normalizeAssetKeys(outcome.mediaAssetKeys)) !== JSON.stringify(run.mediaAssetKeys)) return false;
        const next = normalizeRun({ ...run, ...outcome, runId: run.runId, targetNodeId: run.targetNodeId });
        if (run.completionOrder) next.completionOrder = run.completionOrder;
        stampResultCompletion({ archivedMessages, messages }, next);
        Object.keys(run).forEach((key) => { delete run[key]; });
        Object.assign(run, next);
        return true;
    }

    function restore(value, options = {}) {
        const restoredSummary = value?.contextSummary === undefined || value?.contextSummary === ''
            ? ''
            : normalizeContextSummary(value.contextSummary);
        const restoredMessages = Array.isArray(value?.messages) ? value.messages.map(message => normalizeMessage(message, options)) : [];
        const restoredArchive = Array.isArray(value?.archivedMessages) ? value.archivedMessages.map(message => normalizeMessage(message, options)) : [];
        const restoredCompactedCount = value?.compactedMessageCount === undefined
            ? (restoredSummary ? restoredArchive.length : 0)
            : value.compactedMessageCount;
        if (!Number.isInteger(restoredCompactedCount) || restoredCompactedCount < 0
            || restoredCompactedCount > restoredArchive.length || (restoredCompactedCount > 0 && !restoredSummary)) {
            throw new Error('已压缩的归档消息数量无效。');
        }
        const totalMessages = restoredArchive.length + restoredMessages.length;
        const discarded = value?.discardedMessageCount;
        discardedMessageCount = Number.isSafeInteger(discarded) && discarded > 0 ? Math.min(discarded, totalMessages) : 0;
        const retainedArchive = restoredArchive.slice(discardedMessageCount);
        const restoredReferences = normalizeReferenceImages([
            ...(Array.isArray(value?.referenceImages) ? value.referenceImages : []),
            ...retainedArchive.flatMap((message) => message.referenceImages || []),
            ...restoredMessages.slice(Math.max(0, discardedMessageCount - restoredArchive.length))
                .flatMap((message) => message.referenceImages || [])
        ]);
        const restoredPlan = value?.previousPromptPlan
            ? normalizePromptPlan(value.previousPromptPlan)
            : normalizePromptPlan(latestPromptPlan(retainedArchive));
        creativeTask = restoreCreativeTask(value?.creativeTask);
        memory = typeof value?.memory === 'string' ? value.memory : '';
        contextSummary = restoredSummary;
        messages = restoredMessages;
        archivedMessages = restoredArchive;
        compactedMessageCount = restoredCompactedCount;
        referenceImages = restoredReferences;
        previousPromptPlan = restoredPlan;
        sizeSettings = Object.fromEntries(Object.entries(value?.sizeSettings || {}).filter(([id, settings]) => id && settings && typeof settings === 'object' && !Array.isArray(settings)).map(([id, settings]) => [id, sizeFields(settings)]));
        imageModelId = typeof value?.imageModelId === 'string' ? value.imageModelId.trim() : '';
        thinkingSettings = { chat: clone(value?.thinkingSettings?.chat || {}), image: clone(value?.thinkingSettings?.image || {}) };
        providerSettings = Object.fromEntries(['chat', 'image', 'search'].map(purpose => [purpose,
            Object.fromEntries(Object.entries(value?.providerSettings?.[purpose] || {}).filter(([id, provider]) => id && typeof provider === 'string'))]));
        setSearchSettings(value?.searchSettings);
        setDraft(value?.draft);
        chatModelId = typeof value?.chatModelId === 'string' ? value.chatModelId.trim() : '';
    }

    function snapshot() {
        const snapshot = { version: 1, memory, messages: copySnapshot(messages) };
        if (draft.text || draft.referenceImages.length) snapshot.draft = getDraft();
        if (chatModelId) snapshot.chatModelId = chatModelId;
        if (creativeTask) snapshot.creativeTask = copySnapshot(creativeTask);
        if (Object.values(providerSettings).some(settings => Object.keys(settings).length)) snapshot.providerSettings = copySnapshot(providerSettings);
        if (Object.keys(thinkingSettings.chat).length || Object.keys(thinkingSettings.image).length) snapshot.thinkingSettings = copySnapshot(thinkingSettings);
        if (searchSettings.mode !== 'auto' || searchSettings.modelId) snapshot.searchSettings = { ...searchSettings };
        if (imageModelId) snapshot.imageModelId = imageModelId;
        if (Object.keys(sizeSettings).length) snapshot.sizeSettings = copySnapshot(sizeSettings);
        if (contextSummary) {
            snapshot.contextSummary = contextSummary;
            snapshot.compactedMessageCount = compactedMessageCount;
        }
        if (archivedMessages.length) snapshot.archivedMessages = copySnapshot(archivedMessages);
        if (discardedMessageCount) snapshot.discardedMessageCount = discardedMessageCount;
        // Compaction may remove the last draft before a short follow-up. Keep
        // that complete draft separately only while no retained turn has one.
        if (previousPromptPlan && !messages.some((message) => message.promptPlan)) {
            snapshot.previousPromptPlan = copySnapshot(previousPromptPlan);
        }
        if (referenceImages.length) snapshot.referenceImages = copySnapshot(referenceImages);
        return snapshot;
    }

    function getMessages(start, end) {
        const split = archivedMessages.length;
        return copySnapshot([
            ...archivedMessages.slice(start, end),
            ...messages.slice(Math.max(0, start - split), Math.max(0, end - split))
        ]);
    }

    function getLatestPlanMessage(field) {
        const hasPlan = message => Boolean(message[field]);
        const current = messages.findLastIndex(hasPlan);
        if (current >= 0) return { index: archivedMessages.length + current, message: copySnapshot(messages[current]) };
        const archived = archivedMessages.findLastIndex(hasPlan);
        return archived >= 0 ? { index: archived, message: copySnapshot(archivedMessages[archived]) } : null;
    }

    function hasCanvasPlan(id) {
        return Boolean(id) && (messages.some(message => message.canvasPlan?.id === id)
            || archivedMessages.some(message => message.canvasPlan?.id === id));
    }

    function getContext(beforeIndex = archivedMessages.length + messages.length) {
        const context = [
            memory ? `工作流记忆：${memory}` : '',
            ...messages.slice(Math.max(0, discardedMessageCount - archivedMessages.length), Math.max(0, beforeIndex - archivedMessages.length)).map((message) => {
                const references = message.referenceImages?.length
                    ? ` [参考图：${message.referenceImages.map((image) => image.name).join('、')}]`
                    : '';
                return `${message.role === 'user' ? '用户' : 'Agent'}：${message.text}${references}`;
            })
        ].filter(Boolean).join('\n');
        const recentContext = context;
        return [contextSummary ? `上下文摘要：${contextSummary}` : '', recentContext].filter(Boolean).join('\n');
    }

    function getReferenceImages(beforeIndex = archivedMessages.length + messages.length) {
        return clone(normalizeReferenceImages([
            ...referenceImages,
            ...messages.slice(Math.max(0, discardedMessageCount - archivedMessages.length), Math.max(0, beforeIndex - archivedMessages.length))
                .flatMap((message) => message.referenceImages || [])
        ]));
    }

    // Display snapshots do not become pending or historical model attachments.
    function updateContextImages(messageIndex, images) {
        const message = [...archivedMessages, ...messages][messageIndex];
        if (!message || message.role !== 'user') return false;
        message.contextImages = normalizeReferenceImages(images);
        return true;
    }

    function updateReferenceDescription(messageIndex, imageIndex, description) {
        const message = [...archivedMessages, ...messages][messageIndex];
        const image = message?.referenceImages?.[imageIndex];
        if (!image) return false;
        const key = getPromptAgentReferenceKey(image);
        const value = String(description || '').trim().slice(0, 2000);
        for (const item of [
            ...referenceImages,
            ...archivedMessages.flatMap(entry => entry.referenceImages || []),
            ...messages.flatMap(entry => entry.referenceImages || [])
        ]) {
            if (getPromptAgentReferenceKey(item) === key) item.description = value;
        }
        return true;
    }

    function getCompactionContext(beforeIndex = archivedMessages.length + messages.length) {
        const context = snapshot();
        delete context.draft;
        const archive = context.archivedMessages || [];
        // The saved transcript stays intact. Requests see only the retained
        // turns, with summarized turns available as reference metadata.
        context.messages = [...archive.slice(Math.max(compactedMessageCount, discardedMessageCount), beforeIndex),
            ...context.messages.slice(Math.max(0, discardedMessageCount - archive.length), Math.max(0, beforeIndex - archive.length))];
        context.archivedMessages = archive.slice(discardedMessageCount, compactedMessageCount);
        if (discardedMessageCount) context.messageOffset = discardedMessageCount;
        return context;
    }

    function discardContextBefore(messageCount) {
        if (!Number.isSafeInteger(messageCount) || messageCount < discardedMessageCount) return;
        discardedMessageCount = Math.max(discardedMessageCount, Math.min(messageCount, archivedMessages.length + messages.length));
        memory = '';
        contextSummary = '';
        compactedMessageCount = 0;
        previousPromptPlan = null;
        referenceImages = [];
    }

    function getImageModelId() {
        return imageModelId;
    }

    function setImageModelId(value) {
        const next = typeof value === 'string' ? value.trim() : '';
        if (next === imageModelId) return false;
        imageModelId = next;
        return true;
    }

    function compact(summary) {
        // Validate and prepare replacement state before touching live history.
        const normalizedSummary = normalizeContextSummary(summary);
        const retained = [...archivedMessages, ...messages].slice(discardedMessageCount);
        const preservedPlan = normalizePromptPlan(latestPromptPlan(retained) || previousPromptPlan);
        const preservedReferences = getReferenceImages();
        const preservedArchive = [...archivedMessages, ...messages];
        contextSummary = normalizedSummary;
        memory = '';
        messages = [];
        archivedMessages = preservedArchive;
        compactedMessageCount = preservedArchive.length;
        previousPromptPlan = preservedPlan;
        referenceImages = preservedReferences;
    }

    function removeNodeReferences(nodeIds) {
        const removed = new Set(nodeIds);
        let changed = false;
        const prune = (images, keepSnapshots = false) => {
            const next = images.filter((image) => !removed.has(image.sourceNodeId) || (keepSnapshots || image.visualReviewTarget || image.visualReviewReference) && hasKeyedCanvasSnapshot(image));
            changed ||= next.length !== images.length;
            return next;
        };
        const prunePlan = (plan) => {
            if (Array.isArray(plan?.referenceImages)) plan.referenceImages = prune(plan.referenceImages, true);
        };
        referenceImages = prune(referenceImages, true);
        draft.referenceImages = prune(draft.referenceImages);
        for (const message of [...messages, ...archivedMessages]) {
            if (Array.isArray(message.referenceImages)) message.referenceImages = prune(message.referenceImages, true);
            if (Array.isArray(message.contextImages)) message.contextImages = prune(message.contextImages);
            prunePlan(message.promptPlan);
        }
        prunePlan(previousPromptPlan);
        return changed;
    }

    function clear() {
        setDraft(null);
        creativeTask = null;
        memory = '';
        contextSummary = '';
        messages = [];
        archivedMessages = [];
        compactedMessageCount = 0;
        discardedMessageCount = 0;
        referenceImages = [];
        previousPromptPlan = null;
    }

    function setSearchSettings(value = {}) {
        searchSettings = { mode: value?.mode === 'off' ? 'off' : 'auto', modelId: typeof value?.modelId === 'string' ? value.modelId.trim() : '' };
    }

    const getThinking = (purpose, modelId) => clone(thinkingSettings[purpose]?.[modelId] || null) || undefined;
    const getProvider = (purpose, modelId) => providerSettings[purpose]?.[modelId] || '';
    const setProvider = (purpose, modelId, value) => {
        if (!modelId || !providerSettings[purpose] || typeof value !== 'string') return;
        if (value) providerSettings[purpose][modelId] = value; else delete providerSettings[purpose][modelId];
    };
    const setThinking = (purpose, modelId, value) => { if (!modelId || !thinkingSettings[purpose]) return; if (value) thinkingSettings[purpose][modelId] = clone(value); else delete thinkingSettings[purpose][modelId]; };
    const getSize = modelId => clone(sizeSettings[modelId] || {});
    const setSize = (modelId, value) => { if (!modelId) return; const next = sizeFields(value); if (Object.keys(next).length) sizeSettings[modelId] = next; else delete sizeSettings[modelId]; };
    return { getCreativeTask: () => clone(creativeTask), setCreativeTask: value => { creativeTask = restoreCreativeTask(value); },
        getConfirmedCreativeRequest: (message, beforeIndex) => copySnapshot(findConfirmedCreativeRequest(message, messages, archivedMessages, beforeIndex)),
        getLatestMessageIndex: () => archivedMessages.length + messages.length - 1,
        getMessages, getLatestPlanMessage,
        discardContextBefore,
        getSize, setSize, getProvider, setProvider, getThinking, setThinking, setDraft, getDraft, getChatModelId: () => chatModelId, setChatModelId: value => { chatModelId = typeof value === 'string' ? value.trim() : ''; }, append, getMessage, bindPromptPlanTarget, beginRun, finishRun, getRun, getRuns, restore, snapshot, getContext, getReferenceImages, updateContextImages, updateReferenceDescription, getCompactionContext, getImageModelId, setImageModelId, compact, clear, removeNodeReferences,
        upgradePromptPlan: (index, plan) => {
            const message = [...archivedMessages, ...messages][index];
            if (!message?.promptPlan || message.runs?.some(run => run.status === 'running')) return false;
            message.canvasPlan = clone(plan); delete message.promptPlan; return true;
        },
        updatePromptPlan: (index, plan) => {
            const message = [...archivedMessages, ...messages][index];
            if (!message?.promptPlan || message.runs?.some(run => run.status === 'running')) return false;
            message.promptPlan = clone(plan); return true;
        },
        updateCanvasPlan: (id, plan) => {
            const message = [...archivedMessages, ...messages].find(item => item.canvasPlan?.id === id);
            if (!message) return false;
            message.canvasPlan = clone(plan); return true;
        },
        updateProposalGroup: (id, group) => {
            const message = [...archivedMessages, ...messages].find(item => item.proposalGroup?.id === id);
            if (!message) return false;
            message.proposalGroup = clone(group); return true;
        },
        hasCanvasPlan, getSearchSettings: () => ({ ...searchSettings }), setSearchSettings };
}
