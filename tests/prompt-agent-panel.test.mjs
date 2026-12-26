import assert from 'node:assert/strict';
import test from 'node:test';

import { createPromptAgentController } from '../js/features/prompt-agent/prompt-agent-controller.js';
import { createPromptAgentConversationStore } from '../js/features/prompt-agent/prompt-agent-conversation-store.js';
import { measurePromptAgentContext } from '../js/features/prompt-agent/prompt-agent-token-budget.js';
import { bindChat, bindFixtureModels, withFixtureGateway } from './fixtures/model-api/consumer.mjs';
import { createPromptAgentModelReply as rawcreatePromptAgentModelReply } from '../js/features/prompt-agent/prompt-agent-model.js';
const createPromptAgentModelReply = withFixtureGateway(rawcreatePromptAgentModelReply);

const TEST_CHAT_MODEL = { id: 'chat-1', modelId: 'chat-test', name: 'Chat test', providerIds: ['fixture'] };
const TEST_COMPACTION_MODEL = { id: 'compact-1', modelId: 'compact-test', name: 'Compact test', providerIds: ['fixture'] };
const TEST_COMPACTION_PROVIDER = { id: 'fixture', endpoint: 'https://controlled.test/v1', apikey: 'test' };
const TEST_IMAGE_MODEL = { id: 'image-model-1', modelId: 'image-test', name: 'Image test' };
function boundImageModel(modelId = 'image-test', protocol = 'openai') {
    return bindFixtureModels({ models: [{ ...TEST_IMAGE_MODEL, providerIds: [TEST_COMPACTION_PROVIDER.id], modelId, taskType: 'image', protocol }],
        providers: [TEST_COMPACTION_PROVIDER] }).models[0];
}

test('a background compaction error stays with its workflow and is visible when returning', async () => {
    let fail;
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const app = createWorkflowHarness(async () => { throw new Error('must not send'); }, {
        getAutoCompactTokenLimit: () => 4000,
        createCompaction: () => new Promise((_resolve, reject) => { fail = reject; markStarted(); })
    });
    app.controller.restoreWorkflow({ messages: [{ role: 'user', text: 'A上下文'.repeat(5000) }] });
    enterText(app.elements, 'A待发送'); const pending = app.controller.submit();
    await started;
    app.switchTo('B');
    fail(new Error('A独有压缩错误')); await pending;
    assert.doesNotMatch(app.elements['prompt-agent-command-status'].textContent, /A独有/);
    app.switchTo('A');
    assert.match(app.elements['prompt-agent-command-status'].textContent, /A独有压缩错误/);
    assert.equal(app.elements['prompt-agent-input'].value, 'A待发送');
});

for (const action of ['cancel', 'clear']) test(`${action} affects only the visible workflow Agent request`, async () => {
    const pending = new Map();
    const app = createWorkflowHarness(request => new Promise(resolve => pending.set(request.message, { request, resolve })));
    enterText(app.elements, 'A请求'); const a = app.controller.submit();
    await new Promise(resolve => setImmediate(resolve));
    app.switchTo('B');
    enterText(app.elements, 'B请求'); const b = app.controller.submit();
    await new Promise(resolve => setImmediate(resolve));
    if (action === 'cancel') app.controller.cancelRequest();
    else { enterText(app.elements, '/clear'); await app.controller.submit(); }
    assert.equal(pending.get('A请求').request.signal.aborted, false);
    assert.equal(pending.get('B请求').request.signal.aborted, true);
    pending.get('A请求').resolve({ message: 'A正常完成' }); await a;
    pending.get('B请求').resolve({ message: 'B已取消的晚到回复' }); await b;
    assert.doesNotMatch(JSON.stringify(app.controller.snapshotWorkflow()), /A正常完成|B已取消的晚到回复/);
    app.switchTo('A');
    assert.match(JSON.stringify(app.controller.snapshotWorkflow()), /A正常完成/);
});

test('closing one workflow aborts only its Agent, and exit cleanup aborts all remaining requests', async () => {
    const pending = new Map();
    const app = createWorkflowHarness(request => new Promise(resolve => pending.set(request.message, { request, resolve })));
    enterText(app.elements, 'A请求'); const a = app.controller.submit();
    await new Promise(resolve => setImmediate(resolve));
    app.switchTo('B'); enterText(app.elements, 'B请求'); const b = app.controller.submit();
    await new Promise(resolve => setImmediate(resolve));
    app.documents.delete('A'); app.controller.cancelWorkflowRequest('A');
    assert.equal(pending.get('A请求').request.signal.aborted, true);
    assert.equal(pending.get('B请求').request.signal.aborted, false);
    app.controller.cancelAllRequests();
    assert.equal(pending.get('B请求').request.signal.aborted, true);
    pending.get('A请求').resolve({ message: '关闭后A晚到' });
    pending.get('B请求').resolve({ message: '退出后B晚到' });
    await Promise.all([a,b]);
    assert.equal(app.controller.hasRunningTasks(), false);
    assert.doesNotMatch(JSON.stringify(app.controller.snapshotWorkflow()), /晚到/);
});

test('manual compaction writes only its original workflow after switching', async () => {
    let finish;
    const app = createWorkflowHarness(async () => ({ message: 'unused' }), {
        createCompaction: () => new Promise(resolve => { finish = resolve; })
    });
    app.controller.restoreWorkflow({ messages: [{ role: 'user', text: 'A要压缩的对话' }] });
    enterText(app.elements, '/compact'); const compacting = app.controller.submit();
    app.switchTo('B', { messages: [{ role: 'user', text: 'B的对话' }] });
    finish({ summary: 'A独有摘要' }); await compacting;
    assert.doesNotMatch(JSON.stringify(app.controller.snapshotWorkflow()), /A独有摘要/);
    app.switchTo('A'); assert.equal(app.controller.snapshotWorkflow().contextSummary, 'A独有摘要');
});

test('automatic compaction continues in the original workflow without reading the newly active conversation', async () => {
    let finishCompact;
    const requests = [];
    const app = createWorkflowHarness(async request => { requests.push(request); return { message: 'A压缩后的回复' }; }, {
        getAutoCompactTokenLimit: () => 4000,
        createCompaction: () => new Promise(resolve => { finishCompact = resolve; })
    });
    app.controller.restoreWorkflow({ messages: [{ role: 'user', text: 'A旧上下文'.repeat(4000) }] });
    enterText(app.elements, 'A的新请求'); const sending = app.controller.submit();
    assert.equal(typeof finishCompact, 'function');
    app.switchTo('B', { messages: [{ role: 'user', text: 'B独立上下文' }] });
    enterText(app.elements, 'B的草稿');
    finishCompact({ summary: '只属于A的摘要' }); await sending;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].message, 'A的新请求');
    assert.match(JSON.stringify(requests[0].conversation), /只属于A的摘要/);
    assert.doesNotMatch(JSON.stringify(requests[0]), /B独立上下文|B的草稿/);
    assert.equal(app.elements['prompt-agent-input'].value, 'B的草稿');
    assert.doesNotMatch(JSON.stringify(app.controller.snapshotWorkflow()), /只属于A的摘要|A压缩后的回复/);
    app.switchTo('A');
    assert.match(JSON.stringify(app.controller.snapshotWorkflow()), /A压缩后的回复/);
    assert.equal(app.elements['prompt-agent-input'].value, '', 'sent A draft is consumed in A, not B');
});

function createWorkflowHarness(createReply, options = {}) {
    let id = 'A', controller;
    const documents = new Map([['A', null]]);
    const harness = createHarness(createReply, undefined, null, {
        ...options, getWorkflowId: () => id,
        mutateWorkflowConversation: (owner, reducer) => {
            if (!documents.has(owner)) return false;
            const next = reducer(owner === id ? controller.snapshotWorkflow() : documents.get(owner));
            if (!next) return false;
            documents.set(owner, next);
            if (owner === id) controller.syncWorkflowState(next);
            return true;
        }
    });
    controller = harness.controller;
    return { ...harness, documents,
        switchTo(next, initial = null) {
            documents.set(id, controller.snapshotWorkflow());
            if (!documents.has(next)) documents.set(next, initial);
            id = next; controller.restoreWorkflow(documents.get(next));
        }
    };
}

test('each workflow remembers its own chat model even after another workflow changes models', () => {
    let selected = 'chat-1';
    const { controller, elements } = createHarness(undefined, undefined, null, {
        getChatModels: () => [TEST_CHAT_MODEL, { ...TEST_CHAT_MODEL, id: 'chat-2' }],
        getSelectedModelId: () => selected, setSelectedModelId: id => { selected = id; }
    });
    controller.restoreWorkflow(null); controller.open();
    const first = controller.snapshotWorkflow();
    controller.restoreWorkflow(null); controller.open();
    elements['prompt-agent-model'].value = 'chat-2';
    elements['prompt-agent-model'].dispatch('change');
    const second = controller.snapshotWorkflow();
    controller.restoreWorkflow(first); controller.open();
    assert.equal(elements['prompt-agent-model'].value, 'chat-1');
    controller.restoreWorkflow(second); controller.open();
    assert.equal(elements['prompt-agent-model'].value, 'chat-2');
});

test('workflow Agent replies continue independently and complete only into their owning conversation', async () => {
    let workflowId = 'A';
    const workflows = new Map(), requests = new Map();
    let controller;
    const harness = createHarness(request => new Promise(resolve => requests.set(request.message, { request, resolve })), undefined, null, {
        getWorkflowId: () => workflowId,
        mutateWorkflowConversation: (id, reducer) => {
            const next = reducer(id === workflowId ? controller.snapshotWorkflow() : workflows.get(id));
            if (!next) return false;
            workflows.set(id, next);
            if (id === workflowId) controller.syncWorkflowState(next);
            return true;
        }
    });
    controller = harness.controller;
    const { elements } = harness;
    controller.restoreWorkflow({ messages: [{ role: 'user', text: 'A的上下文' }] });
    enterText(elements, 'A的请求'); const requestA = controller.submit();
    await new Promise(resolve => setImmediate(resolve));
    enterText(elements, 'A的未发送草稿'); workflows.set('A', controller.snapshotWorkflow());
    workflowId = 'B'; controller.restoreWorkflow({ messages: [{ role: 'user', text: 'B的上下文' }] });
    assert.equal(requests.get('A的请求').request.signal.aborted, false, 'switching workflows must not cancel another conversation');
    enterText(elements, 'B的请求'); const requestB = controller.submit();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(JSON.stringify(requests.get('B的请求').request.conversation), /B的上下文/);
    assert.doesNotMatch(JSON.stringify(requests.get('B的请求').request.conversation), /A的上下文|A的请求/);
    requests.get('A的请求').resolve({ message: '只属于A的回复' }); await requestA;
    assert.doesNotMatch(JSON.stringify(controller.snapshotWorkflow()), /只属于A的回复/);
    assert.match(JSON.stringify(workflows.get('A')), /只属于A的回复/);
    requests.get('B的请求').resolve({ message: '只属于B的回复' }); await requestB;
    assert.match(JSON.stringify(controller.snapshotWorkflow()), /只属于B的回复/);
    workflows.set('B', controller.snapshotWorkflow());
    workflowId = 'A'; controller.restoreWorkflow(workflows.get('A'));
    assert.equal(elements['prompt-agent-input'].value, 'A的未发送草稿');
    assert.doesNotMatch(JSON.stringify(controller.snapshotWorkflow()), /只属于B的回复/);
});

test('workflow conversations keep separate unsent drafts when switching and reopening', () => {
    const { controller, elements } = createHarness();
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '工作流A的历史' }] });
    enterText(elements, '工作流A尚未发送的草稿');
    const workflowA = controller.snapshotWorkflow();
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '工作流B的历史' }] });
    assert.equal(elements['prompt-agent-input'].value, '', 'new workflow must not inherit another conversation draft');
    enterText(elements, '工作流B的草稿');
    const workflowB = controller.snapshotWorkflow();
    controller.restoreWorkflow(workflowA);
    assert.equal(elements['prompt-agent-input'].value, '工作流A尚未发送的草稿');
    assert.equal(controller.snapshotWorkflow().messages[0].text, '工作流A的历史');
    controller.restoreWorkflow(workflowB);
    assert.equal(elements['prompt-agent-input'].value, '工作流B的草稿');
    assert.equal(controller.snapshotWorkflow().messages[0].text, '工作流B的历史');
});

