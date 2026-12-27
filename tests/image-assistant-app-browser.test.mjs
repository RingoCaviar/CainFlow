import { readFile, mkdir, writeFile, unlink } from 'node:fs/promises';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { confirmGeneration } from './helpers/confirm-image-generation.mjs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, delay, expectToastDuring, waitForAutosave, reloadAppBrowser as reloadApp } from './helpers/model-browser.mjs';
import { parseColor, composite, contrastRatio } from './helpers/browser-theme-fixture.mjs';

const selectNodeMention = id => `(async()=>{
    const id=${JSON.stringify(id)};
    if(!document.getElementById('prompt-agent-panel').classList.contains('active'))document.getElementById('btn-prompt-agent').click();
    const input=document.getElementById('prompt-agent-input');
    if(input.value.includes('['+id+']'))return;
    input.value+=(input.value?'\\n':'')+'@';
    input.setSelectionRange(input.value.length,input.value.length);
    input.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('.image-mention-picker [data-mention-mode=extra]').click();
    await new Promise(requestAnimationFrame);
    const option=[...document.querySelectorAll('.image-mention-picker [data-mention-id]')].find(row=>row.dataset.mentionId===id);
    if(!option)throw new Error('Missing node mention '+id);
    option.click();
})()`;

const session = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] },
        { id: 'google', modelId: 'gemini-image', name: '另一图片模型', protocol: 'google', taskType: 'image', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }]
};
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const referenceImages = await Promise.all(['red','orange','yellow','blue','green'].map(async color =>
    'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-' + color + '.png', import.meta.url))).toString('base64')));
const generationFailure = `(()=>{
    const status=[...document.querySelectorAll('.prompt-agent-canvas-plan [role=status]')].at(-1)?.textContent||'';
    if(status.includes('失败'))return status;
    return [...document.querySelectorAll('.log-item.warning .log-summary-text')].map(item=>item.textContent).find(text=>text.includes('图片生成部分失败'))||'';
})()`;
// Workflow revision 409s have an existing application reconciliation path.
// Keep them in diagnostics and judge the final plan status, not the intermediate response.
const generationChecks = { failOnRequests: ['/api/storage/library', '/api/storage/media-assets'], failure: generationFailure };

function referenceSession({ empty = false, targetModelId = 'image' } = {}) {
    const sources = [
        { id: 'source-a', type: 'ImageGenerate', x: 0, y: 120, customTitle: '甲', apiConfigId: 'image', providerId: 'p', prompt: 'source-a', generationCount: 3 },
        { id: 'source-b', type: 'ImageGenerate', x: 0, y: 920, customTitle: '乙', apiConfigId: 'image', providerId: 'p', prompt: 'source-b', generationCount: 2 }
    ];
    if (empty) sources.push({ id: 'source-empty', type: 'ImageImport', x: 0, y: 720, customTitle: '待产出' });
    return { ...session, nodes: [...sources, { id: 'reference-target', type: 'ImageGenerate', x: 500, y: 120, apiConfigId: targetModelId, providerId: 'p', prompt: 'use these references' }],
        connections: sources.map((source,order)=>({ id: 'edge-'+source.id, from: { nodeId: source.id, port: 'image' }, to: { nodeId: 'reference-target', port: 'referenceImages' }, type: 'image', order })) };
}

function withControlledImages(session, task, prepare) {
    const initScript = `window.confirm=()=>true;window.imageRequests=[];const nativeFetch=window.fetch;window.fetch=async(url,options={})=>{
        if(String(url)==='/proxy') {
            if(options.body instanceof FormData && String(options.body.get('prompt')).includes('增强主体对比度')) {
                imageRequests.push({prompt:options.body.get('prompt'),images:[...options.body.entries()].filter(([,value])=>value instanceof Blob).length});
                return Response.json({data:[{b64_json:'${png}'}]});
            }
            const body=JSON.parse(options.body);
            if(!body.messages && !body.contents && typeof body.prompt!=='string') return nativeFetch(url,options);
            imageRequests.push(body);
            if(window.holdPrompt && window.holdPrompt===body.prompt) await new Promise(resolve=>window.releasePromptResponse=resolve);
            if(window.failImage && !body.messages) return new Response(JSON.stringify({error:{message:window.failImageMessage||'受控失败：请检查模型配置'}}),{status:400,headers:{'Content-Type':'application/json'}});
            if(window.failChainTarget && body.contents && JSON.stringify(body.contents).includes('chain-target')) return new Response(JSON.stringify({error:{message:'受控下游失败'}}),{status:400,headers:{'Content-Type':'application/json'}});
            if(body.messages) {
                if(JSON.stringify(body.messages).includes('Agent 审图')) return Response.json({choices:[{message:{content:JSON.stringify(window.reviewPass ? {verdict:'pass',matches:['整张色卡为纯黄色，没有杂色或多余文字'],issues:[]} : {matches:['主体保持'],issues:['对比不足'],directions:['提升对比'],refinement:'增强主体对比度'})}}]});
                const content=body.messages.at(-1).content,input=JSON.parse(Array.isArray(content)?content.find(p=>p.type==='text').text:content);
                if(Array.isArray(input.records)) return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({summary:'用户要求保留参考来源、完整批次与顺序，仅优化提示词；画布方案仍待用户确认。'})}}]}),{headers:{'Content-Type':'application/json'}});
                const plan=window.assistantChain ? {canvasPlan:{version:1,steps:[{id:'up',type:'ImageGenerate',title:'链路上游',parameters:{prompt:'chain-source'}},{id:'down',type:'ImageGenerate',title:'链路目标',parameters:{prompt:'chain-target'}}],connections:[{from:{ref:'up',port:'image'},to:{ref:'down',port:'referenceImages'},order:0}]}} : window.assistantPromptOnly ? {targetSelection:{mode:'prompt-only',evidence:'只改提示词'},promptPlan:{prompt:'多轮优化后的提示词',parameters:{},imageRoles:[]}} : window.assistantLegacy ? {promptPlan:{targetNodeId:window.assistantTargetId,prompt:'助手优化后的提示词',parameters:{},imageRoles:[]}} : window.assistantBatch ? {canvasPlan:{version:1,steps:[{id:'generate',type:'ImageGenerate',parameters:{prompt:'source-a',generationCount:3}}],connections:[]}} : window.assistantGenerate ? {promptPlan:{prompt:'source-a',parameters:{},imageRoles:input.images.filter(i=>i.origins.includes('本轮附件')).map(i=>({imageId:i.imageId,role:'reference',purpose:'保留主体'}))}} : {canvasPlan:{version:1,steps:[{id:'revise',type:'ImageGenerate',nodeId:window.assistantTargetId||'context-one',...(window.assistantEvidence?{evidence:window.assistantEvidence}:{}),parameters:{prompt:'助手优化后的提示词'}}],connections:[]}};
                if(window.keepReferenceSources) plan.canvasPlan.connections=['source-b','source-a'].map((ref,order)=>({from:{ref,port:'image'},to:{ref:'revise',port:'referenceImages'},type:'image',order}));
                return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({intent:window.assistantPromptOnly?'refine':'generate',message:'请核对修改方案',...plan})}}]}),{headers:{'Content-Type':'application/json'}});
            }
            if(body.contents) {
                if(window.holdTargetResponse) await new Promise(resolve=>window.releaseTargetResponse=resolve);
                return new Response(JSON.stringify({candidates:[{content:{parts:[{inlineData:{mimeType:'image/png',data:window.alternateGeneratedImage?'${referenceImages[4].split(',')[1]}':'${png}'}}]}}]}),{headers:{'Content-Type':'application/json'}});
            }
            const results=body.prompt==='source-a'?${JSON.stringify(referenceImages.slice(0,3))}:body.prompt==='source-b'?${JSON.stringify(referenceImages.slice(3))}:['data:image/png;base64,${png}'];
            const image=window.sameReferencePixels?'${referenceImages[0]}':results[(imageRequests.filter(r=>r.prompt===body.prompt).length-1)%results.length];
            return new Response(JSON.stringify({data:[{b64_json:image.split(',')[1]}]}),{headers:{'Content-Type':'application/json'}});
        } return nativeFetch(url,options);
    };`;
    return withAppBrowser(session, task, { initScript, prepare });
}

function withSavedReferenceSources(session, task) {
    return withControlledImages(session, task, async (baseUrl, bound) => {
        const keys = await Promise.all(referenceImages.map(async (image, index) => {
            const response = await fetch(`${baseUrl}/api/storage/media-assets`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'image/png',
                    'X-CainFlow-Media-Owner-Type': 'test-fixture',
                    'X-CainFlow-Media-Owner-Id': 'source-original-' + index
                },
                body: Buffer.from(image.split(',')[1], 'base64')
            });
            assert.equal(response.ok, true, 'seed original ' + index + ': HTTP ' + response.status);
            return (await response.json()).asset.asset_key;
        }));
        const nodes = session.nodes.map(node => {
            if (!['source-a', 'source-b'].includes(node.id)) return node;
            const mediaAssetKeys = node.id === 'source-a' ? keys.slice(0, 3) : keys.slice(3);
            return { ...node, mediaAssetKeys, imageCount: mediaAssetKeys.length, imagePreviewIndex: 0 };
        });
        return { ...bound, nodes };
    });
}

async function openImageParameters(app, id) {
    await app.evaluate(`document.getElementById('${id}').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:300,clientY:200}));document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0,clientX:300,clientY:200}))`);
    await app.waitFor(`document.getElementById('image-parameter-panel')?.dataset.nodeId==='${id}' && !document.getElementById('image-parameter-panel').hidden`);
}

async function openImageReferences(app, id = 'reference-target') {
    await openImageParameters(app, id);
    await app.waitFor("document.querySelector('#image-parameter-panel .image-parameter-references')?.checkVisibility()");
}

async function createImage({ evaluate, waitFor }) {
    await evaluate(`document.getElementById('canvas-container').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}))`);
    await evaluate(`document.querySelector('.context-menu-item[data-type="ImageGenerate"]').click()`);
    await waitFor("Boolean(document.getElementById(document.querySelector('.node.node-generate')?.id+'-prompt'))");
    return evaluate("document.querySelector('.node-generate').id");
}

async function change(evaluate, id, value) {
    await evaluate(`(()=>{const field=document.getElementById(${JSON.stringify(id)});field.value=${JSON.stringify(value)};field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new Event('change',{bubbles:true}));})()`);
}

async function generateReferenceSources(app, { samePixels = false, cleanupBeforeHistoryCommit = false } = {}) {
    if (samePixels) await app.evaluate('window.sameReferencePixels=true');
    if (cleanupBeforeHistoryCommit) await app.evaluate(`(() => {
        const fetchControlled = window.fetch;
        window.historyCommitResponses = [];
        window.historyCommitCleanup = [];
        let firstHistoryCommit = true;
        window.fetch = async (url, options = {}) => {
            if (String(url) === '/api/storage/library' && options.method === 'POST') {
                if (firstHistoryCommit) {
                    firstHistoryCommit = false;
                    // Another image upload can collect unowned assets after the
                    // thumbnail upload and before its history record commits.
                    const cleanup = await fetchControlled('/api/storage/maintenance', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: 'clear-assets', mode: 'media-orphans' })
                    });
                    window.historyCommitCleanup.push(cleanup.status);
                }
                const response = await fetchControlled(url, options);
                window.historyCommitResponses.push(response.status);
                return response;
            }
            return fetchControlled(url, options);
        };
    })()`);
    for (const id of ['source-a','source-b']) {
        await app.evaluate(`document.getElementById('${id}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()`);
        await app.waitFor(`imageRequests.filter(r=>r.prompt==='${id}').length===${id==='source-a'?3:2} && !document.getElementById('${id}-prompt').disabled`);
        await app.waitFor(`document.querySelector('#${id}-image-results .image-node-result-count')?.textContent.endsWith('/ ${id==='source-a'?3:2}')`);
        await app.waitFor(`(async()=>{const saved=await fetch('/api/storage/documents/session').then(r=>r.json());const keys=saved.value?.nodes?.find(node=>node.id==='${id}')?.mediaAssetKeys||[];return keys.length===${id==='source-a'?3:2}&&(await Promise.all(keys.map(key=>fetch('/api/storage/assets/'+encodeURIComponent(key)).then(response=>response.ok)))).every(Boolean)})()`);
    }
}

