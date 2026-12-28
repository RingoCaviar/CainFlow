import { createModelTransport } from './client.js';
import { TransportError } from './frames.js';
import { sendAuthorizedChat } from './web-authorization.js';

// A single stream owns a single reader. Reuse the HTTP/RPC framing, response
// limits and error facts without routing browser requests through the gateway.
export const webChatTransport = Object.freeze({
    direct: true,
    async open(plan, attempt) {
        let reader, pending, timeout, deadline, total;
        const controller = new AbortController();
        const stop = () => {
            clearTimeout(deadline);
            clearTimeout(total);
            controller.abort();
            pending = undefined;
            void reader?.cancel().catch(() => {});
            reader = undefined;
        };
        async function bridge({ action, data }, signal) {
            if (action === 'cancel') {
                stop();
                return {};
            }
            try {
                if (action === 'open') {
                    deadline = setTimeout(() => {
                        timeout = 'first_text_timeout';
                        controller.abort();
                    }, Math.min(30000, data.timeoutMs));
                    total = setTimeout(() => {
                        timeout ||= 'total_timeout';
                        controller.abort();
                    }, data.timeoutMs);
                    const response = await sendAuthorizedChat(plan, AbortSignal.any([controller.signal, signal]));
                    reader = response.body?.getReader();
                    // An upstream error payload can echo credentials. Expose
                    // only the status, never its body, to rejection reporting.
                    if (!response.ok) stop();
                    return { result: { status: response.status, headers: {
                        'content-type': response.ok ? response.headers.get('content-type') : null
                    } } };
                }
                while (!pending?.length) {
                    const part = await reader?.read();
                    if (!part || part.done) {
                        stop();
                        return { result: { done: true } };
                    }
                    pending = part.value;
                }
                const chunk = pending.subarray(0, 32768);
                pending = pending.subarray(chunk.length);
                return { result: { chunk: btoa(String.fromCharCode(...chunk)) } };
            } catch (error) {
                if (error instanceof TransportError) throw error;
                // Browsers do not distinguish CORS preflight failure from a
                // lost response. Both must retain possibly-sent semantics.
                return { error: { code: timeout || (reader ? 'disconnected' : 'web_connect') } };
            }
        }
        try {
            const receipt = await createModelTransport(bridge).open(plan, attempt);
            receipt.firstText = () => clearTimeout(deadline);
            return receipt;
        } catch (error) {
            stop();
            throw error;
        }
    }
});