test('cancel, clear and workflow activation discard late native search without synthesizing or restoring sources', async () => {
    for (const action of ['cancel', 'clear', 'restore']) {
        let completeSearch, requests = 0;
        const { controller, elements } = createHarness(request => createPromptAgentModelReply({ ...request,
            model: { id: 'chat', modelId: 'chat', protocol: 'openai', providerIds: ['p'], agentSearch: 'images' },
            providerId: 'p', providers: [{ id: 'p', endpoint: 'https://controlled.test', apikey: 'controlled-key' }],
            fetchRef: async () => {
                requests++;
                return new Promise(resolve => { completeSearch = () => resolve(Response.json({
                    choices: [{ message: { content: JSON.stringify({ intent: 'chat', message: 'late evidence' }) } }]
                })); });
            }
        }));
        enterText(elements, '查证最新资料');
        const sending = controller.submit();
        for (let tick = 0; !completeSearch && tick < 30; tick++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(typeof completeSearch, 'function');
        if (action === 'cancel') controller.cancelRequest();
        if (action === 'clear') { enterText(elements, '/clear'); await controller.submit(); }
        if (action === 'restore') controller.restoreWorkflow({ searchSettings: { mode: 'off', modelId: 'other' }, messages: [{ role: 'user', text: '另一个工作流' }] });
        completeSearch();
        await sending;
        assert.equal(requests, 1, 'late search cannot start synthesis');
        assert.doesNotMatch(JSON.stringify(controller.snapshotWorkflow()), /late evidence|source.test/);
        assert.doesNotMatch(elements['prompt-agent-command-status'].textContent, /正在/);
        if (action === 'restore') assert.deepEqual(controller.snapshotWorkflow().searchSettings, { mode: 'off', modelId: 'other' });
    }
});

test('a failed search clears its transient progress while keeping the visible error', async () => {
    const { controller, elements } = createHarness(async request => {
        request.onSearchStatus('正在搜索图片…');
        throw new Error('搜索接口暂不可用');
    });
    enterText(elements, '搜索图片'); await controller.submit();
    assert.equal(elements['prompt-agent-command-status'].hidden, true);
    assert.match(controller.snapshotWorkflow().messages.at(-1).text, /接口暂不可用/);
});

test('late latest-result reads cannot submit into a restored or cleared conversation', async () => {
    for (const action of ['restore', 'clear']) {
        let finish, replies = 0;
        const { controller, elements } = createHarness(async () => { replies++; return { message: 'bad' }; }, undefined, null, {
            referenceSource: { getContextReferences: () => [{ latestResult: true, referenceId: 'result', assetKey: 'media:B' }],
                hydrateLatestResults: () => new Promise(resolve => { finish = resolve; }) }
        });
        enterText(elements, '修改背景');
        const sending = controller.submit();
        if (action === 'restore') controller.restoreWorkflow({ messages: [{ role: 'user', text: '另一个工作流' }] });
        else { enterText(elements, '/clear'); await controller.submit(); }
        finish([{ latestResult: true, dataUrl: 'data:image/png;base64,BBBB' }]);
        await sending;
        assert.equal(replies, 0);
        assert.doesNotMatch(JSON.stringify(controller.snapshotWorkflow()), /BBBB|修改背景/);
    }
});

test('text-only Agent models stop explicit image mentions before consuming the draft', async () => {
    for (const model of [
        { ...TEST_CHAT_MODEL, capabilities: { imageInput: false } },
        { ...TEST_CHAT_MODEL, protocol: 'openai', modelId: 'o3-mini' }
    ]) {
        const requests = [];
        const { controller, elements } = createHarness(async request => { requests.push(request); return { message: '已收到' }; }, undefined, null, {
            getChatModels: () => [model], getProviders: () => [{ ...TEST_COMPACTION_PROVIDER, endpoint: 'https://api.openai.com/v1' }]
        });
        const original = { name: '参考原图', dataUrl: 'data:image/png;base64,AAAA', sourceNodeId: 'reference' };
        const request = '查看 @图片1';
        controller.restoreWorkflow({ draft: { text: request, referenceImages: [{ ...original, mentionToken: '@图片1', mentionOnly: true }] } });
        await controller.submit();
        assert.equal(requests.length, 0);
        assert.equal(elements['prompt-agent-input'].value, request);
        assert.match(elements['prompt-agent-reference-error'].textContent, /不支持图片输入/);
        assert.equal(controller.snapshotWorkflow().draft.referenceImages[0].dataUrl, original.dataUrl);

        controller.restoreWorkflow({ draft: { text: '描述构图', referenceImages: [original] } });
        await controller.submit();
        assert.equal(requests.length, 1, 'ordinary attachment metadata retains its existing text-only fallback');
    }
});

test('removing a mentioned image during compaction or image loading cancels submission', async () => {
    for (const phase of ['compaction', 'image read']) {
        let finish, requests = 0;
        const app = createWorkflowHarness(async () => { requests++; return { message: 'unexpected' }; }, {
            getChatModels: () => [bindChat(TEST_CHAT_MODEL, [TEST_COMPACTION_PROVIDER])],
            getProviders: () => [TEST_COMPACTION_PROVIDER],
            getSelectedModelId: () => TEST_CHAT_MODEL.id,
            ...(phase === 'compaction' ? {
            getAutoCompactTokenLimit: () => 4000,
            createCompaction: () => new Promise(resolve => { finish = () => resolve({ summary: '压缩摘要' }); })
        } : {
            referenceSource: { getContextReferences: () => [],
                hydrateLatestResults: images => new Promise(resolve => { finish = () => resolve(images); }) }
            })
        });
        const original = { name: '参考原图', dataUrl: 'data:image/png;base64,AAAA', sourceNodeId: 'reference', mentionToken: '@图片1', mentionOnly: true };
        app.controller.restoreWorkflow({
            messages: phase === 'compaction' ? [{ role: 'user', text: '压缩前旧记录'.repeat(5000) }] : [],
            draft: { text: '查看 @图片1', referenceImages: [original] }
        });
        const sending = app.controller.submit();
        for (let i = 0; !finish && i < 20; i++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(typeof finish, 'function', phase + ': ' + app.elements['prompt-agent-command-status'].textContent);
        if (phase === 'compaction') app.controller.removeNodeReferences(['reference']);
        else enterText(app.elements, '查看');
        finish();
        await sending;
        assert.equal(requests, 0);
        assert.match(app.elements['prompt-agent-command-status'].textContent, /@图片1 对应的参考图已不可用/);
        assert.doesNotMatch(JSON.stringify(app.controller.snapshotWorkflow().messages || []), /查看 @图片1/);
    }
});

test('server calibration is displayed but not persisted or carried into another workflow', async () => {
    const { controller, elements } = createHarness(async request => ({ message: '收到', intent: 'chat', tokenObservation: {
        inputTokens: 3000, measurement: measurePromptAgentContext({ ...request, model: TEST_CHAT_MODEL })
    } }));
    enterText(elements, '你好');
    await controller.submit();
    enterText(elements, '/compact');
    const meter = () => elements['prompt-agent-command-menu'].children[0].querySelector('.prompt-agent-context-usage');
    assert.match(meter().title, /接口实际输入用量校准/);
    assert.doesNotMatch(JSON.stringify(controller.snapshotWorkflow()), /tokenObservation/);
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '另一个工作流' }] });
    enterText(elements, '/compact');
    assert.doesNotMatch(meter().title, /接口实际输入用量校准/);
    enterText(elements, '/clear');
    await controller.submit();
    enterText(elements, '/compact');
    assert.equal(meter().attributes.get('aria-valuenow'), '0');
    assert.match(meter().title, /并非残留聊天/);
});

function selectedImageStore() {
    const store = createPromptAgentConversationStore();
    store.setImageModelId(TEST_IMAGE_MODEL.id);
    return store;
}

class ClassList {
    constructor(initial = []) { this.values = new Set(initial); }
    add(...names) { names.forEach((name) => this.values.add(name)); }
    remove(...names) { names.forEach((name) => this.values.delete(name)); }
    contains(name) { return this.values.has(name); }
    toggle(name, force) {
        const next = force === undefined ? !this.contains(name) : Boolean(force);
        if (next) this.add(name); else this.remove(name);
        return next;
    }
}

