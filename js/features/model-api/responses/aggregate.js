import { check, fields, isRecord, ModelContractError, nonBlank, snapshot } from '../contracts/values.js';
import { createBlocks } from './blocks.js';
import { compileSchema, parseOutput } from './structured.js';

const identities = ['executionId', 'requestId', 'attemptId'];
const reasons = ['stop', 'length', 'tool_call', 'content_filter', 'refusal', 'unknown'];
const tokenFields = ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'];

function updateUsage(target, { source = 'reported', usage }) {
    check(['reported', 'estimated'].includes(source), 'source', 'invalid_usage');
    fields(usage, 'usage', tokenFields);
    check(Object.values(usage).every(n => Number.isSafeInteger(n) && n >= 0), 'usage', 'invalid_usage');
    target[source] = { ...target[source], ...usage };
}

// Sequence orders normalized events. Only an adapter-certified upstream ID proves replay.
function createCursor(context) {
    const seen = new Map();
    let last = -1;
    return event => {
        const { type, sequence, timestamp, sourceEventId, candidateIndex, ...payload } = event;
        check(identities.every(key => event[key] === context[key]), 'attempt', 'identity_mismatch');
        check(nonBlank(type) && Number.isFinite(timestamp) && Number.isSafeInteger(candidateIndex) &&
            candidateIndex >= 0, 'event', 'invalid_event');
        check(Number.isSafeInteger(sequence) && sequence > last, 'sequence', 'invalid_sequence');
        last = sequence;
        if (sourceEventId === undefined) return true;
        check(nonBlank(sourceEventId), 'sourceEventId', 'invalid_event');
        const key = JSON.stringify([candidateIndex, sourceEventId]);
        const signature = JSON.stringify([type, payload], (_, value) => isRecord(value)
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
            : value);
        if (seen.has(key)) {
            check(seen.get(key) === signature, 'sourceEventId', 'conflicting_replay');
            return false;
        }
        seen.set(key, signature);
        return true;
    };
}

export function createResponseAggregator(options) {
    const context = snapshot(options, 'context');
    check(isRecord(context) && identities.every(key => nonBlank(context[key])), 'context');
    const { output = { type: 'text' }, tools = [] } = context;
    check(isRecord(output) && ['text', 'json', 'json_schema'].includes(output.type), 'output');
    const validate = output.type === 'json_schema' ? compileSchema(output.schema) : undefined;
    const validators = new Map();
    check(Array.isArray(tools), 'tools');
    for (const tool of tools) {
        check(nonBlank(tool?.name) && !validators.has(tool.name), 'tools');
        validators.set(tool.name, compileSchema(tool.parameters));
    }
    const blocks = createBlocks(validators);
    const advance = createCursor(context);
    const data = { id: context.requestId, usage: {}, metadata: {}, warnings: [], citations: [], search: [] };
    const diagnostics = [];
    let started = false;
    let result;
    let finishReason = 'unknown';

    function settle(status, error, native) {
        const body = blocks.read();
        let toolCalls = [];
        let structuredOutput;
        if (status === 'completed') {
            const refused = nonBlank(body.refusal) || finishReason === 'refusal';
            const calls = blocks.completedCalls();
            if (calls.length || finishReason === 'tool_call') {
                check(calls.length && !refused && ['tool_call', 'stop'].includes(finishReason), 'tools', 'invalid_tool_finish');
                toolCalls = calls;
            } else if (!refused && output.type !== 'text') {
                structuredOutput = parseOutput(body.text, native, validate);
            }
            check(nonBlank(body.text) || refused || toolCalls.length || structuredOutput !== undefined,
                'response', 'empty_response');
        }
        result = snapshot({ ...data, ...body, status, finishReason, error, toolCalls, structuredOutput }, 'result');
        return result;
    }

    function receive(event) {
        if (!advance(event)) return;
        if (event.candidateIndex !== 0) {
            if (!data.warnings.includes('extra_candidate')) data.warnings.push('extra_candidate');
            return;
        }
        const { type } = event;
        if (type === 'response.failed' || type === 'response.cancelled' || type === 'response.interrupted') {
            const status = type.slice('response.'.length);
            return settle(status, { code: nonBlank(event.error?.code) ? event.error.code : status });
        }
        if (type === 'response.started') {
            check(!started, 'response', 'duplicate_start');
            started = true;
            return;
        }
        check(started, 'response', 'missing_start');
        switch (type) {
            case 'text.delta':
            case 'reasoning.delta':
            case 'refusal.delta':
                return blocks.addText(event);
            case 'tool.started':
            case 'tool.arguments.delta':
            case 'tool.completed':
                return blocks.addTool(event);
            case 'usage.updated':
                return updateUsage(data.usage, event);
            case 'metadata.updated':
                fields(event.metadata, 'metadata', ['model', 'responseId', 'requestId']);
                check(Object.values(event.metadata).every(nonBlank), 'metadata', 'invalid_metadata');
                Object.assign(data.metadata, event.metadata);
                return;
            case 'response.warning':
                check(nonBlank(event.code), 'warning', 'invalid_warning');
                data.warnings.push(event.code);
                return;
            case 'citation.added':
                check(isRecord(event.citation), 'citation', 'invalid_citation');
                data.citations.push(event.citation);
                return;
            case 'search.started':
            case 'search.query':
            case 'search.source.added':
            case 'search.image.added':
            case 'search.completed':
            case 'search.failed':
                data.search.push({ type, data: event.data });
                return;
            case 'response.completed':
                if (event.finishReason !== undefined) {
                    check(reasons.includes(event.finishReason), 'finishReason', 'invalid_finish_reason');
                    finishReason = event.finishReason;
                }
                return settle('completed', undefined, event.structuredOutput);
            default:
                throw new ModelContractError('unknown_event', 'type');
        }
    }

    function apply(event) {
        if (result) {
            diagnostics.push('late_event');
            return result;
        }
        try {
            check(isRecord(event), 'event', 'invalid_event');
            return receive(snapshot(event, 'event'));
        } catch (error) {
            if (!(error instanceof ModelContractError)) throw error;
            return settle('failed', { code: error.code });
        }
    }

    return {
        apply,
        finish: () => result ?? settle('interrupted', { code: 'missing_terminal' }),
        get result() { return result; },
        get diagnostics() { return diagnostics.slice(); }
    };
}
