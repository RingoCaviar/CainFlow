import { protocolCatalog } from '../protocols/catalog.js';

export const OPENAI_GIF_FRAME_PARAMETERS = {
    frame_count: { min: 2, max: 16, defaultValue: 9 },
    frame_duration_ms: { min: 20, max: 2000, defaultValue: 200 }
};

// Request and preview share the protocol's options, including relays with private model aliases.
const OPENAI_IMAGE_PARAMETERS = {
    sizeProfile: 'flexible', maxReferences: 16, supportsMarkup: true,
    qualities: protocolCatalog.get('openai').parameters.quality,
    moderations: protocolCatalog.get('openai').parameters.moderation,
    backgrounds: protocolCatalog.get('openai').parameters.background,
    outputFormats: ['png', 'jpeg', 'webp', 'gif', 'svg'],
    inputFidelities: ['low', 'high'], styles: ['vivid', 'natural'],
    responseFormats: ['url', 'b64_json'], complexities: ['low', 'medium', 'high']
};

export function getOpenAiImageCapabilities() {
    return OPENAI_IMAGE_PARAMETERS;
}
