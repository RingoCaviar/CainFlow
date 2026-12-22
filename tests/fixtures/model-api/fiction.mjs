/** Minimal adapter template. This file is deliberately outside the runtime registry. */
export const fiction = {
    encode({ request, parameters, stream, model, required }) {
        const allowed = ['chat', 'stream', 'instructions', 'image', 'temperature'];
        const unsupported = [...new Set([...required, ...Object.keys(parameters)])].filter(key => !allowed.includes(key));
        if (unsupported.length) return { unsupported };
        const turns = [];
        if (request.instructions) turns.push({ speaker: 'guide', segments: [{ words: request.instructions }] });
        for (const { role, content } of request.messages) {
            const segments = [];
            for (const item of content) {
                if (item.type === 'text') segments.push({ words: item.text });
                else if (item.type === 'image' && item.source.kind === 'url') segments.push({ picture: item.source.url });
                else return { unsupported: [item.type] };
            }
            turns.push({ speaker: role === 'user' ? 'human' : 'machine', segments });
        }
        return { body: { engine: model, turns, incremental: stream, heat: parameters.temperature } };
    },
    async *decode(response) {
        async function* records() {
            if (response.mode === 'json') yield await response.json();
            else for await (const frame of response.events()) yield JSON.parse(frame.data);
        }
        for await (const row of records()) {
            if (row.fault) {
                yield { type: 'response.failed', error: { code: 'provider_error' } };
                return;
            }
            if (row.fragment !== undefined) yield { type: 'text.delta', blockId: 'body', delta: row.fragment };
            if (row.units !== undefined) yield { type: 'usage.updated', usage: { totalTokens: row.units } };
            if (row.finished === true) {
                yield { type: 'response.completed', finishReason: 'stop' };
                return;
            }
        }
    }
};
