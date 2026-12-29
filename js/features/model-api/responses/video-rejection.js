import { videoParameterHint } from '../protocols/video-template.js';

// Keep only the rejection fields. Neither the envelope nor the input belongs in canvas logs.
const reports = new WeakMap();
export function videoRejectionDetails(error) {
    return reports.get(error);
}

function safeMessage(value, prompt) {
    if (typeof value !== 'string') return '';
    let text = value.trim();
    if (!text || text.length > 32768 || /^(?:[{<]|\[\s*[{"])/.test(text) || /<\/?(?:html|body|script)\b/i.test(text)) return '';
    if (prompt && (prompt.length >= 4 || text === prompt)) text = text.replaceAll(prompt, '[已隐藏]');
    text = text
        .replace(/(?:prompt|input_text|messages|提示词)["']?\s*[:=：].*/is, '[已隐藏]')
        .replace(/(?:https?:\/\/|file:\/\/|blob:|\bdata:\w+\/)[^\s"'<>]+/gi, '[已隐藏]')
        .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|Users|tmp|var|mnt)\/)[^"'\r\n]*/g, '[已隐藏]')
        .replace(/(?:^|(?<=[\s"'<>/\\]))[^\s"'<>/\\]+\.(?:png|jpe?g|webp|gif|avif|mp4|mov|webm|wav|mp3|txt|pdf)\b/gi, '[已隐藏]')
        .replace(/(?:bearer\s+|(?:api[_-]?key|token|secret|signature|password|credential|key|sig)["']?\s*[:=]\s*["']?|sk-)[^\s,"';]+/gi, '[已隐藏]')
        .replace(/(?:[?&][^=?&\s]+=|X-Amz-)[^\s"'<>]+|[A-Za-z0-9+/_=-]{48,}/gi, '[已隐藏]')
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
    if (!/[\p{L}\d]/u.test(text.replaceAll('[已隐藏]', ''))) return '';
    return text.length > 2000 ? text.slice(0, 2000) + '…' : text;
}

function identifier(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (typeof value === 'string' && /^[\w.\[\]-]{1,96}$/.test(value) && !/^sk-/i.test(value)
        && safeMessage(value) === value) return value;
}

function unpack(value) {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
}

export function videoRejection(payload, prompt) {
    const body = unpack(payload);
    const outer = unpack(body?.error ?? body?.data?.error ?? body);
    const nested = typeof outer?.message === 'string' && outer.message.trimStart().startsWith('{') && unpack(outer.message);
    const error = nested?.error ?? (nested?.message ? nested : outer);
    const detail = Array.isArray(error?.detail) ? error.detail[0] : error?.detail;
    const reason = [error?.message, error?.msg, error, detail?.msg, detail?.message, detail,
        body?.message, body?.msg, body?.error_message, body?.error_description]
        .map(value => safeMessage(value, prompt)).find(Boolean);
    const providerCode = identifier(error?.code ?? outer?.code ?? body?.code ?? error?.type);
    const parameter = identifier(error?.param ?? error?.parameter ?? error?.field);
    const requestId = identifier(error?.request_id ?? error?.requestId ?? body?.request_id ?? body?.requestId);
    const fallback = videoParameterHint(error) || (providerCode && '供应商返回错误码 ' + providerCode);
    if (!reason && !fallback) return;
    const failure = new Error(reason || fallback);
    if (parameter) failure.param = parameter;
    reports.set(failure, { providerMessage: reason, providerCode, parameter, requestId });
    return failure;
}