test('content-first image card keeps common parameters aligned with the real request and reload', { timeout: 60000 }, async () => {
    const customSizeSession = { ...session, models: session.models.map(model => model.id === 'image' ? { ...model, modelId: 'gpt-image-2' } : model) };
    await withControlledImages(customSizeSession, async app => {
        const { evaluate, waitFor, send } = app;
        const id = await createImage(app);
        assert.ok(await evaluate(`document.getElementById('image-parameter-panel').contains(document.getElementById('${id}-prompt'))`), 'prompt is edited in the independent lower panel');
        await change(evaluate, `${id}-prompt`, 'a quiet poster');
        await change(evaluate, `${id}-resolution`, 'custom');
        await change(evaluate, `${id}-custom-resolution-width`, '1536');
        await change(evaluate, `${id}-custom-resolution-height`, '1024');
        await change(evaluate, `${id}-quality`, 'high');
        await change(evaluate, `${id}-generation-count`, '2');
        await evaluate(runWorkflowShortcut);
        await waitFor('imageRequests.length===2');
        await waitFor(`!document.getElementById('${id}-prompt').disabled`);
        assert.deepEqual(await evaluate('imageRequests.map(r=>({prompt:r.prompt,size:r.size,quality:r.quality}))'), [
            { prompt: 'a quiet poster', size: '1536x1024', quality: 'high' },
            { prompt: 'a quiet poster', size: '1536x1024', quality: 'high' }
        ]);
        await delay(1000);
        await reloadApp(app);
        await waitFor(`Boolean(document.getElementById('${id}-prompt'))`);
        assert.equal(await evaluate(`document.getElementById('${id}-prompt').value`), 'a quiet poster');
        assert.equal(await evaluate(`document.getElementById('${id}-generation-count').value`), '2');
        await change(evaluate, `${id}-apiconfig`, 'google');
        assert.ok(await evaluate(`document.getElementById('${id}-quality-field').classList.contains('hidden')`));
    });
});

test('old image nodes retain coordinates and width while short prompts use two lines on reopen', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [{ id: 'old-image', type: 'ImageGenerate', x: 213, y: 187, width: 476,
        apiConfigId: 'image', providerId: 'p', prompt: 'saved local draft', textareaHeights: { prompt: 241 } }], connections: [] }, async ({ evaluate, waitFor, send }) => {
        await waitFor("Boolean(document.getElementById('old-image-prompt'))");
        await openImageParameters({ evaluate, waitFor }, 'old-image');
        const geometry = () => evaluate(`(()=>{const node=document.getElementById('old-image');return {x:node.style.left,y:node.style.top,width:node.offsetWidth,promptHeight:document.getElementById('old-image-prompt').offsetHeight}})()`);
        const twoLineHeight = await evaluate("(()=>{const s=getComputedStyle(document.getElementById('old-image-prompt'));return Math.ceil(parseFloat(s.lineHeight)*2+parseFloat(s.paddingTop)+parseFloat(s.paddingBottom)+parseFloat(s.borderTopWidth)+parseFloat(s.borderBottomWidth))})()");
        assert.deepEqual(await geometry(), { x: '213px', y: '187px', width: 476, promptHeight: twoLineHeight });
        await change(evaluate, 'old-image-prompt', 'edited local draft');
        await delay(1000);
        await reloadApp({ evaluate, send, waitFor });
        await waitFor("Boolean(document.getElementById('old-image-prompt'))");
        await openImageParameters({ evaluate, waitFor }, 'old-image');
        assert.deepEqual(await geometry(), { x: '213px', y: '187px', width: 476, promptHeight: twoLineHeight });
    });
});

test('advanced settings retain values and each node expansion across save and reload', { timeout: 30000 }, async () => {
    await withControlledImages({ ...session, nodes: ['one','two'].map((id,index)=>({ id, type: 'ImageGenerate', x: index*500, y: 100,
        apiConfigId: 'image', providerId: 'p', prompt: id })), connections: [] }, async app => {
        const { evaluate, waitFor, send } = app;
        assert.equal(await evaluate("document.getElementById('one-advanced-parameters').open"), false);
        await evaluate("document.querySelector('#one-advanced-parameters > summary').click()");
        await change(evaluate, 'one-background', 'transparent');
        await evaluate("document.querySelector('#one-advanced-parameters > summary').click()");
        assert.match(await evaluate("document.getElementById('one-advanced-summary').textContent"), /透明/);
        await evaluate("document.querySelector('#one-advanced-parameters > summary').click()");
        await delay(1000);
        await reloadApp(app);
        await waitFor("Boolean(document.getElementById('two-advanced-parameters'))");
        assert.equal(await evaluate("document.getElementById('one-advanced-parameters').open"), true);
        assert.equal(await evaluate("document.getElementById('two-advanced-parameters').open"), false);
        assert.equal(await evaluate("document.getElementById('one-background').value"), 'transparent');
        await change(evaluate, 'one-apiconfig', 'google');
        await change(evaluate, 'one-apiconfig', 'image');
        assert.equal(await evaluate("document.getElementById('one-background').value"), 'transparent');
        await evaluate(runWorkflowShortcut);
        await waitFor('imageRequests.length===2');
        assert.equal(await evaluate("imageRequests.find(r=>r.prompt==='one').background"), 'transparent');
        await waitFor("!document.getElementById('one-prompt').disabled");
        await waitFor("!document.getElementById('two-prompt').disabled");
        await delay(300);
        await evaluate("document.querySelector('#one-advanced-parameters > summary').click();document.getElementById('one').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await waitFor('imageRequests.length===3');
        assert.equal(await evaluate("imageRequests.filter(r=>r.prompt==='one').at(-1).background"), 'transparent');
    });
});

test('connected prompt shows its existing source while keeping the inactive local draft for disconnect', { timeout: 30000 }, async () => {
    await withControlledImages({ ...session, nodes: [
        { id: 'upstream', type: 'Text', x: 0, y: 100, text: '' },
        { id: 'prompt-image', type: 'ImageGenerate', x: 400, y: 100, apiConfigId: 'image', providerId: 'p', prompt: '本地 B' }
    ], connections: [{ id: 'prompt-edge', from: { nodeId: 'upstream', port: 'text' }, to: { nodeId: 'prompt-image', port: 'prompt' }, type: 'text' }] }, async app => {
        const { evaluate, waitFor, send } = app;
        await openImageParameters(app, 'prompt-image');
        assert.equal(await evaluate("document.querySelector('#prompt-image-prompt-source details').open"), false);
        await change(evaluate, 'upstream-text', '上游 A');
        assert.equal(await evaluate("document.querySelector('#prompt-image-prompt-source details').open"), true, 'the first effective text opens the source');
        await evaluate("document.querySelector('.image-local-prompt-draft > summary').click()");
        assert.ok(await evaluate("document.getElementById('prompt-image-prompt').checkVisibility()"), 'inactive local draft can be expanded');
        assert.equal(await evaluate("document.getElementById('prompt-image-prompt').readOnly"), true);
        assert.match(await evaluate("document.getElementById('prompt-image-prompt-source').textContent"), /上游 A/);
        await evaluate("document.querySelector('#prompt-image-prompt-source summary').focus()");
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        assert.equal(await evaluate("document.querySelector('#prompt-image-prompt-source details').open"), false);
        await change(evaluate, 'upstream-text', '上游 A 编辑中');
        assert.equal(await evaluate("document.querySelector('#prompt-image-prompt-source details').open"), false);
        await change(evaluate, 'upstream-text', '');
        assert.match(await evaluate("document.querySelector('#prompt-image-prompt-source summary').textContent"), /暂无输出/);
        assert.equal(await evaluate("document.getElementById('prompt-image-prompt').readOnly"), false);
        assert.equal(await evaluate("document.getElementById('prompt-image-prompt').value"), '本地 B');
        await change(evaluate, 'upstream-text', '上游 A 更新');
        assert.equal(await evaluate("document.querySelector('#prompt-image-prompt-source details').open"), false, 'clearing and retyping in the same source preserves the manual collapse');
        assert.match(await evaluate("document.getElementById('prompt-image-prompt-source').textContent"), /上游 A 更新/);
        await evaluate(runWorkflowShortcut);
        await waitFor('imageRequests.length===1');
        assert.equal(await evaluate('imageRequests[0].prompt'), '上游 A 更新');
        await waitFor("!document.getElementById('prompt-image-prompt').disabled");
        await delay(300);
        await evaluate("document.querySelector('[data-conn-id=prompt-edge]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
        assert.equal(await evaluate("document.getElementById('prompt-image-prompt').readOnly"), false);
        assert.equal(await evaluate("document.getElementById('prompt-image-prompt').value"), '本地 B');
        await evaluate("document.getElementById('prompt-image').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await waitFor('imageRequests.length===2');
        assert.equal(await evaluate('imageRequests[1].prompt'), '本地 B');
        await delay(1000); await reloadApp(app);
        await waitFor("Boolean(document.getElementById('prompt-image-prompt'))");
        assert.equal(await evaluate("document.getElementById('prompt-image-prompt').value"), '本地 B');
    });
});

test('reference overview retains ordered source batches and empty sources, with original preview', { timeout: 30000 }, async () => {
    await withControlledImages(referenceSession({ empty: true }), async app => {
        const { evaluate, waitFor, send } = app;
        await generateReferenceSources(app);
        await openImageReferences(app);
        await waitFor("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length===3");
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#reference-target-reference-sources [data-reference-number]')].map(el=>el.dataset.referenceNumber)"), ['1','2','3','4','5']);
        assert.match(await evaluate("document.querySelector('[data-reference-connection=edge-source-empty]').getAttribute('aria-label')"), /待产出 · 0 张/);
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#reference-target-reference-sources [data-reference-number]')].map(el=>el.dataset.referenceNumber)"), ['1','2','3','4','5']);
        assert.equal(await evaluate("document.querySelector('#reference-target-reference-sources [data-reference-number=\"4\"]').disabled"), false, 'available original can be previewed');
        await evaluate("document.querySelector('#reference-target-reference-sources [data-reference-number=\"4\"]').click()");
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay'))");
        assert.equal(await evaluate("document.querySelector('.fullscreen-overlay img').src"), referenceImages[3]);
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await waitFor("!document.querySelector('.fullscreen-overlay')");
        await waitFor("document.activeElement.dataset.referenceNumber==='4'");
        await delay(1000); await reloadApp(app);
        await openImageReferences(app);
        await waitFor("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length===3");
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#reference-target-reference-sources [data-reference-number]')].map(el=>el.dataset.referenceNumber)"), ['1','2','3','4','5']);
        assert.equal(await evaluate('imageRequests.length'), 0, 'reopening the overview does not generate sources');
        await evaluate("document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',altKey:true,bubbles:true,cancelable:true}))");
        assert.equal(await evaluate("document.getElementById('source-b').classList.contains('selected')"), true);
    });
});

test('reference source moves survive reload, reach the real request, and disconnect with undo', { timeout: 60000 }, async () => {
    await withSavedReferenceSources(referenceSession(), async app => {
        const { evaluate, waitFor, send } = app;
        const historyAction = async (key, feedback) => {
            await evaluate(`(() => {
                window.referenceHistoryFeedback = false;
                const observer = new MutationObserver(records => {
                    if (records.some(record => [...record.addedNodes].some(node => node.textContent?.includes(${JSON.stringify(feedback)})))) {
                        window.referenceHistoryFeedback = true;
                        observer.disconnect();
                    }
                });
                observer.observe(document.getElementById('toast-container'), { childList: true });
                const canvas = document.getElementById('canvas-container');
                canvas.focus();
                canvas.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: true, bubbles: true, cancelable: true }));
            })()`);
            await waitFor('window.referenceHistoryFeedback');
        };
        await openImageReferences(app);
        await change(evaluate, 'reference-target-apiconfig', 'google');
        assert.ok(await evaluate("Boolean(document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-thumbnail'))"), 'source has an accessible move action');
        await evaluate("document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}))");
        const order = () => evaluate("[...document.querySelectorAll('#reference-target-reference-sources .image-reference-group')].map(group=>group.dataset.referenceConnection)");
        assert.deepEqual(await order(), ['edge-source-b','edge-source-a']);
        await reloadApp(app);
        await openImageReferences(app);
        await waitFor("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length===2");
        assert.deepEqual(await order(), ['edge-source-b','edge-source-a']);
        await evaluate('window.holdTargetResponse=true');
        await evaluate("document.getElementById('reference-target').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:600,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await waitFor('imageRequests.some(r=>r.contents)');
        assert.deepEqual(await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)"), [...referenceImages.slice(3),...referenceImages.slice(0,3)].map(image=>image.split(',')[1]));
        await openImageReferences(app);
        assert.equal(await evaluate("document.querySelector('[data-reference-connection=\"edge-source-a\"] .image-reference-disconnect').disabled"), true);
        await evaluate("document.querySelector('[data-conn-id=\"edge-source-b\"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
        assert.deepEqual(await order(), ['edge-source-b','edge-source-a'], 'running input connections cannot be removed');
        await evaluate('window.releaseTargetResponse();window.holdTargetResponse=false');
        await waitFor("document.getElementById('btn-stop').disabled && document.getElementById('reference-target-run-status').dataset.status==='completed' && !document.getElementById('reference-target-prompt').disabled");
        await waitForAutosave(app);
        assert.match(await evaluate("document.querySelector('[data-reference-connection=\"edge-source-b\"]').getAttribute('aria-label')"), /2\s*张/);
        await evaluate("document.querySelector('[data-conn-id=\"edge-source-b\"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
        assert.deepEqual(await order(), ['edge-source-a']);
        assert.ok(await evaluate("document.getElementById('source-b')!==null"));
        await waitFor(`(async()=>{const saved=await fetch('/api/storage/documents/session').then(r=>r.json());const keys=saved.value?.nodes.find(n=>n.id==='source-b')?.mediaAssetKeys||[];return keys.length===2&&(await Promise.all(keys.map(key=>fetch('/api/storage/assets/'+encodeURIComponent(key)).then(r=>r.ok)))).every(Boolean)})()`);
        await historyAction('z', '已撤回上一步操作');
        assert.deepEqual(await order(), ['edge-source-b','edge-source-a']);
        await historyAction('y', '已重做上一步操作');
        assert.deepEqual(await order(), ['edge-source-a']);
        await historyAction('z', '已撤回上一步操作');
        assert.deepEqual(await order(), ['edge-source-b','edge-source-a']);
        assert.equal(await evaluate("document.querySelector('[data-reference-connection=\"edge-source-a\"] .image-reference-drag').draggable"), true, 'source drag is available after undo');
        const dragState = await evaluate(`(()=>{const transfer=new DataTransfer(),root=document.getElementById('reference-target-reference-sources'),handle=root.querySelector('[data-reference-connection="edge-source-a"] .image-reference-drag'),target=root.querySelector('[data-reference-connection="edge-source-b"]');handle.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:transfer}));const payload=transfer.getData('application/x-cainflow-reference');target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));handle.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:transfer}));return {payload,duplicates:document.querySelectorAll('[data-reference-connection="edge-source-a"]').length,toasts:[...document.querySelectorAll('.toast')].map(t=>t.textContent)}})()`);
        assert.equal(dragState.payload, 'edge-source-a', JSON.stringify(dragState));
        assert.deepEqual(await order(), ['edge-source-a','edge-source-b'], JSON.stringify(dragState));
        await evaluate("document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}))");
        assert.deepEqual(await order(), ['edge-source-b','edge-source-a']);
    });
});

test('clone parameters remain read-only while reference connections follow canvas permissions', { timeout: 30000 }, async () => {
    const seeded = referenceSession();
    Object.assign(seeded.nodes.at(-1), { isClone: true, cloneSourceId: 'source-a' });
    await withControlledImages(seeded, async app => {
        await generateReferenceSources(app);
        await openImageReferences(app);
        const { evaluate } = app;
        assert.equal(await evaluate("document.getElementById('reference-target-prompt').disabled"), true);
        assert.equal(await evaluate("document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-disconnect').disabled"), false);
        await evaluate("document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}))");
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#reference-target-reference-sources .image-reference-group')].map(el=>el.dataset.referenceConnection)"), ['edge-source-b','edge-source-a']);
        assert.equal(await evaluate("document.getElementById('source-a-prompt').value"), 'source-a');
        assert.equal(await evaluate("document.getElementById('reference-target-prompt').disabled"), true);
    });
});

test('prepared node mention authorizes a previewed plan only after sending and explicit application', { timeout: 30000 }, async () => {
    await withControlledImages({ ...session, nodes: [{ id: 'context-one', type: 'ImageGenerate', customTitle: '主图', x: 100, y: 100,
        apiConfigId: 'image', providerId: 'p', prompt: 'original local prompt' }], connections: [] }, async app => {
        const { evaluate, waitFor } = app;
        await evaluate(`(async()=>{await ${selectNodeMention('context-one')};document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click()})()`);
        assert.equal(await evaluate('imageRequests.length'), 0);
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        assert.equal(await evaluate("document.getElementById('context-one-prompt').value"), 'original local prompt');
        assert.equal(await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').hidden"), true);
        assert.equal(await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='仅应用').disabled"), false);
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='仅应用').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已应用并保存')");
        assert.equal(await evaluate("document.getElementById('context-one-prompt').value"), '助手优化后的提示词');
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#nodes-layer .node-generate')].map(node=>node.id)"), ['context-one']);
        assert.equal(await evaluate('imageRequests.length'), 1, 'apply-only does not generate');
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='撤销本次画布操作').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已按撤销栈处理')");
        assert.equal(await evaluate("document.getElementById('context-one-prompt').value"), 'original local prompt');
        assert.equal(await evaluate('imageRequests.length'), 1);
    });
});

async function submitResultForReview(app) {
    const { evaluate, waitFor } = app;
    await generateReferenceSources(app);
    const before = await evaluate("document.querySelectorAll('#nodes-layer .node').length");
    await evaluate("document.querySelector('#source-a-image-results [data-result-action=more]').click()");
    await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent==='Agent 审图').click()");
    await waitFor("document.querySelectorAll('#prompt-agent-references img').length===1");
    assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), before);
    await waitFor("document.querySelector('#prompt-agent-input').value.startsWith('Agent 审图')");
    await evaluate("document.querySelector('#prompt-agent-form').requestSubmit()");
    return before;
}

test('Agent reviews a matching result without offering a redundant edit', { timeout: 60000 }, async () => {
    await withControlledImages(referenceSession(), async app => {
        await app.evaluate('window.reviewPass = true');
        const before = await submitResultForReview(app);
        await app.waitFor("document.querySelector('#prompt-agent-messages').textContent.includes('审图通过')");
        assert.equal(await app.evaluate("document.querySelectorAll('.prompt-agent-refinement, .prompt-agent-canvas-plan').length"), 0);
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), before);
    });
});

