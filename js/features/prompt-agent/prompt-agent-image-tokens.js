import { readImageSize } from '../model-api/index.js';
export { readImageSize, readImageSizeBytes } from '../model-api/index.js';

export function measureImageTokens(url, modelId = '') {
    const size = readImageSize(url);
    const patchMultiplier = /^gpt-4\.1-mini(?:-|$)/.test(modelId) ? 1.62
        : /^gpt-4\.1-nano(?:-|$)/.test(modelId) ? 2.46 : /^o4-mini(?:-|$)/.test(modelId) ? 1.72 : null;
    if (patchMultiplier) {
        if (!size) return { tokens: Math.ceil(1536 * patchMultiplier), estimated: true };
        let { width, height } = size;
        if (Math.ceil(width / 32) * Math.ceil(height / 32) > 1536) {
            const shrink = Math.sqrt(1536 * 32 * 32 / (width * height));
            width *= shrink; height *= shrink;
            const align = Math.min(Math.floor(width / 32) / (width / 32), Math.floor(height / 32) / (height / 32));
            width *= align; height *= align;
        }
        return { tokens: Math.ceil(Math.min(1536, Math.ceil(width / 32) * Math.ceil(height / 32)) * patchMultiplier), estimated: false };
    }
    const mini = /^gpt-4o-mini(?:-|$)/.test(modelId);
    const tiled = mini || /^gpt-4o(?:-|$)|^gpt-4\.1(?:-\d|$)|^gpt-4-turbo(?:-|$)/.test(modelId);
    if (tiled) {
        const base = mini ? 2833 : 85, tile = mini ? 5667 : 170;
        if (!size) return { tokens: base + 16 * tile, estimated: true };
        let { width, height } = size;
        const fit = Math.min(1, 2048 / Math.max(width, height));
        width *= fit; height *= fit;
        const scale = Math.min(1, 768 / Math.min(width, height));
        width = Math.floor(width * scale); height = Math.floor(height * scale);
        return { tokens: base + tile * Math.ceil(width / 512) * Math.ceil(height / 512), estimated: false };
    }
    // Explicit reserve, not a claim of matching an unknown provider's tokenizer.
    return { tokens: 4096, estimated: true };
}
