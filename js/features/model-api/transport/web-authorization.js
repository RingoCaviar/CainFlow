import { readGrant, rememberGrant, forgetGrant } from './web-credentials.js';
import { TransportError } from './frames.js';
import { protocolCatalog } from '../protocols/catalog.js';
import { videoRejection, videoRejectionDetails } from '../responses/video-rejection.js';

// A page owns its grants. Only the transport keeps the credential, never a
// provider row, migration snapshot, preview, or diagnostics record.
const grants = new Map();
const pending = new Map();
const optedOut = new Set();
let sequence = 0;

function revoke(id) {
    pending.delete(id);
    const wasRemembered = grants.get(id)?.remember || optedOut.has(id);
    optedOut.delete(id);
    grants.delete(id);
    if (wasRemembered) return forgetGrant(id).catch(() => false);
}

function active(provider) {
    const grant = grants.get(provider?.id);
    return !!grant && grant.endpoint === provider.endpoint &&
        provider.modelAccess?.revision === grant.revision;
}

// Implement the same preflight/commit boundary as the local gateway. Publish
// only after the settings transaction commits. An address edit invalidates
// even an in-flight save, so it cannot silently restore an earlier grant.
function prepare(provider, replacement = '', remember = grants.get(provider.id)?.remember ?? false) {
    const { id, endpoint } = provider;
    const secret = replacement || (active(provider) && grants.get(id).secret);
    if (!secret || /[\r\n]/.test(secret)) throw new Error('reauthorization_required');
    const address = new URL(endpoint);
    if (address.protocol !== 'https:' && !(address.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname))) throw new Error('insecure_target');
    if (!id || address.username || address.password || address.search || address.hash ||
        address.pathname.split('/').some(part => decodeURIComponent(part) === secret)) throw new Error('invalid_target');
    const origin = address.origin;
    const version = ++sequence;
    pending.set(id, version);
    let staged;
    return {
        bridge({ action, data }) {
            if (action !== 'stageMigration' || data.providerId !== id || !data.strict || !data.sessionId ||
                data.secret || pending.get(id) !== version || staged || !data.targets.length ||
                data.targets.some(target => {
                    const url = new URL(target.url);
                    return url.origin !== origin || url.username || url.password || url.search || url.hash ||
                        !['https:', 'http:'].includes(url.protocol);
                })) throw new Error('invalid_target');
            staged = { endpoint, secret, remember, revision: data.sessionId, version, targets: structuredClone(data.targets) };
            return { result: data.targets.map(() => ({ version })) };
        },
        commit() {
            if (!staged || pending.get(id) !== version) return;
            pending.delete(id);
            grants.set(id, staged);
            if (remember || typeof indexedDB !== 'undefined') return setRemembered(id, remember);
        }
    };
}

async function setRemembered(id, enabled) {
    const grant = grants.get(id);
    if (!grant) return;
    if (enabled) {
        grant.remember = true;
        optedOut.delete(id);
        try {
            await rememberGrant(id, grant);
        } catch (error) {
            grant.remember = false;
            throw error;
        }
    } else {
        await forgetGrant(id, true);
        if (grants.get(id) === grant) optedOut.add(id);
    }
    grant.remember = enabled;
}

async function restore(provider, access) {
    const { id, endpoint } = provider;
    const revision = access?.revision;
    if (!endpoint) return false;
    const saved = await readGrant(id, endpoint, revision).catch(() => undefined);
    if (saved?.remember === false) optedOut.add(id);
    if (!saved || saved.endpoint !== endpoint || saved.revision !== revision) return false;
    sequence = Math.max(sequence, saved.version);
    grants.set(id, { ...saved, remember: true });
    provider.modelAccess = {
        revision, connection: access.connection,
        targets: saved.targets.filter(t => t.operation !== 'chat').map(t => ({ ...t, version: saved.version }))
    };
    return true;
}

