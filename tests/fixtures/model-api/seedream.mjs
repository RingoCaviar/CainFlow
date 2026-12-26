import { buildSeedreamRequest, imageVariantId } from '../../../js/features/execution/seedream.js';
import { consumeSeedreamResults, createSeedreamRunResults } from '../../../js/features/execution/seedream-group-response.js';
import { getProtocolSnapshot } from '../../../js/features/execution/protocols/index.js';
import { resolveDeclarativeProtocolVariant } from '../../../js/features/execution/protocols/declarative-protocol-schema.js';
import { extractImageResult } from '../../../js/features/execution/provider-request-utils.js';
import '../../../js/features/execution/protocols/seedream.js';

// Encode or decode an archived Seedream exchange independently of the new-request catalog.
export function archivedSeedreamBody(model, values, images = [], resolution = '', prompt = '') {
    const variantId = imageVariantId(model, 'seedream');
    const { configuration } = resolveDeclarativeProtocolVariant(getProtocolSnapshot('seedream'), variantId);
    return buildSeedreamRequest({ model, variantId, prompt, resolution, images, parameters: configuration.parameters, values });
}

export function seedreamDelivery(model) {
    const stored = [];
    let members = [];
    const run = createSeedreamRunResults(image => {
        const asset = 'media:' + image.split(',')[1];
        stored.push(asset);
        return asset;
    }, update => { members = update; });
    return {
        stored,
        get members() { return members; },
        async consume(response, body, readRemote) {
            return consumeSeedreamResults(response, body, {
                ...run.beginRequest(),
                modelId: imageVariantId(model, 'seedream'),
                async resolveImage(item) {
                    const image = extractImageResult({}, { data: [item] }, model, body.layer_decomposition && item.z_index > 0 ? 'png' : body.output_format);
                    return image.dataUrl || readRemote?.(image.url);
                }
            });
        }
    };
}