test('Agent reviews explicitly chosen result and previews a distinct refinement branch', { timeout: 60000 }, async () => {
    await withControlledImages(referenceSession(), async app => {
        const { evaluate, waitFor } = app;
        const before = await submitResultForReview(app);
        await waitFor("document.querySelector('.prompt-agent-refinement textarea')?.value.includes('增强主体对比度')");
        assert.equal(await evaluate("document.querySelector('.prompt-agent-refinement textarea').value"), '增强主体对比度');
        await evaluate("document.querySelector('.prompt-agent-refinement textarea').value+='，保留背景'");
        await evaluate("[...document.querySelectorAll('#prompt-agent-messages button')].find(b=>b.textContent==='基于成图修改').click()");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan')) || document.querySelector('#prompt-agent-messages').textContent.includes('微调方案无法应用')");
        assert.ok(await evaluate("Boolean(document.querySelector('.prompt-agent-canvas-plan'))"), await evaluate("document.querySelector('#prompt-agent-messages').textContent"));
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), before);
        assert.match(await evaluate("document.querySelector('.prompt-agent-canvas-plan').textContent"), /增强主体对比度，保留背景/);
        await evaluate("document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=image][data-provider-id=p]').click()");
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='仅应用').click()");
        await waitFor(`document.querySelectorAll('#nodes-layer .node').length===${before + 2}`);
        await waitFor("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].some(b=>b.textContent==='撤销本次画布操作'&&!b.disabled)");
        const appliedCalls = await evaluate('imageRequests.length');
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='撤销本次画布操作').click()");
        await waitFor(`document.querySelectorAll('#nodes-layer .node').length===${before}`);
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已按撤销栈处理')");
        await evaluate("document.getElementById('canvas-container').focus();document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'y',ctrlKey:true,bubbles:true,cancelable:true}))");
        await waitFor(`document.querySelectorAll('#nodes-layer .node').length===${before + 2}`);
        assert.equal(await evaluate('imageRequests.length'), appliedCalls);
        assert.equal(await evaluate("document.querySelector('#source-a-prompt').value"), 'source-a');
        await waitForAutosave(app);
        await reloadApp(app);
        await evaluate("if(!document.getElementById('prompt-agent-panel').classList.contains('active'))document.getElementById('btn-prompt-agent').click()");
        await waitFor("document.querySelector('.prompt-agent-refinement textarea')?.value.includes('增强主体对比度')");
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), before + 2);
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束')");
        assert.ok(await evaluate("imageRequests.some(r=>r.prompt?.includes('增强主体对比度'))"));
        assert.equal(await evaluate("document.querySelector('#source-a-prompt').value"), 'source-a');
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), before + 2);
    });
});

test('node result actions stage the selected original without rewiring or shrinking its batch', { timeout: 30000 }, async () => {
    await withControlledImages(referenceSession(), async app => {
        const { evaluate, waitFor } = app;
        await generateReferenceSources(app);
        await waitFor("Boolean(document.querySelector('#source-a-image-results .image-result-actions'))");
        assert.equal(await evaluate("document.querySelector('#source-a-image-results [data-result-action=reference]').textContent"), '交给助手');
        assert.equal(await evaluate("document.querySelectorAll('#source-a-image-results [data-result-action=edit]').length"), 0);
        await evaluate("document.querySelector('#source-a-image-results .image-batch-pager [data-direction=\"-1\"]').click()");
        await waitFor("document.querySelector('#source-a-image-results .image-node-result-count').textContent==='2 / 3'");
        await waitFor("document.querySelector('#source-a-image-results .image-node-result-preview img')?.naturalWidth>0");
        assert.notEqual(await evaluate("document.querySelector('#source-a-image-results .image-node-result-preview img').src"), referenceImages[1], 'display thumbnail is distinct from the original');
        await evaluate("document.querySelector('#source-a-image-results [data-result-action=preview]').click()");
        const fullImage = "document.querySelector('.fullscreen-img-wrapper > img')";
        await waitFor(`${fullImage}?.src === ${JSON.stringify(referenceImages[1])}`);
        assert.equal(await evaluate("document.querySelectorAll('.fullscreen-thumb-item').length"), 3);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight' });
        await waitFor(`${fullImage}.src === ${JSON.stringify(referenceImages[2])}`);
        await evaluate("document.querySelector('.fullscreen-thumb-item').click()");
        await waitFor(`${fullImage}.src === ${JSON.stringify(referenceImages[0])}`);
        await evaluate("document.querySelector('.fullscreen-close').click()");
        await waitFor("!document.querySelector('.fullscreen-overlay')");
        await evaluate("document.querySelector('#source-a-image-results [data-result-action=reference]').click()");
        await waitFor("document.querySelectorAll('#prompt-agent-references img').length===1 && !document.querySelector('#prompt-agent-references .is-loading')");
        assert.equal(await evaluate("document.querySelector('#prompt-agent-references img').src"), referenceImages[1]);
        assert.equal(await evaluate("document.getElementById('prompt-agent-input').value"), '');
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"), 2);
        assert.equal(await evaluate('imageRequests.length'), 5);
        await evaluate("document.querySelector('#source-a-image-results .image-batch-pager [data-direction=\"1\"]').click()");
        await waitFor("document.querySelector('#source-a-image-results .image-node-result-count').textContent==='3 / 3'");
        assert.equal(await evaluate("document.querySelector('#prompt-agent-references img').src"), referenceImages[1], 'staged image never follows the latest viewed result');
        await evaluate("document.querySelector('#prompt-agent-references button[aria-label^=移除]').click()");
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node-import').length"), 1, 'removing attachment retains the imported source');
        await change(evaluate, 'reference-target-apiconfig', 'google');
        await evaluate("(()=>{const node=document.getElementById('reference-target'),r=node.getBoundingClientRect();node.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:r.left+12,clientY:r.top+12}));window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0,clientX:r.left+12,clientY:r.top+12}));node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:600,clientY:180}));document.getElementById('context-menu-run-selected').click()})()");
        await waitFor('imageRequests.some(r=>r.contents)');
        assert.equal(await evaluate('imageRequests.length'), 6, 'selected-only target reuses the whole source batches');
        assert.deepEqual(await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)"), referenceImages.map(image=>image.split(',')[1]));
    });
});

