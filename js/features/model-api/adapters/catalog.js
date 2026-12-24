import { check } from '../contracts/values.js';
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
    function unpack(item) {
        const result = { ...item };
        for (const [name, path] of Object.entries(def.output)) {
            result[name] = path.split('.').reduce((v, key) => v?.[key], item);
        }
        return result;
    }
    return {
        encode(input) {
            const encoded = adapter.encode(input);
            const body = {};
            for (const [key, value] of Object.entries(encoded.body)) {
                const name = def.request[key] ?? key;
                check(!Object.hasOwn(body, name), 'duplicate_target');
                body[name] = value;
            }
            for (const file of encoded.uploads || []) {
                if (def.request[file.path[0]]) file.path[0] = def.request[file.path[0]];
            }
            return { ...encoded, body };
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