class FakeElement {
    constructor({ value = '', classes = [] } = {}) {
        this.value = value;
        this.classList = new ClassList(classes);
        this.attributes = new Map();
        this.dataset = {};
        this.listeners = new Map();
        this.children = [];
        this.textContent = '';
        this.disabled = false;
        this.open = false;
        this.style = { setProperty(name, value) { this[name] = value; } };
    }
    addEventListener(type, handler) { this.listeners.set(type, handler); }
    dispatch(type, event = {}) { return this.listeners.get(type)?.({ preventDefault() {}, target: this, ...event }); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    remove() {
        if (!this.parentElement) return;
        const index = this.parentElement.children.indexOf(this);
        if (index >= 0) this.parentElement.children.splice(index, 1);
    }
    replaceChildren() { this.children.length = 0; }
    querySelector(selector) {
        return this.children.find((child) => child.className === selector.slice(1)) || null;
    }
    querySelectorAll(selector) {
        const matches = child => selector === '[data-message-action="resend"]'
            ? child.dataset.messageAction === 'resend' : child.className === selector.slice(1);
        return this.children.flatMap(child => [ ...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    insertBefore(child, reference) {
        if (!reference) return this.appendChild(child);
        child.parentElement = this;
        this.children.splice(this.children.indexOf(reference), 0, child);
        return child;
    }
    blur() {}
    getBoundingClientRect() { return { width: 480 }; }
}

function createHarness(createReply = async () => ({
    message: '已整理你的创作方向。',
    workSummary: ['理解需求', '整理提示词方向'],
    promptPlan: {
        targetNodeId: 'image-1',
        prompt: '低饱和电影感海报',
        negativePrompt: '过度饱和',
        parameters: { aspectRatio: '16:9', resolution: '1K', count: 1 }
    }
}), nodeAdapter = {
    getSelectedContext: () => ({ nodeId: 'image-1', prompt: '旧提示词', negativePrompt: '', parameters: {}, referenceImages: [] }),
    applyPromptPlan: () => true
}, executionAdapter = null, controllerOptions = {}) {
    const elements = {
        'btn-prompt-agent': new FakeElement(),
        'prompt-agent-panel': new FakeElement(),
        'btn-close-prompt-agent': new FakeElement(),
        'prompt-agent-form': new FakeElement(),
        'prompt-agent-input': new FakeElement(),
        'prompt-agent-send': new FakeElement(),
        'prompt-agent-cancel': new FakeElement(),
        'prompt-agent-command-menu': new FakeElement(),
        'prompt-agent-command-status': new FakeElement(),
        'prompt-agent-model': new FakeElement(),
        'prompt-agent-model-hint': new FakeElement(),
        'prompt-agent-add-model': new FakeElement(),
        'prompt-agent-image-model': new FakeElement(),
        'prompt-agent-image-model-hint': new FakeElement(),
        'prompt-agent-image-model-status': new FakeElement(),
        'prompt-agent-add-image-model': new FakeElement(),
        'prompt-agent-messages': new FakeElement(),
        'prompt-agent-references': new FakeElement(),
        'prompt-agent-add-reference': new FakeElement(),
        'prompt-agent-reference-picker': new FakeElement(),
        'prompt-agent-reference-picker-close': new FakeElement(),
        'prompt-agent-reference-picker-list': new FakeElement(),
        'prompt-agent-reference-picker-status': new FakeElement(),
        'prompt-agent-reference-error': new FakeElement()
    };
    const documentRef = {
        activeElement: null,
        getElementById: (id) => elements[id] || null,
        createElementNS: () => new FakeElement(), createElement: () => new FakeElement()
    };
    const controller = createPromptAgentController({
        documentRef, createReply, nodeAdapter, executionAdapter,
        getChatModels: () => [TEST_CHAT_MODEL],
        getImageModels: () => [TEST_IMAGE_MODEL],
        conversationStore: selectedImageStore(), ...controllerOptions
    });
    controller.init();
    return { controller, elements };
}

function findResultImages(element) {
    return [ ...(element.className === 'prompt-agent-result-image' ? [element] : []),
        ...element.children.flatMap(findResultImages) ];
}

test('generated batches survive restore and open their own immutable preview batch', async () => {
    let batch = 0;
    const previews = [];
    const { controller, elements } = createHarness(undefined, undefined, {
        applyAndGenerate: async () => ({ status: 'completed', images: [`image-${++batch}-a`, `image-${batch}-b`],
            mediaAssetKeys: [`media:${batch}-a`, `media:${batch}-b`] })
    }, {
        openResultPreview: (images, index) => previews.push({ images, index }),
        loadResultImages: async (keys) => keys.map((key) => key.replace('media:', 'image-'))
    });
    elements['prompt-agent-input'].value = '保留两次生成';
    await controller.submit();
    const actions = elements['prompt-agent-messages'].children[1].querySelector('.prompt-agent-actions');
    await actions.children[1].dispatch('click');
    await actions.children[1].dispatch('click');
    const saved = JSON.parse(JSON.stringify(controller.snapshotWorkflow()));
    assert.equal(saved.messages[1].runs.length, 2);
    assert.deepEqual(saved.messages[1].runs[0].mediaAssetKeys, ['media:1-a', 'media:1-b']);
    assert.ok(!JSON.stringify(saved).includes('image-1-a'));
    const reopened = createHarness(undefined, undefined, null, {
        openResultPreview: (images, index) => previews.push({ images, index }),
        loadResultImages: async (keys) => keys.map((key) => key.replace('media:', 'image-'))
    });
    reopened.controller.restoreWorkflow(saved);
    reopened.controller.open();
    await new Promise((resolve) => setImmediate(resolve));
    const images = findResultImages(reopened.elements['prompt-agent-messages']);
    assert.equal(images.length, 4);
    images[1].dispatch('click');
    assert.deepEqual(previews.pop(), { images: ['image-1-a', 'image-1-b'], index: 1 });
    images[0].dispatch('keydown', { key: 'Enter' });
    assert.equal(previews.pop().index, 0);
});

test('clearing a running result prevents late completion from resurrecting its conversation', async () => {
    let finish;
    const { controller, elements } = createHarness(undefined, undefined, {
        applyAndGenerate: () => new Promise((resolve) => { finish = resolve; })
    });
    elements['prompt-agent-input'].value = '生成';
    await controller.submit();
    const pending = elements['prompt-agent-messages'].children[1].querySelector('.prompt-agent-actions').children[1].dispatch('click');
    elements['prompt-agent-input'].value = '/clear';
    await controller.submit();
    finish({ status: 'completed', images: ['late'], mediaAssetKeys: ['media:late'] });
    await pending;
    assert.equal(controller.snapshotWorkflow().messages.length, 0);
    assert.equal(findResultImages(elements['prompt-agent-messages']).length, 0);
});

test('restored batches retain missing image positions and keep the remaining images previewable', async () => {
    const previews = [];
    const reads = [];
    const { controller, elements } = createHarness(undefined, undefined, null, {
        loadResultImages: async (keys) => { reads.push(keys); return ['first', null, 'third']; },
        openResultPreview: (images, index) => previews.push({ images, index })
    });
    controller.restoreWorkflow({ messages: [{ role: 'agent', text: '历史结果', promptPlan: { prompt: '猫', targetNodeId: 'removed-node' },
        runs: [{ runId: 'old-run', status: 'completed', mediaAssetKeys: ['media:first', 'media:missing', 'media:third'] }] }] });
    controller.refreshResults();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reads, [], 'closed panel does not read result assets');
    controller.open();
    await new Promise((resolve) => setImmediate(resolve));
    const result = elements['prompt-agent-messages'].children[0].querySelector('.prompt-agent-run-state');
    assert.equal(result.children[1].textContent, '第 2 张图片文件缺失');
    assert.equal(findResultImages(result).length, 2);
    result.children[2].dispatch('click');
    assert.deepEqual(previews, [{ images: ['first', 'third'], index: 1 }]);
    const lastImage = result.children[2];
    controller.refreshResults();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(result.children[2], lastImage, 'unchanged result retains its focused image node');
    assert.deepEqual(reads, [['media:first', 'media:missing', 'media:third']]);
});

test('toolbar toggles the Prompt Agent panel without touching canvas state', () => {
    const { elements } = createHarness();

    elements['btn-prompt-agent'].dispatch('click');
    assert.equal(elements['prompt-agent-panel'].classList.contains('active'), true);
    assert.equal(elements['prompt-agent-panel'].attributes.get('aria-hidden'), 'false');
    assert.equal(elements['btn-prompt-agent'].attributes.get('aria-expanded'), 'true');

    elements['btn-prompt-agent'].dispatch('click');
    assert.equal(elements['prompt-agent-panel'].classList.contains('active'), false);
    assert.equal(elements['prompt-agent-panel'].attributes.get('aria-hidden'), 'true');
});

test('image model selection starts empty even with one model, allows drafts and blocks all execution actions', async () => {
    let prepared = 0;
    const { controller, elements } = createHarness(undefined, {
        getSelectedContext: () => null,
        ensureTarget: () => { prepared++; throw new Error('must not prepare'); }
    }, { applyAndGenerate: () => { throw new Error('must not generate'); } }, {
        conversationStore: createPromptAgentConversationStore()
    });
    assert.equal(elements['prompt-agent-image-model'].value, '');
    assert.equal(elements['prompt-agent-image-model'].children[0].textContent, '请选择生图模型');
    assert.equal(elements['prompt-agent-send'].disabled, false);
    elements['prompt-agent-input'].value = '先写草稿';
    await controller.submit();
    const actions = elements['prompt-agent-messages'].children[1].querySelector('.prompt-agent-actions');
    assert.ok(actions.children.every((button) => button.disabled));
    assert.equal(prepared, 0);
    assert.match(elements['prompt-agent-image-model-status'].textContent, /请选择生图模型/);
    assert.equal(elements['prompt-agent-add-image-model'].hidden, true, 'the available model is chosen through the model menu');
    elements['prompt-agent-image-model'].value = TEST_IMAGE_MODEL.id;
    elements['prompt-agent-image-model'].dispatch('change');
    assert.ok(actions.children.every((button) => !button.disabled));
    assert.equal(controller.snapshotWorkflow().imageModelId, TEST_IMAGE_MODEL.id);
    assert.equal(prepared, 0);
});

test('late models and ordering changes never choose or replace an explicit image model', () => {
    const second = { id: 'image-model-2', modelId: 'another-image' };
    let models = [];
    const { controller, elements } = createHarness(undefined, undefined, null, {
        conversationStore: createPromptAgentConversationStore(), getImageModels: () => models
    });
    assert.equal(elements['prompt-agent-image-model'].disabled, true);
    models = [TEST_IMAGE_MODEL, second];
    controller.refreshModels();
    assert.equal(elements['prompt-agent-image-model'].value, '');
    elements['prompt-agent-image-model'].value = second.id;
    elements['prompt-agent-image-model'].dispatch('change');
    models.reverse();
    controller.refreshModels();
    assert.equal(elements['prompt-agent-image-model'].value, second.id);
    models = [TEST_IMAGE_MODEL];
    controller.refreshModels();
    assert.equal(controller.snapshotWorkflow().imageModelId, second.id);
    assert.equal(elements['prompt-agent-image-model'].value, second.id);
    assert.match(elements['prompt-agent-image-model-status'].textContent, /不可用/);
    controller.restoreWorkflow(null);
    assert.equal(elements['prompt-agent-image-model'].value, '');
});

test('refreshing unchanged Agent action state preserves model options without rewriting their presentation', () => {
    let models = [TEST_IMAGE_MODEL];
    const { controller, elements } = createHarness(undefined, undefined, null, { getImageModels: () => models });
    const select = elements['prompt-agent-image-model'];
    const originalOptions = [...select.children];
    const writes = [];
    for (const [id, properties] of [
        ['prompt-agent-image-model', ['value', 'disabled']],
        ['prompt-agent-image-model-hint', ['hidden']],
        ['prompt-agent-image-model-status', ['textContent']],
        ['prompt-agent-add-image-model', ['hidden', 'textContent']]
    ]) {
        const element = elements[id];
        for (const property of properties) {
            let value = element[property];
            Object.defineProperty(element, property, {
                get: () => value,
                set(next) { writes.push(`${id}.${property}`); value = next; },
                configurable: true
            });
        }
    }

    controller.refreshActionStates();
    controller.refreshActionStates();

    assert.ok(select.children.every((option, index) => option === originalOptions[index]),
        'selecting another canvas node must not recreate unchanged model options');
    assert.deepEqual(writes, [], 'an unchanged selection must not invalidate hidden Agent presentation');

    models = [{ ...TEST_IMAGE_MODEL, name: 'Renamed image model' }];
    controller.refreshActionStates();
    assert.match(select.children[1].textContent, /Renamed image model/);
    models = [];
    controller.refreshActionStates();
    assert.equal(select.disabled, true);
    assert.equal(select.value, TEST_IMAGE_MODEL.id, 'a removed model remains an explicit unavailable selection');
    assert.equal(select.children[1].disabled, true);
});

test('legacy applied plans become actionable when only the provider preference changes', async () => {
    const store = selectedImageStore(), configurations = [];
    const { controller, elements } = createHarness(undefined, {
        getSelectedContext: () => ({ nodeId: 'image-1' }),
        ensureTarget: (plan, options) => { configurations.push(options); return plan; }, applyPromptPlan: () => true
    }, null, { conversationStore: store });
    elements['prompt-agent-input'].value = '生图'; await controller.submit();
    const actions = elements['prompt-agent-messages'].children[1].querySelector('.prompt-agent-actions');
    await actions.children[0].dispatch('click'); assert.equal(actions.children[0].disabled, true);
    store.setProvider('image', TEST_IMAGE_MODEL.id, 'second');
    controller.refreshModels(); assert.equal(actions.children[0].disabled, false);
    await actions.children[0].dispatch('click');
    assert.deepEqual(configurations.map(config => config.providerId), ['', 'second']);
});

test('explicit model changes affect the next action and never mutate an in-flight generation', async () => {
    const second = { id: 'image-model-2', modelId: 'another-image' };
    const configurations = [];
    let finish;
    const { controller, elements } = createHarness(undefined, {
        getSelectedContext: () => ({ nodeId: 'image-1' }),
        ensureTarget: (plan, options) => { configurations.push(options.modelId); return plan; },
        applyPromptPlan: () => true
    }, { applyAndGenerate: () => new Promise((resolve) => { finish = resolve; }) }, {
        getImageModels: () => [TEST_IMAGE_MODEL, second]
    });
    elements['prompt-agent-input'].value = '生图';
    await controller.submit();
    const actions = elements['prompt-agent-messages'].children[1].querySelector('.prompt-agent-actions');
    actions.children[0].dispatch('click');
    assert.equal(actions.children[0].textContent, '已应用');
    elements['prompt-agent-image-model'].value = second.id;
    elements['prompt-agent-image-model'].dispatch('change');
    assert.equal(actions.children[0].disabled, false);
    const pending = actions.children[1].dispatch('click');
    assert.deepEqual(configurations, [TEST_IMAGE_MODEL.id, second.id]);
    elements['prompt-agent-image-model'].value = TEST_IMAGE_MODEL.id;
    elements['prompt-agent-image-model'].dispatch('change');
    await actions.children[0].dispatch('click');
    await actions.children[1].dispatch('click');
    assert.deepEqual(configurations, [TEST_IMAGE_MODEL.id, second.id]);
    assert.equal(actions.children[1].disabled, true);
    finish({ status: 'completed', images: [] });
    await pending;
    assert.equal(actions.children[1].disabled, false);
    assert.equal(actions.children[0].disabled, false);
    assert.equal(actions.children[0].textContent, '应用到节点');
    actions.children[0].dispatch('click');
    assert.deepEqual(configurations, [TEST_IMAGE_MODEL.id, second.id, TEST_IMAGE_MODEL.id]);
});

test('submitting a message renders the Agent reply before its collapsed Work Summary', async () => {
    const { elements } = createHarness();
    elements['prompt-agent-input'].value = '做一张低饱和电影感海报';

    await elements['prompt-agent-form'].dispatch('submit');

    assert.equal(elements['prompt-agent-messages'].children.length, 2);
    const [userMessage, agentMessage] = elements['prompt-agent-messages'].children;
    assert.equal(userMessage.children[0].textContent, '做一张低饱和电影感海报');
    assert.equal(agentMessage.children[0].textContent, '已整理你的创作方向。');
    assert.equal(agentMessage.children[1].open, false);
    assert.equal(agentMessage.children[1].children[0].textContent, '工作过程');
    assert.equal(agentMessage.children[2].className, 'prompt-agent-plan');
    assert.equal(agentMessage.children[3].children[0].textContent, '应用到节点');
    assert.equal(elements['prompt-agent-input'].value, '');
});

test('passes selected node context to the Agent and applies the response plan', async () => {
    let request = null;
    let applied = null;
    const { elements } = createHarness(async (value) => {
        request = value;
        return {
            message: '计划已就绪。',
            workSummary: ['读取当前节点'],
            promptPlan: { targetNodeId: 'image-1', prompt: '新提示词', negativePrompt: '', parameters: {} }
        };
    }, {
        getSelectedContext: () => ({ nodeId: 'image-1', prompt: '旧提示词', negativePrompt: '', parameters: {}, referenceImages: [] }),
        applyPromptPlan: (plan) => { applied = plan; return true; }
    });
    elements['btn-prompt-agent'].dispatch('click');
    elements['prompt-agent-input'].value = '调整一下';

    await elements['prompt-agent-form'].dispatch('submit');
    assert.equal(request.context.nodeId, 'image-1');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    agentMessage.children[3].children[0].dispatch('click');
    assert.equal(applied.prompt, '新提示词');
    assert.equal(elements['prompt-agent-panel'].classList.contains('active'), true);
});

test('discussion and clarification remain conversational, and later turns receive the full prior draft', async () => {
    const requests = [];
    const { controller, elements } = createHarness(async (request) => {
        requests.push(request);
        if (requests.length === 1) return {
            intent: 'generate', message: '第一版', workSummary: [],
            promptPlan: { targetNodeId: 'image-1', prompt: '红车海报；标题“出发”', parameters: {} }
        };
        return { intent: 'clarify', message: '希望调整哪一部分？', workSummary: [], promptPlan: null };
    });
    elements['prompt-agent-input'].value = '写一版海报';
    await controller.submit();
    elements['prompt-agent-input'].value = '讨论一下';
    await controller.submit();
    assert.equal(requests[1].conversation.messages.length, 2);
    assert.equal(requests[1].conversation.messages[1].promptPlan.prompt, '红车海报；标题“出发”');
    assert.equal(requests[1].conversation.messages.some((message) => message.text === '讨论一下'), false);
    const lastMessage = elements['prompt-agent-messages'].children.at(-1);
    assert.equal(lastMessage.children.length, 1);
    assert.equal(lastMessage.children[0].textContent, '希望调整哪一部分？');
    assert.equal(controller.snapshotWorkflow().messages.at(-1).intent, 'clarify');
    controller.restoreWorkflow(null);
    elements['prompt-agent-input'].value = '新工作流';
    await controller.submit();
    assert.deepEqual(requests.at(-1).conversation.messages, []);
});

test('confirming an ambiguous creative task resumes the original request after restoring the conversation', async () => {
    const requests = [];
    const { controller, elements } = createHarness(async request => {
        requests.push(request);
        if (requests.length === 1) return {
            intent: 'generate', message: '杯子方案', promptPlan: { prompt: '白色杯子', parameters: {} }
        };
        if (!request.confirmedNewTask) return {
            intent: 'clarify', message: '要开始新任务吗？', confirmNewTask: true
        };
        return {
            intent: 'generate', message: '夜景方案', promptPlan: { prompt: '夜间街景', parameters: {} },
            taskUpdate: { mode: 'new', parameters: { resolution: { value: '4K', evidence: '4K' } } }
        };
    });
    const send = async text => {
        elements['prompt-agent-input'].value = text;
        await controller.submit();
        return controller.snapshotWorkflow();
    };
    const cup = await send('生成2K、16:9的白色杯子');
    const ambiguousRequest = '再来一张4K的，换个方向';
    const pending = await send(ambiguousRequest);
    assert.match(pending.messages.at(-1).text, /请确认是否开始新的创作任务/);
    assert.equal(pending.creativeTask.id, cup.creativeTask.id);
    controller.restoreWorkflow(pending);

    const confirmed = await send('确认');
    assert.equal(requests.at(-1).message, ambiguousRequest, 'confirmation preserves the original request and evidence text');
    assert.equal(requests.at(-1).confirmedNewTask, true);
    assert.equal(confirmed.messages.at(-2).text, '确认');
    assert.equal(confirmed.messages.at(-1).promptPlan.prompt, '夜间街景');
    assert.equal(confirmed.messages.at(-1).promptPlan.parameters.resolution, '4K');
    assert.notEqual(confirmed.creativeTask.id, cup.creativeTask.id);
    assert.deepEqual(confirmed.messages[1].promptPlan, cup.messages[1].promptPlan);
    assert.equal(confirmed.messages.at(-1).runs?.length || 0, 0, 'confirming the task only prepares the plan');
});

const attachedEdit = '把这个杯子上的旧图案和文字都去掉，然后换成小海豹图案，品牌名叫 CAIN';
const attachedOriginal = { name: '杯子.png', type: 'image/png', dataUrl: 'data:image/png;base64,AAAA' };
const genericTaskQuestion = { intent: 'clarify', message: '是否开始新任务？', taskUpdate: { mode: 'new' } };

async function submitAttachedEdit(modelReplies) {
    const requests = [];
    const replies = [{ intent: 'generate', message: '球场方案', promptPlan: { prompt: '夜间足球场', parameters: {} } }, ...modelReplies];
    const { controller, elements } = createHarness(request => createPromptAgentModelReply({
        ...request,
        model: { ...TEST_CHAT_MODEL, protocol: 'openai', capabilities: { imageInput: true } },
        providers: [TEST_COMPACTION_PROVIDER], providerId: TEST_COMPACTION_PROVIDER.id,
        fetchRef: async (_url, options) => {
            const reply = replies[requests.length];
            requests.push(JSON.parse(options.body).messages);
            assert.ok(reply, 'unexpected extra model request');
            return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(reply) } }] }) };
        }
    }), { getSelectedContext: () => null }, null, { readReferenceFile: async () => attachedOriginal });
    enterText(elements, '生成一张 2K、16:9 的夜间足球场照片');
    await controller.submit();
    await elements['prompt-agent-form'].dispatch('drop', { dataTransfer: { files: [attachedOriginal] } });
    enterText(elements, attachedEdit);
    await controller.submit();
    return { requests: requests.slice(1), snapshot: controller.snapshotWorkflow() };
}

