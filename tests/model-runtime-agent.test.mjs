import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures/model-api/runtime.mjs';
import { harness } from './fixtures/model-api/harness.mjs';
import { responses, search } from './fixtures/model-api/families.mjs';
import { createPromptAgentModelReply } from '../js/features/prompt-agent/prompt-agent-model.js';
import { getSummarySearchSources } from '../js/features/prompt-agent/prompt-agent-search-data.js';
import { previewMessage, agentExecution, canvasPermit } from '../js/features/prompt-agent/agent-model-events.js';
import { restoreCanvasPlan } from '../js/features/prompt-agent/prompt-agent-canvas-plan.js';

test('a live canvas permission cannot replay a side effect or authorize a paid step by implication', async () => {
    const plan = { id: 'p', version: 1, steps: [] };
    const permit = canvasPermit(agentExecution(), 'reply', 'apply');
    let writes = 0, snapshot;
    const apply = () => { snapshot = structuredClone(plan); writes++; };
    const run = kind => permit(kind, plan, () => true, () => {}, apply);
    await assert.rejects(run('paid'));
    await run('write');
    await assert.rejects(run('write'));
    assert.equal(restoreCanvasPlan(snapshot).modelOperations[0].status, 'unverified');
    assert.equal(restoreCanvasPlan(plan).modelOperations[0].status, 'completed');
    assert.equal(writes, 1);
});

const reply = (text, evidence = true) => ({ ...responses, output: [
    { type: 'message', content: [{ type: 'output_text', text }] }, ...(evidence ? [search] : [])
] });
function setup(...replies) {
    const { model, provider } = fixture('openai-responses');
    const { captured, transport } = harness(() => replies.shift(), { split: 9999 });
    const options = { message: '天气如何', providerId: provider.id, providers: [provider], model, transport,
        searchSettings: { mode: 'auto' }, getHeaders() { assert.fail('legacy headers'); } };
    return { options, captured };
}
test('Agent shows only message previews and archives native single-request evidence', async () => {
    assert.equal(previewMessage('{"nested":{"message":"hidden"},"message":"hello'), 'hello');
    const { options, captured } = setup(reply('{"intent":"chat","message":"晴天"}'));
    const previews = [];
    const result = await createPromptAgentModelReply({ ...options, onPreview: value => previews.push(value) });
    assert.equal(result.message, '晴天');
    assert.deepEqual(previews, ['晴天']);
    assert.equal(captured.length, 1);
    assert.equal(result.search.searched, true);
    const id = result.search.sources[0].id;
    assert.equal(getSummarySearchSources({ contextSummary: '[[source:' + id + ']]', archivedMessages: [result] })[0].id, id);
});
test('image retrieval uses two stages, keeps evidence on invalid reply and never executes an operation', async () => {
    const { options, captured } = setup(reply('素材'), reply('{"canvasExecution":"run"', false));
    const result = await createPromptAgentModelReply({ ...options, message: '搜索图片' });
    assert.equal(captured.length, 2);
    assert.equal(captured[1].body.tools, undefined);
    assert.equal(result.search.searched, true);
    assert.equal(result.canvasExecution, undefined);
    assert.match(result.message, /保留/);
});
test('unverified required search stops without a second request', async () => {
    const { options, captured } = setup(reply('假结果', false));
    const result = await createPromptAgentModelReply({ ...options, searchSettings: { mode: 'required' } });
    assert.equal(result.search.searched, false);
    assert.equal(captured.length, 1);
    assert.match(result.message, /没有可核验/);
});
