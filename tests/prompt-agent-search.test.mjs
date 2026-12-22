import test from 'node:test';
import assert from 'node:assert/strict';
import { searchPromptAgent } from '../js/features/prompt-agent/prompt-agent-search.js';
import { normalizeAgentSearch } from '../js/features/prompt-agent/prompt-agent-search-data.js';
import { createPromptAgentModelReply } from '../js/features/prompt-agent/prompt-agent-model.js';
import { withFixtureGateway } from './fixtures/model-api/consumer.mjs';
import { createPromptAgentConversationStore } from '../js/features/prompt-agent/prompt-agent-conversation-store.js';
import { createPromptAgentInput } from '../js/features/prompt-agent/prompt-agent-input.js';
import { measurePromptAgentContext } from '../js/features/prompt-agent/prompt-agent-token-budget.js';
import { createPromptAgentReferenceSource } from '../js/features/prompt-agent/prompt-agent-reference-source.js';

const provider = { id: 'p', endpoint: 'https://api.example.test/v1', apikey: 'test-key' };
const chat = { id: 'chat', modelId: 'gpt-4o', protocol: 'openai', providerIds: ['p'] };
const options = { model: chat, providers: [provider], providerId: 'p', message: '查证', searchSettings: { mode: 'auto' } };
const reply = withFixtureGateway(createPromptAgentModelReply);
const result = () => normalizeAgentSearch({ searched: true, status: 'verified', query: 'bridge', kind: 'images',
    sources: [{ id: 'stest-1', url: 'https://source.test/page', title: 'Source' }],
    images: [{ id: 'image-1', pageUrl: 'https://source.test/page', imageUrl: 'https://image.test/full.png', title: 'Bridge' }] });
const response = payload => Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] });

test('a native search uses one selected endpoint and cannot manufacture evidence', async () => {
    const calls = [];
    const answer = await reply({ ...options, fetchRef: async (_, { body }) => {
        calls.push(JSON.parse(body));
        return response({ intent: 'chat', message: 'https://source.test', searched: true });
    } });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].web_search_options, {});
    assert.equal(answer.search.searched, false);
    assert.deepEqual(answer.search.sources, []);
    assert.equal(answer.message, 'https://source.test');
});

test('search off omits tools and rejects model-authored searches, fake sources and second requests', async () => {
    for (const payload of [{ searchRequest: { kind: 'web', query: 'facts' } }, { intent: 'chat', message: '[[source:fake]]' }]) {
        const calls = [];
        await assert.rejects(reply({ ...options, searchSettings: { mode: 'off' }, fetchRef: async (_, { body }) => {
            calls.push(JSON.parse(body)); return response(payload);
        } }), /搜索|来源/);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].web_search_options, undefined);
    }
});

test('an HTTP error or cancellation stops retrieval without synthesis or fallback', async () => {
    const search = withFixtureGateway(searchPromptAgent);
    let calls = 0;
    await assert.rejects(search({ ...options, kind: 'web', query: 'bridge', fetchRef: async () => {
        calls++; return new Response(null, { status: 403 });
    } }), e => e.status === 403);
    const controller = new AbortController();
    await assert.rejects(reply({ ...options, message: '找一些图片', signal: controller.signal,
        searchRef: async () => { controller.abort(); return result(); }, fetchRef: () => calls++ }), { name: 'AbortError' });
    assert.equal(calls, 1);
});

test('image search requires evidence and unsafe metadata is not persisted', async () => {
    const stopped = await reply({ ...options, message: '找一些图片', searchRef: async () => ({ searched: false }),
        fetchRef: assert.fail });
    assert.equal(stopped.promptPlan, null);
    assert.equal(stopped.search.searched, false);
    const unsafe = normalizeAgentSearch({ images: [{ id: 'x', imageUrl: 'javascript:bad', pageUrl: 'https://site.test' }],
        sources: [{ id: 'x', url: 'file:///private' }] });
    assert.deepEqual(unsafe.images, []);
    assert.deepEqual(unsafe.sources, []);
});

