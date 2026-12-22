import { check, nonBlank } from '../contracts/values.js';
import { parseArguments } from './structured.js';

function append(previous, { delta, mode = 'delta' }) {
    check(typeof delta === 'string', 'delta', 'invalid_delta');
    if (mode === 'delta') return previous + delta;
    check(mode === 'snapshot' && delta.startsWith(previous), 'delta', 'invalid_snapshot');
    return delta;
}

export function createBlocks(validators) {
    const blocks = new Map();
    const calls = new Map();

    function addText(event) {
        const { blockId, index } = event;
        const type = event.type.split('.')[0];
        const key = type + ':' + blockId;
        check(nonBlank(blockId), 'blockId', 'invalid_block');
        const block = blocks.get(key) ?? { type, blockId, text: '', position: blocks.size };
        if (index !== undefined) {
            check(Number.isSafeInteger(index) && index >= 0 && (block.index ?? index) === index, 'index', 'invalid_block');
            block.index = index;
        }
        block.text = append(block.text, event);
        blocks.set(key, block);
    }

    function addTool(event) {
        const { callId, name, type } = event;
        const call = calls.get(callId);
        if (type === 'tool.started') {
            check(nonBlank(callId) && !call && validators.has(name), 'callId', 'invalid_tool');
            calls.set(callId, { callId, name, buffer: '' });
            return;
        }
        check(call && !call.arguments, 'callId', 'invalid_tool_state');
        if (type === 'tool.arguments.delta') call.buffer = append(call.buffer, event);
        else call.arguments = parseArguments(call.buffer, validators.get(call.name));
    }

    function read() {
        const content = [...blocks.values()]
            .sort((a, b) => (a.index ?? a.position) - (b.index ?? b.position))
            .map(({ type, blockId, text }) => ({ type, blockId, text }));
        const join = type => content.filter(block => block.type === type).map(block => block.text).join('');
        return { content, text: join('text'), reasoning: join('reasoning'), refusal: join('refusal') };
    }

    function completedCalls() {
        return [...calls.values()].map(call => {
            check(call.arguments, 'arguments', 'unfinished_tool');
            return { callId: call.callId, name: call.name, arguments: call.arguments };
        });
    }

    return { addText, addTool, read, completedCalls };
}