test('a specific attached image edit proceeds in one authorized request', async () => {
    const { requests, snapshot } = await submitAttachedEdit([{
        intent: 'edit', message: '杯子修改方案', taskUpdate: { mode: 'new' },
        targetSelection: { mode: 'explicit', imageId: 'image-1', evidence: '这个杯子' },
        promptPlan: {
            prompt: '移除原图案和文字，换成小海豹图案和 CAIN 标志', parameters: {},
            imageRoles: [{ imageId: 'image-1', role: 'edit-target' }]
        }
    }]);
    assert.equal(snapshot.messages.at(-1).text, '杯子修改方案', 'the user sees a plan without being asked to confirm a new task');
    const inputs = requests.map(messages => messages.at(-1).content);
    assert.deepEqual(inputs.map(parts => JSON.parse(parts[0].text).userRequest), [attachedEdit]);
    assert.deepEqual(inputs.map(parts => parts.slice(1).map(part => part.image_url.url)), [[attachedOriginal.dataUrl]]);
    assert.deepEqual(inputs.map(parts => JSON.parse(parts[0].text).taskConfirmationRetry), [undefined]);
    assert.deepEqual(inputs.map(parts => JSON.parse(parts[0].text).confirmedNewTask), [undefined],
        'the reply does not manufacture user confirmation');
    assert.deepEqual(snapshot.messages.slice(2).map(message => [message.role, message.text]),
        [['user', attachedEdit], ['agent', '杯子修改方案']]);
    assert.equal(snapshot.messages.at(-2).referenceImages[0].name, attachedOriginal.name);
    assert.match(snapshot.messages.at(-1).promptPlan.prompt, /小海豹图案和 CAIN 标志/);
    assert.equal(snapshot.messages.at(-1).promptPlan.referenceImages[0].role, 'edit-target');
    assert.deepEqual(snapshot.messages[1].promptPlan.parameters, { resolution: '2K', aspectRatio: '16:9', count: 1 });
    assert.deepEqual(snapshot.messages.at(-1).promptPlan.parameters, {}, 'the separate edit does not inherit unrelated task parameters');
    assert.equal(snapshot.messages.at(-1).runs?.length || 0, 0);
});

test('repeated new-task confirmation attempts are bounded for an attached image edit', async () => {
    const { requests, snapshot } = await submitAttachedEdit([genericTaskQuestion, genericTaskQuestion]);
    assert.equal(requests.length, 1);
    const reply = snapshot.messages.at(-1);
    assert.notEqual(reply.intent, 'confirm-new-creative-task');
    assert.doesNotMatch(reply.text, /请确认是否开始新的创作任务|是否开始新任务/);
    assert.equal(reply.promptPlan ?? null, null);
});

test('an attached image edit can still receive a concrete clarification with choices', async () => {
    const question = { intent: 'clarify', message: '小海豹需要放在哪个位置？', choices: ['杯身正面', '杯身背面'] };
    const { requests, snapshot } = await submitAttachedEdit([question]);
    assert.equal(requests.length, 1);
    assert.equal(snapshot.messages.at(-1).intent, 'clarify');
    assert.equal(snapshot.messages.at(-1).text, question.message);
    assert.deepEqual(snapshot.messages.at(-1).choices, question.choices);
});

test('refreshes chat models loaded after initialization before submitting', async () => {
    let models = [];
    let request = null;
    const { elements } = createHarness(async (value) => {
        request = value;
        return { message: '计划已就绪。', workSummary: [], promptPlan: null };
    }, undefined, undefined, { getChatModels: () => models });

    models = [{ id: 'chat-provider-model', modelId: 'chat-v1', name: 'Chat v1' }];
    elements['prompt-agent-input'].value = '生成一张海报';
    await elements['prompt-agent-form'].dispatch('submit');

    assert.equal(request.modelId, 'chat-provider-model');
    assert.equal(elements['prompt-agent-model'].disabled, false);
    assert.equal(elements['prompt-agent-model'].children.length, 1);
});

test('unavailable chat models show a quiet hint and keep the draft until a model is configured', async () => {
    let models = [];
    let requests = 0;
    let settingsOpens = 0;
    const { elements } = createHarness(async () => {
        requests += 1;
        return { message: '已就绪', workSummary: [], promptPlan: null };
    }, undefined, undefined, {
        getChatModels: () => models,
        getProviders: () => [{ id: 'fixture', endpoint: 'https://controlled.test', apikey: 'test-key' }],
        openModelSettings: () => { settingsOpens += 1; }
    });

    assert.equal(elements['prompt-agent-model-hint'].hidden, false);
    assert.equal(elements['prompt-agent-send'].disabled, true);
    elements['prompt-agent-add-model'].dispatch('click');
    assert.equal(settingsOpens, 1);
    elements['prompt-agent-input'].value = '保留这段草稿';
    await elements['prompt-agent-form'].dispatch('submit');
    assert.equal(requests, 0);
    assert.equal(elements['prompt-agent-input'].value, '保留这段草稿');
    assert.equal(elements['prompt-agent-messages'].children.length, 0);

    models = [TEST_CHAT_MODEL];
    elements['prompt-agent-input'].dispatch('focus');
    assert.equal(elements['prompt-agent-model-hint'].hidden, true, 'the only compatible provider is selected with the model');
    assert.equal(elements['prompt-agent-send'].disabled, false);
    await elements['prompt-agent-form'].dispatch('submit');
    assert.equal(requests, 1);
});

test('keeps the bound target actionable after deselection', async () => {
    let selected = true;
    let applied = false;
    const { elements } = createHarness(async () => ({
        message: '计划已就绪',
        workSummary: [],
        promptPlan: { targetNodeId: 'image-1', prompt: '新提示词', parameters: {} }
    }), {
        getSelectedContext: () => selected ? { nodeId: 'image-1', prompt: '', negativePrompt: '', parameters: {}, referenceImages: [] } : null,
        applyPromptPlan: () => { applied = true; return true; }
    });
    elements['prompt-agent-input'].value = '调整';
    await elements['prompt-agent-form'].dispatch('submit');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    const actions = agentMessage.children[2];
    selected = false;
    actions.children[0].dispatch('click');

    assert.equal(applied, true);
    assert.equal(actions.children[0].disabled, true);
    assert.equal(actions.children[1].disabled, true);
});

test('drafting without selection does not create a node until explicitly applied', async () => {
    let creations = 0;
    let applied;
    const { elements } = createHarness(async () => ({
        message: '点击生成时会自动创建节点。',
        workSummary: ['整理提示词方向'],
        promptPlan: { targetNodeId: null, prompt: '草稿提示词', negativePrompt: '', parameters: {} }
    }), {
        getSelectedContext: () => null,
        ensureTarget: (plan) => { creations += 1; return { ...plan, targetNodeId: 'created' }; },
        applyPromptPlan: (plan) => { applied = plan; return true; }
    });
    elements['prompt-agent-input'].value = '先帮我写提示词';

    await elements['prompt-agent-form'].dispatch('submit');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    const apply = agentMessage.children[3].children[0];
    assert.equal(creations, 0);
    assert.equal(apply.disabled, false);
    assert.equal(apply.textContent, '创建并应用');
    apply.dispatch('click');
    assert.equal(creations, 1);
    assert.equal(applied.targetNodeId, 'created');
});

test('refreshing action state never requires selecting a bound target', async () => {
    let selected = null;
    const { controller, elements } = createHarness(async () => ({
        message: '计划已就绪',
        workSummary: [],
        promptPlan: { targetNodeId: 'image-1', prompt: '草稿提示词', negativePrompt: '', parameters: {} }
    }), {
        getSelectedContext: () => selected,
        applyPromptPlan: () => true
    });
    elements['prompt-agent-input'].value = '先整理提示词';

    await elements['prompt-agent-form'].dispatch('submit');
    const actions = elements['prompt-agent-messages'].children[1].children[2];
    assert.equal(actions.children[0].disabled, false);
    assert.equal(actions.children[1].disabled, true);

    selected = { nodeId: 'image-1', prompt: '', negativePrompt: '', parameters: {}, referenceImages: [] };
    controller.refreshActionStates();
    assert.equal(actions.children[0].disabled, false);
    assert.equal(actions.children[1].disabled, true);
});

test('creates a target for an unassigned draft instead of retargeting to a later selection', async () => {
    let selected = null;
    let applied = null;
    const { controller, elements } = createHarness(async () => ({
        message: '草稿已就绪',
        workSummary: [],
        promptPlan: { targetNodeId: null, prompt: '草稿提示词', negativePrompt: '', parameters: {} }
    }), {
        getSelectedContext: () => selected,
        ensureTarget: (plan) => ({ ...plan, targetNodeId: 'created' }),
        applyPromptPlan: (plan) => { applied = plan; return true; }
    });
    elements['prompt-agent-input'].value = '先整理提示词';
    await elements['prompt-agent-form'].dispatch('submit');
    const actions = elements['prompt-agent-messages'].children[1].children[2];
    assert.equal(actions.children[0].disabled, false);

    selected = { nodeId: 'image-1', prompt: '', negativePrompt: '', parameters: {}, referenceImages: [] };
    controller.refreshActionStates();
    assert.equal(actions.children[0].disabled, false);
    actions.children[0].dispatch('click');
    assert.equal(applied.targetNodeId, 'created');
    assert.equal(controller.snapshotWorkflow().messages[1].promptPlan.targetNodeId, 'created');
});

test('generation creates once and preserves its target across failure, retry, restore and follow-up', async () => {
    let creations = 0;
    const runs = [];
    const focused = [];
    const requests = [];
    const context = { nodeId: 'created', prompt: '草稿', parameters: {} };
    const nodeAdapter = {
        getSelectedContext: () => null,
        getContext: (id) => id === 'created' ? context : null,
        ensureTarget: (plan) => {
            if (plan.targetNodeId) return plan;
            creations += 1;
            return { ...plan, targetNodeId: 'created' };
        }
    };
    const { controller, elements } = createHarness(async (request) => {
        requests.push(request);
        return { message: '草稿已就绪', promptPlan: { targetNodeId: request.context?.nodeId || null, prompt: '草稿', parameters: {} } };
    }, nodeAdapter, {
        focus: (nodeId) => focused.push(nodeId),
        applyAndGenerate: async (plan) => {
            runs.push(plan.targetNodeId);
            if (runs.length === 1) throw new Error('暂时不可用');
            return { status: 'completed', images: ['result'] };
        }
    });
    elements['prompt-agent-input'].value = '画一只猫';
    await controller.submit();
    const message = elements['prompt-agent-messages'].children[1];
    const generate = message.children[2].children[1];
    assert.equal(generate.disabled, false);
    assert.equal(creations, 0);
    assert.equal(runs.length, 0);
    await generate.dispatch('click');
    assert.equal(creations, 1);
    assert.deepEqual(focused, ['created']);
    assert.equal(controller.snapshotWorkflow().messages[1].promptPlan.targetNodeId, 'created');
    const runState = message.children[3];
    assert.match(runState.textContent, /暂时不可用/);
    await runState.children[0].dispatch('click');
    assert.match(runState.textContent, /暂时不可用/);
    assert.equal(message.children.at(-1).textContent, '生成完成');
    controller.restoreWorkflow(controller.snapshotWorkflow());
    controller.open();
    const restoredMessage = elements['prompt-agent-messages'].children[1];
    await restoredMessage.children[2].children[1].dispatch('click');
    assert.equal(creations, 1);
    assert.deepEqual(focused, ['created']);
    assert.deepEqual(runs, ['created', 'created', 'created']);
    elements['prompt-agent-input'].value = '再暖一点';
    await controller.submit();
    assert.equal(requests[1].context.nodeId, 'created');
});

