import { canUseBoundModel } from '../execution/model-runtime.js';
import { resolveAgentProvider } from './prompt-agent-provider.js';

// Search configuration and durable metadata; never treat model-authored URLs as results.
export function getAgentSearchAvailability({ model, models = [], providers = [], providerId = '', settings = {}, kind = 'web' }) {
    const fail = (reason, message, target = {}) => ({ available: false, reason, message, target });
    if (settings.mode === 'off') return fail('off', '联网已关闭');
    const selected = model;
    let provider;
    try { provider = resolveAgentProvider(selected, providers, providerId); }
    catch (error) { return fail('provider', error.message, error.configurationTarget); }
    if (!canUseBoundModel(selected, provider, 'search.' + kind)) return fail('unsupported', '当前部署不支持此检索');
    return { available: true, model: selected, provider, source: 'conversation',
        message: selected.name + ' · ' + provider.name, target: { modelId: selected.id, field: 'agentSearch' } };
}

export function safeSearchUrl(value) {
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
}

export function normalizeAgentSearch(value) {
    if (!value || typeof value !== 'object') return null;
    const sources = (Array.isArray(value.sources) ? value.sources : []).filter(item =>
        typeof item?.id === 'string' && /^[a-zA-Z0-9-]+(?:\/source\/\d+)?$/.test(item.id) && safeSearchUrl(item.url))
        .map(item => ({ id: item.id, url: safeSearchUrl(item.url), title: String(item.title || item.url) }));
    const images = (Array.isArray(value.images) ? value.images : []).filter(item =>
        typeof item?.id === 'string' && safeSearchUrl(item.imageUrl) && safeSearchUrl(item.pageUrl)).slice(0, 12)
        .map(item => ({ id: item.id, imageUrl: safeSearchUrl(item.imageUrl), pageUrl: safeSearchUrl(item.pageUrl),
            thumbnailUrl: safeSearchUrl(item.thumbnailUrl), title: String(item.title || '网络图片') }));
    return { searched: value.searched === true, kind: value.kind === 'images' ? 'images' : 'web',
        ...(['verified','unverified','not_used','failed'].includes(value.status) ? {
            status: value.status,
            queries: Array.isArray(value.queries) ? value.queries.filter(q => typeof q === 'string') : [],
            citations: Array.isArray(value.citations) ? value.citations.filter(c => sources.some(s => s.id === c?.sourceId))
                .map(({ sourceId, precision, blockId, start, end }) => ({ sourceId, precision, blockId, start, end })) : []
        } : {}),
        query: String(value.query || ''), text: String(value.text || ''), sources, images,
        notice: String(value.notice || ''),
        // Only rendered inside a sandboxed frame, never injected into the host DOM.
        suggestionsHtml: typeof value.suggestionsHtml === 'string' ? value.suggestionsHtml : '' };
}

export function projectAgentSearch(value) {
    const result = normalizeAgentSearch(value);
    if (!result) return null;
    const { suggestionsHtml, ...context } = result;
    return context;
}

export function getConversationSearchSources(conversation) {
    const sources = [...(conversation?.archivedMessages || []), ...(conversation?.messages || [])]
        .flatMap(message => normalizeAgentSearch(message.search)?.sources || []);
    return [...new Map(sources.map(source => [source.id, source])).values()];
}

export function getSummarySearchSources(conversation) {
    const cited = new Set([...String(conversation?.contextSummary || '').matchAll(/\[\[source:([^\]]+)\]\]/g)].map(match => match[1]));
    return getConversationSearchSources(conversation).filter(source => cited.has(source.id));
}
