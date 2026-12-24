import { mapRequest, mapOutput } from '../contracts/field-mapping.js';
import { chat } from './chat.js';
import { responses } from './responses.js';
import { google } from './google.js';

export const builtinAdapters = Object.freeze({
    'openai-chat': chat,
    'openai-responses': responses,
    'google-generate-content': google
});

export function mappedAdapter(def) {
    const adapter = builtinAdapters[def.adapter];
    const unpack = item => mapOutput(item, def.output);
    return {
        encode(input) {
            const encoded = adapter.encode(input);
            const body = mapRequest(encoded.body, def.request);
            if (!encoded.uploads) return { ...encoded, body };
            const uploads = encoded.uploads.map(file => {
                const [key, ...rest] = file.path;
                return { ...file, path: [def.request[key] ?? key, ...rest] };
            });
            return { ...encoded, body, uploads };
        },
        decode(response, ...args) {
            return adapter.decode({
                mode: response.mode,
                json: async () => unpack(await response.json()),
                async *events() {
                    for await (const frame of response.events()) {
                        yield frame.data.trim() === '[DONE]' || frame.event === 'error' ? frame :
                            { ...frame, data: JSON.stringify(unpack(JSON.parse(frame.data))) };
                    }
                }
            }, ...args);
        }
    };
}
