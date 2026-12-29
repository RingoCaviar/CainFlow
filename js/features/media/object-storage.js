// S3-compatible buckets are authorized per provider in this browser only.
const grants = new Map();
const scope = provider => 'cainflow.s3.v1.' + JSON.stringify([provider.id, provider.endpoint]);
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
const escapePart = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const digest = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
async function sign(key, text) {
    const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return crypto.subtle.sign('HMAC', imported, encoder.encode(text));
}

function settings(input) {
    let url;
    try { url = new URL(input.endpoint); } catch { /* validated below */ }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname);
    if (!url || url.href !== url.origin + '/' || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
        throw Error('请填写 HTTPS 服务地址，不含桶名、路径、密钥或查询参数。');
    }
    const { bucket, region } = input;
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes('..')) throw Error('请检查存储桶名称。');
    if (!/^[a-z0-9-]{1,64}$/.test(region)) throw Error('请填写签名区域，例如 us-east-1 或 auto。');
    const prefix = input.prefix.replace(/^\/+|\/+$/g, '');
    if (prefix && prefix.split('/').some(part => !part || part === '.' || part === '..' || /[\\?#\x00-\x1f]/.test(part))) {
        throw Error('请检查目录前缀，不能包含空层级、反斜杠、问号或井号。');
    }
    const ttl = Number(input.ttl);
    if (!Number.isInteger(ttl) || ttl < 5 || ttl > 10080) throw Error('链接有效期应为 5 至 10080 分钟。');
    return { endpoint: url.origin, bucket, region, prefix, ttl, virtual: !!input.virtual, files: !!input.files };
}

export function storageSettings(provider) {
    try {
        const key = scope(provider);
        const saved = localStorage.getItem(key);
        if (!saved) return null;
        return { ...settings(JSON.parse(saved)), ready: grants.get(key)?.saved === saved };
    } catch { return null; }
}

export function configureStorage(provider, input) {
    const key = scope(provider);
    if (!input) {
        grants.delete(key);
        localStorage.removeItem(key);
        return;
    }
    const config = settings(input);
    const saved = JSON.stringify(config);
    const { accessKey, secretKey, token } = input;
    if (!accessKey || !secretKey) throw Error('请填写对象存储的 Access Key 和 Secret Key。');
    if (!globalThis.crypto?.subtle) throw Error('签名需要 HTTPS 或本机安全环境。');
    localStorage.setItem(key, saved);
    grants.set(key, { saved, accessKey, secretKey, token });
}

// SigV4 query authentication for a single object and method. Only GET URLs leave this module.
export async function signObjectUrl(config, method, key, now = new Date()) {
    const { endpoint, bucket, region, virtual, ttl, accessKey, secretKey, token } = config;
    const url = new URL(endpoint);
    if (virtual) url.hostname = bucket + '.' + url.hostname;
    const path = '/' + (virtual ? '' : bucket + '/') + key.split('/').map(escapePart).join('/');
    const time = now.toISOString().replace(/[-:]|\.\d+/g, '');
    const date = time.slice(0, 8);
    const scope = date + '/' + region + '/s3/aws4_request';
    const algorithm = 'AWS4-HMAC-SHA256';
    const params = {
        'X-Amz-Algorithm': algorithm, 'X-Amz-Credential': accessKey + '/' + scope,
        'X-Amz-Date': time, 'X-Amz-Expires': String(ttl * 60), 'X-Amz-SignedHeaders': 'host'
    };
    if (token) params['X-Amz-Security-Token'] = token;
    const query = Object.keys(params).sort().map(name => name + '=' + escapePart(params[name])).join('&');
    const canonical = [method, path, query, 'host:' + url.host + '\n', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    let signingKey = encoder.encode('AWS4' + secretKey);
    for (const part of [date, region, 's3', 'aws4_request']) signingKey = await sign(signingKey, part);
    const message = [algorithm, time, scope, await digest(encoder.encode(canonical))].join('\n');
    return url.origin + path + '?' + query + '&X-Amz-Signature=' + hex(await sign(signingKey, message));
}

const anonymous = { credentials: 'omit', mode: 'cors', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' };
function deadline(signal, ms) {
    const timeout = AbortSignal.timeout(ms);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function probe(fetchRef, url, signal) {
    const response = await fetchRef(url, { ...anonymous, headers: { Range: 'bytes=0-0' }, signal: deadline(signal, 15000) });
    await response.body?.cancel();
    return response;
}

export async function playableReference(fetchRef, value, signal) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return false;
        if (url.username || url.password) return false;
        const response = await probe(fetchRef, url.href, signal);
        return [200, 206].includes(response.status) && /^video\//i.test(response.headers.get('content-type') || '')
            && response.headers.get('content-length') !== '0';
    } catch {
        signal?.throwIfAborted();
        return false;
    }
}

export async function storeReference(provider, blob, signal) {
    const config = storageSettings(provider);
    if (!config) throw Error('该参考需要临时链接。请在「供应商与模型 → 对象存储」启用上传，或提供可访问的 URL。');
    if (!config.ready) throw Error('请在「对象存储」重新填写密钥，凭据仅在当前页面有效。');
    if (!blob.size || blob.size > 200 * 1024 * 1024) throw Error('参考文件不能为空或超过 200 MB。');
    const grant = grants.get(scope(provider));
    const extension = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
        'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'application/pdf': 'pdf' }[blob.type] || 'bin';
    signal?.throwIfAborted();
    const hash = await digest(await blob.arrayBuffer());
    const key = [config.prefix, hash + '.' + extension].filter(Boolean).join('/');
    const signed = method => signObjectUrl({ ...config, ...grant }, method, key);
    const check = () => {
        signal?.throwIfAborted();
        if (grants.get(scope(provider)) !== grant || !storageSettings(provider)?.ready) throw Error('对象存储配置已更改，请重新运行。');
    };
    async function request(method) {
        const url = await signed(method);
        check();
        try {
            const response = method === 'GET' ? await probe(fetch, url, signal)
                : await fetch(url, { ...anonymous, method, body: blob, signal: deadline(signal, 180000) });
            return { url, status: response.status, empty: response.headers.get('content-length') === '0' };
        } catch {
            signal?.throwIfAborted();
            throw Error('对象存储连接失败，请检查服务地址、网络和跨域设置（GET、PUT、Range、Content-Type）。');
        }
    }
    // A missing object may return 403 when the user has no ListBucket permission.
    let result = await request('GET');
    if ([403, 404].includes(result.status)) {
        const put = await request('PUT');
        if (put.status < 200 || put.status >= 300) throw Error('对象上传失败（HTTP ' + put.status + '），请核对区域、密钥和写入权限。');
        result = await request('GET');
    }
    check();
    if (![200, 206].includes(result.status) || result.empty) {
        throw Error('对象读取验证失败（HTTP ' + result.status + '），请检查签名和读取权限。');
    }
    return result.url;
}
