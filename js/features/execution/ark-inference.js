import { createArkInferenceRequestPlan, executeArkPlan, arkRequestTransport } from '../model-api/index.js';
export {
    ARK_INFERENCE_OPERATIONS, getArkInferenceOperation, parseArkInferenceParams, createArkInferenceRequestPlan
} from '../model-api/index.js';

// Compatibility for pre-migration connections. Modern deployments authorize inside their transport.
export async function executeArkInference({ model, provider, input, media, params, protocol, signal, requestProvider,
    pollIntervalMs, maxPollAttempts }) {
    const endpoint = { endpoint: provider?.endpoint, autoComplete: provider?.autoComplete };
    const plan = createArkInferenceRequestPlan({ model, provider: endpoint, input, media, params, protocol });
    const send = arkRequestTransport(provider, requestProvider);
    return executeArkPlan(plan, { provider: endpoint, signal, requestProvider: send, pollIntervalMs, maxPollAttempts });
}
