function fields(source, names) {
    return Object.fromEntries(names.filter(key => ['string', 'number', 'boolean'].includes(typeof source?.[key]))
        .map(key => [key, source[key]]));
}

function boundingBox(box) {
    return Object.fromEntries(['absolute', 'normalized'].filter(key =>
        Array.isArray(box?.[key]) && box[key].length === 4 && box[key].every(Number.isFinite))
        .map(key => [key, box[key].slice()]));
}

function publicOcr(ocr) {
    const styleFields = ['similar_font_family', 'foreground_color', 'bold', 'italic', 'underline', 'strikethrough', 'shadow', 'translucent'];
    return { ...fields(ocr, ['text']), lines: (Array.isArray(ocr.lines) ? ocr.lines : []).map(line => ({
        bounding_box: boundingBox(line?.bounding_box),
        runs: (Array.isArray(line?.runs) ? line.runs : []).map(run => ({
            ...fields(run, ['text']), style: fields(run?.style, styleFields)
        }))
    })) };
}

function diagnostic(text) {
    return typeof text === 'string' ? text.replace(/(?:https?:\/\/|data:)[^\s]+/gi, '[链接]')
        .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [已隐藏]').slice(0, 800) : '';
}

function publicGroup(group) {
    const usage = group.usage && fields(group.usage, ['input_images', 'generated_images', 'output_tokens', 'total_tokens']);
    return { ...fields(group, ['requestIndex', 'completed', 'status']), ...(usage ? { usage } : {}),
        ...(group.failure ? { failure: diagnostic(group.failure) } : {}),
        errors: (Array.isArray(group.errors) ? group.errors : []).map(error => ({
            ...fields(error, ['image_index', 'code']), ...(error.message ? { message: diagnostic(error.message) } : {})
        })) };
}

export function projectSeedreamResults(node, assetKeys) {
    const entries = node.seedreamResults ?? node.data?.seedreamResults;
    const failure = node.seedreamLastFailure ?? node.data?.seedreamLastFailure;
    if (node.type !== 'ImageGenerate' || (!entries?.length && !failure)) return null;
    const results = (Array.isArray(entries) ? entries : []).map((entry, index) => ({
        ...fields(entry, ['model', 'created', 'size', 'output_format', 'background', 'image_index', 'z_index', 'name', 'description', 'layerOcrRequested']),
        ...(typeof assetKeys[index] === 'string' && assetKeys[index].startsWith('media:') ? { assetKey: assetKeys[index] } : {}),
        ...(entry?.usage ? { usage: fields(entry.usage, ['generated_images', 'input_images', 'output_tokens', 'total_tokens']) } : {}),
        ...(entry?.group ? { group: publicGroup(entry.group) } : {}),
        ...(entry?.bounding_box ? { bounding_box: boundingBox(entry.bounding_box) } : {}),
        ...(entry?.text_recognition ? { text_recognition: publicOcr(entry.text_recognition) } : {})
    }));
    const index = node.imagePreviewIndex ?? node.data?.imagePreviewIndex;
    return { selectedIndex: results.length ? Math.min(results.length - 1, Math.max(0, Number.isInteger(index) ? index : 0)) : null,
        results, ...(failure ? { lastFailure: publicGroup(failure) } : {}) };
}
