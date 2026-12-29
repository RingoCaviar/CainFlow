import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/model-browser.mjs';
import { withAppBrowser as withDesktop } from './helpers/app-browser.mjs';
import { withSite } from './helpers/web-site.mjs';
import { setupImageProvider } from './helpers/web-image-workflow.mjs';
import { createServer } from 'node:http';

test('a Google-configured relay merges both catalogs and adds a chat model', {
    timeout: 45000, skip: process.platform !== 'win32'
}, async t => {
    const server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'gpt-4o' }] } :
            { models: [{ name: 'models/gemini-2.5-flash' }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    await withDesktop({
        autoCheckUpdatesOnLoad: false, models: [],
        providers: [{ id: 'relay', name: '兼容中转', type: 'google', endpoint: 'http://127.0.0.1:' + server.address().port + '/v1', apikey: 'fixture' }]
    }, async app => {
        await app.evaluate("document.getElementById('btn-settings').click();document.querySelector('.card-btn-fetch-models').click()");
        await app.waitFor("document.querySelector('.provider-models-count')?.textContent.includes('共获取 2 个模型')");
        const ids = await app.evaluate("[...document.querySelectorAll('.provider-models-row-id')].map(row => row.textContent)");
        assert.deepEqual(ids, ['gemini-2.5-flash', 'gpt-4o']);
        await app.evaluate("document.querySelector('.catalog-check[data-model-id=gpt-4o]').click();document.getElementById('catalog-add').click()");
        await app.waitFor("document.querySelector('.model-config-card button')");
        await app.evaluate("document.querySelector('.model-config-card button').click()");
        assert.equal(await app.evaluate("document.querySelector('select[data-task=chat]').value"), 'openai-chat');
    });
});