test('history original handoff preserves drafts and applies real reference edges only on confirmation', { timeout: 30000 }, async () => {
    await withControlledImages(referenceSession(), async app => {
        const { evaluate, waitFor } = app;
        await generateReferenceSources(app, { cleanupBeforeHistoryCommit: true });
        assert.deepEqual(await evaluate('window.historyCommitCleanup'), [200]);
        assert.deepEqual(await evaluate('window.historyCommitResponses'), [200, 200, 200, 200, 200], 'every original keeps a history record across concurrent cleanup');
        await change(evaluate, 'prompt-agent-input', '保留我的修改说明');
        await evaluate("document.getElementById('btn-history').click()");
        await waitFor("document.querySelectorAll('#history-list .history-card').length===5");
        await evaluate("document.querySelector('#history-list .history-card').click()");
        await waitFor("Boolean(document.querySelector('#history-image-result-actions [data-result-action=reference]'))");
        await waitFor("document.getElementById('history-preview-img').naturalWidth===1024 && !document.getElementById('history-preview-img').classList.contains('history-preview-img-loading')");
        const selectedOriginal = await evaluate("(async()=>{const blob=await (await fetch(document.getElementById('history-preview-img').src)).blob();return new Promise(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.readAsDataURL(blob)})})()");
        assert.ok(referenceImages.includes(selectedOriginal));
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#history-image-result-actions button')].slice(0,4).map(b=>b.textContent)"), ['放大','交给助手','下载','更多']);
        await evaluate("document.querySelector('#history-image-result-actions [data-result-action=reference]').click()");
        await waitFor("document.querySelectorAll('#prompt-agent-references img').length===1 && !document.querySelector('#prompt-agent-references .is-loading')");
        assert.equal(await evaluate("document.querySelector('#prompt-agent-references img').src === " + JSON.stringify(selectedOriginal)), true,
            await evaluate("document.querySelector('#prompt-agent-references button[title]')?.title || document.querySelector('#prompt-agent-references').innerText"));
        assert.equal(await evaluate("document.getElementById('prompt-agent-input').value"), '保留我的修改说明');
        assert.equal(await evaluate("document.getElementById('history-preview-modal').classList.contains('hidden')"), true);
        assert.equal(await evaluate("document.getElementById('prompt-agent-insert-image-request').checkVisibility()"), false);
        assert.equal(await evaluate('imageRequests.length'), 5);
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"), 2);
        await evaluate("window.assistantGenerate=true;document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click();document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=google][data-provider-id=p]').click();document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"), 2, 'preview never applies input edges');
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束')");
        assert.deepEqual(await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)"), [selectedOriginal.split(',')[1]]);
    });
});

test('assistant batch result generates with the parameter editor closed, selects one original and retains results on reopen', { timeout: 30000 }, async () => {
    await withControlledImages(session, async app => {
        const { evaluate, waitFor, send } = app;
        await evaluate("window.assistantBatch=true;document.getElementById('btn-prompt-agent').click();document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click();document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=image][data-provider-id=p]').click()");
        await change(evaluate, 'prompt-agent-input', '生成3张色块海报');
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        assert.equal(await evaluate("document.getElementById('image-parameter-panel').hidden"), true, 'batch application must not depend on opening the node editor');
        await app.step('Agent batch: archive all three originals', async () => {
            await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
            await waitFor("document.querySelectorAll('.prompt-agent-image-result').length===3");
        }, generationChecks);
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束') && [...document.querySelectorAll('.prompt-agent-plan-footer button')].some(button=>button.textContent==='撤销本次画布操作'&&button.checkVisibility()&&!button.disabled)");
        assert.equal(await evaluate("document.querySelector('.prompt-agent-plan-overview').open"), false);

        const selectedResult = "document.querySelectorAll('.prompt-agent-image-result')[1]";
        assert.deepEqual(await evaluate(`[...${selectedResult}.querySelectorAll('[data-result-action]')].map(button => button.dataset.resultAction)`), ['download', 'copy']);
        await evaluate(`${selectedResult}.querySelector('.prompt-agent-result-image').click()`);
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        assert.equal(await evaluate("document.querySelector('.fullscreen-overlay img').src"), referenceImages[1]);
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await waitFor("!document.querySelector('.fullscreen-overlay')");
        await evaluate(`(() => {
            document.addEventListener('click', event => {
                if (!event.target.matches('a[download]')) return;
                event.preventDefault();
                window.downloadedAgentResult = event.target.href;
            });
            navigator.clipboard.write = async ([item]) => {
                const reader = new FileReader();
                reader.onload = () => { window.copiedAgentResult = reader.result; };
                reader.readAsDataURL(await item.getType('image/png'));
            };
            ${selectedResult}.querySelector('[data-result-action=download]').click();
            ${selectedResult}.querySelector('[data-result-action=copy]').click();
        })()`);
        await waitFor('Boolean(window.downloadedAgentResult && window.copiedAgentResult)');
        assert.equal(await evaluate('window.downloadedAgentResult'), referenceImages[1]);
        assert.equal(await evaluate('window.copiedAgentResult'), referenceImages[1]);
        assert.equal(await evaluate('imageRequests.length'), 4, 'result actions do not trigger generation');
        await delay(1000); await reloadApp(app);
        await evaluate("document.getElementById('btn-prompt-agent').click()");
        await waitFor("document.querySelectorAll('.prompt-agent-image-result').length===3");
        assert.deepEqual(await evaluate("[...document.querySelectorAll('.prompt-agent-result-image')].map(img=>img.src)"), referenceImages.slice(0,3));
        assert.equal(await evaluate('imageRequests.length'), 0);
    });
});