export const webProviderSession = Object.freeze({
    // Only a live, explicit user action can reveal the current connection.
    revealProviderKey(provider, event) {
        if (!(event instanceof Event) || !event.isTrusted || event.type !== 'click' || !active(provider)) return {};
        return { result: grants.get(provider.id).secret };
    },
    active, prepare, revoke, restore, setRemembered, remembered: id => grants.get(id)?.remember ?? (optedOut.has(id) ? false : undefined)
});

// Neither the caller nor the plan supplies headers or a destination override.
export async function sendAuthorizedChat(plan, signal) {
    const grant = grants.get(plan.providerId);
    const target = grant?.targets.find(t => t.operation === 'chat' && t.url === plan.url &&
        t.deploymentId === plan.deploymentId && t.endpointId === plan.endpointId && t.protocolId === plan.protocolId);
    if (!target || plan.operation !== 'chat' || plan.method !== 'POST' ||
        grant.version !== plan.authorizationVersion) {
        throw new TransportError('web_authorization', { delivery: 'not_sent' });
    }
    return send(grant, target, target.url, 'POST', JSON.stringify(plan.body), 'application/json', signal);
}

function send(grant, target, url, method, body, contentType, signal) {
    const headers = contentType ? { 'Content-Type': contentType } : {};
    switch (target.authMethod) {
        case 'bearer': headers.Authorization = 'Bearer ' + grant.secret; break;
        case 'google': headers['x-goog-api-key'] = grant.secret; break;
        case 'header': headers['X-API-Key'] = grant.secret; break;
        case 'ttapi': headers['TT-API-KEY'] = grant.secret; break;
        // Never put a session secret into a URL.
        default: throw new TransportError('web_auth_method', { delivery: 'not_sent' });
    }
    return fetch(url, {
        method, mode: 'cors', cache: 'no-store', credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', headers, body, signal
    });
}

export async function readVideoRejection(plan, reader) {
    if (!reader || !['create', 'poll'].includes(plan.body.operation) || protocolCatalog.get(plan.protocolId)?.task !== 'video') return;
    const grant = grants.get(plan.providerId);
    if (!grant || grant.version !== plan.authorizationVersion) return;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let length = 0, text = '';
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 32768) return;
        text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (grants.get(plan.providerId) !== grant) return;
    const failure = videoRejection(text);
    const report = videoRejectionDetails(failure);
    if (!report) return;
    const { providerCode, parameter, requestId } = report;
    const clean = value => value?.replaceAll(grant.secret, '[已隐藏]');
    return new TextEncoder().encode(JSON.stringify({ error: { message: clean(failure.message),
        code: clean(providerCode), param: clean(parameter), request_id: clean(requestId) } }));
}

export function sendAuthorizedMedia(plan, signal) {
    const { operation, taskId, json, contentType, multipart } = plan.body;
    const grant = grants.get(plan.providerId);
    const target = grant?.targets.find(t => t.operation === operation &&
        t.deploymentId === plan.deploymentId && t.endpointId === plan.endpointId && t.protocolId === plan.protocolId);
    const method = operation === 'create' ? 'POST' : ['poll', 'download', 'models'].includes(operation) ? 'GET' : null;
    if (!target || !method || method !== plan.method || grant.version !== plan.authorizationVersion ||
        (target.url.includes('{taskId}') && (typeof taskId !== 'string' ||
            !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(taskId)))) {
        throw new TransportError('web_authorization', { delivery: 'not_sent' });
    }
    let url = target.url.replace('{taskId}', taskId);
    if (operation === 'models' && plan.body.pageToken) {
        const page = new URL(url);
        page.searchParams.set('pageToken', plan.body.pageToken);
        url = page.href;
    }
    if (method === 'GET') return send(grant, target, url, method, undefined, undefined, signal);
    if (multipart !== undefined) {
        if (!/^multipart\/form-data; boundary=[a-zA-Z0-9_-]{1,100}$/.test(contentType)) {
            throw new TransportError('web_multipart', { delivery: 'not_sent' });
        }
        const bytes = Uint8Array.from(atob(multipart), char => char.charCodeAt(0));
        return send(grant, target, url, method, bytes, contentType, signal);
    }
    return send(grant, target, url, method, JSON.stringify(json), 'application/json', signal);
}
