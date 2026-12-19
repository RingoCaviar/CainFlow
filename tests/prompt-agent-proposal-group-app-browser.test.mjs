import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser, delay } from './helpers/app-browser.mjs';

const providers = [{ id: 'p', name: '提案供应商', endpoint: 'https://proposal.test/v1', apikey: 'test-key' }];
const models = [{ id: 'chat', name: '对话模型', modelId: 'test-chat', taskType: 'chat', protocol: 'openai', providerIds: ['p'] },
    { id: 'm', name: '图片模型', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['p'] }];

test('Agent proposal selection applies grouped branches without calling image generation and retries one direction', { timeout: 90000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, models, providers }, async ({ evaluate, send, waitFor }) => {
        await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.calls=[];const realFetch=window.fetch;window.fetch=async(url,options={})=>{
            if(String(url)==='/proxy' && options.body){const body=JSON.parse(options.body);calls.push(body);
                if(!body.messages) return Response.json({data:[{b64_json:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII='}]});
                const candidate=(title)=>({title,rationale:title,canvasPlan:{version:1,steps:[{id:'gen',type:'ImageGenerate',modelId:'m',providerId:'p',parameters:{prompt:title}}],connections:[]}});
                return Response.json({choices:[{message:{content:JSON.stringify({message:'方向提案',proposals:JSON.stringify(body.messages).includes('1 套独立方向')?[candidate('新方向一')]:['方向一','方向二','方向三'].map(candidate)})}}]});
            }return realFetch(url,options);};` });
        await reloadAppBrowser({ evaluate, send, waitFor });
        await evaluate("document.getElementById('btn-prompt-agent').click()");
        for (const [control, model] of [['prompt-agent-model','chat'], ['prompt-agent-image-model','m']]) {
            await evaluate(`document.querySelector('#${control} + button').click()`);
            await waitFor(`Boolean(document.querySelector('#${control}-menu [data-model-id="${model}"][data-provider-id="p"]'))`);
            await evaluate(`document.querySelector('#${control}-menu [data-model-id="${model}"][data-provider-id="p"]').click()`);
        }
        await evaluate("document.getElementById('prompt-agent-input').value='给我多套方案';document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("document.querySelectorAll('.prompt-agent-proposal-group input').length===3");
        assert.equal(await evaluate('calls.length'), 1);
        assert.doesNotMatch(await evaluate("document.querySelector('.prompt-agent-proposal-group').textContent"), /方案无效/);
        const initial = await evaluate("document.querySelectorAll('#nodes-layer .node').length");
        await evaluate("document.querySelectorAll('.prompt-agent-proposal-group input')[0].click();document.querySelectorAll('.prompt-agent-proposal-group input')[1].click();[...document.querySelectorAll('.prompt-agent-proposal-group button')].find(b=>b.textContent==='预览选中方案').click()");
        assert.doesNotMatch(await evaluate("document.querySelector('#prompt-agent-panel').textContent"), /提案无法应用：[^\n]+/);
        await waitFor("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].some(b=>b.textContent==='仅应用')");
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='仅应用').click()");
        await waitFor(`document.querySelectorAll('#nodes-layer .node').length===${initial + 2}`);
        assert.equal(await evaluate('calls.length'), 1);
        await waitFor("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].some(b=>b.textContent.includes('撤销')&&!b.disabled)");
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent.includes('撤销')).click()");
        await waitFor(`document.querySelectorAll('#nodes-layer .node').length===${initial}`);
        await waitFor("document.querySelector('#prompt-agent-panel').textContent.includes('已按撤销栈处理')");
        await evaluate("document.getElementById('canvas-container').focus();document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'y',ctrlKey:true,bubbles:true,cancelable:true}))");
        await waitFor(`document.querySelectorAll('#nodes-layer .node').length===${initial + 2}`);
        await waitFor("[...document.querySelectorAll('.toast')].some(toast=>toast.textContent.includes('已重做上一步操作'))");
        assert.equal(await evaluate('calls.length'), 1);
        await waitFor("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].some(b=>b.textContent==='运行'&&!b.disabled)");
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await delay(1500);
        assert.equal(await evaluate("calls.filter(call=>!call.messages).length"), 2, await evaluate("document.querySelector('#prompt-agent-panel').textContent"));
        await waitFor("document.querySelectorAll('.prompt-agent-result-image').length===2");
        await evaluate("[...document.querySelectorAll('.prompt-agent-proposal-group button')].find(b=>b.textContent==='重新提案').click()");
        await waitFor('calls.filter(call=>call.messages).length===2');
        assert.match(await evaluate('JSON.stringify(calls.filter(call=>call.messages)[1].messages)'), /1 套独立方向/);
        await delay(1000);
        assert.match(await evaluate("document.querySelector('#prompt-agent-panel').textContent"), /新方向一/);
        assert.match(await evaluate("document.querySelector('.prompt-agent-proposal-group').textContent"), /方向二.*方向三/s);
        assert.equal(await evaluate('calls.length'), 4);
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), initial + 2);
        assert.ok(await evaluate("document.querySelectorAll('.prompt-agent-result-image').length>=2"));
        await delay(1200);
        await reloadAppBrowser({ evaluate, send, waitFor });
        await evaluate("document.getElementById('btn-prompt-agent').click()");
        await waitFor("document.querySelectorAll('.prompt-agent-proposal-group input').length===3");
        assert.match(await evaluate("document.querySelector('.prompt-agent-proposal-group').textContent"), /新方向一.*方向二.*方向三/s);
        assert.equal(await evaluate("document.querySelectorAll('.prompt-agent-proposal-group input:checked').length"), 2);
        assert.equal(await evaluate('calls.length'), 0);
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), initial + 2);
    });
});
