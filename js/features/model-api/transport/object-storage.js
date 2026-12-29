const anonymous = { credentials: 'omit', mode: 'cors', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' };
function deadline(signal, ms) {
    const timeout = AbortSignal.timeout(ms);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function probe(fetchRef, url, signal) {
    const response = await fetchRef(url, { ...anonymous, headers: { Range: 'bytes=0-0' }, signal: deadline(signal, 15000) });
    return response;
}

export async function playableReference(fetchRef, value, signal) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return false;
        if (url.username || url.password) return false;
        const response = await probe(fetchRef, url.href, signal);
        await response.body?.cancel();
        return [200, 206].includes(response.status) && /^video\//i.test(response.headers.get('content-type') || '')
            && response.headers.get('content-length') !== '0';
    } catch {
        signal?.throwIfAborted();
        return false;
    }
}

export async function transferStorageObject(url, method, blob, signal) {
    signal?.throwIfAborted();
    try {
        const response = method === 'GET' ? await probe(fetch, url, signal)
            : await fetch(url, { ...anonymous, method: 'PUT', body: blob, signal: deadline(signal, 180000) });
        const { status } = response;
        const detail = [400, 401, 403].includes(status) ? await response.text() : '';
        if (!response.bodyUsed) await response.body?.cancel();
        return {
            url, status, empty: response.headers.get('content-length') === '0',
            expired: /\b(ExpiredToken|ExpiredTokenException|TokenExpired|InvalidToken)\b/i.test(detail)
        };
    } catch {
        signal?.throwIfAborted();
        throw Error('对象存储连接失败，请检查服务地址、网络和跨域设置（GET、PUT、Range、Content-Type）。');
    }
}