test('missing generation configuration keeps the draft retryable without a target', async () => {
    let configured = false;
    let runs = 0;
    const { controller, elements } = createHarness(async () => ({
        message: '草稿', promptPlan: { targetNodeId: null, prompt: '猫', parameters: {} }
    }), {
        getSelectedContext: () => null,
        ensureTarget: (plan) => {
            if (!configured) throw new Error('请先配置可用的生图模型');
            return { ...plan, targetNodeId: 'created' };
        }
    }, { applyAndGenerate: async () => { runs += 1; return { status: 'completed', images: [] }; } });
    elements['prompt-agent-input'].value = '猫';
    await controller.submit();
    const message = elements['prompt-agent-messages'].children[1];
    await message.children[2].children[1].dispatch('click');
    const runState = message.children[3];
    assert.match(runState.textContent, /配置可用的生图模型/);
    assert.equal(controller.snapshotWorkflow().messages[1].promptPlan.targetNodeId, null);
    assert.equal(runs, 0);
    configured = true;
    await runState.children[0].dispatch('click');
    assert.equal(runs, 1);
    assert.equal(controller.snapshotWorkflow().messages[1].promptPlan.targetNodeId, 'created');
});

test('stale actions after switching workflows or clearing cannot create or run nodes', async () => {
    for (const reset of ['restore', 'clear']) {
        let creations = 0;
        let runs = 0;
        const { controller, elements } = createHarness(async () => ({
            message: '草稿', promptPlan: { targetNodeId: null, prompt: '猫', parameters: {} }
        }), {
            getSelectedContext: () => null,
            ensureTarget: (plan) => { creations += 1; return { ...plan, targetNodeId: 'created' }; }
        }, { applyAndGenerate: async () => { runs += 1; } });
        elements['prompt-agent-input'].value = '猫';
        await controller.submit();
        const actions = elements['prompt-agent-messages'].children[1].children[2];
        if (reset === 'restore') controller.restoreWorkflow(null);
        else { elements['prompt-agent-input'].value = '/clear'; await controller.submit(); }
        actions.children[0].dispatch('click');
        await actions.children[1].dispatch('click');
        assert.equal(creations, 0);
        assert.equal(runs, 0);
        assert.equal(controller.snapshotWorkflow().messages.length, 0);
    }
});

test('default Prompt Plan keeps the selected node prompt when applying a follow-up instruction', async () => {
    const elements = {
        'btn-prompt-agent': new FakeElement(), 'prompt-agent-panel': new FakeElement(),
        'btn-close-prompt-agent': new FakeElement(), 'prompt-agent-form': new FakeElement(),
        'prompt-agent-input': new FakeElement(), 'prompt-agent-send': new FakeElement(),
        'prompt-agent-messages': new FakeElement()
    };
    const documentRef = {
        activeElement: null,
        getElementById: (id) => elements[id] || null,
        createElementNS: () => new FakeElement(), createElement: () => new FakeElement()
    };
    let applied = null;
    const controller = createPromptAgentController({
        documentRef,
        getChatModels: () => [TEST_CHAT_MODEL],
        getImageModels: () => [TEST_IMAGE_MODEL],
        conversationStore: selectedImageStore(),
        nodeAdapter: {
            getSelectedContext: () => ({ nodeId: 'image-1', prompt: '城市夜景', negativePrompt: '', parameters: {}, referenceImages: [] }),
            applyPromptPlan: (plan) => { applied = plan; return true; }
        }
    });
    controller.init();
    elements['prompt-agent-input'].value = '更有电影感';
    await elements['prompt-agent-form'].dispatch('submit');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    agentMessage.children[3].children[0].dispatch('click');
    assert.equal(applied.prompt, '城市夜景\n\n调整要求：更有电影感');
});

test('apply and generate reports progress, result previews, and keeps the plan for retry', async () => {
    let runs = 0;
    const executionAdapter = {
        applyAndGenerate: async () => {
            runs += 1;
            if (runs === 1) throw new Error('供应商暂时不可用');
            return { status: 'completed', images: ['data:image/png;base64,b2s='] };
        },
        stop: () => true,
        focus: () => true
    };
    const { elements } = createHarness(undefined, undefined, executionAdapter);
    elements['prompt-agent-input'].value = '生成电影海报';
    await elements['prompt-agent-form'].dispatch('submit');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    const actions = agentMessage.children[3];

    await actions.children[1].dispatch('click');
    const runState = agentMessage.children[4];
    assert.match(runState.textContent, /供应商暂时不可用/);
    assert.equal(runState.children[0].textContent, '重试');
    assert.equal(runState.children[1].textContent, '返回节点');

    await runState.children[0].dispatch('click');
    assert.match(runState.textContent, /供应商暂时不可用/);
    assert.equal(agentMessage.children.at(-1).textContent, '生成完成');
    assert.equal(agentMessage.children.at(-1).children[0].src, 'data:image/png;base64,b2s=');
});

test('generation progress exposes a stop action for the running node', async () => {
    let resolveRun;
    let stopped = null;
    const executionAdapter = {
        applyAndGenerate: () => new Promise((resolve) => { resolveRun = resolve; }),
        stop: (nodeId) => { stopped = nodeId; return true; },
        focus: () => true
    };
    const { elements } = createHarness(undefined, undefined, executionAdapter);
    elements['prompt-agent-input'].value = '生成';
    await elements['prompt-agent-form'].dispatch('submit');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    const running = agentMessage.children[3].children[1].dispatch('click');
    const runState = agentMessage.children[4];
    assert.equal(runState.textContent, '正在生成…');
    runState.children[0].dispatch('click');
    assert.equal(stopped, 'image-1');
    resolveRun({ status: 'stopped', images: [] });
    await running;
    assert.equal(runState.textContent, '已停止');
});

test('restores workflow conversation and width while deferring message DOM until opening', () => {
    const { controller, elements } = createHarness();
    controller.restoreWorkflow({
        version: 1,
        memory: '低饱和电影感',
        panelWidth: 612,
        messages: [
            { role: 'user', text: '继续调整' },
            { role: 'agent', text: '计划已恢复', promptPlan: { targetNodeId: 'image-1', prompt: '电影海报', parameters: {} } }
        ]
    });

    assert.equal(elements['prompt-agent-panel'].style.width, '612px');
    assert.equal(elements['prompt-agent-panel'].classList.contains('active'), false);
    assert.equal(elements['prompt-agent-messages'].children.length, 0);
    assert.equal(controller.snapshotWorkflow().memory, '低饱和电影感');
    controller.open();
    assert.equal(elements['prompt-agent-messages'].children.length, 2);
});

test('a reply that finishes after switching workflows is not written into the new workflow', async () => {
    let resolveReply;
    const { controller, elements } = createHarness(() => new Promise((resolve) => { resolveReply = resolve; }));
    controller.restoreWorkflow({ version: 1, memory: '', messages: [], panelWidth: null });
    elements['prompt-agent-input'].value = '旧工作流请求';
    const pending = elements['prompt-agent-form'].dispatch('submit');
    controller.restoreWorkflow({ version: 1, memory: '新工作流', messages: [], panelWidth: null });
    resolveReply({ message: '迟到回复', workSummary: [], promptPlan: null });
    await pending;

    assert.equal(controller.snapshotWorkflow().memory, '新工作流');
    assert.equal(controller.snapshotWorkflow().messages.length, 0);
});

test('a reply that fails after switching workflows is not written into the new workflow', async () => {
    let rejectReply;
    const { controller, elements } = createHarness(() => new Promise((resolve, reject) => { rejectReply = reject; }));
    controller.restoreWorkflow({ version: 1, memory: '', messages: [], panelWidth: null });
    elements['prompt-agent-input'].value = '旧工作流请求';
    const pending = elements['prompt-agent-form'].dispatch('submit');
    controller.restoreWorkflow({ version: 1, memory: '新工作流', messages: [], panelWidth: null });
    rejectReply(new Error('迟到错误'));
    await pending;

    assert.equal(controller.snapshotWorkflow().memory, '新工作流');
    assert.equal(controller.snapshotWorkflow().messages.length, 0);
});

test('default Prompt Plan uses restored Workflow Memory when no node prompt exists', async () => {
    const elements = {
        'btn-prompt-agent': new FakeElement(), 'prompt-agent-panel': new FakeElement(),
        'btn-close-prompt-agent': new FakeElement(), 'prompt-agent-form': new FakeElement(),
        'prompt-agent-input': new FakeElement(), 'prompt-agent-send': new FakeElement(),
        'prompt-agent-messages': new FakeElement()
    };
    const documentRef = { getElementById: (id) => elements[id] || null, createElementNS: () => new FakeElement(), createElement: () => new FakeElement() };
    let applied = null;
    const controller = createPromptAgentController({
        documentRef,
        getChatModels: () => [TEST_CHAT_MODEL],
        getImageModels: () => [TEST_IMAGE_MODEL],
        nodeAdapter: {
            getSelectedContext: () => ({ nodeId: 'image-1', prompt: '', negativePrompt: '', parameters: {}, referenceImages: [] }),
            applyPromptPlan: (plan) => { applied = plan; return true; }
        }
    });
    controller.init();
    controller.restoreWorkflow({ version: 1, memory: '低饱和电影感城市', messages: [], panelWidth: null, imageModelId: TEST_IMAGE_MODEL.id });
    elements['prompt-agent-input'].value = '改成侧脸';
    await elements['prompt-agent-form'].dispatch('submit');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    agentMessage.children[3].children[0].dispatch('click');
    assert.match(applied.prompt, /低饱和电影感城市/);
    assert.match(applied.prompt, /改成侧脸/);
});

test('default Prompt Plan uses restored Workflow Memory with an existing node prompt', async () => {
    const elements = {
        'btn-prompt-agent': new FakeElement(), 'prompt-agent-panel': new FakeElement(),
        'btn-close-prompt-agent': new FakeElement(), 'prompt-agent-form': new FakeElement(),
        'prompt-agent-input': new FakeElement(), 'prompt-agent-send': new FakeElement(),
        'prompt-agent-messages': new FakeElement()
    };
    const documentRef = { getElementById: (id) => elements[id] || null, createElementNS: () => new FakeElement(), createElement: () => new FakeElement() };
    let applied = null;
    const controller = createPromptAgentController({
        documentRef,
        getChatModels: () => [TEST_CHAT_MODEL],
        getImageModels: () => [TEST_IMAGE_MODEL],
        nodeAdapter: {
            getSelectedContext: () => ({ nodeId: 'image-1', prompt: '旧提示词', negativePrompt: '', parameters: {}, referenceImages: [] }),
            applyPromptPlan: (plan) => { applied = plan; return true; }
        }
    });
    controller.init();
    controller.restoreWorkflow({ version: 1, memory: '低饱和电影感城市', messages: [], panelWidth: null, imageModelId: TEST_IMAGE_MODEL.id });
    elements['prompt-agent-input'].value = '改成侧脸';
    await elements['prompt-agent-form'].dispatch('submit');
    const agentMessage = elements['prompt-agent-messages'].children[1];
    agentMessage.children[3].children[0].dispatch('click');

    assert.match(applied.prompt, /低饱和电影感城市/);
    assert.match(applied.prompt, /旧提示词/);
    assert.match(applied.prompt, /改成侧脸/);
});

test('pasted reference images are previewed, sent, and persisted with the workflow conversation', async () => {
    let request = null;
    const createReply = async (value) => {
        request = value;
        return {
            message: '已参考图片。',
            workSummary: ['读取参考图'],
            promptPlan: {
                targetNodeId: 'image-1',
                prompt: '参考构图',
                parameters: {},
                referenceImages: value.workflowReferenceImages
            }
        };
    };
    const { controller, elements } = createHarness(createReply, undefined, null, {
        readReferenceFile: async (file) => ({ name: file.name, type: file.type, dataUrl: `data:${file.type};base64,AAAA` })
    });
    const file = { name: '构图.png', type: 'image/png' };
    await elements['prompt-agent-form'].dispatch('paste', {
        clipboardData: { items: [{ kind: 'file', getAsFile: () => file }] }
    });

    assert.equal(elements['prompt-agent-references'].children.length, 1);
    elements['prompt-agent-input'].value = '沿用这个构图';
    await elements['prompt-agent-form'].dispatch('submit');

    assert.equal(request.referenceImages[0].name, '构图.png');
    assert.equal(request.workflowReferenceImages[0].dataUrl, 'data:image/png;base64,AAAA');
    assert.equal(controller.snapshotWorkflow().messages[0].referenceImages[0].name, '构图.png');
    assert.equal(elements['prompt-agent-references'].children.length, 0);
});

test('dropped reference images remain available to later Prompt Plans', async () => {
    const requests = [];
    const { controller, elements } = createHarness(async (value) => {
        requests.push(value);
        return { message: '完成', workSummary: [], promptPlan: { targetNodeId: 'image-1', prompt: value.message, parameters: {}, referenceImages: value.workflowReferenceImages } };
    }, undefined, null, {
        readReferenceFile: async (file) => ({ name: file.name, type: file.type, dataUrl: `data:${file.type};base64,BBBB` })
    });
    await elements['prompt-agent-form'].dispatch('drop', {
        dataTransfer: { files: [{ name: '风格.webp', type: 'image/webp' }] }
    });
    elements['prompt-agent-input'].value = '记住这个风格';
    await elements['prompt-agent-form'].dispatch('submit');
    elements['prompt-agent-input'].value = '再做一个版本';
    await elements['prompt-agent-form'].dispatch('submit');

    assert.equal(requests[1].referenceImages.length, 0);
    assert.equal(requests[1].workflowReferenceImages[0].name, '风格.webp');
});

