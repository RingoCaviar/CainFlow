export function publicRejection(body) {
    const message = body?.error?.message ?? body?.message;
    if (typeof message !== 'string' || /(?:https?:|data:|<|>|prompt|messages|input_text|base64|[A-Za-z0-9+/]{48})/i.test(message)) return;
    // Quoted values can contain spaces and delimiters. Drop the diagnostic instead of exposing a suffix.
    if (/(?:api[ _-]?key|token|secret|signature|password|credential|authorization|key|sig)["']?\s*[:=]\s*["']/i.test(message)) return;
    return message.replace(/[?&][^=?&\s]+=[^\s]*/g, '[已隐藏]')
        .replace(/(?:bearer\s+|(?:api[_-]?key|token|secret|signature|password|key|sig)\s*[:=]\s*|sk-)[^\s,;]+/gi, '[已隐藏]')
        .replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
}
