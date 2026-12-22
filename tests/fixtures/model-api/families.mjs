import { event } from './harness.mjs';
export const link = 'https://ref.invalid/article?q=1#part';
export const message = { type: 'message', content: [{ type: 'output_text', text: 'answer',
    annotations: [{ type: 'url_citation', url: link, title: 'source', start_index: 0, end_index: 6 }] }] };
export const search = { type: 'web_search_call', status: 'completed', action: { query: 'topic',
    sources: [{ url: link, title: 'source' }] } };
export const responses = { status: 'completed', output: [message, search],
    usage: { input_tokens: 9, output_tokens: 8, total_tokens: 17, output_tokens_details: { reasoning_tokens: 2 } } };
export const responsesStream = [
    { type: 'response.output_text.delta', delta: 'ans' },
    { type: 'response.output_text.delta', delta: 'wer' },
    { type: 'response.output_item.done', output_index: 0, item: message },
    { type: 'response.completed', response: responses }
].map(event).join('');
export const google = { candidates: [{ content: { parts: [{ text: '摘要', thought: true }, { text: '你好' }] },
    groundingMetadata: { webSearchQueries: ['topic'], groundingChunks: [{ web: { uri: link, title: 'source' } }],
        groundingSupports: [{ segment: { startIndex: 0, endIndex: 6, text: '你好' }, groundingChunkIndices: [0] }] },
    finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, cachedContentTokenCount: 1, candidatesTokenCount: 6,
        thoughtsTokenCount: 2, totalTokenCount: 17 } };
