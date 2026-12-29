import { validateRemoteSeedreamLayerSource } from './seedream-layers.js';
import { validateRemoteSeedreamTransparency } from './seedream-editing.js';
import { sanitizeRequestUrl } from '../../services/api-client.js';
import './protocols/seedream.js';
import { createImageEncoding } from '../model-api/index.js';
import { getProtocolSnapshot } from './protocols/index.js';
import { resolveDeclarativeProtocolVariant } from './protocols/declarative-protocol-schema.js';
import { buildVisualStylePrompt, resolveVisualStyle } from '../visual-style/visual-style.js';
import { getPrimaryTextInput } from './execution-data-utils.js';
import { checkModelFileAttachments, FILE_ATTACHMENTS_PORT, previewFileAttachments } from './model-file-attachments.js';
import { prepareImageFiles } from './media-input-plan.js';
import { getEffectiveProtocol, getProtocolReferenceImageConfig } from './provider-request-utils.js';
import { appendReferenceDescriptions } from './reference-image-description.js';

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
    const selected = getEffectiveProtocol(model, provider);
    const { mediaPlan, protocol, asyncImage, edit, url, buildBody, verify, seedreamBody, variantId,
        buildEditForm, describeEdit, decodeResult } = createImageEncoding({
        model, provider, settings, prompt, inputs, thinking, referenceFirst, files, protocol: selected,
        referenceConfig: selected === 'ttapi-openai' ? getProtocolReferenceImageConfig(selected) : undefined,
        resolveSeedreamParameters(variantId) {
            const snapshot = getProtocolSnapshot(selected);
            if (snapshot?.executionBlockedReason) throw new Error(snapshot.executionBlockedReason);
            const resolved = resolveDeclarativeProtocolVariant(snapshot, variantId);
            return resolved.configuration.parameters;
        }
    });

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
        mediaPlan, protocol, asyncImage, edit, url, buildBody, preview, buildEditForm, describeEdit, decodeResult,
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
