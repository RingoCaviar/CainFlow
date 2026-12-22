import { nonBlank } from '../contracts/values.js';

function safe(raw) {
    if (!nonBlank(raw) || !URL.canParse(raw)) return;
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    return url.href;
}

// Keep vendor offsets only when the adapter can validate them against a known block.
export function createEvidence(requestId) {
    const sources = new Map(), citations = new Set(), images = new Set();
    function* source(raw, title) {
        const url = safe(raw);
        if (!url) return;
        if (!sources.has(url)) {
            const data = { id: requestId + '/source/' + sources.size, url, title: nonBlank(title) ? title : url };
            sources.set(url, data);
            yield { type: 'search.source.added', data };
        }
        return sources.get(url).id;
    }
    function* cite(raw, title, blockId, range) {
        const sourceId = yield* source(raw, title);
        if (!sourceId) return;
        const citation = { sourceId, blockId, precision: range ? 'exact' : blockId ? 'block' : 'response', ...range };
        const key = JSON.stringify(citation);
        if (!citations.has(key)) {
            citations.add(key);
            yield { type: 'citation.added', citation };
        }
    }
    function* annotations(notes, blockId, text) {
        for (const entry of notes ?? []) {
            if (entry.type !== 'url_citation') continue;
            const { url, title, start_index: start, end_index: end } = entry.url_citation ?? entry;
            const exact = typeof text === 'string' && /^[\x00-\x7f]*$/.test(text) && Number.isInteger(start) &&
                Number.isInteger(end) && start >= 0 && end > start && end <= text.length;
            yield* cite(url, title, blockId, exact ? { start, end } : undefined);
        }
    }
    function* image(item) {
        const url = safe(item.image_url);
        if (images.size >= 12 || images.has(url) || !url) return;
        const sourceId = yield* source(item.source_website_url, item.title);
        if (!sourceId) return;
        images.add(url);
        yield { type: 'search.image.added', data: { sourceId, url, caption: nonBlank(item.caption) ? item.caption : undefined } };
    }
    return { source, cite, annotations, image };
}
