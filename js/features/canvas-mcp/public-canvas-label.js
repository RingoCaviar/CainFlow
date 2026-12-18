// User-supplied metadata may contain local paths, credentials or identifying text.
export function publicCanvasLabel(value) {
    if (typeof value !== 'string' || /[\\/:=\x00-\x1f]|(?:basic|bearer)\s|sk-|api[_ -]?key|token|secret|pass(?:word|wd)|pwd|authorization|密钥|密码|令牌|[a-z\d_-]{32,}/i.test(value)) return '';
    return value;
}
