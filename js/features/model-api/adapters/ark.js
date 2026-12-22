import { fileRef, mediaUrl, supported } from './shared.js';

export function arkPart({ type, source }, uploads, path, responses) {
    supported(['audio', 'video', 'image'].includes(type), type);
    const byId = source.kind === 'file' || source.kind === 'asset';
    if (responses) {
        const ref = byId ? { file_id: fileRef(source, uploads, [...path, 'file_id']) }
            : { [type + '_url']: mediaUrl(source, type) };
        return { type: 'input_' + type, ...ref, detail: type === 'image' ? 'auto' : undefined };
    }
    const field = type === 'audio' ? 'input_audio' : type + '_url';
    if (type === 'audio' && source.kind === 'inline') {
        supported(source.mimeType?.startsWith('audio/'), type);
        const format = source.mimeType === 'audio/mpeg' ? 'mp3' : source.mimeType.slice(6);
        return { type: field, [field]: { format, data: source.data } };
    }
    const ref = byId ? { file_id: fileRef(source, uploads, [...path, field, 'file_id']) }
        : { url: mediaUrl(source, type) };
    return { type: field, [field]: ref };
}

export function arkThinking(body, values, responses) {
    const level = values['reasoning.effort'];
    const enabled = values['reasoning.enabled'];
    if (enabled !== undefined) body.thinking = { type: enabled ? 'enabled' : 'disabled' };
    if (level && responses) body.reasoning = { effort: level };
    else if (level) body.reasoning_effort = level;
}