test('mixed clipboard paste keeps text while collecting its image reference', async () => {
    const { elements } = createHarness(undefined, undefined, null, {
        readReferenceFile: async (file) => ({ name: file.name, type: file.type, dataUrl: `data:${file.type};base64,DDDD` })
    });
    await elements['prompt-agent-form'].dispatch('paste', {
        clipboardData: {
            items: [{ kind: 'file', getAsFile: () => ({ name: '主体.png', type: 'image/png' }) }],
            getData: () => '同时保留这句说明'
        }
    });

    assert.equal(elements['prompt-agent-input'].value, '同时保留这句说明');
    assert.equal(elements['prompt-agent-references'].children.length, 1);
});

test('a reference file that resolves after workflow restore is discarded', async () => {
    let resolveReference;
    const { controller, elements } = createHarness(undefined, undefined, null, {
        readReferenceFile: () => new Promise((resolve) => { resolveReference = resolve; })
    });
    const pending = elements['prompt-agent-form'].dispatch('drop', {
        dataTransfer: { files: [{ name: '旧工作流.png', type: 'image/png' }] }
    });
    controller.restoreWorkflow({ version: 1, memory: '', messages: [], panelWidth: null });
    resolveReference({ name: '旧工作流.png', type: 'image/png', dataUrl: 'data:image/png;base64,EEEE' });
    await pending;

    assert.equal(elements['prompt-agent-references'].children.length, 0);
    assert.equal(controller.snapshotWorkflow().messages.length, 0);
});

const sceneReferences = [
    { referenceId: 'import-a', sourceNodeId: 'a', sourceImageIndex: 0, name: '主体', previewUrl: 'data:image/png;base64,AAAA' },
    { referenceId: 'import-b', sourceNodeId: 'b', sourceImageIndex: 0, name: '风格', previewUrl: 'data:image/png;base64,BBBB' }
];
const previewNumbers = (container) => container.querySelectorAll('.prompt-agent-reference-number').map(item => item.textContent);
function sceneAdapter(readSceneReferenceImage = async (reference) => ({ ...reference, dataUrl: reference.previewUrl })) {
    return { getSelectedContext: () => null, getSceneReferenceImages: () => sceneReferences, readSceneReferenceImage };
}

test('plus selects scene references in click order and renumbers after deselecting or removing', async () => {
    let request;
    const { controller, elements } = createHarness(async (value) => {
        request = value;
        return { message: '已收到参考图', promptPlan: null };
    }, sceneAdapter());
    const picker = elements['prompt-agent-reference-picker'];
    const list = elements['prompt-agent-reference-picker-list'];
    const pending = elements['prompt-agent-references'];
    elements['prompt-agent-add-reference'].dispatch('click');
    assert.equal(picker.hidden, false);
    assert.equal(list.children.length, 2);
    await list.querySelectorAll('.prompt-agent-reference-option')[1].dispatch('click');
    await list.querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    assert.deepEqual(previewNumbers(pending), ['1', '2']);
    assert.equal(pending.children[0].children[0].alt, '参考图 1：风格');
    assert.equal(list.querySelectorAll('.prompt-agent-reference-option')[0].attributes.get('aria-label'), '主体，参考图 2');
    assert.equal(list.querySelectorAll('.prompt-agent-reference-option')[1].attributes.get('aria-checked'), 'true');

    await list.querySelectorAll('.prompt-agent-reference-option')[1].dispatch('click');
    assert.deepEqual(previewNumbers(pending), ['1']);
    assert.equal(list.querySelectorAll('.prompt-agent-reference-option')[0].attributes.get('aria-label'), '主体，参考图 1');
    await list.querySelectorAll('.prompt-agent-reference-option')[1].dispatch('click');
    pending.children[0].querySelector('.prompt-agent-reference-remove').dispatch('click');
    assert.equal(list.querySelectorAll('.prompt-agent-reference-option')[0].attributes.get('aria-checked'), 'false');
    assert.equal(list.querySelectorAll('.prompt-agent-reference-option')[1].attributes.get('aria-label'), '风格，参考图 1');
    await list.querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');

    await elements['prompt-agent-form'].dispatch('submit');
    assert.deepEqual(request.referenceImages.map((image) => image.sourceNodeId), ['b', 'a']);
    assert.equal(picker.hidden, true);
    assert.equal(pending.hidden, true);
    const snapshot = controller.snapshotWorkflow();
    assert.deepEqual(snapshot.messages[0].referenceImages.map((image) => image.referenceId), ['import-b', 'import-a']);
    controller.restoreWorkflow(snapshot);
    controller.open();
    const sent = elements['prompt-agent-messages'].children[0].querySelector('.prompt-agent-message-references');
    assert.deepEqual(previewNumbers(sent), ['1', '2']);
    assert.equal(sent.querySelector('.prompt-agent-attachment-label').textContent, '你发送的图片 · 2 张');
    assert.equal(sent.querySelector('.prompt-agent-reference').children[0].alt, '参考图 1：风格');
    controller.removeNodeReferences(['b']);
    assert.equal(sent.querySelector('.prompt-agent-attachment-label').textContent, '你发送的图片 · 1 张');
    assert.deepEqual(previewNumbers(sent), ['1']);
    controller.removeNodeReferences(['a']);
    assert.equal(elements['prompt-agent-messages'].children[0].querySelector('.prompt-agent-message-references'), null);
});

test('parallel original-image reads keep click order and prevent sending incomplete references', async () => {
    const resolvers = new Map();
    let request;
    const { elements } = createHarness(async (value) => {
        request = value;
        return { message: '收到', promptPlan: null };
    }, sceneAdapter((reference) => new Promise((resolve) => resolvers.set(reference.referenceId, resolve))));
    elements['prompt-agent-add-reference'].dispatch('click');
    const list = elements['prompt-agent-reference-picker-list'];
    const first = list.querySelectorAll('.prompt-agent-reference-option')[1].dispatch('click');
    const second = list.querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    elements['prompt-agent-input'].value = '用第 2 张的主体';
    assert.equal(elements['prompt-agent-send'].disabled, true);
    await elements['prompt-agent-form'].dispatch('submit');
    assert.equal(request, undefined);
    assert.equal(elements['prompt-agent-input'].value, '用第 2 张的主体');
    resolvers.get('import-a')({ ...sceneReferences[0], dataUrl: 'data:image/png;base64,FULL_A' });
    await second;
    assert.equal(elements['prompt-agent-send'].disabled, true);
    resolvers.get('import-b')({ ...sceneReferences[1], dataUrl: 'data:image/png;base64,FULL_B' });
    await first;
    assert.equal(elements['prompt-agent-send'].disabled, false);
    await elements['prompt-agent-form'].dispatch('submit');
    assert.deepEqual(request.referenceImages.map((image) => image.dataUrl), ['data:image/png;base64,FULL_B', 'data:image/png;base64,FULL_A']);
});

test('failed or cancelled selections can be retried without resurrecting a removed image', async () => {
    let resolveImage;
    let fail = true;
    const { elements } = createHarness(undefined, sceneAdapter(async (reference) => {
        if (fail) throw new Error('原图已丢失');
        return new Promise((resolve) => { resolveImage = () => resolve({ ...reference, dataUrl: reference.previewUrl }); });
    }));
    elements['prompt-agent-add-reference'].dispatch('click');
    const list = elements['prompt-agent-reference-picker-list'];
    await list.querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    assert.equal(elements['prompt-agent-references'].children.length, 0);
    assert.equal(elements['prompt-agent-reference-error'].hidden, false);
    assert.match(elements['prompt-agent-reference-error'].textContent, /原图已丢失/);
    assert.equal(elements['prompt-agent-send'].disabled, false);
    fail = false;
    const loading = list.querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    await list.querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    resolveImage();
    await loading;
    assert.equal(elements['prompt-agent-references'].children.length, 0);
    assert.equal(elements['prompt-agent-reference-error'].hidden, true);
    const retry = list.querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    resolveImage();
    await retry;
    assert.deepEqual(previewNumbers(elements['prompt-agent-references']), ['1']);
});

test('scene reads finishing after a workflow switch cannot add references to the new workflow', async () => {
    let finish;
    const { controller, elements } = createHarness(undefined, sceneAdapter((reference) => new Promise((resolve) => {
        finish = () => resolve({ ...reference, dataUrl: reference.previewUrl });
    })));
    elements['prompt-agent-add-reference'].dispatch('click');
    const loading = elements['prompt-agent-reference-picker-list'].querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    controller.restoreWorkflow(null);
    finish();
    await loading;
    assert.equal(elements['prompt-agent-reference-picker'].hidden, true);
    assert.equal(elements['prompt-agent-references'].children.length, 0);
    assert.equal(elements['prompt-agent-send'].disabled, false);
    assert.equal(controller.snapshotWorkflow().messages.length, 0);
});

test('the picker refreshes the current scene and exposes an empty state and keyboard dismissal', () => {
    let candidates = sceneReferences;
    const { controller, elements } = createHarness(undefined, {
        ...sceneAdapter(), getSceneReferenceImages: () => candidates
    });
    elements['prompt-agent-add-reference'].dispatch('click');
    assert.equal(elements['prompt-agent-reference-picker-list'].children.length, 2);
    candidates = [];
    controller.refreshActionStates();
    assert.equal(elements['prompt-agent-reference-picker-list'].children.length, 0);
    assert.match(elements['prompt-agent-reference-picker-status'].textContent, /没有匹配/);
    elements['prompt-agent-form'].dispatch('keydown', { key: 'Escape' });
    assert.equal(elements['prompt-agent-reference-picker'].hidden, true);
    assert.equal(elements['prompt-agent-add-reference'].attributes.get('aria-expanded'), 'false');
});

function enterText(elements, text) {
    elements['prompt-agent-input'].value = text;
    elements['prompt-agent-input'].dispatch('input');
}

test('clear works without a model and erases drafts, attachments, plans and checkpoints while preserving the panel', async () => {
    let replyCount = 0;
    const { controller, elements } = createHarness(async () => { replyCount++; }, undefined, null, { getChatModels: () => [] });
    controller.restoreWorkflow({
        memory: '记忆', contextSummary: '摘要', panelWidth: 612,
        archivedMessages: [{ role: 'user', text: '旧消息' }],
        messages: [{ role: 'agent', text: '方案', promptPlan: { prompt: '蓝猫', parameters: {} } }],
        referenceImages: [{ name: '旧图', dataUrl: 'data:image/png;base64,OLD' }]
    });
    controller.open();
    enterText(elements, '/clear');
    assert.equal(elements['prompt-agent-send'].disabled, false);
    await controller.submit();
    const snapshot = controller.snapshotWorkflow();
    assert.deepEqual(snapshot.messages, []);
    for (const key of ['contextSummary', 'archivedMessages', 'referenceImages', 'previousPromptPlan']) assert.equal(snapshot[key], undefined);
    assert.equal(snapshot.memory, '');
    assert.equal(elements['prompt-agent-panel'].style.width, '612px');
    assert.equal(elements['prompt-agent-panel'].classList.contains('active'), true);
    assert.equal(replyCount, 0);
    assert.match(elements['prompt-agent-command-status'].textContent, /已清空/);
});

test('clear fences late replies and image reads without unlocking a newer request', async () => {
    const replyResolvers = [];
    let resolveImage;
    const { controller, elements } = createHarness((request) => new Promise((resolve) => replyResolvers.push({ request, resolve })), undefined, null, {
        readReferenceFile: () => new Promise((resolve) => { resolveImage = resolve; })
    });
    enterText(elements, '旧任务');
    const oldReply = controller.submit();
    const oldImage = elements['prompt-agent-form'].dispatch('drop', { dataTransfer: { files: [{ type: 'image/png', name: '旧图' }] } });
    enterText(elements, '/clear');
    await controller.submit();
    assert.equal(replyResolvers[0].request.signal.aborted, true);
    enterText(elements, '新任务');
    const newReply = controller.submit();
    replyResolvers[0].resolve({ message: '迟到回复' });
    resolveImage({ name: '迟到图片', dataUrl: 'data:image/png;base64,LATE' });
    await Promise.all([oldReply, oldImage]);
    assert.equal(elements['prompt-agent-send'].disabled, true);
    assert.equal(elements['prompt-agent-cancel'].hidden, false);
    assert.equal(elements['prompt-agent-references'].children.length, 0);
    assert.deepEqual(controller.snapshotWorkflow().messages.map((message) => message.text), ['新任务']);
    replyResolvers[1].resolve({ message: '新回复' });
    await newReply;
    assert.deepEqual(controller.snapshotWorkflow().messages.map((message) => message.text), ['新任务', '新回复']);
});

