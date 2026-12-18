import { projectAgentSearch, getSummarySearchSources } from './prompt-agent-search-data.js';
import { projectCanvasPlan } from './prompt-agent-canvas-plan.js';
import { collectSharedCanvasNotes } from './prompt-agent-canvas-context.js';
import { readImageSize } from './prompt-agent-image-tokens.js';

function isImageSource(source, protocol) {
    return typeof source === 'string' && (/^data:image\/[^;]+;base64,/i.test(source)
        || (protocol !== 'google' && /^https:\/\//i.test(source)));
}

function findReferenceImageId(images, image) {
    return (image.referenceId && images.find(entry => entry.reference.referenceId === image.referenceId)?.imageId)
        || images.find(entry => entry.source === image.dataUrl)?.imageId || null;
}

function projectHistory(conversation, images) {
    const history = [];
    const omitted = Boolean(conversation?.messageOffset);
    const messages = Array.isArray(conversation?.messages) ? conversation.messages.map((message, index) => ({
        ...message, messageNumber: (conversation.messageOffset || 0) + (conversation.archivedMessages?.length || 0) + index + 1
    })) : [];
    if (conversation?.previousPromptPlan && !messages.some((message) => message.promptPlan)) {
        messages.unshift({ role: 'agent', text: '压缩前保留的上一版草稿，未确认已应用。', promptPlan: conversation.previousPromptPlan });
    }
    for (const message of messages.slice().reverse()) {
        const content = JSON.stringify({
            messageNumber: message.messageNumber,
            message: String(message.text || ''),
            ...(message.search ? { search: projectAgentSearch(message.search) } : {}),
            ...(message.intent ? { intent: message.intent } : {}),
            ...(message.choices?.length ? { choices: message.choices } : {}),
            ...(message.choiceAnswer ? { choiceAnswer: message.choiceAnswer } : {}),
            ...(message.canvasPlan ? { canvasPlan: projectCanvasPlan(message.canvasPlan) } : {}),
            ...(message.promptPlan ? { promptPlan: {
                targetNodeId: message.promptPlan.targetNodeId || null,
                prompt: message.promptPlan.prompt,
                negativePrompt: message.promptPlan.negativePrompt,
                parameters: message.promptPlan.parameters || {},
                referenceImages: (message.promptPlan.referenceImages || []).map((image) => ({
                    name: image.name, description: image.description, role: image.role, purpose: image.purpose, sourceNodeId: image.sourceNodeId,
                    imageId: images.find((entry) => entry.source === image.dataUrl || (image.referenceId && entry.reference.referenceId === image.referenceId))?.imageId || null
                }))
            } } : {}),
            ...(message.referenceImages?.length ? { referenceImages: message.referenceImages.map((image, index) => ({
                referenceNumber: index + 1,
                name: image.name,
                ...(image.mentionToken ? { mentionToken: image.mentionToken } : {}),
                ...(image.description ? { description: image.description } : {}),
                imageId: findReferenceImageId(images, image)
            })) } : {})
        });
        history.unshift({ role: message.role === 'agent' ? 'assistant' : 'user', content });
    }
    // A compressed conversation may begin with the latest draft. Keep it.
    if (history[0]?.role === 'assistant') {
        history.unshift({ role: 'user', content: '以下是当前工作流保留的对话片段，更早的请求已省略。' });
    }
    return { history, omitted };
}

export function createPromptAgentInput({
    message = '', confirmedNewTask = false, taskConfirmationRetry = false, choiceAnswer = null, context = null, conversation = null, workflowMemory = '', sizeSettings = {}, imageSizeCapabilities = null,
    imageParameterCapabilities = null, referenceImages = [], workflowReferenceImages = [], model, searchAllowed = true, searchContext = null, canvasContext = null, canvasReads = [], canvasBatchScope = null, canvasPlanRetry = null
} = {}) {
    const images = [];
    const bySource = new Map();
    const sizes = new Map();
    const addImage = (image, origin, connectedToNode = false, referenceNumber = null) => {
        const sources = image.dataUrl ? [image.dataUrl] : (image.images?.length ? image.images : Array(Math.max(1, image.assetKeys?.length || 0)).fill(null));
        sources.forEach((source, index) => {
            let key = source || image.referenceId || `${image.sourceNodeId || ''}:${image.sourcePort || ''}:${image.name || ''}:${index}`;
            if (image.sourceNodeId && (connectedToNode || origin === '节点生成结果' || Number.isInteger(image.sourceImageIndex))) {
                key = JSON.stringify([image.sourceNodeId, image.sourcePort || 'image', image.sourceImageIndex ?? index,
                    image.assetKey || image.assetKeys?.[index] || source || image.referenceId || '']);
            }

            const existing = bySource.get(key);
            // Two equal-pixel outputs still occupy two user-visible batch slots.
            if (image.latestResult && existing?.latestResult && existing.runId === image.runId
                && existing.resultNumber !== image.resultNumber) key = `${key}\0${image.runId}:${image.resultNumber}`;
            let entry = bySource.get(key);
            if (!entry) {
                if (source && !sizes.has(source)) sizes.set(source, readImageSize(source));
                entry = {
                    imageId: `image-${images.length + 1}`,
                    ...(image.sourceNodeId ? { sourceNodeId: image.sourceNodeId, sourcePort: image.sourcePort || 'image', sourceImageIndex: image.sourceImageIndex ?? index } : {}),
                    name: image.name || `${origin} ${images.length + 1}`,
                    ...((image.descriptions?.[index] || (index === 0 ? image.description : ''))
                        ? { description: image.descriptions?.[index] || (index === 0 ? image.description : '') } : {}),
                    origins: [],
                    ...(image.selectedOnCanvas ? { selectedOnCanvas: true } : {}),
                    ...(image.runId ? { runId: image.runId, resultNumber: image.resultNumber, messageNumber: image.messageNumber, prompt: image.prompt } : {}),
                    connectedToNode: false,
                    visionAvailable: model?.capabilities?.imageInput !== false && isImageSource(source, model?.protocol),
                    ...(!image.referenceUnavailable ? sizes.get(source) : null),
                    reference: { ...image, ...(source ? { dataUrl: source } : {}), sourceImageIndex: image.sourceImageIndex ?? index },
                    source
                };
                images.push(entry);
                bySource.set(key, entry);
            }
            if (image.runId) {
                entry.resultSources ||= [];
                if (!entry.resultSources.some(item => item.runId === image.runId && item.resultNumber === image.resultNumber)) {
                    entry.resultSources.push({ runId: image.runId, resultNumber: image.resultNumber, messageNumber: image.messageNumber });
                }
                if (image.latestResult || !entry.runId) {
                    Object.assign(entry, { runId: image.runId, resultNumber: image.resultNumber,
                        messageNumber: image.messageNumber, prompt: image.prompt,
                        latestResult: Boolean(image.latestResult), reference: { ...image, ...(source ? { dataUrl: source } : {}), sourceImageIndex: image.sourceImageIndex ?? index } });
                }
            }
            if (!entry.origins.includes(origin)) entry.origins.push(origin);
            const description = image.descriptions?.[index] || (index === 0 ? image.description : '');
            if (!entry.description && description) entry.description = description;
            entry.connectedToNode ||= connectedToNode;
            if (referenceNumber !== null) {
                entry.referenceNumbers ||= [];
                entry.referenceNumbers.push(referenceNumber);
                if (image.mentionToken) {
                    entry.mentionTokens ||= [];
                    entry.mentionTokens.push(image.mentionToken);
                }
            }
        });
    };
    referenceImages.forEach((image, index) => addImage(image, '本轮附件', false, index + 1));
    (context?.referenceImages || []).forEach((image) => addImage(image, '节点输入', true));
    (context?.outputImages || []).forEach((image) => addImage(image, '节点生成结果'));
    workflowReferenceImages.forEach((image) => addImage(image, image.contextOrigin || '历史附件'));
    const media = [];
    const mediaIndices = new Map();
    const imageCatalog = images.map(({ source, reference, ...entry }) => {
        if (entry.visionAvailable) {
            if (!mediaIndices.has(source)) { media.push({ type: 'image', url: source }); mediaIndices.set(source, media.length); }
            entry.attachmentIndex = mediaIndices.get(source);
        }
        return entry;
    });
    const { history, omitted } = projectHistory(conversation, images);
    const sharedNotes = collectSharedCanvasNotes(canvasContext?.notes, canvasContext?.groups);
    const input = {
        canvas: canvasContext?.summary || null,
        ...(sharedNotes.notes.length ? { sharedCanvasNotes: sharedNotes.notes } : {}),
        ...(sharedNotes.truncated ? { sharedCanvasNotesTruncated: true } : {}),
        creativeTask: conversation?.creativeTask || null,
        ...(confirmedNewTask ? { confirmedNewTask: true } : {}),
        ...(taskConfirmationRetry ? { taskConfirmationRetry: true } : {}),
        ...(choiceAnswer ? { choiceAnswer } : {}),
        canvasReads,
        ...(canvasBatchScope ? { canvasBatchScope } : {}),
        ...(canvasPlanRetry ? { canvasPlanRetry: { reason: canvasPlanRetry.reason } } : {}),
        previousCanvasPlan: conversation?.messages?.some(turn => turn.canvasPlan) ? null : projectCanvasPlan((conversation?.archivedMessages || []).findLast(turn => turn.canvasPlan)?.canvasPlan),
        searchAllowed,
        searchContext: projectAgentSearch(searchContext),
        earlierSearchSources: getSummarySearchSources(conversation),
        currentNode: context ? {
            nodeId: context.nodeId,
            prompt: context.prompt || '',
            negativePrompt: context.negativePrompt || '',
            parameters: context.parameters || {},
            parameterSchema: context.parameterSchema || {},
            model: context.model || null
        } : null,
        contextSummary: String(conversation?.contextSummary || ''),
        workflowMemory: String(conversation?.memory ?? workflowMemory),
        ...(imageSizeCapabilities ? { imageSizeCapabilities } : {}),
        ...(imageParameterCapabilities ? { imageParameterCapabilities } : {}),
        ...(Object.keys(sizeSettings).length ? { imageSizeDefaults: sizeSettings } : {}),
        // Keep the user's per-message image numbering without resending any
        // archived dialogue. Pixel attachments are resolved by the catalog.
        earlierReferenceTurns: (conversation?.archivedMessages || []).flatMap((turn, index) => (
            turn.referenceImages?.length ? [{
                messageNumber: (conversation.messageOffset || 0) + index + 1,
                referenceImages: turn.referenceImages.map((image, referenceIndex) => ({
                    referenceNumber: referenceIndex + 1,
                    name: image.name,
                    ...(image.mentionToken ? { mentionToken: image.mentionToken } : {}),
                    ...(image.description ? { description: image.description } : {}),
                    imageId: findReferenceImageId(images, image)
                }))
            }] : []
        )),
        historyOmitted: omitted,
        images: imageCatalog,
        latestResultImageIds: images.filter(image => image.latestResult).map(image => image.imageId),
        userRequest: String(message || '').trim() || '本轮只提供了图片，请结合对话确定用途；用途不明时询问。'
    };
    return {
        messages: [...history, { role: 'user', content: JSON.stringify(input) }],
        media,
        images
    };
}
