import { readGrant, rememberGrant, forgetGrant } from './web-credentials.js';

const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
const escapePart = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const digest = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
async function sign(key, text) {
    const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return crypto.subtle.sign('HMAC', imported, encoder.encode(text));
}

// SigV4 query authentication for a single object and method.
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

// Use an IndexedDB array key distinct from all model connection IDs. Only the
// storage transport handles restored secrets. It returns public settings or one signed URL.
const sessionKeys = new Map();

export async function webObjectStorage(data) {
    const { providerId, site, operation, version } = data;
    const id = ['s3', providerId, site];
    const scope = JSON.stringify(id);
    const revision = 's3-v1';
    if (operation === 'remove') {
        await forgetGrant(id);
        sessionKeys.delete(scope);
        return;
    }
    const record = await readGrant(id, site, revision);
    const session = sessionKeys.get(scope);
    const secret = record?.remember ? record.secret : session && session.version === record?.version && session.secret;
    if (operation === 'read') {
        if (!record) return null;
        return { config: record.config, version: record.version, remember: record.remember,
            ready: !!secret, temporary: !!secret?.token };
    }
    if ((operation !== 'save' || !data.secret) && (!secret || version !== record?.version)) {
        throw Error('对象存储授权已更改，请重新运行。');
    }
    if (operation === 'sign') {
        if (!['GET', 'PUT'].includes(data.method) || !/^[a-f0-9]{64}\.(mp4|mov|webm|mp3|wav|pdf|bin)$/.test(data.name)) {
            throw Error('无效的对象存储请求。');
        }
        const key = [record.config.prefix, data.name].filter(Boolean).join('/');
        return signObjectUrl({ ...record.config, ...secret }, data.method, key);
    }
    if (operation !== 'save' && operation !== 'forget') throw Error('无效的对象存储操作。');
    const forget = operation === 'forget';
    const config = forget ? record.config : data.config;
    if (!data.secret && config.endpoint !== record.config.endpoint) throw Error('更换服务地址后，请重新填写对象存储密钥。');
    const remember = forget ? record.remember : data.remember;
    const next = forget ? null : data.secret ?? secret;
    const nextVersion = crypto.randomUUID();
    await rememberGrant(id, { endpoint: site, revision, config, remember,
        version: nextVersion, secret: remember ? next : null });
    if (!remember && next) sessionKeys.set(scope, { secret: next, version: nextVersion });
    else sessionKeys.delete(scope);
}