test('Enter sends a message while Shift+Enter and IME confirmation retain native editing', async () => {
    const requests = [];
    let finishReply;
    const { elements } = createHarness((request) => {
        requests.push(request);
        return new Promise(resolve => { finishReply = resolve; });
    });
    const input = elements['prompt-agent-input'];
    enterText(elements, '新的画面');
    for (const options of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
        let prevented = false;
        await input.dispatch('keydown', { key: 'Enter', ...options, preventDefault: () => { prevented = true; } });
        assert.equal(prevented, false);
        assert.equal(requests.length, 0);
    }
    let prevented = false;
    const sending = input.dispatch('keydown', { key: 'Enter', preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(requests[0].message, '新的画面');
    enterText(elements, '下一条');
    await input.dispatch('keydown', { key: 'Enter' });
    assert.equal(requests.length, 1);
    finishReply({ intent: 'chat', message: '收到' });
    await sending;
    await input.dispatch('keydown', { key: 'Enter', repeat: true });
    assert.equal(requests.length, 1);
    enterText(elements, '   ');
    await input.dispatch('keydown', { key: 'Enter' });
    assert.equal(requests.length, 1);
});

test('slash menus filter and handle keyboard selection without executing an IME confirmation', async () => {
    const { controller, elements } = createHarness();
    enterText(elements, '/');
    const menu = elements['prompt-agent-command-menu'];
    const input = elements['prompt-agent-input'];
    assert.equal(menu.hidden, false);
    assert.equal(menu.children.length, 2);
    await input.dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(menu.children[1].attributes.get('aria-selected'), 'true');
    await input.dispatch('keydown', { key: 'Enter', isComposing: true });
    assert.equal(menu.hidden, false);
    await input.dispatch('keydown', { key: 'Enter', shiftKey: true });
    assert.equal(menu.hidden, false);
    assert.equal(input.value, '/');
    await input.dispatch('keydown', { key: 'Escape' });
    assert.equal(menu.hidden, true);
    enterText(elements, '/cle');
    assert.equal(menu.children.length, 1);
    await input.dispatch('keydown', { key: 'Enter' });
    assert.match(elements['prompt-agent-command-status'].textContent, /已清空/);
    assert.deepEqual(controller.snapshotWorkflow().messages, []);
    enterText(elements, '讨论 /clear 的意思');
    assert.equal(menu.hidden, true);
});

test('unknown commands and unavailable or empty compaction stay local', async () => {
    let calls = 0;
    let models = [];
    const { controller, elements } = createHarness(async () => { calls++; }, undefined, null, {
        getChatModels: () => models,
        getProviders: () => [{ id: 'fixture', endpoint: 'https://controlled.test', apikey: 'test-key' }], createCompaction: async () => { calls++; }
    });
    enterText(elements, '/unknown');
    await controller.submit();
    assert.match(elements['prompt-agent-command-status'].textContent, /未知命令/);
    enterText(elements, '/compact');
    await controller.submit();
    assert.match(elements['prompt-agent-command-status'].textContent, /还没有/);
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '猫' }] });
    enterText(elements, '/compact');
    await controller.submit();
    assert.match(elements['prompt-agent-command-status'].textContent, /配置/);
    assert.equal(elements['prompt-agent-input'].value, '/compact');
    models = [TEST_CHAT_MODEL];
    controller.restoreWorkflow({ contextSummary: '蓝色小猫', messages: [] });
    enterText(elements, '/compact');
    await controller.submit();
    assert.match(elements['prompt-agent-command-status'].textContent, /还没有新增/);
    assert.equal(calls, 0);
});

test('compaction preserves transcript cards and pending references, then merges only subsequent context', async () => {
    const compactions = [];
    let completeCompaction;
    const replies = [];
    const { controller, elements } = createHarness(async (request) => {
        replies.push(request);
        return { message: '已调整', promptPlan: { prompt: '蓝猫，黄昏', parameters: {} } };
    }, sceneAdapter(), null, { createCompaction: (request) => {
        compactions.push(request);
        return new Promise((resolve) => { completeCompaction = resolve; });
    } });
    controller.restoreWorkflow({ messages: [
        { role: 'user', text: '蓝猫，没有文字' },
        { role: 'agent', text: '初稿', promptPlan: { prompt: '蓝猫，清晨，没有文字', parameters: { count: 2 } } }
    ] });
    controller.open();
    const originalCards = elements['prompt-agent-messages'].children.slice();
    elements['prompt-agent-add-reference'].dispatch('click');
    await elements['prompt-agent-reference-picker-list'].querySelectorAll('.prompt-agent-reference-option')[0].dispatch('click');
    enterText(elements, '/compact');
    const compacting = controller.submit();
    assert.equal(compactions[0].modelId, TEST_CHAT_MODEL.id);
    assert.equal(compactions[0].conversation.messages.length, 2);
    enterText(elements, '压缩期间继续写的草稿');
    completeCompaction({ summary: '保持蓝猫和无文字要求，最新清晨方案待应用。' });
    await compacting;
    assert.deepEqual(elements['prompt-agent-messages'].children, originalCards);
    assert.equal(elements['prompt-agent-input'].value, '压缩期间继续写的草稿');
    assert.equal(elements['prompt-agent-references'].children.length, 1);
    const compacted = controller.snapshotWorkflow();
    assert.equal(compacted.contextSummary, '保持蓝猫和无文字要求，最新清晨方案待应用。');
    assert.equal(compacted.archivedMessages.length, 2);
    assert.equal(compacted.messages.length, 0);
    assert.equal(compacted.previousPromptPlan.parameters.count, 2);
    enterText(elements, '改为黄昏');
    await controller.submit();
    assert.equal(replies[0].conversation.contextSummary, compacted.contextSummary);
    assert.equal(replies[0].conversation.messages.length, 0);
    enterText(elements, '/compact');
    const again = controller.submit();
    assert.equal(compactions[1].conversation.messages.length, 2);
    assert.equal(compactions[1].conversation.contextSummary, compacted.contextSummary);
    completeCompaction({ summary: '保持蓝猫和无文字要求，已修改草稿为黄昏，尚未应用。' });
    await again;
    assert.equal(controller.snapshotWorkflow().archivedMessages.length, 4);
});

test('manual compaction uses the selected cheaper model while replies keep the chat model', async () => {
    const compactions = [], replies = [];
    const { controller, elements } = createHarness(async request => {
        replies.push(request); return { message: '继续', intent: 'chat' };
    }, undefined, null, {
        getChatModels: () => [TEST_CHAT_MODEL, TEST_COMPACTION_MODEL],
        getSelectedCompactionModelId: () => TEST_COMPACTION_MODEL.id,
        getSelectedCompactionProviderId: () => TEST_COMPACTION_PROVIDER.id,
        getProviders: () => [TEST_COMPACTION_PROVIDER],
        captureRequestConfig: modelId => ({ model: modelId === TEST_COMPACTION_MODEL.id ? TEST_COMPACTION_MODEL : TEST_CHAT_MODEL }),
        createCompaction: async request => { compactions.push(request); return { summary: '保留关键要求' }; }
    });
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '画一只蓝猫' }] });
    enterText(elements, '/compact');
    await controller.submit();
    assert.equal(compactions[0].modelId, TEST_COMPACTION_MODEL.id);
    assert.equal(compactions[0].config.model.id, TEST_COMPACTION_MODEL.id);
    enterText(elements, '继续调整');
    await controller.submit();
    assert.equal(replies[0].modelId, TEST_CHAT_MODEL.id);
});

test('unavailable selected compaction model does not silently use the chat model', async () => {
    let requests = 0;
    const { controller, elements } = createHarness(undefined, undefined, null, {
        getSelectedCompactionModelId: () => 'removed-model',
        createCompaction: async () => { requests++; return { summary: 'unexpected' }; }
    });
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '请保留这条要求' }] });
    enterText(elements, '/compact');
    await controller.submit();
    assert.equal(requests, 0);
    assert.match(elements['prompt-agent-command-status'].textContent, /所选压缩模型不可用/);
    assert.equal(controller.snapshotWorkflow().messages[0].text, '请保留这条要求');
});

test('failed or invalid compaction leaves the entire saved context unchanged', async () => {
    for (const createCompaction of [
        async () => { throw new Error('网络中断'); },
        async () => ({ summary: '' }),
        async () => ({ summary: '长'.repeat(3001) })
    ]) {
        const { controller, elements } = createHarness(undefined, undefined, null, { createCompaction });
        controller.restoreWorkflow({ contextSummary: '旧摘要', messages: [{ role: 'user', text: '新要求' }] });
        const before = controller.snapshotWorkflow();
        enterText(elements, '/compact');
        await controller.submit();
        assert.deepEqual(controller.snapshotWorkflow(), before);
        assert.match(elements['prompt-agent-command-status'].textContent, /压缩失败/);
        assert.equal(elements['prompt-agent-cancel'].hidden, true);
    }
});

test('cancelling compaction discards even a cancellation-resistant reply and keeps the original context', async () => {
    let finish;
    let request;
    const { controller, elements } = createHarness(undefined, undefined, null, {
        createCompaction: (value) => {
            request = value;
            return new Promise((resolve) => { finish = resolve; });
        }
    });
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '原要求' }] });
    const before = controller.snapshotWorkflow();
    enterText(elements, '/compact');
    const pending = controller.submit();
    elements['prompt-agent-cancel'].dispatch('click');
    assert.equal(request.signal.aborted, true);
    assert.equal(elements['prompt-agent-cancel'].hidden, true);
    finish({ summary: '不应写回的摘要' });
    await pending;
    assert.deepEqual(controller.snapshotWorkflow(), before);
    assert.match(elements['prompt-agent-command-status'].textContent, /已取消压缩/);
});

test('clearing or switching workflow during compaction discards its late result without touching a newer operation', async () => {
    for (const reset of ['clear', 'switch']) {
        let finishCompact;
        let finishReply;
        const { controller, elements } = createHarness(() => new Promise((resolve) => { finishReply = resolve; }), undefined, null, {
            createCompaction: () => new Promise((resolve) => { finishCompact = resolve; })
        });
        controller.restoreWorkflow({ messages: [{ role: 'user', text: '旧上下文' }] });
        enterText(elements, '/compact');
        const pendingCompact = controller.submit();
        if (reset === 'clear') {
            enterText(elements, '/clear');
            await controller.submit();
        } else controller.restoreWorkflow({ messages: [], memory: '新场景' });
        enterText(elements, '新对话');
        const pendingReply = controller.submit();
        finishCompact({ summary: '旧摘要' });
        await pendingCompact;
        assert.equal(controller.snapshotWorkflow().contextSummary, undefined);
        assert.equal(elements['prompt-agent-cancel'].hidden, false);
        assert.equal(elements['prompt-agent-send'].disabled, true);
        finishReply({ message: '新回复' });
        await pendingReply;
        assert.deepEqual(controller.snapshotWorkflow().messages.map((message) => message.text), ['新对话', '新回复']);
    }
});

test('a new action error during compaction cannot be archived by a summary that never saw it', async () => {
    let finish;
    const { controller, elements } = createHarness(undefined, {
        getSelectedContext: () => ({ nodeId: 'image-1' }),
        applyPromptPlan: () => false
    }, null, { createCompaction: () => new Promise((resolve) => { finish = resolve; }) });
    controller.restoreWorkflow({ messages: [
        { role: 'user', text: '蓝猫' },
        { role: 'agent', text: '方案', promptPlan: { targetNodeId: 'image-1', prompt: '蓝猫', parameters: {} } }
    ] });
    controller.open();
    enterText(elements, '/compact');
    const compacting = controller.submit();
    const actions = elements['prompt-agent-messages'].children[1].querySelector('.prompt-agent-actions');
    await actions.children[0].dispatch('click');
    assert.equal(controller.snapshotWorkflow().messages.length, 3);
    finish({ summary: '只有之前两条消息的摘要' });
    await compacting;
    assert.equal(controller.snapshotWorkflow().messages.length, 3);
    assert.equal(controller.snapshotWorkflow().contextSummary, undefined);
    assert.match(elements['prompt-agent-command-status'].textContent, /对话已更新/);
});


test('compression ring shows real threshold progress without a model and follows restore and clear', async () => {
    const { controller, elements } = createHarness(undefined, undefined, null, { getChatModels: () => [] });
    const meter = () => elements['prompt-agent-command-menu'].children[0].querySelector('.prompt-agent-context-usage');
    enterText(elements, '/compact');
    assert.equal(meter().attributes.get('aria-valuenow'), '0');
    controller.restoreWorkflow({ messages: [{ role: 'user', text: 'a'.repeat(1992) }] });
    enterText(elements, '/compact');
    assert.ok(Number(meter().attributes.get('aria-valuenow')) > 0);
    assert.match(meter().title, /12000 Token/);
    enterText(elements, '/clear');
    await controller.submit();
    enterText(elements, '/compact');
    assert.equal(meter().attributes.get('aria-valuenow'), '0');
    assert.match(meter().title, /暂无对话上下文/);
    controller.restoreWorkflow({ contextSummary: '压缩后保留的摘要', messages: [] });
    enterText(elements, '/compact');
    assert.ok(Number(meter().attributes.get('aria-valuenow')) > 0, 'a summary-only conversation is not empty');
    controller.restoreWorkflow({});
    enterText(elements, '/compact');
    assert.equal(meter().attributes.get('aria-valuenow'), '0');
});

test('Agent context ring reads the shared threshold instead of a legacy model setting', () => {
    const { elements } = createHarness(undefined, undefined, null, {
        getChatModels: () => [{ ...TEST_CHAT_MODEL, autoCompactTokenLimit: 1 }],
        getAutoCompactTokenLimit: () => 24000
    });
    enterText(elements, '/compact');
    const meter = elements['prompt-agent-command-menu'].children[0].querySelector('.prompt-agent-context-usage');
    assert.match(meter.title, /24000 Token/);
    assert.doesNotMatch(meter.title, /\/ 1 Token/);
});


test('automatic compaction runs before send, preserves original turns and supplies the summary to reply', async () => {
    const events = [], requests = [];
    const { controller, elements } = createHarness(async request => {
        events.push('reply'); requests.push(request); return { message: '继续', intent: 'chat' };
    }, undefined, null, {
        // Leaves room for the unknown-model image reserve after compaction.
        getChatModels: () => [{ ...TEST_CHAT_MODEL, autoCompactTokenLimit: 8000 }, TEST_COMPACTION_MODEL],
        getSelectedCompactionModelId: () => TEST_COMPACTION_MODEL.id,
        getSelectedCompactionProviderId: () => TEST_COMPACTION_PROVIDER.id,
        getProviders: () => [TEST_COMPACTION_PROVIDER],
        captureRequestConfig: modelId => ({ model: modelId === TEST_COMPACTION_MODEL.id ? TEST_COMPACTION_MODEL : TEST_CHAT_MODEL }),
        createCompaction: async request => {
            events.push('compact');
            assert.equal(request.modelId, TEST_COMPACTION_MODEL.id);
            assert.equal(request.config.model.id, TEST_COMPACTION_MODEL.id);
            assert.equal(request.conversation.messages[0].text.length, 12000);
            return { summary: '保留猫与蓝色背景' };
        }
    });
    const reference = { name: '猫', sourceNodeId: 'ref', dataUrl: 'data:image/png;base64,YQ==' };
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '旧'.repeat(12000), referenceImages: [reference] },
        { role: 'agent', text: '方案', promptPlan: { prompt: '精确标题 ABC', parameters: {} } }] });
    enterText(elements, '继续调整');
    await controller.submit();
    assert.deepEqual(events, ['compact', 'reply']);
    assert.equal(requests[0].conversation.contextSummary, '保留猫与蓝色背景');
    assert.equal(requests[0].conversation.previousPromptPlan.prompt, '精确标题 ABC');
    assert.equal(requests[0].workflowReferenceImages[0].dataUrl, reference.dataUrl);
    assert.equal(controller.snapshotWorkflow().archivedMessages[0].text.length, 12000);
});

