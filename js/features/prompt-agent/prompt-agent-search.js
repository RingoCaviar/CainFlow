import { resolveAgentProvider } from './prompt-agent-provider.js';
import { trackAgentRequest } from './prompt-agent-request.js';
import { createChatRequestPlan, requestChatCompletion } from '../execution/chat-request-plan.js';
import { agentEvidence } from './agent-model-events.js';

function assertActive(signal) {
    if (signal?.aborted) throw new DOMException('搜索已取消', 'AbortError');
}

export async function searchPromptAgent({ model, providers, providerId = '', recordRequest, workflowId, kind, query, fetchRef = fetch, signal, execution, transport }) {
    assertActive(signal);
    [model, providers] = JSON.parse(JSON.stringify([model, providers]));
    const provider = resolveAgentProvider(model, providers, providerId);
    const plan = createChatRequestPlan({ model, provider, search: { mode: 'required', kind },
        messages: [{ role: 'user', content: query }] });
    const response = await trackAgentRequest(plan, () => requestChatCompletion(plan, { fetchRef, signal, execution, transport }),
        { recordRequest, workflowId, signal, purpose: kind === 'images' ? 'image-search' : 'web-search' });
    return agentEvidence(response, query, true);
}