test('node run-to-here limits the real scope and reports waiting, success, failure and cancellation nearby', { timeout: 60000 }, async () => {
    await withControlledImages({ ...session, nodes: ['scope-up','scope-target','scope-down','scope-other'].map((id,index)=>({
        id, type:'ImageGenerate', x:index*450, y:100, apiConfigId:index===0?'image':'google', providerId:'p', prompt:id
    })), connections: [
        { id:'scope-in', from:{nodeId:'scope-up',port:'image'}, to:{nodeId:'scope-target',port:'referenceImages'}, type:'image', order:0 },
        { id:'scope-out', from:{nodeId:'scope-target',port:'image'}, to:{nodeId:'scope-down',port:'referenceImages'}, type:'image', order:0 }
    ] }, async app => {
        const { evaluate, waitFor } = app;
        assert.equal(await evaluate("Boolean(document.getElementById('scope-target-run-to-here') || document.getElementById('scope-target-run-log'))"), false, 'node footer has no run or log buttons');
        await evaluate("window.holdPrompt='scope-up';document.getElementById('scope-target').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await waitFor('imageRequests.length===1');
        assert.equal(await evaluate("document.getElementById('scope-up-run-status').textContent"), '运行中');
        assert.equal(await evaluate("document.getElementById('scope-target-run-status').textContent"), '待运行');
        assert.equal(await evaluate("document.getElementById('scope-up-prompt').disabled"), true);
        assert.equal(await evaluate("document.getElementById('scope-up-assistant')"), null);
        await evaluate("document.querySelector('#scope-target-advanced-parameters > summary').click()");
        assert.equal(await evaluate("document.getElementById('scope-target-advanced-parameters').open"),false,'queued node details obey the same active-scope lock');
        await evaluate("window.releasePromptResponse();window.holdPrompt=''");
        await waitFor("document.getElementById('scope-target-run-status').textContent==='完成'");
        assert.equal(await evaluate('imageRequests.length'), 2, 'downstream and independent branches never execute');
        assert.equal(await evaluate("document.getElementById('scope-down-run-status').textContent"), '待运行');
        await waitFor("document.getElementById('btn-stop').disabled"); await delay(300);
        await evaluate("window.failImage=true;document.getElementById('scope-up').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await waitFor('imageRequests.length>2');
        await waitFor("document.getElementById('scope-up-run-status').textContent==='失败'");
        assert.equal(await evaluate("document.getElementById('scope-up-image-results').hidden"), true, 'failed run cannot show an older image');
        assert.match(await evaluate("document.querySelector('[data-node-id=scope-up] .node-failure-summary').textContent"), /受控失败/);
        await evaluate("document.querySelector('#log-list .log-item.error').click()");
        await waitFor("document.getElementById('modal-error').classList.contains('active')");
        assert.match(await evaluate("document.getElementById('modal-error').textContent"), /受控失败/);
        await waitFor("document.getElementById('btn-stop').disabled");
        await evaluate("document.querySelector('#modal-error .modal-close').click();window.failImage=false;window.holdPrompt='scope-up';document.getElementById('scope-up').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await confirmGeneration(app);
        await waitFor("document.getElementById('scope-up-run-status').textContent==='运行中' && Boolean(window.releasePromptResponse)");
        assert.equal(await evaluate("document.querySelector('[data-node-id=scope-up] .node-failure-summary').classList.contains('hidden')"), true, 'a new run clears the previous failure immediately');
        assert.equal(await evaluate("document.querySelector('[data-node-id=scope-up] .node-failure-summary').textContent"), '');
        assert.equal(await evaluate("document.querySelector('#scope-up .node-failure-indicator').classList.contains('hidden')"), true);
        assert.equal(await evaluate("document.getElementById('scope-up-error').textContent"), '');
        await evaluate("document.querySelector('#scope-up .node-run-cancel-btn').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,pointerId:1,pointerType:'mouse',clientX:5,clientY:5}))");
        await delay(2100);
        await evaluate("window.releasePromptResponse();window.holdPrompt=''");
        await waitFor("document.getElementById('scope-up-run-status').textContent==='已取消'");
        assert.equal(await evaluate("document.getElementById('scope-up-image-results').hidden"), true);
        assert.equal(await evaluate("document.querySelector('[data-node-id=scope-up] .node-failure-summary').classList.contains('hidden')"), true, 'cancellation must not restore the old failure');
        await waitFor("document.getElementById('btn-stop').disabled");
        await evaluate("document.getElementById('scope-up').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await confirmGeneration(app);
        await waitFor("document.getElementById('scope-up-run-status').textContent==='完成'");
        assert.equal(await evaluate("document.querySelector('[data-node-id=scope-up] .node-failure-summary').classList.contains('hidden')"), true);
        await waitFor("document.getElementById('btn-stop').disabled");
        await evaluate("window.failImage=true;window.failImageMessage='本轮新的错误';document.getElementById('scope-up').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await waitFor("document.getElementById('scope-up-run-status').textContent==='失败'");
        assert.match(await evaluate("document.querySelector('[data-node-id=scope-up] .node-failure-summary').textContent"), /本轮新的错误/);
        assert.doesNotMatch(await evaluate("document.querySelector('[data-node-id=scope-up] .node-failure-summary').textContent"), /受控失败/);
        await evaluate("[...document.querySelectorAll('#log-list .log-item.error')].at(-1).click()");
        await waitFor("document.getElementById('modal-error').classList.contains('active')");
        assert.match(await evaluate("document.getElementById('modal-error').textContent"), /受控失败/, 'previous failures remain available in historical log details');
    });
});

test('a queued image node clears its old failure while errors outside the new run stay visible', { timeout: 30000 }, async () => {
    await withControlledImages({ ...session, nodes: ['queued-source','queued-target','outside-error'].map((id,index)=>({
        id, type:'ImageGenerate', x:index*450, y:100, apiConfigId:index===1?'google':'image', providerId:'p', prompt:id
    })), connections: [{id:'queued-reference',from:{nodeId:'queued-source',port:'image'},to:{nodeId:'queued-target',port:'referenceImages'},type:'image',order:0}] }, async app => {
        const { evaluate, waitFor } = app;
        const runToHere = id => evaluate(`document.getElementById('${id}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()`);
        await runToHere('queued-target');
        await waitFor("document.getElementById('queued-target-run-status').textContent==='完成' && document.getElementById('btn-stop').disabled");
        await evaluate("window.failImage=true;(()=>{const node=document.getElementById('queued-target'),r=node.getBoundingClientRect();node.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:r.left+12,clientY:r.top+12}));window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:600,clientY:180}));document.getElementById('context-menu-run-selected').click()})()");
        await waitFor("document.getElementById('queued-target-run-status').textContent==='失败' && document.getElementById('btn-stop').disabled");
        await runToHere('outside-error');
        await waitFor("document.getElementById('outside-error-run-status').textContent==='失败' && document.getElementById('btn-stop').disabled");
        await evaluate("window.failImage=false;window.holdPrompt='queued-source'");
        await runToHere('queued-target');
        await confirmGeneration(app);
        await waitFor("document.getElementById('queued-source-run-status').textContent==='运行中' && Boolean(window.releasePromptResponse)");
        assert.equal(await evaluate("document.getElementById('queued-target-run-status').textContent"), '待运行');
        assert.equal(await evaluate("document.querySelector('[data-node-id=queued-target] .node-failure-summary').classList.contains('hidden')"), true);
        assert.equal(await evaluate("document.querySelector('#queued-target .node-failure-indicator').classList.contains('hidden')"), true);
        assert.equal(await evaluate("document.getElementById('queued-target-error').textContent"), '');
        assert.equal(await evaluate("document.querySelector('[data-node-id=outside-error] .node-failure-summary').classList.contains('hidden')"), false);
        assert.match(await evaluate("document.querySelector('[data-node-id=outside-error] .node-failure-summary').textContent"), /受控失败/);
        await evaluate("window.releasePromptResponse();window.holdPrompt=''");
        await waitFor("document.getElementById('queued-target-run-status').textContent==='完成'");
        await waitFor("document.getElementById('btn-stop').disabled");
        await evaluate("document.querySelector('#modal-error.active .modal-close')?.click()");
        await evaluate(`document.querySelector('#outside-error .node-bypass-btn').click();window.holdPrompt='queued-source';${runWorkflowShortcut}`);
        await waitFor("document.getElementById('queued-source-run-status').textContent==='运行中' && Boolean(window.releasePromptResponse)");
        assert.equal(await evaluate("document.getElementById('outside-error').classList.contains('disabled')"), true);
        assert.equal(await evaluate("document.querySelector('[data-node-id=outside-error] .node-failure-summary').classList.contains('hidden')"), false, 'disabled nodes do not join a full workflow run or lose their previous failure');
        await evaluate("window.releasePromptResponse();window.holdPrompt=''");
        await waitFor("document.getElementById('queued-target-run-status').textContent==='完成' && document.getElementById('btn-stop').disabled");
    });
});

test('provider-owned image failures wait for explicit retry and clear the failed attempt before the next response', { timeout: 30000 }, async () => {
    await withControlledImages({ ...session, autoRetry:true, maxRetries:1, nodes:[{id:'auto-retry-image',type:'ImageGenerate',x:100,y:100,apiConfigId:'image',providerId:'p',prompt:'automatic retry'}], connections:[] }, async app => {
        const { evaluate, waitFor } = app;
        await evaluate(`window.failImage=true;${runWorkflowShortcut}`);
        await waitFor("document.getElementById('auto-retry-image-run-status').textContent==='失败'");
        assert.match(await evaluate("document.querySelector('[data-node-id=auto-retry-image] .node-failure-summary').textContent"), /受控失败/);
        await evaluate("window.failImage=false;window.holdPrompt='automatic retry'");
        await delay(1500);
        assert.equal(await evaluate('imageRequests.length'), 1, 'provider-owned requests are not replayed automatically');
        await evaluate(runWorkflowShortcut);
        await confirmGeneration(app);
        await waitFor("imageRequests.length===2 && document.getElementById('auto-retry-image-run-status').textContent==='运行中' && Boolean(window.releasePromptResponse)");
        assert.equal(await evaluate("document.querySelector('[data-node-id=auto-retry-image] .node-failure-summary').classList.contains('hidden')"), true);
        assert.equal(await evaluate("document.querySelector('#auto-retry-image .node-failure-indicator').classList.contains('hidden')"), true);
        assert.equal(await evaluate("document.getElementById('auto-retry-image-error').textContent"), '');
        await evaluate("window.releasePromptResponse();window.holdPrompt=''");
        await waitFor("document.getElementById('auto-retry-image-run-status').textContent==='完成'");
    });
});

test('seven themes and narrow panels keep creation actions legible and keyboard reachable', { timeout: 60000 }, async () => {
    await withSavedReferenceSources(referenceSession(), async app => {
        const { evaluate, waitFor, send } = app;
        await send('Emulation.setDeviceMetricsOverride', {width:1440,height:1200,deviceScaleFactor:1,mobile:false});
        const enter=async()=>{
            await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
            await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
        };
        await openImageParameters(app, 'reference-target');
        await evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=more]').focus()");
        assert.equal(await evaluate("document.activeElement.checkVisibility()"), true, 'the current parameter group control is visible and keyboard reachable');
        await enter();
        assert.equal(await evaluate("document.getElementById('reference-target-advanced-parameters').open"),true);
        await evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=more]').focus()");
        await enter();
        assert.equal(await evaluate("document.querySelector('#image-parameter-panel .image-parameter-settings-popup').matches(':popover-open')"),false, 'activating More again closes its popup');
        await evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=more]').focus()");
        await enter();
        assert.equal(await evaluate("document.getElementById('reference-target-reference-sources').checkVisibility()"), true);
        await evaluate("document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-thumbnail').focus()");
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowLeft',code:'ArrowLeft',modifiers:1});
        await send('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowLeft',code:'ArrowLeft'});
        assert.equal(await evaluate("document.querySelector('#reference-target-reference-sources .image-reference-group').dataset.referenceConnection"),'edge-source-b');
        await evaluate("document.querySelector('#reference-target-reference-sources [data-reference-number=\"1\"]').focus()");
        await enter();
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        assert.equal(await evaluate("document.querySelector('.fullscreen-overlay img').src"),referenceImages[3]);
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
        await waitFor("!document.querySelector('.fullscreen-overlay')");
        await waitFor("document.activeElement.dataset.referenceNumber==='1'");
        await enter();
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        await evaluate("(async()=>{document.querySelector('.fullscreen-close').click();document.getElementById('source-a').click();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))})()");
        assert.equal(await evaluate("document.getElementById('image-parameter-panel').dataset.nodeId"), 'source-a',
            'closing a reference preview does not take back a newly selected editor');
        await evaluate(`(async()=>{await ${selectNodeMention('source-a')}})()`);
        const evidence = [];
        for (const theme of ['dark','pro','paper','light','glass-light','glass-dark','pink']) {
            await evaluate(`document.documentElement.dataset.appTheme='${theme}'`);
            await delay(300);
            const rows = await evaluate(`(()=>{const root=document.getElementById('source-a'),panel=document.getElementById('image-parameter-panel');return [...root.querySelectorAll('.image-node-run-status,.image-result-actions button:not(:disabled),.image-node-result-count,.image-node-assistant,.node-select-trigger:not(:disabled)')].filter(el=>el.checkVisibility()).map(el=>{const style=getComputedStyle(el),backgrounds=[];for(let parent=el;parent;parent=parent.parentElement)backgrounds.push(getComputedStyle(parent).backgroundColor);return {text:el.textContent,color:style.color,backgrounds,font:parseFloat(style.fontSize),inside:el.getBoundingClientRect().right<=root.getBoundingClientRect().right+1}})})()`);
            assert.ok(rows.length>=3, 'result actions and batch position remain visible');
            for (const row of rows) {
                let background=[255,255,255,1];
                for(const color of row.backgrounds.toReversed()) background=composite(parseColor(color),background);
                const contrast=contrastRatio(composite(parseColor(row.color),background),background);
                assert.ok(contrast>=4.5, `${theme} contrast ${contrast.toFixed(2)}: ${JSON.stringify(row)}`);
                assert.ok(row.font>=13, `${theme} ${row.text}: ${row.font}px`);
                assert.ok(row.inside, `${theme} ${row.text} exceeds its node`);
                evidence.push({theme,text:row.text,contrast,font:row.font});
            }
            if(process.env.CAINFLOW_QA_SCREENSHOT_DIR){
                await mkdir(process.env.CAINFLOW_QA_SCREENSHOT_DIR,{recursive:true});
                const shot=await send('Page.captureScreenshot',{format:'png'});
                await writeFile(join(process.env.CAINFLOW_QA_SCREENSHOT_DIR,`image-assistant-${theme}.png`),Buffer.from(shot.data,'base64'));
            }
        }
        await evaluate("document.querySelector('#source-a-image-results [data-result-action=more]').focus()");
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
        await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
        await waitFor("Boolean(document.querySelector('.image-result-menu'))");
        assert.equal(await evaluate('document.activeElement.textContent'), '复制图片');
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
        await waitFor("!document.querySelector('.image-result-menu')");
        assert.equal(await evaluate('document.activeElement.dataset.resultAction'), 'more');
        await evaluate(`(async()=>{await ${selectNodeMention('source-a')};document.getElementById('prompt-agent-resize').focus()})()`);
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:'End',code:'End'});
        const preferred = await evaluate("document.getElementById('prompt-agent-panel').offsetWidth");
        await send('Emulation.setDeviceMetricsOverride',{width:640,height:720,deviceScaleFactor:1,mobile:false});
        await delay(150);
        const narrow = await evaluate("(()=>{const p=document.getElementById('prompt-agent-panel');return {width:p.offsetWidth,scroll:p.scrollWidth,client:p.clientWidth}})()");
        assert.ok(narrow.width<preferred); assert.ok(narrow.scroll<=narrow.client+1,JSON.stringify(narrow));
        await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1200,deviceScaleFactor:1,mobile:false});
        await delay(150);
        assert.equal(await evaluate("document.getElementById('prompt-agent-panel').offsetWidth"),preferred,'viewport constraints never overwrite preferred width');
        if(process.env.CAINFLOW_QA_SCREENSHOT_DIR) await writeFile(join(process.env.CAINFLOW_QA_SCREENSHOT_DIR,'theme-geometry.json'),JSON.stringify(evidence,null,2));
    });
});

