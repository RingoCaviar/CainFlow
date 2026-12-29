// Frozen migration hints for old thinking settings. Runtime capabilities come from the selected deployment.
const profiles = new Map();
function remember(thinkingProfile, ids, chatCompletions = true) {
    for (const id of ids) profiles.set(id, { thinkingProfile, chatCompletions });
}

remember('openai-max', ['gpt-6-astra', 'gpt-6.1-sol']);
remember('openai-none-max', ['gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6',
    'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']);
remember('openai-none-xhigh', ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.2']);
remember('openai-none-high', ['gpt-5.1']);
remember('openai-gpt5', ['gpt-5', 'gpt-5-mini', 'gpt-5-nano']);
remember('openai-basic', ['o1', 'o3', 'o3-mini', 'o4-mini']);
remember('openai-high', ['gpt-5-pro'], false);
remember('openai-medium-xhigh', ['gpt-5.2-pro', 'gpt-5.4-pro', 'gpt-5.5-pro'], false);
remember(undefined, ['o1-pro', 'o3-pro'], false);
remember(null, ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano',
    'gpt-4-turbo', 'gpt-4', 'gpt-3.5-turbo']);

export function legacyOpenAIThinking({ model = {}, provider = {}, protocol = model.protocol } = {}) {
    if (!['openai', 'responses'].includes(protocol)) return null;
    const endpoint = protocol === 'responses' && provider.autoComplete === false ? provider.responsesEndpoint : provider.endpoint;
    try {
        const url = new URL(endpoint);
        if (url.protocol !== 'https:' || url.hostname !== 'api.openai.com') return null;
    } catch {
        return null;
    }
    const id = String(model.modelId || '').toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '');
    return profiles.get(id) ?? null;
}
