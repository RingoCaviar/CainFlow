import { check, isRecord, ModelContractError, snapshot } from '../contracts/values.js';
import { createChatRequest, previewChatRequest } from '../contracts/chat-request.js';
import { diagnostic, parametersFor } from './parameters.js';
import { grantVersion, bindUploads, makePlan, previewBody } from './plan.js';
import { inRange } from '../profiles/capabilities.js';

const failed = diagnostics => diagnostics.some(d => d.severity === 'error');

export function createModelResolver(registry, adapters) {
    const encoders = new Map(Object.entries(adapters));
    const issued = new WeakSet();

    function resolve(input, settings = {}) {
        let intent;
        try {
            const request = createChatRequest(input);
            intent = previewChatRequest(request);
            const context = snapshot(settings, 'context');
            check(isRecord(context), 'context');
            for (const key of ['defaults', 'connected', 'drafts', 'assets']) {
                check(context[key] === undefined || isRecord(context[key]), key);
            }
            const { deploymentId } = request;
            const { candidates, deployment, types, revisions, rules } = registry.getCapabilities(deploymentId, context.endpointId);
            const results = candidates.map(({ endpoint, capabilities }) => {
                const { id: endpointId, protocolId } = endpoint;
                const { parameters, sources, diagnostics, required, confidence } = parametersFor(request, context, types, capabilities, rules);
                const summary = { endpointId, protocolId, required, confidence, diagnostics, sources };
                const authorizationVersion = grantVersion(context.authorization, deployment, endpoint);
                if (!authorizationVersion) {
                    diagnostics.push(diagnostic('unauthorized', 'endpointId', 'authorization'));
                }
                const encode = encoders.get(protocolId);
                if (!encode) diagnostics.push(diagnostic('missing_adapter', 'protocolId', 'protocol'));
                if (failed(diagnostics)) return { summary };
                const stream = request.delivery === 'stream' ||
                    (request.delivery === 'auto' && capabilities.stream.status === 'supported');
                const model = deployment.upstreamModelId;
                try {
                    const { generation, reasoning, extensions, ...content } = request;
                    const encoded = encode(snapshot({ request: content, parameters, stream, model, endpointId, required,
                        encoding: endpoint.encoding ?? {} }));
                    if (encoded?.unsupported?.length) {
                        for (const field of encoded.unsupported) diagnostics.push(diagnostic('unencodable', field, 'protocol'));
                        return { summary };
                    }
                    const plan = makePlan(encoded, {
                        request, parameters, sources, model, stream, required, deploymentId, endpointId, protocolId, revisions,
                        providerId: deployment.providerId, profileId: deployment.profileId,
                        generation: registry.generation, url: endpoint.url, idempotency: endpoint.idempotency, authorizationVersion
                    }, context);
                    return { plan, summary };
                } catch (error) {
                    if (!(error instanceof ModelContractError)) throw error;
                    diagnostics.push(diagnostic(error.code, error.path, 'protocol'));
                    return { summary };
                }
            });
            const rank = ({ summary }) => (summary.confidence === 'unknown' ? 2 : 0) +
                Number(summary.endpointId !== deployment.defaultEndpointId);
            const winner = results.filter(r => r.plan).sort((a, b) => rank(a) - rank(b))[0];
            const result = snapshot({ intent, candidates: results.map(r => r.summary), selected: winner?.summary,
                plan: winner?.plan, diagnostics: winner?.summary.diagnostics ?? results.flatMap(r => r.summary.diagnostics) });
            if (result.plan) issued.add(result.plan);
            return result;
        } catch (error) {
            if (!(error instanceof ModelContractError)) throw error;
            return snapshot({ intent, diagnostics: [diagnostic(error.code, error.path, 'request')] });
        }
    }

    function bind(plan, context, files = {}) {
        check(issued.has(plan), 'plan', 'invalid_plan');
        const { deployment, candidates: [candidate], security } = registry.getCapabilities(plan.deploymentId, plan.endpointId);
        const { endpoint } = candidate;
        check(grantVersion(context.authorization, deployment, endpoint) === plan.authorizationVersion &&
            endpoint.url === plan.url &&
            endpoint.protocolId === plan.protocolId && deployment.providerId === plan.providerId, 'authorization', 'revoked');
        for (const key of [...Object.keys(plan.parameters), ...plan.required, ...(plan.stream ? ['stream'] : [])]) {
            const rule = security[key];
            if (!rule) continue;
            check(rule.status !== 'unsupported' &&
                (!Object.hasOwn(plan.parameters, key) || inRange(plan.parameters[key], rule)), key, 'revoked');
        }
        return bindUploads(plan, context, files);
    }

    return Object.freeze({
        resolve, bind,
        validate: (input, context) => resolve(input, context).diagnostics,
        preview(input, context) {
            const { plan, ...report } = resolve(input, context);
            return snapshot({ ...report, body: plan && previewBody(plan), method: plan?.method, url: plan?.url });
        },
        isCurrent(plan, input, context) {
            return issued.has(plan) && JSON.stringify(plan) === JSON.stringify(resolve(input, context).plan);
        }
    });
}
