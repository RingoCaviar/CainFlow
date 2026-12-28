import { webChatTransport, webMediaTransport } from '../features/model-api/index.js';

const supported = new Set(['Text', 'TextInput', 'TextChat', 'TextMerge', 'TextSplit', 'FileImport', 'ImageImport', 'ImageGenerate', 'ImagePreview', 'VideoGenerate', 'ImageSave', 'ECommerceImageSet']);

export const webExecution = Object.freeze({
    chatTransport: webChatTransport,
    mediaTransport: webMediaTransport,
    validate({ state, plan }) {
        if (plan.executionOrder.some(id => !supported.has(state.nodes.get(id)?.type))) {
            throw new Error('当前网页流程包含尚不支持的节点，请调整运行范围。');
        }
    }
});