test('automatic compaction after reply preserves the reply and never loops when retained plan stays over budget', async () => {
    let calls = 0;
    const { controller, elements } = createHarness(async () => ({ message: '大方案', promptPlan: { prompt: '方案'.repeat(7000), parameters: {} } }), undefined, null, {
        getAutoCompactTokenLimit: () => 4000,
        createCompaction: async () => { calls++; return { summary: '保留方案' }; }
    });
    enterText(elements, '画猫');
    await controller.submit();
    assert.equal(calls, 1);
    assert.equal(controller.snapshotWorkflow().previousPromptPlan.prompt.length, 14000);
    assert.equal(controller.snapshotWorkflow().archivedMessages.length, 2);
    assert.match(elements['prompt-agent-command-status'].textContent, /不会继续循环/);
});

test('no-compression mode drops history after an oversized reply and leaves it in the transcript', async () => {
    const response = '长回复'.repeat(7000);
    let compactions = 0;
    const { controller, elements } = createHarness(async () => ({ intent: 'chat', message: response }), undefined, null, {
        getDiscardOverLimitContext: () => true,
        getAutoCompactTokenLimit: () => 4000,
        createCompaction: async () => { compactions++; return { summary: 'unexpected' }; }
    });
    enterText(elements, '生成解释');
    await controller.submit();
    const snapshot = controller.snapshotWorkflow();
    assert.equal(compactions, 0);
    assert.equal(snapshot.messages.at(-1).text, response);
    assert.equal(snapshot.discardedMessageCount, snapshot.messages.length);
});

test('failed automatic compaction preserves draft and history and does not send the ordinary request', async () => {
    let replies = 0;
    const { controller, elements } = createHarness(async () => { replies++; return { message: '不应调用' }; }, undefined, null, {
        getChatModels: () => [{ ...TEST_CHAT_MODEL, autoCompactTokenLimit: 4000 }],
        createCompaction: async () => { throw new Error('网络故障'); }
    });
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '旧'.repeat(12000) }] });
    enterText(elements, '继续');
    const before = controller.snapshotWorkflow();
    await controller.submit();
    assert.equal(replies, 0);
    assert.equal(elements['prompt-agent-input'].value, '继续');
    assert.deepEqual(controller.snapshotWorkflow(), before);
    assert.match(elements['prompt-agent-command-status'].textContent, /自动压缩失败.*原上下文已保留/);
});

test('workflow switch discards a late automatic summary and does not send the stale draft', async () => {
    let finish, replies = 0;
    const { controller, elements } = createHarness(async () => { replies++; return { message: '不应调用' }; }, undefined, null, {
        getChatModels: () => [{ ...TEST_CHAT_MODEL, autoCompactTokenLimit: 4000 }],
        createCompaction: () => new Promise(resolve => { finish = resolve; })
    });
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '旧'.repeat(12000) }] });
    enterText(elements, '继续');
    const pending = controller.submit();
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '新工作流' }] });
    finish({ summary: '旧摘要' });
    await pending;
    assert.equal(replies, 0);
    assert.equal(controller.snapshotWorkflow().messages[0].text, '新工作流');
    assert.equal(controller.snapshotWorkflow().contextSummary, undefined);
});


for (const action of ['cancel', 'clear']) test(`automatic compaction ${action} discards late summary`, async () => {
    let finish, replies = 0;
    const { controller, elements } = createHarness(async () => { replies++; return { message: '不应调用' }; }, undefined, null, {
        getChatModels: () => [{ ...TEST_CHAT_MODEL, autoCompactTokenLimit: 4000 }],
        createCompaction: () => new Promise(resolve => { finish = resolve; })
    });
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '原文'.repeat(12000) }] });
    enterText(elements, '继续');
    const pending = controller.submit();
    if (action === 'clear') { enterText(elements, '/clear'); await controller.submit(); }
    else await elements['prompt-agent-cancel'].dispatch('click');
    finish({ summary: '过期摘要' });
    await pending;
    assert.equal(replies, 0);
    assert.equal(controller.snapshotWorkflow().contextSummary, undefined);
    assert.equal(controller.snapshotWorkflow().messages.length, action === 'clear' ? 0 : 1);
});


test('typing the next draft during automatic compaction does not erase it when the captured request continues', async () => {
    let finish;
    const sent = [];
    const { controller, elements } = createHarness(async request => { sent.push(request.message); return { message: '完成' }; }, undefined, null, {
        getChatModels: () => [{ ...TEST_CHAT_MODEL, autoCompactTokenLimit: 4000 }],
        createCompaction: () => new Promise(resolve => { finish = resolve; })
    });
    controller.restoreWorkflow({ messages: [{ role: 'user', text: '旧'.repeat(12000) }] });
    enterText(elements, '本次请求');
    const pending = controller.submit();
    enterText(elements, '下一次草稿');
    finish({ summary: '旧要求摘要' });
    await pending;
    assert.deepEqual(sent, ['本次请求']);
    assert.equal(elements['prompt-agent-input'].value, '下一次草稿');
});

test('a fixed-size model retains a draft with an unsupported ratio and accepts a supported answer', async()=>{
 let requests=0,applies=0;
 const {controller,elements}=createHarness(async()=>{requests++;return {intent:'generate',message:'横幅',promptPlan:{targetNodeId:'image-1',prompt:'poster',parameters:{}},sizeIntent:{aspectRatio:'7:5'}};},
 {getSelectedContext:()=>null,applyPromptPlan:()=>{applies++;return true;}}, null,
 {getImageModels:()=>[boundImageModel('gemini-3-pro-image','google')], getProviders:()=>[TEST_COMPACTION_PROVIDER]});
 enterText(elements,'生成横幅，画幅7:5');await controller.submit();
 assert.equal(applies,0);
 enterText(elements,'用3:2');await controller.submit();
 assert.equal(requests,1);assert.equal(applies,0);
 const saved=controller.snapshotWorkflow().messages.find(item=>item.promptPlan).promptPlan;
 assert.equal(saved.sizeAnswer.aspectRatio,'3:2');
 controller.restoreWorkflow({messages:[]});enterText(elements,'用4K');await controller.submit();
 assert.equal(requests,2,'a resolution after workflow activation is not applied to the old draft');
});

test('a bare size answer still updates a plan outside the mounted history page', async () => {
    let requests = 0;
    const { controller, elements } = createHarness(async () => {
        requests++;
        return { intent: 'generate', message: '横幅', promptPlan: { targetNodeId: 'image-1', prompt: 'poster', parameters: {} }, sizeIntent: { aspectRatio: '7:5' } };
    }, { getSelectedContext: () => null }, null,
    { getImageModels: () => [boundImageModel('gemini-3-pro-image', 'google')], getProviders: () => [TEST_COMPACTION_PROVIDER] });
    enterText(elements, '生成横幅，画幅7:5');
    await controller.submit();
    const saved = controller.snapshotWorkflow();
    controller.restoreWorkflow({ ...saved, archivedMessages: saved.messages,
        messages: Array.from({ length: 75 }, (_, index) => ({ role: 'user', text: `历史消息 ${index}` })) });
    controller.open();
    const transcript = elements['prompt-agent-messages'];
    assert.equal(transcript.children.length, 61);
    assert.equal(transcript.querySelectorAll('.prompt-agent-plan').length, 0);
    enterText(elements, '用3:2');
    await controller.submit();
    assert.equal(requests, 1);
    assert.equal(controller.snapshotWorkflow().archivedMessages[1].promptPlan.sizeAnswer.aspectRatio, '3:2');
    assert.equal(transcript.children.length, 63);
});

test('checking a bare size against a hidden canvas plan leaves its reference image unloaded', async () => {
    const reads = [];
    let sizeChecks = 0;
    const { controller, elements } = createHarness(undefined, null, null, {
        getChatModels: () => [],
        canvasAdapter: {
            context: () => ({ nodes: [] }),
            isRunning: () => false,
            describe: () => [],
            inputs: plan => plan.steps.filter(step => step.assetKey)
                .map(step => ({ assetKey: step.assetKey, name: step.title, purpose: '参考图' })),
            readImage: key => { reads.push(key); },
            stepStatus: () => 'draft',
            modelsFor: () => ({}),
            sizesFor: () => { sizeChecks++; return {}; }
        }
    });
    const plan = { role: 'agent', text: '较早的画布方案', canvasPlan: { id: 'archived-plan', version: 1, order: ['source'],
        steps: [{ id: 'source', title: '已归档参考图', type: 'ImageImport', assetKey: 'media:archived-reference' }] } };
    controller.restoreWorkflow({ archivedMessages: [plan],
        messages: Array.from({ length: 75 }, (_, index) => ({ role: 'user', text: `历史消息 ${index}` })) });
    controller.open();
    enterText(elements, '用3:2');
    await controller.submit();
    assert.equal(sizeChecks, 1);
    assert.deepEqual(reads, []);
    controller.restoreWorkflow({ archivedMessages: [plan] });
    controller.open();
    assert.deepEqual(reads, ['media:archived-reference']);
});


test('automatic compaction settles a stalled service and preserves the unsent draft', async () => {
    let finish, replies = 0;
    const { controller, elements } = createHarness(async () => { replies++; return {message:'完成'}; }, undefined, null, {
        compactionTimeoutMs: 20,
        getChatModels: () => [{ ...TEST_CHAT_MODEL, autoCompactTokenLimit: 4000 }],
        createCompaction: () => new Promise(resolve => { finish = resolve; })
    });
    controller.restoreWorkflow({ messages: [{role:'user',text:'旧'.repeat(12000)}] });
    enterText(elements,'继续');
    const pending = controller.submit();
    const settled = await Promise.race([pending.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),80))]);
    if (!settled) { controller.cancelRequest(); finish({summary:'迟到结果'}); await pending; }
    assert.equal(settled,true,'stalled compression must release pending UI');
    assert.match(elements['prompt-agent-command-status'].textContent,/超时.*原上下文已保留/);
    assert.equal(elements['prompt-agent-input'].value,'继续');
    assert.equal(replies,0);
    finish({summary:'迟到结果'}); await Promise.resolve();
    assert.equal(controller.snapshotWorkflow().contextSummary,undefined);
});

test('retained oversized plan does not trigger a second compression within one turn', async()=>{
    let calls=0;
    const {controller,elements}=createHarness(async()=>({message:'继续'}),undefined,null,{
        getChatModels:()=>[{...TEST_CHAT_MODEL,autoCompactTokenLimit:4000}],
        createCompaction:async()=>{calls++;return {summary:'保留最新方案'};}
    });
    controller.restoreWorkflow({messages:[{role:'user',text:'旧'.repeat(12000)},{role:'agent',text:'方案',promptPlan:{prompt:'海报'.repeat(7000),parameters:{}}}]});
    enterText(elements,'继续');await controller.submit();
    assert.equal(calls,1);
    assert.match(elements['prompt-agent-command-status'].textContent,/压缩/);
});


test('a retained oversized plan with only a short new turn is not repeatedly summarized', async()=>{
    let calls=0;
    const {controller,elements}=createHarness(async()=>({message:'继续'}),undefined,null,{
        getChatModels:()=>[{...TEST_CHAT_MODEL,autoCompactTokenLimit:4000}],
        createCompaction:async()=>{calls++;return {summary:'摘要'};}
    });
    controller.restoreWorkflow({contextSummary:'保留设计',previousPromptPlan:{prompt:'海报'.repeat(7000),parameters:{}},messages:[]});
    enterText(elements,'加一点蓝色');await controller.submit();
    assert.equal(calls,0);
    assert.match(elements['prompt-agent-command-status'].textContent,/暂不重复压缩/);
    assert.equal(controller.snapshotWorkflow().previousPromptPlan.prompt.length,14000);
});

test('manual compression shows batch progress, times out and keeps original context',async()=>{
    let finish;
    const {controller,elements}=createHarness(undefined,undefined,null,{
        compactionTimeoutMs:20,
        createCompaction:({onProgress})=>{onProgress({batch:2,total:3});return new Promise(resolve=>{finish=resolve;});}
    });
    controller.restoreWorkflow({messages:[{role:'user',text:'保留这段上下文'}]});
    const before=controller.snapshotWorkflow();
    enterText(elements,'/compact');const pending=controller.submit();
    assert.match(elements['prompt-agent-command-status'].textContent,/第 2\/3 批/);
    await pending;
    assert.match(elements['prompt-agent-command-status'].textContent,/超时.*原上下文已保留/);
    assert.deepEqual(controller.snapshotWorkflow(),before);
    finish({summary:'迟到'});await Promise.resolve();
    assert.deepEqual(controller.snapshotWorkflow(),before);
});


test('sending from history scrolls immediately before waiting for the reply',async()=>{
 let finish;
 const {controller,elements}=createHarness(()=>new Promise(resolve=>{finish=resolve;}));
 const messages=elements['prompt-agent-messages'];messages.scrollHeight=2000;messages.clientHeight=300;messages.scrollTop=10;
 enterText(elements,'继续');const pending=controller.submit();
 assert.equal(messages.scrollTop,messages.scrollHeight);
 finish({message:'完成'});await pending;
});