test('old workflow completes source review, ordered generation through Agent, undo redo and reopen', { timeout: 60000 }, async () => {
    const seeded=referenceSession(),target=seeded.nodes.at(-1);
    Object.assign(target,{width:476,textareaHeights:{prompt:241},prompt:'保留的本地稿'});
    seeded.nodes.push({id:'old-text',type:'Text',x:40,y:40,text:'上游已确认描述'});
    seeded.connections.push({id:'old-prompt-link',from:{nodeId:'old-text',port:'text'},to:{nodeId:'reference-target',port:'prompt'},type:'text'});
    await withControlledImages(seeded,async app=>{
        const {evaluate,waitFor}=app;
        await generateReferenceSources(app);
        assert.match(await evaluate("document.getElementById('reference-target-prompt-source').textContent"),/上游已确认描述/);
        assert.equal(await evaluate("document.getElementById('reference-target-prompt').value"),'保留的本地稿');
        await evaluate("document.querySelector('[data-conn-id=old-prompt-link]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));document.querySelector('[data-reference-connection=\"edge-source-b\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}))");
        await change(evaluate,'reference-target-apiconfig','google');
        await evaluate(`(async()=>{window.assistantTargetId='reference-target';window.keepReferenceSources=true;await ${selectNodeMention('reference-target')};document.getElementById('prompt-agent-input').value+=' 创建生图节点副本，使用乙和甲作为参考图，保持乙在前。';document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click();document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=google][data-provider-id=p]').click();document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))})()`);
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        assert.equal(await evaluate("document.getElementById('reference-target-prompt').value"),'保留的本地稿');
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束')");
        assert.deepEqual(await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)"),[...referenceImages.slice(3),...referenceImages.slice(0,3)].map(image=>image.split(',')[1]));
        assert.equal(await evaluate('imageRequests.filter(r=>!r.messages).length'),6,'only five source generations and one explicit target generation');
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"),2);
        await evaluate(`(() => {
            const target = [...document.querySelectorAll('#nodes-layer .node-generate')].at(-1);
            const results = document.getElementById(target.id + '-image-results');
            window.referenceHandoffButton = results.querySelector('[data-result-action=reference]');
            window.referenceHandoffButton.click();
        })()`);
        await waitFor("document.querySelectorAll('#prompt-agent-references img').length===1 && !document.querySelector('#prompt-agent-references .is-loading')");
        await waitFor("!window.referenceHandoffButton.hasAttribute('aria-busy')");
        assert.equal(await evaluate("document.querySelector('#prompt-agent-references img').src"),'data:image/png;base64,'+png);
        const importId=await evaluate("document.querySelector('#nodes-layer .node-import').id");
        const canvasShortcut = key => evaluate(`(() => {
            const canvas = document.getElementById('canvas-container');
            canvas.focus();
            canvas.dispatchEvent(new KeyboardEvent('keydown', {key: ${JSON.stringify(key)}, ctrlKey: true, bubbles: true, cancelable: true}));
        })()`);
        await expectToastDuring(app, '已撤回上一步操作', () => canvasShortcut('z'));
        await waitFor(`!document.getElementById('${importId}')`);
        await expectToastDuring(app, '已重做上一步操作', () => canvasShortcut('y'));
        await waitFor(`Boolean(document.getElementById('${importId}'))`);
        await delay(1000);await reloadApp(app);
        await waitFor("document.querySelector('#source-a-image-results .image-node-result-count')?.textContent.endsWith('/ 3')");
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#reference-target-reference-sources .image-reference-group')].map(el=>el.getAttribute('aria-label').split(' · ')[0])"),['乙','甲']);
        await openImageParameters(app,'reference-target');
        const twoLineHeight = await evaluate("(()=>{const s=getComputedStyle(document.getElementById('reference-target-prompt'));return Math.ceil(parseFloat(s.lineHeight)*2+parseFloat(s.paddingTop)+parseFloat(s.paddingBottom)+parseFloat(s.borderTopWidth)+parseFloat(s.borderBottomWidth))})()");
        assert.deepEqual(await evaluate("(()=>{const node=document.getElementById('reference-target');return {x:node.style.left,y:node.style.top,width:node.offsetWidth,promptHeight:document.getElementById('reference-target-prompt').offsetHeight}})()"),{x:'500px',y:'120px',width:476,promptHeight:twoLineHeight});
        assert.equal(await evaluate("document.getElementById('reference-target-prompt').value"),'保留的本地稿');
        assert.equal(await evaluate('imageRequests.length'),0);
    });
});

test('unsupported retained thinking remains reachable for explicit reset before running', {timeout:30000}, async()=>{
    const seeded={...session,models:session.models.map(model=>model.id==='google'?{...model,thinking:{profile:'google-image'}}:model),
        nodes:[{id:'thinking-image',type:'ImageGenerate',x:20,y:100,apiConfigId:'google',providerId:'p',prompt:'reset thinking',advancedExpanded:true,thinking:{mode:'level',value:'high'}}],connections:[]};
    await withControlledImages(seeded,async app=>{
        const {evaluate,waitFor}=app;
        await change(evaluate,'thinking-image-apiconfig','image');
        await openImageParameters(app,'thinking-image');
        await evaluate("(()=>{const toggle=document.querySelector('#image-parameter-panel [data-parameter-group-toggle=more]');if(!document.querySelector('#image-parameter-panel .image-parameter-settings-popup').matches(':popover-open')||toggle.getAttribute('aria-expanded')!=='true')toggle.click()})()");
        assert.equal(await evaluate("document.querySelector('#image-parameter-panel .thinking-control').hidden"),false);
        await evaluate("document.querySelector('#image-parameter-panel .thinking-control > summary').click()");
        assert.ok(await evaluate("document.querySelector('#image-parameter-panel .thinking-control select').checkVisibility()"));
        const field=await evaluate("document.querySelector('#image-parameter-panel .thinking-control select').id");
        await change(evaluate,field,'inherit');
        await evaluate("document.getElementById('thinking-image').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()");
        await waitFor("document.getElementById('thinking-image-run-status').textContent==='完成'");
        assert.equal(await evaluate('imageRequests.length'),1);
        assert.equal(await evaluate('imageRequests[0].prompt'),'reset thinking');
    });
});

test('disabled reference sources stay visible without consuming actual request image numbers', {timeout:30000},async()=>{
    await withSavedReferenceSources(referenceSession(),async app=>{
        const {evaluate,waitFor}=app;
        await openImageReferences(app);
        await evaluate("document.querySelector('#source-a .node-bypass-btn').click()");
        await waitFor("document.querySelector('#reference-target-reference-sources .image-reference-group')?.dataset.enabled==='false'");
        assert.deepEqual(await evaluate("[...document.querySelectorAll('#reference-target-reference-sources [data-reference-number]')].map(el=>el.dataset.referenceNumber)"),['1','2']);
        assert.match(await evaluate("document.querySelector('#reference-target-reference-sources .image-reference-group').getAttribute('aria-label')"),/甲.*3 张/s);
        await change(evaluate,'reference-target-apiconfig','google');
        await evaluate("(()=>{const node=document.getElementById('reference-target'),r=node.getBoundingClientRect();node.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:r.left+12,clientY:r.top+12}));window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:600,clientY:180}));document.getElementById('context-menu-run-selected').click()})()");
        await waitFor('imageRequests.some(r=>r.contents)');
        assert.deepEqual(await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)"),referenceImages.slice(3).map(image=>image.split(',')[1]));
    });
});

test('missing first asset never shifts later originals in node and reference previews', {timeout:30000},async()=>{
    await withControlledImages(referenceSession(),async app=>{
        const {evaluate,waitFor,send,server}=app;
        await generateReferenceSources(app);
        await openImageReferences(app);
        await delay(1000);
        const digest=createHash('sha256').update(Buffer.from(referenceImages[0].split(',')[1],'base64')).digest('hex');
        // Simulate external loss of one real file, inside this fixture's isolated temporary storage.
        await unlink(join(server.dataDir,'assets',digest.slice(0,2),digest+'.png'));
        await reloadApp(app);
        await openImageReferences(app);
        await waitFor("document.querySelectorAll('#reference-target-reference-sources [data-reference-number]').length>=3");
        await evaluate("document.querySelector('#reference-target-reference-sources [data-reference-number=\"2\"]').click()");
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        assert.equal(await evaluate("document.querySelector('.fullscreen-overlay img').src"),referenceImages[1]);
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
        await waitFor("!document.querySelector('.fullscreen-overlay')");
        const firstMissing=await evaluate("document.querySelector('#reference-target-reference-sources [data-reference-number=\"1\"]').disabled");
        if(!firstMissing){
            await evaluate("document.querySelector('#reference-target-reference-sources [data-reference-number=\"1\"]').click()");
            await waitFor("[...document.querySelectorAll('.toast')].some(el=>el.textContent.includes('原图缺失'))");
            assert.equal(await evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"),false);
        }
        // The source still owns three durable positions. Its second result is orange, even after lazy hydration.
        for(let attempt=0;attempt<2;attempt++){
            const current=await evaluate("document.querySelector('#source-a-image-results .image-node-result-count').textContent");
            if(current==='3 / 3') break;
            await evaluate("document.querySelector('#source-a-image-results .image-batch-pager [data-direction=\"1\"]').click()");
            await waitFor(`document.querySelector('#source-a-image-results .image-node-result-count').textContent!==${JSON.stringify(current)}`);
        }
        await evaluate("document.querySelector('#source-a-image-results .image-batch-pager [data-direction=\"-1\"]').click()");
        await waitFor("document.querySelector('#source-a-image-results .image-node-result-count').textContent==='2 / 3'");
        await evaluate("document.querySelector('#source-a-image-results [data-result-action=preview]').click()");
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        assert.equal(await evaluate("document.querySelector('.fullscreen-overlay img').src"),referenceImages[1]);
        assert.equal(await evaluate('imageRequests.length'),0,'missing-file inspection never regenerates or downloads a remote substitute');
    });
});


test('assistant optimization sends the mentioned generation target reference originals in connection order', { timeout: 30000 }, async () => {
    const seeded = referenceSession({ targetModelId: 'google' });
    seeded.connections[0].order = 1; seeded.connections[1].order = 0;
    await withSavedReferenceSources(seeded, async app => {
        const { evaluate, waitFor } = app;
        await evaluate(`(async()=>{window.assistantTargetId='reference-target';await ${selectNodeMention('reference-target')};document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click()})()`);
        await evaluate("document.getElementById('prompt-agent-input').value+=' 优化提示词，然后运行。'");
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("imageRequests.some(r=>r.messages)");
        const images = await evaluate("imageRequests.find(r=>r.messages).messages.at(-1).content.filter(p=>p.type==='image_url').map(p=>p.image_url.url)");
        assert.deepEqual(images.map(image=>createHash('sha256').update(image).digest('hex')), [...referenceImages.slice(3), ...referenceImages.slice(0,3)].map(image=>createHash('sha256').update(image).digest('hex')), 'mentioning a generation target supplies all five original reference images, not just topology or an unrelated selected output');
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("imageRequests.some(r=>r.contents)");
        const generationImages = await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)");
        assert.deepEqual(generationImages.map(image=>createHash('sha256').update(image).digest('hex')), [...referenceImages.slice(3),...referenceImages.slice(0,3)].map(image=>createHash('sha256').update(image.split(',')[1]).digest('hex')), 'applying a prompt-only plan retains all ordered reference connections in the generation request');

    });
});


