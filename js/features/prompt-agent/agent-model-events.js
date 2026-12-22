import { createModelExecution } from '../model-api/index.js';
import { normalizeAgentSearch } from './prompt-agent-search-data.js';

export function agentExecution(signal) {
    return createModelExecution({ executionId: crypto.randomUUID(), signal, retries: 0 });
}

// A live user instruction can authorize one application and, separately, one run.
// Only the records are serializable. Restoring a plan never restores permission.
export function canvasPermit(execution, callId, mode) {
    const ids = { write: crypto.randomUUID(), paid: crypto.randomUUID() };
    return async (kind, plan, current, changed, apply) => {
        const authorized = current() && (kind === 'write' || (kind === 'paid' && mode === 'run'));
        const operationId = ids[kind];
        const { execute, ...entry } = await execution.beginOperation({ operationId, callId, kind, authorized });
        if (!execute || !current()) throw new Error('授权已使用或失效，请核实画布状态。');
        const records = plan.modelOperations ||= [];
        const index = records.push(entry) - 1;
        changed(plan);
        try {
            if (!current()) throw new Error('会话已变化。');
            await apply();
            records[index] = await execution.completeOperation(operationId, plan.id);
        } catch (error) {
            records[index] = { ...entry, status: 'unverified' };
            throw error;
        } finally { changed(plan); }
    };
}

// Only a top-level message string may be shown before the complete JSON is validated.
export function previewMessage(raw) {
    const input = raw.trimStart().replace(/^```(?:json)?\s*/i, '');
    if (!input.startsWith('{')) return '';
    let depth = 0;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if ('[{'.includes(ch)) depth++;
        if (']}'.includes(ch) && --depth <= 0) break;
        if (ch !== '"') continue;
        const field = depth === 1 && /^"message"\s*:\s*"/.exec(input.slice(i));
        if (field) i += field[0].length - 1;
        const start = i;
        while (++i < input.length && input[i] !== '"') {
            if (input[i] === '\\') i += input[i + 1] === 'u' ? 5 : 1;
        }
        if (field) {
            try { return JSON.parse(input.slice(start, i) + '"'); }
            catch { return ''; }
        }
    }
    return '';
}

export function agentEvidence({ result, text }, query, separate = false) {
    const { status, sources, queries, citations, images, kind } = result.searchEvidence;
    const searched = status === 'verified';
    const notice = !searched ? '没有可核验的搜索执行记录。' : !sources.length ? '已执行搜索，未返回可核验的来源。' : '';
    return normalizeAgentSearch({ searched, status, kind, query: queries[0] || query, queries, citations,
        text: separate && searched ? text : '', sources, notice,
        images: images.map(({ sourceId, url, caption }, index) => ({
            id: sourceId + '-' + index, imageUrl: url, title: caption,
            pageUrl: sources.find(s => s.id === sourceId)?.url
        })) });
}