test('search settings and evidence restore, compact and clear with workflow isolation', () => {
    const store = createPromptAgentConversationStore();
    store.setSearchSettings({ mode: 'off', modelId: 'search' });
    store.append({ role: 'agent', text: '结论 [[source:stest-1]]', search: result() });
    const before = measurePromptAgentContext({ conversation: store.getCompactionContext() }).used;
    assert.ok(before > measurePromptAgentContext({}).used);
    store.compact('结论来自 [[source:stest-1]]');
    const copy = createPromptAgentConversationStore(); copy.restore(JSON.parse(JSON.stringify(store.snapshot())));
    assert.equal(copy.snapshot().archivedMessages[0].search.images[0].imageUrl, result().images[0].imageUrl);
    const input = createPromptAgentInput({ conversation: copy.getCompactionContext() });
    assert.match(input.messages.at(-1).content, /earlierSearchSources.*stest-1/);
    const compacted = copy.getCompactionContext();
    compacted.contextSummary = '已切换创作主题，不再需要旧资料';
    assert.deepEqual(JSON.parse(createPromptAgentInput({ conversation: compacted }).messages.at(-1).content).earlierSearchSources, [], 'irrelevant archived evidence stays out of the effective context');
    copy.clear(); assert.deepEqual(copy.getSearchSettings(), { mode: 'off', modelId: 'search' });
    assert.equal(copy.snapshot().archivedMessages, undefined);
    copy.restore({}); assert.deepEqual(copy.getSearchSettings(), { mode: 'off', modelId: '' });
});

test('web selection persists a local import, reuses it offline, and respects edits, failures and cancellation', async () => {
    const state = { nodes: new Map() }; let reads = 0, created = 0, current = true, failSave = false;
    const pixels = 'data:image/png;base64,AAAA';
    const adapter = { getSceneReferenceImages: () => [...state.nodes.values()].map(node => ({ referenceId: `node:${node.id}`, sourceNodeId: node.id })), readSceneReferenceImage: async ref => ({ ...ref, dataUrl: pixels }) };
    const source = createPromptAgentReferenceSource({ state, nodeAdapter: adapter,
        readWebImage: async () => { reads++; return pixels; },
        createImportNode: () => { const id = `${++created}`; state.nodes.set(id, { id, type: 'ImageImport' }); return id; },
        loadImageData: async id => { if (failSave) return false; state.nodes.get(id).imageImportAssetKey = 'media:local'; return true; }
    });
    const image = result().images[0]; const candidate = () => ({ historyId: `web:${image.imageUrl}`, name: image.title, webImage: image });
    const first = await source.importReference(candidate(), { isCurrent: () => current });
    state.nodes.set(first.sourceNodeId, JSON.parse(JSON.stringify(state.nodes.get(first.sourceNodeId))));
    const again = await source.importReference(candidate(), { isCurrent: () => current });
    assert.equal(first.sourceNodeId, again.sourceNodeId); assert.equal(reads, 1); assert.equal(created, 1);
    assert.equal(state.nodes.get('1').agentReferenceSource.web.pageUrl, image.pageUrl);
    state.nodes.get('1').imageImportAssetKey = 'media:edited';
    failSave = true; const retry = candidate();
    await assert.rejects(source.importReference(retry, { isCurrent: () => current }), /保存失败/);
    failSave = false; await source.importReference(retry, { isCurrent: () => current });
    assert.equal(reads, 2); assert.equal(created, 2);
    current = false; assert.equal(await source.importReference(candidate(), { isCurrent: () => current }), null);
});

test('web originals that finish after removal or workflow activation never create a node', async () => {
    let finish, current = true, calls = 0;
    const source = createPromptAgentReferenceSource({ state: { nodes: new Map() }, nodeAdapter: {},
        readWebImage: () => { calls++; return new Promise(resolve => { finish = resolve; }); },
        createImportNode: () => assert.fail('cancelled import must not create a node')
    });
    const candidate = { historyId: 'web:test', webImage: result().images[0] };
    const operation = source.importReference(candidate, { isCurrent: () => current });
    current = false; finish('data:image/png;base64,AAAA');
    assert.equal(await operation, null);
    assert.equal(calls, 1);
    assert.equal(candidate.resolvedImage, undefined, 'late original is not retained for replay');
});
