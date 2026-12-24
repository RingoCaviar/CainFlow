import { providerConnection } from '../execution/provider-access.js';

export function savedKey(provider) {
    return !!provider.apikey?.trim() ||
        provider.modelAccess?.targets?.some(t => t.authMethod !== 'none' && t.version > 0);
}

export function needsSetup(provider) {
    return provider.modelAccess !== undefined && (!provider.modelAccess?.targets?.length ||
        provider.modelAccess.connection !== providerConnection(provider));
}