test('Agent context settings default to no compression and retain threshold, model and switch after reload', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [{ id: 'chat', name: '受控对话', modelId: 'chat', protocol: 'openai', taskType: 'chat', providerIds: ['p'],
            agentSearch: 'none', autoCompactTokenLimit: 1, thinking: { profile: 'none' } },
        { id: 'cheap', name: '低成本压缩', modelId: 'cheap', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }] }, async app => {
        const { evaluate, waitFor } = app;
        const openAdvanced = () => evaluate("document.querySelector('.modal-tab-btn[data-tab=general]').click();document.getElementById('general-settings-category-advanced').click()");
        await evaluate("document.getElementById('btn-settings').click();document.querySelector('.model-config-card .card-header').click()");
        const modelUi = await evaluate("(()=>{const card=document.querySelector('.model-config-card');return {search:!!card.querySelector('[data-field=agentSearch]'),compact:!!card.querySelector('[data-field=autoCompactTokenLimit]'),thinking:!!card.querySelector('.thinking-model-settings')}})()");
        assert.deepEqual(modelUi, { search: false, compact: false, thinking: false });
        await openAdvanced();
        await waitFor("document.getElementById('setting-agent-auto-compact-tokens')?.checkVisibility()");
        const agentSettings = await evaluate(`(() => {
            const card = document.querySelector('[data-settings-card=agent]');
            const toggle = card.querySelector('#setting-agent-discard-over-limit-context');
            const threshold = card.querySelector('#setting-agent-auto-compact-tokens');
            const model = card.querySelector('#setting-agent-compaction-model-trigger');
            return { heading: card.querySelector('.card-header').textContent.trim(), checked: toggle.checked,
                switchRole: toggle.getAttribute('role'), switchLabel: [...toggle.labels].map(label => label.textContent.trim()).filter(Boolean).join(' '),
                thresholdLabel: threshold.labels[0].textContent.trim(), modelLabel: model.labels[0].textContent.trim(),
                modelChoice: model.textContent.trim(), modelEnabled: !model.disabled };
        })()`);
        assert.deepEqual(agentSettings, { heading: 'Agent', checked: true, switchRole: 'switch', switchLabel: '不压缩上下文',
            thresholdLabel: '上下文阈值（Token）', modelLabel: '上下文压缩模型', modelChoice: '跟随对话模型（默认）', modelEnabled: true });
        const value = await evaluate(`(async()=>{const input=document.getElementById('setting-agent-auto-compact-tokens');input.value='24000';input.dispatchEvent(new Event('change',{bubbles:true}));const {diskStorage}=await import('/js/services/storage-documents.js');return diskStorage.getItem('cainflow_prompt_agent_auto_compact_tokens')})()`);
        assert.equal(value, '24000');
        const menu = await evaluate(`(()=>{const trigger=document.querySelector('.general-settings-compaction-control .prompt-agent-model-trigger');trigger.click();const menu=document.getElementById('setting-agent-compaction-model-menu');const search=menu.querySelector('.prompt-agent-model-search');search.value='低成本';search.dispatchEvent(new Event('input',{bubbles:true}));const rect=menu.getBoundingClientRect();return {expanded:trigger.getAttribute('aria-expanded'),visible:[...menu.querySelectorAll('.prompt-agent-model-option:not([hidden])')].map(item=>item.textContent),aboveModal:Number(getComputedStyle(menu).zIndex)>Number(getComputedStyle(document.getElementById('settings-modal')).zIndex),inViewport:rect.left>=0&&rect.right<=innerWidth&&rect.top>=0&&rect.bottom<=innerHeight}})()`);
        assert.deepEqual(menu, { expanded: 'true', visible: ['低成本压缩 · 受控供应商'], aboveModal: true, inViewport: true });
        const compactionModel = await evaluate(`(async()=>{document.querySelector('#setting-agent-compaction-model-menu [data-model-id="cheap"]').click();const {diskStorage}=await import('/js/services/storage-documents.js');return diskStorage.getItem('cainflow_prompt_agent_compaction_model_id')})()`);
        assert.equal(compactionModel, 'cheap');
        assert.match(await evaluate("document.querySelector('.general-settings-compaction-control .prompt-agent-model-trigger').textContent"), /低成本压缩 · 受控供应商/);
        await evaluate("document.getElementById('setting-agent-discard-over-limit-context').click()");
        await waitFor(`fetch('/api/storage/documents/notice_state',{cache:'no-store'}).then(response=>response.json()).then(document=>document.value?.cainflow_prompt_agent_discard_over_limit_context==='false')`);
        await evaluate("document.querySelector('.modal-tab-btn[data-tab=api]').click();document.querySelector('.modal-tab-btn[data-tab=general]').click()");
        assert.equal(await evaluate("document.getElementById('setting-agent-discard-over-limit-context').checked"), false);
        assert.equal(await evaluate("document.getElementById('setting-agent-auto-compact-tokens').value"), '24000');
        assert.equal(await evaluate("document.getElementById('setting-agent-compaction-model').value"), 'cheap');
        assert.equal(await evaluate("document.querySelectorAll('.general-settings-compaction-control .prompt-agent-model-trigger').length"), 1);
        await evaluate("document.getElementById('settings-close').click()");
        await reloadAppBrowser(app);
        await evaluate("document.getElementById('btn-settings').click()");
        await openAdvanced();
        assert.equal(await evaluate("document.getElementById('setting-agent-discard-over-limit-context').checked"), false);
        assert.equal(await evaluate("document.getElementById('setting-agent-auto-compact-tokens').value"), '24000');
        assert.match(await evaluate("document.getElementById('setting-agent-compaction-model-trigger').textContent"), /低成本压缩 · 受控供应商/);
    });
});

async function checkConnectionFields({ evaluate, waitFor }) {
    await waitFor("!!document.querySelector('#provider-connection .object-storage input[name=bucket]')");
    const fields = await evaluate("[...document.querySelectorAll('#provider-connection .provider-fields input')].map(input=>input.labels[0].textContent.trim())");
    assert.deepEqual(fields, ['供应商名称', '服务地址', 'API 密钥']);
    const storage = "document.querySelector('#provider-connection .object-storage')";
    assert.equal(await evaluate(storage + '.open'), false);
    await evaluate(storage + ".querySelector('summary').click()");
    await waitFor(storage + ".querySelector('input[name=bucket]:enabled')?.checkVisibility()");
    const credentials = await evaluate(`[...${storage}.querySelectorAll('input[type=password]')]
        .filter(field => field.checkVisibility() && !field.disabled).map(field => field.name)`);
    assert.deepEqual(credentials, ['accessKey', 'secretKey', 'token']);
}

