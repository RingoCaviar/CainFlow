import { validateRemoteSeedreamLayerSource } from './seedream-layers.js';
import { validateRemoteSeedreamTransparency } from './seedream-editing.js';
import { sanitizeRequestUrl } from '../../services/api-client.js';
import './protocols/seedream.js';
import { protocolCatalog } from '../model-api/index.js';
import { buildSeedreamRequest, imageVariantId } from './seedream.js';
import { getProtocolSnapshot } from './protocols/index.js';
import { resolveDeclarativeProtocolVariant } from './protocols/declarative-protocol-schema.js';
import { buildVisualStylePrompt, resolveVisualStyle } from '../visual-style/visual-style.js';
import { getPrimaryImageInput, getPrimaryTextInput } from './execution-data-utils.js';
import { resolveImageRequestSize } from './image-generation-size.js';
import { checkModelFileAttachments, FILE_ATTACHMENTS_PORT, previewFileAttachments } from './model-file-attachments.js';
import { planGenerationInputs, prepareImageFiles } from './media-input-plan.js';
import {
    buildGoogleImageRequest, buildNewApiAsyncImageRequest, buildOpenAiImageRequest,
    buildTtapiImageRequest, buildTtapiOpenAiImageRequest, getEffectiveProtocol, getOpenAiReferenceImages, resolveProviderUrl
} from './provider-request-utils.js';
import { appendReferenceDescriptions } from './reference-image-description.js';
import { applyThinking, resolveThinking } from './thinking-config.js';

const credentialField = /^(?:key|(?:x-|tt-)?api[_-]?key|(?:access[_-]?)?token|authorization|(?:set-)?cookie)$/i;

