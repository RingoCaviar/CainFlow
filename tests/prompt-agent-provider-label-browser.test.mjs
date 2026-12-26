import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, delay } from './helpers/model-browser.mjs';
import { getAgentModelLabel } from '../js/features/prompt-agent/prompt-agent-model-menu.js';

const providers = [{ id: 'a', name: '供应商甲', endpoint: 'https://controlled.test/v1', apikey: 'test' },
    { id: 'b', name: '供应商乙', endpoint: 'https://controlled.test/v1', apikey: 'test' }];
const models = [
    { id: 'chat', name: '同名模型', modelId: 'chat-test', taskType: 'chat', protocol: 'openai', agentSearch: 'images', providerIds: ['a'] },
    { id: 'image', name: '同名模型', modelId: 'image-test', taskType: 'image', protocol: 'openai', providerIds: ['b', 'a'] }
];

test('Agent model labels follow configured Provider order without exposing connection credentials', () => {
    assert.equal(getAgentModelLabel(models[0], providers), '同名模型 · 请选择供应商');
    assert.equal(getAgentModelLabel(models[1], providers), '同名模型 · 请选择供应商');
    assert.equal(getAgentModelLabel({ modelId: 'fallback', providerIds: ['missing'] }, providers), 'fallback · 请选择供应商');
});

const canonicalModels = [
    { ...models[0], id: 'chat-a', providerIds: ['a'] },
    { ...models[0], id: 'chat-b', providerIds: ['b'] },
    { ...models[1], id: 'image-a', providerIds: ['a'] },
    { ...models[1], id: 'image-b', providerIds: ['b'] }
];

