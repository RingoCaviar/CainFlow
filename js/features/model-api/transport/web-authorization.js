import { TransportError } from './frames.js';

// A page owns its grants. Only the transport keeps the credential, never a
// provider row, migration snapshot, preview, or diagnostics record.
const grants = new Map();
const pending = new Map();
let sequence = 0;

function revoke(id) {
    pending.delete(id);
    grants.delete(id);
}

function active(provider) {
    const grant = grants.get(provider?.id);
    return !!grant && grant.endpoint === provider.endpoint &&
        provider.modelAccess?.revision === grant.revision;
}

// Implement the same preflight/commit boundary as the local gateway. Publish
// only after the settings transaction commits. An address edit invalidates
// even an in-flight save, so it cannot silently restore an earlier grant.
function prepare(provider, replacement = '') {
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
            staged = { endpoint, secret, revision: data.sessionId, version, targets: structuredClone(data.targets) };
            return { result: data.targets.map(() => ({ version })) };
        },
        commit() {
            if (!staged || pending.get(id) !== version) return;
            pending.delete(id);
            grants.set(id, staged);
        }
    };
}

export const webProviderSession = Object.freeze({ active, prepare, revoke });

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

export function sendAuthorizedMedia(plan, signal) {
    const { operation, taskId, json, contentType, multipart } = plan.body;
    const grant = grants.get(plan.providerId);
    const target = grant?.targets.find(t => t.operation === operation &&
        t.deploymentId === plan.deploymentId && t.endpointId === plan.endpointId && t.protocolId === plan.protocolId);
    const method = operation === 'create' ? 'POST' : ['poll', 'download'].includes(operation) ? 'GET' : null;
    if (!target || !method || method !== plan.method || grant.version !== plan.authorizationVersion ||
        (target.url.includes('{taskId}') && (typeof taskId !== 'string' ||
            !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(taskId)))) {
        throw new TransportError('web_authorization', { delivery: 'not_sent' });
    }
    const url = target.url.replace('{taskId}', taskId);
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
