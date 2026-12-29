export { playableReference } from '../model-api/index.js';
import { createHttpBridge, webObjectStorage, transferStorageObject } from '../model-api/index.js';
import { isWebPage } from '../workflow/web-original-files.js';

const scope = provider => 'cainflow.s3.v1.' + JSON.stringify([provider.id, provider.endpoint]);
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
const digest = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));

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

const changed = () => Error('对象存储配置已更改，请重新运行。');
const missing = () => Error('请填写对象存储的 Access Key 和 Secret Key。');

async function storageAction(provider, operation, args = {}) {
    const data = { providerId: provider.id, site: provider.endpoint, operation, ...args };
    if (isWebPage()) return webObjectStorage(data);
    const reply = await createHttpBridge()({ action: 'objectStorage', data });
    if (reply.error?.code === 'storage_changed') throw changed();
    if (reply.error) throw Error('无法访问本机对象存储凭据，请检查系统密钥保护和本地存储。');
    return reply.result;
}

export async function storageSettings(provider) {
    const record = await storageAction(provider, 'read');
    if (record) {
        const { config, ready, remember, temporary, version } = record;
        return { ...settings(config), ready, remember, temporary, version };
    }
    // Older builds only persisted the public settings. Never import a secret from localStorage.
    try {
        const saved = localStorage.getItem(scope(provider));
        return saved ? { ...settings(JSON.parse(saved)), ready: false, remember: true } : null;
    } catch { return null; }
}

export async function configureStorage(provider, input) {
    if (!input) {
        await storageAction(provider, 'remove');
    } else {
        const config = settings(input);
        if (!globalThis.crypto?.subtle) throw Error('签名需要 HTTPS 或本机安全环境。');
        const { accessKey, secretKey, token = '' } = input;
        let secret;
        const old = await storageAction(provider, 'read');
        if (accessKey || secretKey || token) {
            if (!accessKey || !secretKey) throw missing();
            secret = { accessKey, secretKey, token };
        } else {
            if (old && old.config.endpoint !== config.endpoint) throw Error('更换服务地址后，请重新填写对象存储密钥。');
            if (!old?.ready) throw missing();
            if (input.version && input.version !== old.version) throw changed();
        }
        await storageAction(provider, 'save', { config, secret, version: old?.version, remember: input.remember !== false });
    }
    try { localStorage.removeItem(scope(provider)); } catch { /* Optional legacy data. */ }
}

export async function forgetStorageKey(provider, version) {
    return storageAction(provider, 'forget', { version });
}

export async function storeReference(provider, blob, signal) {
    const config = await storageSettings(provider);
    if (!config) throw Error('该参考需要临时链接。请在「供应商与模型 → 对象存储」启用上传，或提供可访问的 URL。');
    if (!config.ready) throw Error('请在「供应商与模型 → 对象存储」填写密钥后重试。');
    if (!blob.size || blob.size > 200 * 1024 * 1024) throw Error('参考文件不能为空或超过 200 MB。');
    const extension = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
        'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'application/pdf': 'pdf' }[blob.type] || 'bin';
    signal?.throwIfAborted();
    const hash = await digest(await blob.arrayBuffer());
    const name = hash + '.' + extension;
    async function request(method) {
        signal?.throwIfAborted();
        const url = await storageAction(provider, 'sign', { version: config.version, name, method });
        const result = await transferStorageObject(url, method, blob, signal);
        if (result.expired && config.temporary) {
            await forgetStorageKey(provider, config.version);
            throw Error('对象存储临时凭据已过期或无效，请重新填写密钥和安全令牌。');
        }
        return result;
    }
    // A missing object may return 403 when the user has no ListBucket permission.
    let result = await request('GET');
    if ([403, 404].includes(result.status)) {
        const put = await request('PUT');
        if (put.status < 200 || put.status >= 300) throw Error('对象上传失败（HTTP ' + put.status + '），请核对区域、密钥和写入权限。');
        result = await request('GET');
    }
    signal?.throwIfAborted();
    if ((await storageSettings(provider))?.version !== config.version) throw changed();
    if (![200, 206].includes(result.status) || result.empty) {
        throw Error('对象读取验证失败（HTTP ' + result.status + '），请检查签名和读取权限。');
    }
    return result.url;
}
