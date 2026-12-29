import { protocolCatalog } from '../protocols/catalog.js';
import { decodeImageResult } from '../responses/image.js';
import { planGenerationInputs, resolveProviderUrl } from './generation.js';
import { buildOpenAiImageEditFormData, describeImageEdit } from './image-edit.js';
import { getOpenAiReferenceImages, normalizeImageList } from './inputs.js';
import { buildSeedreamRequest, imageVariantId } from './seedream.js';
import { resolveImageRequestSize } from './image-generation-size.js';
import { applyThinking, resolveThinking } from '../profiles/thinking-config.js';
import { buildGoogleImageRequest } from './google-image.js';
import {
    buildNewApiAsyncImageRequest, buildOpenAiImageRequest, buildTtapiImageRequest, buildTtapiOpenAiImageRequest
} from './openai-image.js';

export function createImageEncoding({
    model, provider, settings = {}, prompt, inputs = {}, thinking, referenceFirst, files = [],
    protocol = model.protocol, resolveSeedreamParameters, referenceConfig
}, protocols = protocolCatalog) {
    const mediaPlan = planGenerationInputs({ kind: 'image', model, provider, prompt, inputs, settings, files }, protocols);
    const original = { inputs, settings };
    const signature = () => JSON.stringify([original.inputs, original.settings, model.modelId, model.protocol,
        model.providerModelId, model.providerId, model.taskType, model.protocolId, model.protocolVersion, model.mediaProfiles,
        provider.id, provider.endpoint, provider.autoComplete, provider.modelAccess]);
    const initial = signature();
    function verify() {
        if (signature() !== initial) throw Error('媒体输入、配置或授权已变化，请重新预览。');
    }
    inputs = structuredClone(inputs);
    settings = structuredClone(settings);
    const size = mediaPlan.request.output.size;
    if (size.mode === 'preset') settings.resolution = size.value;
    const asyncImage = protocol === 'newapi-image-async';
    const thinkingOptions = { model, provider, task: 'image', protocol };
    // Validate before reading attachments or replacing any previous result.
    resolveThinking(thinkingOptions, thinking);
    const variantId = imageVariantId(model, protocol);
    const { aspect, resolution } = resolveImageRequestSize({ ...settings, modelId: variantId, protocol });
    const url = resolveProviderUrl(provider, model, 'image', { inputs, action: asyncImage ? 'create' : undefined }, protocols);
    const images = getOpenAiReferenceImages(inputs);
    const primaryMask = normalizeImageList(inputs.mask)[0] || '';
    const jsonImage = protocols.imageBody(model, provider, {
        prompt, resolution: settings.resolution, aspect: settings.aspect, pixels: resolution,
        images, mask: primaryMask,
        parameters: { ...settings.protocolParams, ...inputs.params }
    });
    const definition = protocols.media(model, provider, 'image');
    const mapping = definition.request;
    const edit = !jsonImage && protocol === 'openai' && (
        (definition.edit && definition.edit !== definition.path && images.length > 0) ||
        /\/images\/edits\/?(?:$|[?#])/i.test(url));
    const maskData = edit ? primaryMask : '';
    const mask = maskData ? { data: maskData, name: 'mask.png', size: 0, type: '' } : null;
    const { quality, moderation, background, search: searchEnabled, protocolParams } = settings;
    const parameters = { modelCfg: model, prompt, resolution, aspect, inputs, quality, moderation, background,
        searchEnabled, protocolParams, protocol, url, edit, mask };
    let seedreamBody;
    if (protocol === 'seedream') {
        seedreamBody = buildSeedreamRequest({ model, variantId, prompt, resolution, images,
            parameters: resolveSeedreamParameters(variantId), values: protocolParams });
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
                body = buildTtapiOpenAiImageRequest({ ...parameters, referenceConfig });
                break;
            default:
                body = buildOpenAiImageRequest(parameters);
        }
        applyThinking(body, thinkingOptions, thinking);
        return protocols.encodeMedia(model, body);
    }
    function buildEditForm(body, readImage) {
        return buildOpenAiImageEditFormData(body, inputs, model.modelId, readImage, mapping);
    }
    function decodeResult(result, body) {
        // The response may omit its format. Use the field actually sent by this protocol.
        return decodeImageResult(result, { modelId: variantId }, body[mapping.output_format ?? 'output_format'], protocol);
    }

    return {
        mediaPlan, protocol, asyncImage, edit, url, buildBody, verify, seedreamBody, variantId, buildEditForm, decodeResult,
        describeEdit: body => describeImageEdit(body, inputs, model.modelId, mapping)
    };
}
