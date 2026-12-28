import { webChatTransport, webMediaTransport } from '../features/model-api/index.js';

const supported = new Set(['Text', 'TextInput', 'TextChat', 'TextMerge', 'TextSplit', 'FileImport']);

export const webExecution = Object.freeze({
    chatTransport: webChatTransport,
    mediaTransport: webMediaTransport,
    validate({ state, plan }) {
        if (plan.executionOrder.some(id => !supported.has(state.nodes.get(id)?.type))) {
            throw new Error('网页版目前仅支持文本流程，请调整运行范围。');
        }
    }
});