test('Agent requires an explicit model replacement after restoring a deleted sole provider', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, models: canonicalModels,
        providers: [providers[0], { ...providers[1], endpoint: 'https://replacement.test/v1' }] }, async app => {
        await app.evaluate(`(async () => {
            const {state, registry} = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            window.agent = registry.promptAgentController;
            const stale = {chatModelId:'chat-a', imageModelId:'image-a',
                providerSettings:{chat:{'chat-a':'a'}, image:{'image-a':'a'}}, messages:[]};
            agent.restoreWorkflow(stale);
            document.getElementById('btn-prompt-agent').click();
            state.providers = state.providers.filter(p => p.id !== 'a');
            agent.refreshModels();
            window.reopen = () => agent.restoreWorkflow(stale);
            window.targets = [];
            const original = window.fetch;
            window.fetch = (url, options) => {
                if (String(url) !== '/proxy') return original(url, options);
                targets.push(atob(new Headers(options.headers).get('x-target-url-b64')));
                return Promise.resolve(Response.json({ choices: [{ message: { content: JSON.stringify({ intent: 'chat', message: '已连接新供应商' }) } }] }));
            };
        })()`);
        const hidden = "document.getElementById('prompt-agent-model-hint').hidden";
        assert.equal(await app.evaluate(hidden), false);
        await app.evaluate('reopen()');
        assert.equal(await app.evaluate(hidden), false);
        await app.evaluate("document.querySelector('#prompt-agent-model + button').click()");
        await app.waitFor("document.querySelector('#prompt-agent-model-menu [data-model-id=chat-b][data-provider-id=b]')");
        await app.evaluate("document.querySelector('#prompt-agent-model-menu [data-model-id=chat-b][data-provider-id=b]').click()");
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-model').value"), 'chat-b');
        assert.equal(await app.evaluate(hidden), true);
        assert.equal(await app.evaluate('agent.snapshotWorkflow().chatModelId'), 'chat-b');
        assert.equal(await app.evaluate("agent.snapshotWorkflow().providerSettings.chat['chat-b']"), 'b');
        await app.evaluate(`document.getElementById('prompt-agent-input').value='你好';
            document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
        await app.waitFor("targets.length > 0");
        assert.equal(await app.evaluate('new URL(targets[0]).hostname'), 'replacement.test');
        await app.waitFor("document.body.textContent.includes('已连接新供应商')");
    });
});

test('Agent asks for an explicit model choice when several canonical replacements are bound', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [{ ...models[0], id: 'chat-a', providerIds: ['a'] }, { ...models[0], id: 'chat-b', providerIds: ['b'] }], providers }, async app => {
        await app.evaluate(`(async () => {
            window.agent = (await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp()).registry.promptAgentController;
            agent.restoreWorkflow({chatModelId:'removed', providerSettings:{chat:{removed:'removed'}}, messages:[]});
            document.getElementById('btn-prompt-agent').click();
        })()`);
        assert.equal(await app.evaluate("agent.snapshotWorkflow().chatModelId"), 'removed');
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-add-model').textContent"), '修复对话模型配置');
        await app.evaluate("document.querySelector('#prompt-agent-model + button').click()");
        const option = "document.querySelector('#prompt-agent-model-menu [data-model-id=chat-b][data-provider-id=b]')";
        await app.waitFor(option);
        await app.evaluate(option + '.click(); agent.refreshModels()');
        assert.equal(await app.evaluate("agent.snapshotWorkflow().chatModelId"), 'chat-b');
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-model-hint').hidden"), true);
    });
});

test('Agent chat, image, search and step menus expose Provider names and keep manual selections', { timeout: 60000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, models, providers }, async ({ evaluate }) => {
        await evaluate(`document.getElementById('btn-prompt-agent').click()`);
        for (const [id, expected] of [['prompt-agent-model', '供应商甲'], ['prompt-agent-image-model', '供应商乙']]) {
            await evaluate(`document.querySelector('#${id} + button').click()`);
            assert.ok(await evaluate(`document.getElementById('${id}-menu').textContent.includes('${expected}')`));
            await evaluate(`document.querySelector('#${id} + button').click()`);
        }
        assert.equal(await evaluate(`document.getElementById('prompt-agent-image-model').value`), '');
        await evaluate(`document.getElementById('prompt-agent-model').parentElement.querySelector('.thinking-control > summary').click()`);
        assert.equal(await evaluate("document.getElementById('prompt-agent-search-enabled').disabled"), false);
        const step = await evaluate(`(async () => {
            const { renderCanvasPlan } = await import('/js/features/prompt-agent/prompt-agent-canvas-ui.js');
            const host = document.createElement('div'); document.body.appendChild(host);
            const providers = ${JSON.stringify(providers)}, models = ${JSON.stringify(models)};
            const view = renderCanvasPlan({ documentRef: document, parent: host,
                plan: { id: 'provider-test', order: ['image'], steps: [{ id: 'image', type: 'ImageGenerate', title: '生成' }] },
                adapter: { describe: () => [], stepStatus: () => 'draft', modelsFor: () => [], canUndo: () => '' },
                getModels: () => [models[1]], getProviders: () => providers, getModelId: () => 'image', getProviderId: () => 'b', changed: () => {}, isCurrent: () => true });
            const select = host.querySelector('select');
            const before = [...select.options].map(o => o.textContent);
            providers[1].name = '更名供应商'; view.sync();
            const after = [...select.options].map(o => o.textContent);
            const value = select.value; view.destroy(); host.replaceChildren();

            const existingPlan = { id: 'existing-provider-test', applyInPlace: true, order: ['image'],
                steps: [{ id: 'image', type: 'ImageGenerate', nodeId: 'existing', title: '生成', execute: false,
                    parameters: { aspect: '1:1' } }] };
            const existingView = renderCanvasPlan({ documentRef: document, parent: host, plan: existingPlan,
                adapter: { describe: () => [], stepStatus: () => 'draft', modelsFor: () => [], canUndo: () => '',
                    context: () => ({ nodes: [{ id: 'existing', modelId: 'image', providerId: 'a' }] }) },
                getModels: () => [models[1]], getProviders: () => providers, getModelId: () => 'image', getProviderId: () => 'b', changed: () => {}, isCurrent: () => true });
            const inherited = host.querySelector('select').options[0].textContent;
            existingPlan.modelOverrides = { image: 'image' };
            existingPlan.providerOverrides = { image: { image: 'b' } };
            existingView.sync();
            const override = host.querySelector('select').selectedOptions[0].textContent;
            existingView.destroy(); host.remove();
            return { before, after, value, inherited, override };
        })()`);
        assert.ok(step.before.every(label => label.includes('供应商乙')));
        assert.ok(step.after.every(label => label.includes('更名供应商')));
        assert.equal(step.value, '');
        assert.match(step.inherited, /节点模型：.*供应商甲/);
        assert.match(step.override, /更名供应商/);
        await delay(50);
    });
});