test('many reference sources stay in one scrolling thumbnail row with every original accessible', { timeout: 30000 }, async () => {
    const sources = Array.from({length:16}, (_,index)=>({id:'compact-'+index,type:'ImageImport',customTitle:'参考素材 '+(index+1),x:-800,y:index*200}));
    await withAppBrowser({...session,nodes:[...sources,{id:'compact-target',type:'ImageGenerate',x:100,y:100,apiConfigId:'image',providerId:'p',prompt:'保留参考图'}],connections:sources.map((source,order)=>({id:'compact-edge-'+order,from:{nodeId:source.id,port:'image'},to:{nodeId:'compact-target',port:'referenceImages'},type:'image',order}))}, async app => {
        const {evaluate,waitFor,send}=app;
        await openImageReferences(app, 'compact-target');
        await waitFor("document.querySelectorAll('#compact-target-reference-sources .image-reference-group').length===16");
        await evaluate(`(async()=>{const images=${JSON.stringify(referenceImages)};for(let index=0;index<16;index++){const transfer=new DataTransfer();transfer.items.add(new File([await(await fetch(images[index%5])).blob()],'reference-'+index+'.png',{type:'image/png'}));const input=document.getElementById('compact-'+index+'-file');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));}})()`);
        await waitFor("document.querySelectorAll('#compact-target-reference-sources [data-reference-number]').length===16");
        await delay(1000); // Let the real import/media-save queue settle before opening an original.

        const layout = await evaluate("(()=>{const root=document.getElementById('compact-target-reference-sources'),grid=root.querySelector('.image-reference-grid'),tiles=[...root.querySelectorAll('.image-reference-item')];return {height:root.offsetHeight,tops:tiles.map(el=>el.offsetTop),overflow:grid.scrollWidth>grid.clientWidth+1,outerOverflow:root.scrollWidth>root.clientWidth+1,images:root.querySelectorAll('[data-reference-number]').length}})()");
        assert.ok(layout.height<=80, 'sixteen references retain one compact thumbnail row: '+layout.height);
        assert.ok(layout.tops.every(top=>top===layout.tops[0]), 'square thumbnails remain in one row');
        assert.equal(layout.overflow,true, 'additional sources scroll horizontally inside the gallery');
        assert.equal(layout.outerOverflow,false, 'the gallery does not widen the parameter editor');
        assert.equal(layout.images,16,'all reference slots remain available inside the bounded gallery');
        if (process.env.CAINFLOW_UI_CAPTURE) {
            await mkdir(process.env.CAINFLOW_UI_CAPTURE,{recursive:true});
            const clip=await evaluate("(()=>{const r=document.getElementById('compact-target-reference-sources').closest('.image-reference-overview').getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,scale:1}})()");
            const screenshot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip});
            await writeFile(join(process.env.CAINFLOW_UI_CAPTURE,'reference-gallery.png'),Buffer.from(screenshot.data,'base64'));
            await writeFile(join(process.env.CAINFLOW_UI_CAPTURE,'reference-gallery-layout.json'),JSON.stringify(layout,null,2));
        }

        assert.ok(await evaluate("document.getElementById('compact-target-reference-sources').offsetHeight<=80"));
        await evaluate("document.querySelector('#compact-target-reference-sources [data-reference-number=\"16\"]').scrollIntoView({block:'nearest',inline:'nearest'});document.querySelector('#compact-target-reference-sources [data-reference-number=\"16\"]').click()");
        await waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        assert.equal(await evaluate("document.querySelector('.fullscreen-overlay img').src"),referenceImages[0]);
        await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});
        await waitFor("!document.querySelector('.fullscreen-overlay')");
        await waitFor("document.activeElement.dataset.referenceNumber==='16'");
        await evaluate("document.querySelector('[data-reference-connection=\"compact-edge-15\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}))");
        assert.equal(await evaluate("(()=>{const grid=document.querySelector('#compact-target-reference-sources .image-reference-grid'),focus=document.activeElement,r=focus.getBoundingClientRect(),bounds=grid.getBoundingClientRect();return grid.scrollLeft>0&&r.left>=bounds.left&&r.right<=bounds.right&&r.top>=bounds.top&&r.bottom<=bounds.bottom})()"),true,'reordering a late source preserves horizontal scrolling and leaves the focused source visible');

        await send('Emulation.setDeviceMetricsOverride',{width:320,height:820,deviceScaleFactor:1,mobile:false});
        await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        assert.equal(await evaluate("(()=>{const root=document.getElementById('compact-target-reference-sources'),grid=root.querySelector('.image-reference-grid');return root.scrollWidth<=root.clientWidth+1&&root.offsetHeight<=80&&grid.scrollWidth>grid.clientWidth})()"),true,'narrow cards retain one internally scrolling row without widening the editor');

    });
});


test('reordering a legacy reference batch wider than the gallery keeps its focused source visible', {timeout:30000}, async()=>{
    const nodes=[{id:'many',type:'ImageGenerate',x:-800,y:0,apiConfigId:'image',providerId:'p',imageCount:64,imageAssetKey:'legacy-many',imageAssetReady:true},
        {id:'empty',type:'ImageImport',x:-800,y:300}, {id:'target',type:'ImageGenerate',x:100,y:100,apiConfigId:'image',providerId:'p'}];
    const connections=['many','empty'].map((id,order)=>({id:'edge-'+id,from:{nodeId:id,port:'image'},to:{nodeId:'target',port:'referenceImages'},order,type:'image'}));
    await withAppBrowser({...session,nodes,connections},async app=>{
        const {evaluate,waitFor}=app;
        await openImageReferences(app, 'target');
        await waitFor("document.querySelectorAll('#target-reference-sources [data-reference-number]').length===64");
        assert.equal(await evaluate("(()=>{const tiles=[...document.querySelectorAll('[data-reference-connection=edge-many] .image-reference-item')];return tiles.at(-1).getBoundingClientRect().right-tiles[0].getBoundingClientRect().left>document.querySelector('#target-reference-sources .image-reference-grid').clientWidth})()"),true,'legacy batch thumbnails actually exceed the horizontal viewport');
        await evaluate("document.querySelector('[data-reference-connection=\"edge-many\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',altKey:true,bubbles:true,cancelable:true}))");
        assert.equal(await evaluate("(()=>{const bounds=document.querySelector('#target-reference-sources .image-reference-grid').getBoundingClientRect(),r=document.activeElement.getBoundingClientRect();return document.activeElement.matches('.image-reference-thumbnail, .image-reference-disconnect')&&r.left>=bounds.left&&r.right<=bounds.right&&r.top>=bounds.top&&r.bottom<=bounds.bottom})()"),true,'a wide source must restore focus to a visible control');
    });
});


test('long generation errors retain compact failure feedback and complete details', {timeout:30000},async()=>{
    await withControlledImages({...session,nodes:[{id:'error-wrap',type:'ImageGenerate',x:100,y:100,width:300,apiConfigId:'image',providerId:'p',prompt:'test error'}],connections:[]},async app=>{
        const {evaluate,waitFor}=app;
        const message='参考图请求失败，请检查供应商配置与上传限制。'.repeat(8)+' request_id='+'x'.repeat(120);
        await evaluate(`window.failImage=true;window.failImageMessage=${JSON.stringify(message)};document.getElementById('error-wrap').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()`);
        await openImageParameters(app, 'error-wrap');
        const details = '#image-parameter-panel .image-generation-batch [data-image-batch-error]:not([hidden])';
        await waitFor(`document.querySelector('${details}')?.checkVisibility()`);
        const result = await evaluate(`(() => {
            const panel = document.getElementById('image-parameter-panel');
            const batch = panel.querySelector('.image-generation-batch');
            const row = batch.querySelector('[data-status="failed"]');
            return { text: row.innerText, fits: row.scrollWidth <= row.clientWidth + 1,
                height: row.clientHeight, showsLegacySummary: panel.querySelector('.node-failure-summary').checkVisibility() };
        })()`);
        assert.match(result.text, /生成失败/);
        assert.ok(!result.text.includes(message.slice(0, 30)), 'the provider message stays in the details dialog');
        assert.equal(result.showsLegacySummary, false, 'only one failure row is visible');
        assert.equal(result.fits, true, 'failure row has no horizontal overflow');
        assert.ok(result.height > 0 && result.height <= 80, 'failure row stays compact');
        if(await evaluate("document.getElementById('modal-error').classList.contains('active')")) await app.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await evaluate(`document.querySelector('${details}').click()`);
        await waitFor("document.getElementById('modal-error').classList.contains('active')");
        await evaluate("if(!document.getElementById('btn-show-full-log').classList.contains('hidden'))document.getElementById('btn-show-full-log').click()");
        const detailsText = await evaluate("document.getElementById('error-modal-msg').textContent+' '+document.getElementById('error-modal-detail').textContent");
        assert.match(detailsText, /HTTP 400/);
        assert.match(detailsText, /已收到拒绝响应/);
        assert.ok(!detailsText.includes('request_id='), 'provider payload stays out of public error details');
    });
});


test('legacy Agent prompt reply preserves references by default and clears them only on explicit request', {timeout:30000},async()=>{
    for (const removeReferences of [false,true]) await withSavedReferenceSources(referenceSession(),async app=>{
        const {evaluate,waitFor}=app;
        await evaluate(`(async()=>{window.assistantLegacy=true;window.assistantTargetId='reference-target';await ${selectNodeMention('reference-target')};document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click()})()`);
        await change(evaluate,'prompt-agent-input',removeReferences?'@图片生成[reference-target] 创建生图节点副本，不要参考图，画蓝色背景':'@图片生成[reference-target] 创建生图节点副本，把背景改成蓝色');
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        assert.match(await evaluate("document.querySelector('.prompt-agent-plan-inputs').textContent"),removeReferences?/纯文字/:/参考图/);
        await evaluate("document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=google][data-provider-id=p]').click();[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("imageRequests.some(r=>r.contents)");
        const received=await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)");
        assert.deepEqual(received.map(image=>createHash('sha256').update(image).digest('hex')),(removeReferences?[]:referenceImages).map(image=>createHash('sha256').update(image.split(',')[1]).digest('hex')),'legacy reply follows the human reference request rather than omitted imageRoles');
        await openImageParameters(app, 'reference-target');
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"),2,'original reference connections are preserved');
    });
});


test('selected-node copies keep active reference order through apply, regenerate, reopen and stale-plan rejection', {timeout:60000},async()=>{
    const seeded=referenceSession();seeded.nodes[2].customTitle='目标生图';
    seeded.connections[0].order=1;seeded.connections[1].order=0;
    await withSavedReferenceSources(seeded,async app=>{
        const {evaluate,waitFor}=app;
        await evaluate("document.getElementById('reference-target').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:500,clientY:120}));document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));document.getElementById('btn-prompt-agent').click();document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click();window.assistantTargetId='reference-target';window.assistantEvidence='目标生图'");
        assert.equal(await evaluate("document.getElementById('reference-target').classList.contains('selected')"),true);
        await change(evaluate,'prompt-agent-input','请创建目标生图节点副本，优化提示词并保留参考图');
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        const slots=await evaluate("(()=>{const content=imageRequests.find(r=>r.messages).messages.at(-1).content;return JSON.parse(content.find(p=>p.type==='text').text).images.filter(i=>i.connectedToNode).map(i=>[i.sourceNodeId,i.sourceImageIndex])})()");
        assert.deepEqual(slots,[['source-b',0],['source-b',1],['source-a',0],['source-a',1],['source-a',2]]);
        await evaluate("document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=google][data-provider-id=p]').click();[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='仅应用').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已应用并保存')");
        assert.equal(await evaluate('imageRequests.filter(r=>r.contents).length'),0,'apply-only never generates');
        const expected=[...referenceImages.slice(3),...referenceImages.slice(0,3)].map(image=>createHash('sha256').update(image.split(',')[1]).digest('hex'));
        const received=()=>evaluate("imageRequests.filter(r=>r.contents).at(-1).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)");
        for(let attempt=1;attempt<=2;attempt++) {
            await waitForAutosave(app);
            await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
            await waitFor(`imageRequests.filter(r=>r.contents).length===${attempt} && document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束')`);
            assert.deepEqual((await received()).map(image=>createHash('sha256').update(image).digest('hex')),expected);
        }
        await delay(1000);await reloadApp(app);
        if(!await evaluate("document.getElementById('prompt-agent-panel').classList.contains('active')")) await evaluate("document.getElementById('btn-prompt-agent').click()");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("imageRequests.filter(r=>r.contents).length===1 && document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束')");
        assert.deepEqual((await received()).map(image=>createHash('sha256').update(image).digest('hex')),expected);
        await openImageParameters(app, 'reference-target');
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"),2,'both original sources stay connected throughout');
        await evaluate("document.querySelector('[data-reference-connection=\"edge-source-a\"] .image-reference-thumbnail').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',altKey:true,bubbles:true,cancelable:true}));[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已变化')");
        assert.equal(await evaluate('imageRequests.filter(r=>r.contents).length'),1,'stale plan cannot reorder back or start a request');
        assert.equal(await evaluate("document.querySelector('#reference-target-reference-sources .image-reference-group').dataset.referenceConnection"),'edge-source-a');
    });
});

