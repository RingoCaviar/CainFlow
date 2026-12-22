import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/model-browser.mjs';

const providers = [{ id: 'p', name: '提案供应商', endpoint: 'https://proposal.test/v1', apikey: 'test-key' }];
const models = [{ id: 'chat', name: '对话模型', modelId: 'test-chat', taskType: 'chat', protocol: 'openai', providerIds: ['p'] },
    { id: 'm', name: '图片模型', modelId: 'gpt-image-1', taskType: 'image', protocol: 'openai', providerIds: ['p'] }];

test('Agent asks for a direction before previewing one selected plan', { timeout: 90000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, models, providers }, async ({ evaluate, send, waitFor }) => {
        await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.calls=[];const realFetch=window.fetch;window.fetch=async(url,options={})=>{
            if(String(url)==='/proxy' && options.body){const body=JSON.parse(options.body);calls.push(body);
                if(!body.messages) return Response.json({data:[{b64_json:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII='}]});
                const response=calls.length===1 ? {intent:'clarify',message:'你喜欢哪种风格？',choices:['清晨自然光','深色棚拍','复古胶片']} :
                    {intent:'generate',message:'请确认深色棚拍方案',canvasPlan:{version:1,steps:[{id:'gen',type:'ImageGenerate',parameters:{prompt:'深色棚拍，侧光照亮香水瓶'}}],connections:[]}};
                return Response.json({choices:[{message:{content:JSON.stringify(response)}}]});
            }return realFetch(url,options);};` });
        await reloadAppBrowser({ evaluate, send, waitFor });
        await evaluate("document.getElementById('btn-prompt-agent').click()");
        for (const [control, model] of [['prompt-agent-model','chat'], ['prompt-agent-image-model','m']]) {
            await evaluate(`document.querySelector('#${control} + button').click()`);
            await waitFor(`Boolean(document.querySelector('#${control}-menu [data-model-id="${model}"][data-provider-id="p"]'))`);
            await evaluate(`document.querySelector('#${control}-menu [data-model-id="${model}"][data-provider-id="p"]').click()`);
        }
        await evaluate("document.getElementById('prompt-agent-input').value='给这款香水拍一张海报，想看多套方案';document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("document.querySelectorAll('.prompt-agent-choice:not(:disabled)').length===3");
        assert.equal(await evaluate('calls.length'), 1);
        assert.equal(await evaluate("document.querySelectorAll('.prompt-agent-canvas-plan').length"), 0);
        const initial = await evaluate("document.querySelectorAll('#nodes-layer .node').length");
        await evaluate("document.querySelectorAll('.prompt-agent-choice')[1].click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan')?.textContent.includes('深色棚拍')");
        assert.equal(await evaluate('calls.length'), 2);
        assert.match(await evaluate("JSON.stringify(calls[1].messages)"), /深色棚拍/);
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), initial);
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='仅应用').click()");
        await waitFor(`document.querySelectorAll('#nodes-layer .node').length===${initial + 1}`);
        assert.equal(await evaluate('calls.length'), 2);
    });
});