test('Web keeps connection fields separate from optional storage and key persistence', { timeout: 30000 }, async () => {
    await withSite('/preview/', async app => {
        await setupImageProvider(app, 'https://controlled.test/v1', 'fixture');
        await app.click('#btn-settings');
        await checkConnectionFields(app);
        const provider = '#provider-connection #remember-provider-key';
        const storage = '#provider-connection .object-storage [name=remember]';
        const remembered = () => app.evaluate(`['${provider}', '${storage}'].map(selector =>
            document.querySelector(selector + ':enabled')?.checked)`);
        assert.deepEqual(await remembered(), [true, true]);
        await app.click(storage);
        assert.deepEqual(await remembered(), [true, false]);
        await app.click(storage);
        await app.click(provider);
        await app.waitFor("document.querySelector('#remember-provider-key:enabled') != null");
        assert.deepEqual(await remembered(), [false, true]);
    });
});

test('keyboard disclosure and editing provider and model names preserve identity after restart', {
    timeout: 60000, skip: process.platform !== 'win32'
}, async () => {
    const providerName = '工作室 "A" <一>';
    const modelName = '猫咪 "图像" <2.5> &';
    await withDesktop({ autoCheckUpdatesOnLoad: false,
        providers: [{ id: 'rename-p1', name: '供应商一', endpoint: 'https://controlled.test/v1', apikey: 'fixture' },
            { id: 'rename-p2', name: '供应商二', endpoint: 'https://controlled-2.test/v1', apikey: 'fixture' }],
        models: [{ id: 'rename-m1', name: '模型一', modelId: 'code-1', taskType: 'image', protocol: 'openai', providerIds: ['rename-p1'] },
            { id: 'rename-m2', name: '模型二', modelId: 'code-2', taskType: 'chat', protocol: 'openai', providerIds: ['rename-p2'] }],
        nodes: [], connections: []
    }, async app => {
        await app.evaluate("document.getElementById('btn-settings').click()");
        assert.equal(await app.evaluate("document.querySelector('#settings-api-guide,#btn-check-model-config,#settings-api-status')"), null);
        await checkConnectionFields(app);
        await app.evaluate("document.querySelector('.key-replace').click()");
        await app.evaluate(`(() => {
            const name = document.querySelector('#provider-connection [data-field=name]');
            name.value = ${JSON.stringify(providerName)};
            name.dispatchEvent(new Event('input'));
            name.dispatchEvent(new FocusEvent('blur'));
        })()`);
        await app.waitFor("document.querySelector('.key-replace')?.checkVisibility()");
        await app.evaluate("document.querySelector('.model-config-card button').focus()");
        for (const type of ['keyDown','keyUp']) await app.send('Input.dispatchKeyEvent', {
            type, key:'Enter', code:'Enter', text:'\r', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13 });
        await app.waitFor("document.querySelector('.model-config-card [aria-expanded=true]')");
        assert.ok(await app.evaluate("document.activeElement.matches('.model-config-card [aria-expanded=true]')"),
            'keyboard focus stays on the model disclosure after expanding');
        await app.evaluate(`(() => {
            const input = document.querySelector('[aria-label=模型显示名]');
            input.value = ${JSON.stringify(modelName)};
            input.dispatchEvent(new Event('change'));
        })()`);
        await app.waitFor("document.querySelector('#models-list').getAttribute('aria-busy')==='false'");
        await reloadAppBrowser(app);
        await app.evaluate("document.getElementById('btn-settings').click()");
        assert.equal(await app.evaluate("document.querySelector('[data-provider-id=rename-p1]').textContent"), providerName);
        assert.equal(await app.evaluate("document.querySelector('.model-config-card button').textContent"), modelName + ' · code-1');
        await app.evaluate("document.querySelector('[data-provider-id=rename-p2]').click()");
        assert.equal(await app.evaluate("document.querySelector('.model-config-card button').textContent"), '模型二 · code-2');
    });
});