test('same-pixel references keep all source slots while sharing Agent pixel attachments', {timeout:30000},async()=>{
    await withControlledImages(referenceSession({ targetModelId: 'google' }),async app=>{
        const {evaluate,waitFor}=app;await generateReferenceSources(app,{samePixels:true});
        await evaluate(`(async()=>{window.assistantTargetId='reference-target';await ${selectNodeMention('reference-target')};document.getElementById('prompt-agent-input').value+=' 优化提示词，然后运行。';document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click();document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))})()`);
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        const catalog=await evaluate("(()=>{const content=imageRequests.find(r=>r.messages).messages.at(-1).content;return {pixels:content.filter(p=>p.type==='image_url').length,slots:JSON.parse(content.find(p=>p.type==='text').text).images.filter(i=>i.connectedToNode).map(i=>[i.sourceNodeId,i.sourceImageIndex])}})()");
        assert.equal(catalog.pixels,1);
        assert.deepEqual(catalog.slots,[['source-a',0],['source-a',1],['source-a',2],['source-b',0],['source-b',1]]);
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("imageRequests.some(r=>r.contents)");
        const sent=await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)");
        assert.equal(sent.length,5);assert.ok(sent.every(pixels=>pixels===referenceImages[0].split(',')[1]));
    });
});


test('prompt-only followup after applying a plan retains all reference originals', {timeout:45000},async()=>{
    await withSavedReferenceSources(referenceSession({ targetModelId: 'google' }),async app=>{
        const {evaluate,waitFor}=app;
        await evaluate(`(async()=>{window.assistantTargetId='reference-target';await ${selectNodeMention('reference-target')};document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click();document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))})()`);
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        await evaluate("document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=google][data-provider-id=p]').click();[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='仅应用').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已应用并保存') && !document.getElementById('prompt-agent-input').disabled");
        await openImageParameters(app, 'reference-target');
        await evaluate('window.assistantPromptOnly=true');
        await change(evaluate,'prompt-agent-input','只改提示词，让背景更温暖');
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("document.querySelectorAll('.prompt-agent-canvas-plan').length===2");
        const followup=await evaluate("(()=>{const request=imageRequests.filter(r=>r.messages).findLast(r=>{const c=r.messages.at(-1).content;return JSON.parse(Array.isArray(c)?c.find(p=>p.type==='text').text:c).userRequest?.startsWith('只改提示词')});const c=request.messages.at(-1).content;return JSON.parse(c.find(p=>p.type==='text').text).images.filter(i=>['source-a','source-b'].includes(i.sourceNodeId)).map(i=>[i.sourceNodeId,i.sourceImageIndex])})()");
        assert.deepEqual(followup,[['source-a',0],['source-a',1],['source-a',2],['source-b',0],['source-b',1]], await evaluate("(()=>{const c=imageRequests.filter(r=>r.messages).at(-1).messages.at(-1).content;return JSON.stringify(JSON.parse(c.find(p=>p.type==='text').text).images)})()"));
        await app.step('Agent followup: save the plan before generation', async () => {
            await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-plan')].at(-1).querySelectorAll('button').forEach(b=>{if(b.textContent==='运行')b.click()})");
            await waitFor("imageRequests.some(r=>r.contents)");
        }, generationChecks);
        const received=await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)");
        assert.deepEqual(received.map(image=>createHash('sha256').update(image).digest('hex')),referenceImages.map(image=>createHash('sha256').update(image.split(',')[1]).digest('hex')));
        await openImageParameters(app, 'reference-target');
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"),2,'the previous target retains its original connections');
    });
});

test('Agent can run with every reference source disabled without disconnecting them', {timeout:30000},async()=>{
    const seeded=referenceSession({ targetModelId: 'google' });seeded.nodes[0].enabled=false;seeded.nodes[1].enabled=false;
    await withControlledImages(seeded,async app=>{
        const {evaluate,waitFor}=app;
        await evaluate(`(async()=>{window.assistantTargetId='reference-target';await ${selectNodeMention('reference-target')};document.getElementById('prompt-agent-input').value+=' 优化提示词，然后运行。';document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click();document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))})()`);
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("imageRequests.some(r=>r.contents) && document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束')");
        assert.equal(await evaluate("imageRequests.find(r=>r.contents).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).length"),0);
        assert.equal(await evaluate("document.querySelectorAll('#reference-target-reference-sources .image-reference-group').length"),2);
    });
});


test('partial Agent retries freeze successful upstream originals and full regeneration deliberately refreshes them', {timeout:60000},async()=>{
    await withControlledImages({...session,nodes:[],connections:[]},async app=>{
        const {evaluate,waitFor}=app;
        await evaluate("window.assistantChain=true;window.failChainTarget=true;document.getElementById('btn-prompt-agent').click();document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]').click()");
        await change(evaluate,'prompt-agent-input','先生成主体图，再参考主体图生成成品');
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        await evaluate("document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=google][data-provider-id=p]').click();[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("imageRequests.filter(r=>r.contents).length===2 && document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('未完成') && ![...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='重试未完成步骤').disabled");
        await evaluate("document.querySelector('#modal-error .modal-close')?.click();[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='重试未完成步骤').click()");
        await waitFor("imageRequests.filter(r=>r.contents).length===3 && document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('未完成') && ![...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='重试未完成步骤').disabled");
        const unchanged=await evaluate("imageRequests.filter(r=>r.contents).at(-1).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)");
        assert.deepEqual(unchanged,[png],'retry skipped the successful upstream and used its original pixels');
        const upstream=await evaluate("[...document.querySelectorAll('.node-generate')].find(node=>document.getElementById(node.id+'-prompt')?.value==='chain-source').id");
        await evaluate(`window.alternateGeneratedImage=true;document.getElementById('${upstream}').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));document.getElementById('context-menu-run-to-here').click()`);
        await waitFor(`imageRequests.filter(r=>r.contents).length===4 && document.getElementById('${upstream}-run-status').textContent==='完成' && document.getElementById('btn-stop').disabled`);
        await waitForAutosave({ waitFor });
        await waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>!document.value?.workflowTabs?.some(tab=>tab.dirty || tab.identityPendingSave))");
        await evaluate("document.querySelector('#modal-error .modal-close')?.click();[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='重试未完成步骤').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('已完成上游')");
        assert.equal(await evaluate('imageRequests.filter(r=>r.contents).length'),4,'changed successful upstream cannot silently enter a partial retry');
        await evaluate("window.failChainTarget=false;[...document.querySelectorAll('.prompt-agent-canvas-actions button')].find(b=>b.textContent==='运行').click()");
        await waitFor("imageRequests.filter(r=>r.contents).length===6 && document.querySelector('.prompt-agent-canvas-plan [role=status]').textContent.includes('执行结束')");
        const refreshed=await evaluate("imageRequests.filter(r=>r.contents).at(-1).contents.flatMap(c=>c.parts).filter(p=>p.inlineData).map(p=>p.inlineData.data)");
        assert.deepEqual(refreshed,[referenceImages[4].split(',')[1]],'explicit complete regeneration uses the newly generated upstream');
    });
});


test('image-first generation opens one fixed-size editor below the card without changing its graph layout', { timeout: 45000 }, async () => {
    await withControlledImages({ ...session, nodes: [{ id: 'first-image', type: 'ImageGenerate', x: 230, y: 100, width: 420,
        apiConfigId: 'image', providerId: 'p', prompt: 'image-first scene' }], connections: [] }, async app => {
        await app.evaluate("document.getElementById('first-image').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:300,clientY:200}));document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0,clientX:300,clientY:200}))");
        await app.waitFor("document.getElementById('image-parameter-panel')?.hidden===false");
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').contains(document.getElementById('first-image-prompt'))"),true);
        assert.ok(await app.evaluate("document.getElementById('image-parameter-panel').getBoundingClientRect().top>=document.getElementById('first-image').getBoundingClientRect().bottom"));
        assert.equal(await app.evaluate("document.getElementById('first-image').style.left"),'230px');
        assert.equal(await app.evaluate("document.getElementById('first-image').style.top"),'100px');
        assert.ok(await app.evaluate("(()=>{const card=document.getElementById('first-image');return card.querySelector('.node-body').getBoundingClientRect().bottom<=card.getBoundingClientRect().bottom})()"), 'card content fits within the real preview boundary');
        assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').getBoundingClientRect().width < document.getElementById('image-parameter-panel').getBoundingClientRect().width/2"), 'footer feedback and primary action each remain readable');
        await change(app.evaluate,'first-image-prompt','saved from lower editor');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"),true);
        await app.evaluate(`window.holdPrompt='saved from lower editor';${runWorkflowShortcut}`);
        await app.waitFor('imageRequests.length===1 && Boolean(window.releasePromptResponse)');
        assert.equal(await app.evaluate("document.getElementById('first-image-prompt').disabled && document.getElementById('first-image-apiconfig').disabled"),true,'running locks also protect the lower editor');
        await app.evaluate("document.getElementById('first-image').click()");
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden");
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').disabled"), true, 'running generation cannot bypass cancellation protection with a simple footer click');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').click()");
        await delay(100);
        assert.equal(await app.evaluate("document.getElementById('first-image-prompt').disabled"), true, 'a simple footer click cannot bypass the protected cancellation gesture');
        await app.evaluate("window.releasePromptResponse();window.holdPrompt=''");
        assert.equal(await app.evaluate('imageRequests[0].prompt'),'saved from lower editor');
        await app.waitFor("document.getElementById('toolbar-workflow-run-status').hidden");
        await delay(1000); await reloadApp(app);
        assert.equal(await app.evaluate("document.getElementById('first-image-prompt').value"),'saved from lower editor');
    });
});

test('one result attachment is not repeated as an automatic context thumbnail', { timeout: 30000 }, async () => {
    await withControlledImages(referenceSession(), async app => {
        const { evaluate, waitFor } = app;
        await generateReferenceSources(app);
        await openImageParameters(app, 'source-a');
        await evaluate(`(async()=>{window.assistantTargetId='source-a';await ${selectNodeMention('source-a')};document.querySelector('#source-a-image-results [data-result-action=reference]').click()})()`);
        await waitFor("document.querySelectorAll('#prompt-agent-references img').length===1 && !document.querySelector('#prompt-agent-references .is-loading')");
        const original = await evaluate("document.querySelector('#prompt-agent-references img').src");
        await change(evaluate, 'prompt-agent-input', '创建生图节点副本，给这张图片增加一杯奶茶');
        await evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await waitFor("document.querySelector('.prompt-agent-message-agent') && !document.querySelector('.prompt-agent-processing')");
        const images = await evaluate("[...document.querySelectorAll('.prompt-agent-message-user img')].map(img=>img.src)");
        assert.equal(images.filter(src => src === original).length, 1);
        assert.equal(await evaluate("document.querySelector('.prompt-agent-message-user .prompt-agent-message-role') === null"), true);
        assert.equal(await evaluate("document.querySelector('.prompt-agent-message-agent .prompt-agent-message-role') === null"), true);
        assert.equal(await evaluate("document.querySelector('.prompt-agent-plan-overview').open"), false);
        assert.equal(await evaluate("[...document.querySelectorAll('.prompt-agent-plan-footer button')].find(button=>button.textContent==='撤销本次画布操作').hidden"), true);
        assert.equal(await evaluate("document.querySelector('.prompt-agent-actions-primary .btn-primary').textContent"), '运行');
        await evaluate("document.querySelector('#prompt-agent-image-model + button').click();document.querySelector('#prompt-agent-image-model-menu [data-model-id=image][data-provider-id=p]').click();document.querySelector('.prompt-agent-actions-primary .btn-primary').click()");
        await waitFor("document.querySelector('.prompt-agent-canvas-plan.is-completed')");
        assert.equal(await evaluate("document.querySelector('.prompt-agent-plan-overview').open"), false);
        await evaluate("document.querySelector('.prompt-agent-plan-overview > summary').click()");
        assert.equal(await evaluate("document.querySelector('.prompt-agent-plan-overview').open"), true);


    });
});
