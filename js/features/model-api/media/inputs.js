export function normalizeImageList(value) {
    if (typeof value === 'string') {
        return value.trim() ? [value] : [];
    }
    if (Array.isArray(value)) {
        return value.flatMap((item) => normalizeImageList(item));
    }
    if (value && typeof value === 'object') {
        return normalizeImageList(
            value.imageList ??
            value.images ??
            value.image ??
            value.dataUrl ??
            value.url ??
            []
        );
    }
    return [];
}

export function getImageInputKeys(inputs = {}) {
    return Object.keys(inputs)
        .filter((key) => key === 'image' || key === 'referenceImages' || /^image_\d+$/.test(key))
        .sort((a, b) => {
            if (a === 'image') return -1;
            if (b === 'image') return 1;
            if (a === 'referenceImages') return 1;
            if (b === 'referenceImages') return -1;
            const numA = parseInt(a.slice('image_'.length), 10) || 0;
            const numB = parseInt(b.slice('image_'.length), 10) || 0;
            return numA - numB;
        });
}

export function getCustomRequestParams(inputs = {}) {
    const params = inputs.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
    return Object.entries(params).reduce((acc, [key, value]) => {
        if (typeof key === 'string' && key.trim()) acc[key.trim()] = value;
        return acc;
    }, {});
}

export function applyCustomRequestParams(requestBody, inputs = {}) {
    return { ...requestBody, ...getCustomRequestParams(inputs) };
}

export function getOpenAiReferenceImages(inputs = {}) {
    return getImageInputKeys(inputs)
        .flatMap((key) => normalizeImageList(inputs[key]));
}