function previewUrl(url) {
    return sanitizeRequestUrl(url)
        .replace(/^(https?:\/\/)[^/?#]*@/i, '$1[REDACTED]@')
        .replace(/([?&])([^=&#]+)=([^&#\s"'<>]*)/g, (entry, separator, field) =>
            credentialField.test(field) ? `${separator}${field}=[REDACTED]` : entry);
}

function redactPreviewCredentials(value) {
    if (typeof value === 'string' && /^https?:\/\//i.test(value)) return previewUrl(value);
    if (Array.isArray(value)) return value.map(redactPreviewCredentials);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
        [key, credentialField.test(key) ? '[REDACTED]' : redactPreviewCredentials(item)]));
}

export function buildImageRequestPrompt({ state, nodeId, settings, inputs, style = resolveVisualStyle(state, nodeId, inputs) }) {
    const { prompt, systemPrompt } = settings.protocolParams || {};
    const parts = [getPrimaryTextInput(inputs.prompt) || prompt || settings.prompt,
        getPrimaryTextInput(inputs.camera_prompt), buildVisualStylePrompt(style, { lettering: true })]
        .map(value => String(value || '').trim()).filter(Boolean);
    const combined = appendReferenceDescriptions(parts.join('\n\n'), state, nodeId);
    return [String(systemPrompt || '').trim(), combined].filter(Boolean).join('\n');
}

export function createImageRequestPlan({ model, provider, settings, prompt, inputs, thinking, referenceFirst }) {
    const fileInput = inputs[FILE_ATTACHMENTS_PORT];
    const files = Array.isArray(fileInput) ? fileInput : fileInput ? [fileInput] : [];
    const mediaPlan = planGenerationInputs({ kind: 'image', model, provider, prompt, inputs, settings, files });
    const original = { inputs, settings, model, provider };
    const signature = () => JSON.stringify([original.inputs, original.settings, model.modelId, model.protocol,
        model.providerModelId, model.protocolId, model.mediaProfiles, provider.id, provider.endpoint, provider.modelAccess]);
    const initial = signature();
    function verify() {
        if (signature() !== initial) throw Error('媒体输入、配置或授权已变化，请重新预览。');
    }
    inputs = structuredClone(inputs);
    settings = structuredClone(settings);
    const size = mediaPlan.request.output.size;
    if (size.mode === 'preset') settings.resolution = size.value;
    const protocol = getEffectiveProtocol(model, provider);
    const asyncImage = protocol === 'newapi-image-async';
    const thinkingOptions = { model, provider, task: 'image', protocol };
    // Validate before reading attachments or replacing any previous result.
    resolveThinking(thinkingOptions, thinking);
    const variantId = imageVariantId(model, protocol);
    const { aspect, resolution } = resolveImageRequestSize({ ...settings, modelId: variantId, protocol });
    const url = resolveProviderUrl(provider, model, 'image', { inputs, action: asyncImage ? 'create' : undefined });
    const jsonImage = protocolCatalog.imageBody(model, provider, {
        prompt, resolution: settings.resolution, aspect: settings.aspect, pixels: resolution,
        images: getOpenAiReferenceImages(inputs), mask: getPrimaryImageInput(inputs.mask),
        parameters: { ...settings.protocolParams, ...inputs.params }
    });
    const edit = !jsonImage && protocol === 'openai' && /\/images\/edits\/?(?:$|[?#])/i.test(url);
    const maskData = edit ? getPrimaryImageInput(inputs.mask) : '';
    const mask = maskData ? { data: maskData, name: 'mask.png', size: 0, type: '' } : null;
    const { quality, moderation, background, search: searchEnabled, protocolParams } = settings;
    const parameters = { modelCfg: model, prompt, resolution, aspect, inputs, quality, moderation, background,
        searchEnabled, protocolParams, protocol, url, edit, mask };
    let seedreamBody;
    if (protocol === 'seedream') {
        const snapshot = getProtocolSnapshot(protocol);
        if (snapshot?.executionBlockedReason) throw new Error(snapshot.executionBlockedReason);
        const resolved = resolveDeclarativeProtocolVariant(snapshot, variantId);
        seedreamBody = buildSeedreamRequest({ model, variantId, prompt, resolution, images: getOpenAiReferenceImages(inputs),
            parameters: resolved.configuration.parameters, values: protocolParams });
    }

    function buildBody(attachments = []) {
        verify();
        if (jsonImage) return structuredClone(jsonImage);
        if (seedreamBody) return seedreamBody;
        if (asyncImage) return buildNewApiAsyncImageRequest(parameters);
        let body;
        switch (protocol) {
            case 'google':
                body = buildGoogleImageRequest({ ...parameters, modelId: variantId, referenceFirst, attachments });
                break;
            case 'ttapi':
                body = buildTtapiImageRequest(parameters);
                break;
            case 'ttapi-openai':
                body = buildTtapiOpenAiImageRequest(parameters);
                break;
            default:
                body = buildOpenAiImageRequest(parameters);
        }
        applyThinking(body, thinkingOptions, thinking);
        return protocolCatalog.encodeMedia(model, body);
    }

    function preview() {
        const metadata = previewFileAttachments(files);
        const uploads = mediaPlan.steps.filter(step => step.action === 'upload');
        uploads.forEach((step, i) => { metadata[i].fileUri = step.placeholder; });
        let note = edit ? '该节点实际发送时会把参考图转换为 multipart/form-data 文件字段。' : '';
        let requestBody;
        try {
            checkModelFileAttachments(files, { task: 'image', protocol });
            // Metadata-only parts let the encoder apply the same compatibility rules without opening a file.
            requestBody = buildBody(metadata);
        } catch (error) {
            if (!error?.fileImportFailure || !files.length) throw error;
            note = error.message;
            requestBody = buildBody();
        }
        return {
            protocol, method: 'POST', url: previewUrl(url),
            contentType: edit ? 'multipart/form-data' : 'application/json', note,
            requestBody: redactPreviewCredentials(metadata.length ? { ...requestBody, attachments: metadata } : requestBody)
        };
    }

    return {
        mediaPlan, protocol, asyncImage, edit, url, buildBody, preview,
        // Synchronous generation can hold headers until the entire image is ready.
        firstByteTimeoutMs: asyncImage ? undefined : 180_000,
        async readAttachments(options = {}) {
            verify();
            await validateRemoteSeedreamLayerSource(seedreamBody, options.readImage, options.signal);
            await validateRemoteSeedreamTransparency(seedreamBody, variantId, options.readImage, options.signal);
            const attachments = await prepareImageFiles(mediaPlan, files, provider, protocol, options);
            verify();
            return attachments;
        }
    };
}
