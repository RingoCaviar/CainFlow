const limit = 20 * 1024 * 1024;
const supported = /^image\/(png|jpeg|gif|webp)$/;

// Only browser-initiated public HTTPS image reads. No ambient credentials,
// redirects or retries via the gateway. DNS and CORS are enforced by the browser.
async function directImage(value, fetchRef, signal) {
    const url = URL.canParse(value) && new URL(value);
    const host = url && url.hostname.replace(/\.$/, '');
    if (!url || value.length > 8192 || url.protocol !== 'https:' || url.port || url.username || url.password ||
        !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|home\.arpa|\d+)$/.test(host) || host.includes(':')) {
        throw new Error('请使用公开站点的 HTTPS 图片地址。');
    }
    const timeout = AbortSignal.timeout(20000);
    let response;
    try {
        response = await fetchRef(url.href, { mode: 'cors', credentials: 'omit', redirect: 'error',
            referrerPolicy: 'no-referrer', cache: 'no-store', signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error('无法读取网络图片，请检查网络与跨域权限，或下载后手动导入。');
    }
    if (!response.ok) throw new Error(`图片读取失败（HTTP ${response.status}）`);
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!supported.test(type) || !response.body || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel();
        throw new Error('图片内容或大小无效');
    }
    const reader = response.body.getReader(), chunks = [];
    let total = 0;
    while (true) {
        const { value: bytes, done } = await reader.read();
        if (done) break;
        total += bytes.byteLength;
        if (total > limit) {
            await reader.cancel();
            throw new Error('图片超过 20 MB。');
        }
        chunks.push(bytes);
    }
    return new Blob(chunks, { type });
}

// Temporary preview cache only. Imported originals are persisted through Media assets.
export function createAgentWebImageReader({ fetchRef = fetch, direct = false, decode = async data => {
    const image = new Image(); image.src = data; await image.decode();
    if (image.naturalWidth * image.naturalHeight > 40000000) throw new Error('图片分辨率过高。');
} } = {}) {
    const cache = new Map();
    return async function read(url, { signal } = {}) {
        if (signal?.aborted) throw new DOMException('读取已取消', 'AbortError');
        if (cache.has(url)) return cache.get(url);
        let blob;
        if (direct) blob = await directImage(url, fetchRef, signal);
        else {
            const response = await fetchRef('/api/media/search-image', { method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }), signal });
            if (!response.ok) {
                const payload = await response.json().catch(() => ({}));
                throw new Error(payload.error || `图片读取失败（HTTP ${response.status}）`);
            }
            blob = await response.blob();
        }
        if (!supported.test(blob.type) || blob.size > limit) throw new Error('图片内容或大小无效');
        const data = await new Promise((resolve, reject) => {
            const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob);
        });
        await decode(data);
        if (signal?.aborted) throw new DOMException('读取已取消', 'AbortError');
        // Keep at most four small previews; never retain an unbounded original batch.
        if (data.length < 1024 * 1024) { if (cache.size >= 4) cache.delete(cache.keys().next().value); cache.set(url, data); }
        return data;
    };
}
