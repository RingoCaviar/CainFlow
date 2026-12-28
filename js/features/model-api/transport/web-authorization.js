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
