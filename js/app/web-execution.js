import { webChatTransport, webMediaTransport } from '../features/model-api/index.js';
import { getNodeDefinition } from '../nodes/registry.js';

export const webExecution = Object.freeze({
    chatTransport: webChatTransport,
    mediaTransport: webMediaTransport,
    validate({ state, plan }) {
        for (const id of plan.executionOrder) {
            const type = state.nodes.get(id)?.type;
            if (type === 'TextInput') continue;
            const definition = getNodeDefinition(type);
            if (!definition?.type || definition.type === 'ArkInference') {
                throw new Error(`当前网页流程包含尚不支持的节点（${definition?.title || '未知节点'}），请调整运行范围。`);
            }
        }
    }
});
