import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withAppBrowser, delay, reloadAppBrowser } from './helpers/model-browser.mjs';
import { runUiFixture } from './helpers/ui-browser-fixture.mjs';

test('late context images update the recreated visible workflow message after A to B to A', async () => {
    const result = await runUiFixture('tests/fixtures/prompt-agent-workflow-isolation.html');
    assert.equal(result.error, undefined);
    assert.equal(result.passed, true);
});

test('real workflow switching isolates Agent drafts, attachments, model choices and background replies through reload', { timeout: 60000 }, async () => {
    const configuration = { autoCheckUpdatesOnLoad: false, autoRetry: false,
        models: ['a','b'].map(id => ({ id: `chat-${id}`, modelId: `chat-model-${id}`, name: `对话${id}`, protocol: 'openai', taskType: 'chat', providerIds: ['p'] })),
        providers: [{ id: 'p', name: '测试供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }] };
    await withAppBrowser(configuration, async app => {
        await app.evaluate(`(async () => { window.isolationApp = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
            window.isolationRequests = []; window.isolationReplies = {};
            const original = window.fetch;
            window.fetch = async (url, options = {}) => {
                if (String(url) === '/proxy' && options.body) {
                    const body = JSON.parse(options.body);
                    if (body.messages) return new Promise((resolve, reject) => {
                        isolationRequests.push(body);
                        isolationReplies[body.model] = { signal: options.signal, resolve: text => resolve(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intent: 'chat', message: text }) } }] }))) };
                        options.signal?.addEventListener('abort', () => reject(new DOMException('cancelled','AbortError')), { once: true });
                    });
                }
                return original(url, options);
            };
            isolationApp.registry.promptAgentController.restoreWorkflow({messages:[{role:'user',text:'A独有历史'}],chatModelId:'chat-a'});
            document.getElementById('btn-prompt-agent').click(); })()`);
        const nameA = await app.evaluate('isolationApp.workflowManagerApi.getActiveWorkflowName()');
        const write = value => app.evaluate(`document.getElementById('prompt-agent-input').value=${JSON.stringify(value)};document.getElementById('prompt-agent-input').dispatchEvent(new Event('input',{bubbles:true}))`);
        const send = () => app.evaluate("document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
        await write('A自己的请求'); await send();
        await app.waitFor('isolationRequests.length === 1');
        await write('A未发送的草稿');
        await app.evaluate(`const data = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
            const transfer = new DataTransfer(); transfer.items.add(new File([data],'A参考图.png',{type:'image/png'}));
            document.getElementById('prompt-agent-input').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,clipboardData:transfer}));`);
        await app.waitFor("isolationApp.registry.promptAgentController.snapshotWorkflow().draft?.referenceImages?.length === 1");
        await writeFile(join(app.server.workflowsDir, 'Isolated B.json'), JSON.stringify({ workflowId: 'isolation-B', nodes: [], connections: [],
            promptAgent: { version: 1, chatModelId: 'chat-b', messages: [{ role: 'user', text: 'B独有历史' }], draft: { text: 'B预存草稿', referenceImages: [] } } }));
        await app.evaluate("(async()=>{await isolationApp.workflowManagerApi.openWorkflow('Isolated B');document.getElementById('btn-prompt-agent').click()})()");
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-input').value"), 'B预存草稿');
        assert.equal(await app.evaluate("document.querySelectorAll('#prompt-agent-references img').length"), 0);
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-model').value"), 'chat-b');
        assert.equal(await app.evaluate("isolationReplies['chat-model-a'].signal.aborted"), false);
        await write('B自己的请求'); await send();
        await app.waitFor('isolationRequests.length === 2');
        assert.doesNotMatch(await app.evaluate('JSON.stringify(isolationRequests[1])'), /A独有历史|A自己的请求|A未发送的草稿/);
        await write('B未发送的草稿');
        await app.evaluate("isolationReplies['chat-model-a'].resolve('A专属后台回复')");
        await app.waitFor(`JSON.stringify(isolationApp.workflowManagerApi.getWorkflowTabSnapshot(${JSON.stringify(nameA)}).promptAgent).includes('A专属后台回复')`);
        assert.doesNotMatch(await app.evaluate("document.getElementById('prompt-agent-messages').textContent"), /A专属后台回复/);
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-send').disabled"), true);
        await app.evaluate("isolationReplies['chat-model-b'].resolve('B专属回复')");
        await app.waitFor("document.getElementById('prompt-agent-messages').textContent.includes('B专属回复')");
        await app.evaluate(`(async()=>{await isolationApp.workflowManagerApi.openWorkflow(${JSON.stringify(nameA)});document.getElementById('btn-prompt-agent').click()})()`);
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-input').value"), 'A未发送的草稿');
        assert.equal(await app.evaluate("document.querySelectorAll('#prompt-agent-references img').length"), 1);
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-model').value"), 'chat-a');
        assert.doesNotMatch(await app.evaluate("document.getElementById('prompt-agent-messages').textContent"), /B专属回复|B独有历史/);
        if (process.env.CAINFLOW_QA_SCREENSHOT_DIR) {
            await mkdir(process.env.CAINFLOW_QA_SCREENSHOT_DIR, { recursive: true });
            const screenshot = await app.send('Page.captureScreenshot', { format: 'png' });
            await writeFile(join(process.env.CAINFLOW_QA_SCREENSHOT_DIR, 'workflow-isolation-A.png'), Buffer.from(screenshot.data, 'base64'));
        }
        await reloadAppBrowser(app);
        await app.evaluate("(async()=>{window.isolationApp = await import('/js/app/bootstrap.js').then(module=>module.bootstrapCainFlowApp());document.getElementById('btn-prompt-agent').click()})()");
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-input').value"), 'A未发送的草稿');
        assert.equal(await app.evaluate("document.querySelectorAll('#prompt-agent-references img').length"), 1);
        await app.evaluate("(async()=>{await isolationApp.workflowManagerApi.openWorkflow('Isolated B');document.getElementById('btn-prompt-agent').click()})()");
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-input').value"), 'B未发送的草稿');
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-model').value"), 'chat-b');
        assert.doesNotMatch(await app.evaluate("document.getElementById('prompt-agent-messages').textContent"), /A专属后台回复/);
        if (process.env.CAINFLOW_QA_SCREENSHOT_DIR) {
            const screenshot = await app.send('Page.captureScreenshot', { format: 'png' });
            await writeFile(join(process.env.CAINFLOW_QA_SCREENSHOT_DIR, 'workflow-isolation-B.png'), Buffer.from(screenshot.data, 'base64'));
        }
    });
});

test('user message menu copies exact text and resends with original references without consuming the draft', async () => {
    const result = await runUiFixture('tests/fixtures/prompt-agent-message-actions.html');
    assert.equal(result.error, undefined);
    assert.equal(result.passed, true);
    assert.equal(result.samples.length, 42);
});

test('resend uses the original canvas target and keeps image-only text empty', { timeout: 45000 }, async () => {
    const models = [{ id: 'chat', modelId: 'gpt-4o-mini', protocol: 'openai', taskType: 'chat', providerIds: ['p'], capabilities: { imageInput: true } }];
    const providers = [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }];
    const nodes = [{ id: 'original', type: 'Text', customTitle: '原始文本', text: '原文', x: 40, y: 100 },
        { id: 'later', type: 'Text', customTitle: '另一段文本', text: '现在选中的节点', x: 350, y: 100 }];
    await withAppBrowser({ models, providers, nodes, autoCheckUpdatesOnLoad: false }, async ({ evaluate, waitFor }) => {
        await evaluate(`(async () => {
            window.resendApp = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
            window.resendRequests = [];
            const originalFetch = window.fetch;
            window.fetch = async (url, options) => {
                if (String(url) !== '/proxy') return originalFetch(url, options);
                const body = JSON.parse(options.body);
                const content = body.messages.at(-1).content;
                const request = JSON.parse(typeof content === 'string' ? content : content.find(part => part.type === 'text').text);
                resendRequests.push({ selected: request.canvas.selectedIds, text: request.userRequest });
                return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({intent:'chat',message:'收到'})}}]}));
            };
            document.getElementById('btn-prompt-agent').click();
            document.querySelector('#prompt-agent-model + button').click();
            document.querySelector('#prompt-agent-model-menu [data-provider-id=p]').click();
        })()`);
        const submit = text => evaluate(`document.getElementById('prompt-agent-input').value=${JSON.stringify(text)}; resendApp.registry.promptAgentController.submit()`);
        const resend = index => evaluate(`(() => {
            const message = document.querySelectorAll('.prompt-agent-message-user')[${index}];
            message.querySelector('.prompt-agent-message-actions-trigger').click();
            const target = message.querySelector('.prompt-agent-message-action-target')?.textContent || '';
            message.querySelector('[data-message-action=resend]').click();
            return target;
        })()`);
        const message = '帮我精简这个节点的文字';
        await evaluate("resendApp.state.selectedNodes.add('original')");
        await submit(message);
        await waitFor("resendRequests.length===1 && document.getElementById('prompt-agent-cancel').hidden");
        await evaluate(`const controller = resendApp.registry.promptAgentController;
            controller.restoreWorkflow(JSON.parse(JSON.stringify(controller.snapshotWorkflow()))); controller.open();
            resendApp.state.selectedNodes.clear(); resendApp.state.selectedNodes.add('later')`);
        assert.match(await resend(0), /原始文本/);
        await waitFor("resendRequests.length===2 && document.getElementById('prompt-agent-cancel').hidden");
        assert.deepEqual(await evaluate('resendRequests.slice(0, 2)'), [
            { selected: ['original'], text: message }, { selected: ['original'], text: message }
        ]);
        await evaluate(`(async () => {
            resendApp.state.selectedNodes.clear();
            const controller = resendApp.registry.promptAgentController;
            const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
            controller.restoreWorkflow({ ...controller.snapshotWorkflow(), draft: {text:'', referenceImages:[{name:'原图.png', type:'image/png', dataUrl}]} });
            controller.open();
        })()`);
        await waitFor("Boolean(document.querySelector('#prompt-agent-references img'))");
        await submit('');
        await waitFor("resendRequests.length===3 && document.getElementById('prompt-agent-cancel').hidden");
        assert.match(await evaluate("document.querySelectorAll('.prompt-agent-message-user')[2].textContent"), /添加了 1 张参考图/);
        await resend(2);
        await waitFor("resendRequests.length===4 && document.getElementById('prompt-agent-cancel').hidden");
        assert.match(await evaluate('resendRequests[2].text'), /本轮只提供了图片/);
        assert.deepEqual(await evaluate('resendRequests[3]'), await evaluate('resendRequests[2]'));
        await evaluate("resendApp.state.selectedNodes.add('later');resendApp.state.nodes.delete('original')");
        await resend(0);
        await waitFor("document.getElementById('prompt-agent-command-status').textContent.includes('原目标「原始文本」已不可用')");
        assert.equal(await evaluate('resendRequests.length'), 4);
        assert.deepEqual(await evaluate('[...resendApp.state.selectedNodes]'), ['later']);
    });
});

test('Agent retries a rate-limited turn beside its restored failure with its original inputs', { timeout: 45000 }, async () => {
    const models = [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '受控生图', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
    ];
    const nodes = ['original', 'later'].map((id, index) => ({ id, type: 'Text', text: id, x: index * 350, y: 40 }));
    const providers = [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }];
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, autoRetry: false, models, providers, nodes }, async app => {
        const setup = `(() => {
            window.recoveryRequests = [];
            const fetchOriginal = window.fetch;
            window.fetch = async (url, options) => {
                if (String(url) !== '/proxy') return fetchOriginal(url, options);
                recoveryRequests.push(JSON.parse(options.body));
                if (!window.recoveryReady) return new Response('private diagnostic from provider', { status: 429 });
                const result = { intent: 'generate', message: '重试后的方案', canvasPlan: { version: 1,
                    steps: [{ id: 'new', type: 'ImageGenerate', title: '重试生图', parameters: { prompt: '白底花瓶' } }] } };
                return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
            };
        })()`;
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: setup });
        await app.evaluate(setup);
        const select = id => app.evaluate(`(() => {
            const node = document.getElementById(${JSON.stringify(id)}), box = node.getBoundingClientRect();
            const point = { bubbles: true, button: 0, clientX: box.left + 15, clientY: box.top + 15 };
            node.dispatchEvent(new MouseEvent('mousedown', point));
            document.dispatchEvent(new MouseEvent('mouseup', point));
        })()`);
        await select('original');
        await app.evaluate(`(async () => {
            if (!document.getElementById('prompt-agent-panel').classList.contains('active')) document.getElementById('btn-prompt-agent').click();
            const input = document.getElementById('prompt-agent-input');
            input.value = '直接创建生图节点，然后自动运行';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            const transfer = new DataTransfer();
            const file = await (await fetch('/tests/fixtures/reference-red.png')).blob();
            transfer.items.add(new File([file], '原附件.png', { type: 'image/png' }));
            input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: transfer }));
        })()`);
        await app.waitFor("document.querySelector('#prompt-agent-references img') && !document.querySelector('#prompt-agent-references .is-loading')");
        await app.evaluate("document.getElementById('prompt-agent-form').requestSubmit()");
        const failure = '.prompt-agent-message-error';
        const retry = `${failure} [data-agent-request-retry]`;
        await app.waitFor(`document.querySelector('${retry}:not(:disabled)')`);
        const selector = expression => app.evaluate(`document.querySelector('${failure}').${expression}`);
        assert.match(await selector('textContent'), /请求频率或额度.*稍后重试/);
        assert.equal(await selector("querySelector('.prompt-agent-error-title').textContent"), '请求受限');
        assert.equal(await selector("querySelector('[data-agent-request-retry]').textContent"), '重试这条消息');
        assert.equal(await selector('scrollWidth <= document.querySelector(".prompt-agent-message-error").clientWidth'), true);
        assert.doesNotMatch(await selector('textContent'), /private diagnostic/);
        assert.equal(await selector("querySelector('details').open"), false);
        await selector("querySelector('summary').click()");
        assert.equal(await selector("querySelector('details p').textContent"), 'HTTP 429');
        const original = await app.evaluate('recoveryRequests[0].messages.at(-1).content');
        const originalInput = JSON.parse(original.find(part => part.type === 'text').text);
        assert.deepEqual(originalInput.canvas.selectedIds, ['original']);
        await app.evaluate("const field = document.getElementById('prompt-agent-input'); field.value = '保留的新草稿'; field.dispatchEvent(new Event('input', { bubbles: true }));");
        await reloadAppBrowser(app);
        await select('later');
        await app.evaluate("window.recoveryReady = true; if (!document.getElementById('prompt-agent-panel').classList.contains('active')) document.getElementById('btn-prompt-agent').click();");
        await app.waitFor(`document.querySelector('${retry}:not(:disabled)')`);
        assert.equal(await app.evaluate("document.getElementById('later').classList.contains('selected')"), true);
        const nodeIds = () => app.evaluate("[...document.querySelectorAll('#nodes-layer .node')].map(node => node.id)");
        const existingNodes = await nodeIds();
        await app.evaluate(`document.querySelector('${retry}').click()`);
        await app.waitFor("!!document.querySelector('.prompt-agent-canvas-plan') && document.getElementById('prompt-agent-cancel').hidden");
        assert.equal(await app.evaluate('recoveryRequests.length'), 1, 'retries may propose a draft without running it');
        const repeated = await app.evaluate('recoveryRequests[0].messages.at(-1).content');
        const repeatedInput = JSON.parse(repeated.find(part => part.type === 'text').text);
        assert.equal(repeatedInput.userRequest, originalInput.userRequest);
        assert.deepEqual(repeatedInput.canvas.selectedIds, ['original']);
        assert.deepEqual(repeated.filter(part => part.type === 'image_url'), original.filter(part => part.type === 'image_url'));
        assert.equal(await app.evaluate("document.getElementById('prompt-agent-input').value"), '保留的新草稿');
        assert.deepEqual(await nodeIds(), existingNodes);
        await app.evaluate(`document.querySelector('${retry}').click()`);
        assert.match(await selector("querySelector('.prompt-agent-retry-status').textContent"), /对话已有后续消息/);
        assert.equal(await app.evaluate('recoveryRequests.length'), 1);
    });
});

test('conversation prose and compact plan remain usable in seven themes at 300px', { timeout: 60000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [
            { id: 'chat', modelId: 'chat', name: '受控对话模型 · 用于检查窄面板中较长的模型名称', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
            { id: 'image', modelId: 'gpt-image-1', name: '受控生图模型', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
        ],
        providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }] }, async ({ evaluate, send, waitFor }) => {
        await send('Emulation.setDeviceMetricsOverride', { width: 800, height: 800, deviceScaleFactor: 1, mobile: false });
        const codeLine = `preview_path = "D:/creative-workflows/${'very-long-asset-name-'.repeat(6)}snow-mountain.png"`;
        const reply = '**雪山海报**。\\n\\n- 清晨柔光\\n- 简洁构图\n\n' + ['```', codeLine, '```'].join('\n');
        const payload = { intent: 'generate', message: reply,
            canvasPlan: { version: 1, steps: [{ id: 'generate', type: 'ImageGenerate', title: '生成雪山海报', parameters: { prompt: '清晨的雪山，柔和自然光，细致的冰晶纹理与远处连绵山脊，'.repeat(5) } }], connections: [] } };
        await evaluate(`window.originalFetch=window.fetch; window.fetch=async(url,options={})=>{
            if(String(url)==='/proxy')return new Response(JSON.stringify({choices:[{message:{content:${JSON.stringify(JSON.stringify(payload))}}}]}));
            return window.originalFetch(url,options);
        };document.getElementById('btn-prompt-agent').click();document.getElementById('prompt-agent-panel').style.width='300px';
        document.querySelector('#prompt-agent-model + button').click();document.querySelector('#prompt-agent-model-menu [data-model-id="chat"][data-provider-id="p"]').click();
        document.getElementById('prompt-agent-input').value='画一张全新的雪山海报，不使用参考图';
        document.getElementById('prompt-agent-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));`);
        await waitFor("Boolean(document.querySelector('.prompt-agent-canvas-plan'))");
        assert.equal(await evaluate("document.querySelectorAll('#nodes-layer .node').length"), 0);
        assert.ok(await evaluate("document.querySelector('.prompt-agent-message-body strong')?.textContent==='雪山海报'"));
        assert.ok(await evaluate("document.querySelector('.prompt-agent-plan-inputs').textContent.includes('纯文字生成')"));
        assert.ok(await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-plan details')].every(e=>!e.open)"));
        assert.ok(await evaluate("[...document.querySelectorAll('.prompt-agent-canvas-plan button[hidden]')].every(e=>getComputedStyle(e).display==='none')"));
        const typography = await evaluate(`(()=>{const size=selector=>getComputedStyle(document.querySelector(selector)).fontSize;
            return {message:size('.prompt-agent-message'), input:size('#prompt-agent-input'), title:size('.prompt-agent-plan-header > strong'),
                model:size('.prompt-agent-model-trigger'), action:size('.prompt-agent-canvas-actions .btn'),
                step:size('.prompt-agent-step-settings'), paragraphGap:getComputedStyle(document.querySelector('.prompt-agent-message-body p')).marginBottom};})()`);
        assert.deepEqual(typography, { message: '14px', input: '14px', title: '14px', model: '13px', action: '13px', step: '12px', paragraphGap: '8px' });
        const code = await evaluate(`(() => {
            const body = document.querySelector('.prompt-agent-message-agent .prompt-agent-message-body');
            const block = body.querySelector('pre');
            block.scrollLeft = block.scrollWidth;
            return { text: block.textContent, scrolls: block.scrollLeft > 0, keepsTranscriptInBounds: body.scrollWidth <= body.clientWidth + 1 };
        })()`);
        assert.deepEqual(code, { text: `${codeLine}\n`, scrolls: true, keepsTranscriptInBounds: true });
        const scaledText = await evaluate(`(() => {
            const root = document.documentElement;
            const original = root.style.fontSize;
            root.style.fontSize = '20px';
            try {
                const panel = document.getElementById('prompt-agent-panel');
                const size = selector => getComputedStyle(panel.querySelector(selector)).fontSize;
                return { reply: size('.prompt-agent-message-agent .prompt-agent-message-body'), input: size('textarea'), fits: panel.scrollWidth <= panel.clientWidth + 1 };
            } finally {
                root.style.fontSize = original;
            }
        })()`);
        assert.deepEqual(scaledText, { reply: '17.5px', input: '17.5px', fits: true });
        const planRows = `(() => {
            const card = document.querySelector('.prompt-agent-canvas-plan');
            const header = card.querySelector('.prompt-agent-plan-header');
            const summary = card.querySelector('.prompt-agent-plan-overview > summary').getBoundingClientRect();
            const count = card.querySelector('.prompt-agent-plan-count').getBoundingClientRect();
            const impact = card.querySelector('.prompt-agent-plan-impact').getBoundingClientRect();
            const buttons = [...card.querySelectorAll('.prompt-agent-actions-primary button:not([hidden])')];
            return buttons.map(button => button.textContent).join(' ') === '运行 仅应用' && buttons.every(button => {
                const rect = button.getBoundingClientRect();
                return rect.height >= 28 && rect.top >= summary.bottom;
            }) && impact.top >= header.getBoundingClientRect().bottom && summary.top >= impact.bottom && count.width > 0;
        })()`;
        const composerModelNames = `(() => {
            const triggers = [...document.querySelectorAll('.prompt-agent-settings > .prompt-agent-model-label > .prompt-agent-model-trigger')];
            return triggers.map(trigger => {
                const text = document.createRange();
                text.selectNodeContents(trigger);
                const content = text.getBoundingClientRect();
                const field = trigger.closest('.prompt-agent-model-label').getBoundingClientRect();
                return { text: trigger.textContent, height: content.height, top: field.top,
                    offset: (content.top + content.bottom - field.top - field.bottom) / 2 };
            });
        })()`;
        const assertModelRows = async (label, stacked) => {
            const models = await evaluate(composerModelNames);
            assert.ok(models.length === 2 && models.every(model => model.height > 0 && Math.abs(model.offset) <= 2)
                && (stacked ? models[1].top > models[0].top : Math.abs(models[1].top - models[0].top) < 1),
                `${label}: model names stay separate and readable (${JSON.stringify(models)})`);
        };
        for (const theme of ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink']) {
            await evaluate(`document.documentElement.dataset.appTheme='${theme}'`); await delay(100);
            const underlayAlpha = await evaluate(`(()=>{const canvas=document.createElement('canvas'), context=canvas.getContext('2d');
                context.fillStyle=getComputedStyle(document.getElementById('prompt-agent-panel')).backgroundColor;
                context.fillRect(0,0,1,1); return context.getImageData(0,0,1,1).data[3];})()`);
            assert.equal(underlayAlpha, theme.startsWith('glass-') ? 0 : 255, `${theme}: only glass themes permit a transparent panel`);
            assert.ok(await evaluate(`(() => {
                const input = getComputedStyle(document.getElementById('prompt-agent-input'));
                return input.borderTopColor === 'rgba(0, 0, 0, 0)' && input.backgroundColor === 'rgba(0, 0, 0, 0)';
            })()`), `${theme}: the composer owns the input surface and border`);
            const sendPoint = await evaluate(`(()=>{const r=document.getElementById('prompt-agent-send').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...sendPoint });
            assert.ok(await evaluate(`(()=>{return [...document.querySelectorAll('#prompt-agent-panel button, #prompt-agent-search-menu button')].every(button=>{
                const style=getComputedStyle(button);return style.boxShadow==='none' && style.backgroundImage==='none' && style.textShadow==='none' && style.filter==='none';});})()`), `${theme}: normal, disabled and hovered Agent buttons stay flat`);
            const layout = await evaluate(`(()=>{const panel=document.getElementById('prompt-agent-panel'), input=document.getElementById('prompt-agent-input'), send=document.getElementById('prompt-agent-send');
                const a=input.getBoundingClientRect(), b=send.getBoundingClientRect();
                const plus=document.getElementById('prompt-agent-add-reference').getBoundingClientRect();
                const hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
                return { ok:panel.scrollWidth<=panel.clientWidth+1 && plus.right<=a.left && a.right<=b.left
                    && Math.abs((a.top+a.bottom)/2-(b.top+b.bottom)/2)<=2 && Math.abs((a.top+a.bottom)/2-(plus.top+plus.bottom)/2)<=2
                    && send.contains(hit), overflow:panel.scrollWidth-panel.clientWidth, plus:[plus.left,plus.right,plus.top,plus.bottom], input:[a.left,a.right,a.top,a.bottom], send:[b.left,b.right,b.top,b.bottom], hit:hit?.outerHTML?.slice(0,120) };})()`);
            assert.ok(layout.ok, `${theme}: input and actions fit and remain clickable ${JSON.stringify(layout)}`);
            await evaluate("document.getElementById('prompt-agent-model-settings-toggle').click()");
            const fit = await evaluate(`(()=>{const panel=document.getElementById('prompt-agent-panel'), name=document.querySelector('.prompt-agent-settings .prompt-agent-model-name'), provider=document.querySelector('.prompt-agent-settings .prompt-agent-model-provider');
                return {providerFits:provider.clientWidth>0 && provider.scrollWidth<=provider.clientWidth+1, provider:provider.textContent,
                    providerWidth:[provider.clientWidth,provider.scrollWidth], triggerWidth:provider.parentElement.clientWidth, ellipsis:getComputedStyle(name).textOverflow,
                    shortActions:[...panel.querySelectorAll('.prompt-agent-canvas-plan button, #prompt-agent-send')].filter(button=>getComputedStyle(button).display!=='none' && button.getBoundingClientRect().height<28).map(button=>button.textContent),
                    panelOverflow:panel.scrollWidth-panel.clientWidth};})()`);
            assert.ok(fit.providerFits && fit.ellipsis==='ellipsis' && fit.shortActions.length===0 && fit.panelOverflow<=1, `${theme}: ${JSON.stringify(fit)}`);
            assert.ok(await evaluate(planRows), `${theme}: the plan presents the impact before details and actions`);
            await assertModelRows(theme, true);
            await evaluate("document.getElementById('prompt-agent-model-settings-toggle').click()");
            await waitFor("document.getElementById('prompt-agent-model-settings').hidden && getComputedStyle(document.getElementById('prompt-agent-model-settings')).display==='none'");
            if (process.env.CAINFLOW_QA_SCREENSHOT_DIR) {
                await mkdir(process.env.CAINFLOW_QA_SCREENSHOT_DIR, { recursive: true });
                const shot = await send('Page.captureScreenshot', { format: 'png' });
                await writeFile(join(process.env.CAINFLOW_QA_SCREENSHOT_DIR, `conversation-${theme}.png`), Buffer.from(shot.data, 'base64'));
            }
        }
        for (const [viewport, width] of [[1100, 480], [1024, 340], [620, 300]]) {
            await send('Emulation.setDeviceMetricsOverride', { width: viewport, height: 700, deviceScaleFactor: 1, mobile: false });
            // Let the viewport resize handler apply its preferred width before testing the specified panel width.
            await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            await evaluate(`document.getElementById('prompt-agent-panel').style.width='${width}px'`);
            if (width === 480) {
                const desktopReply = await evaluate(`(() => {
                    const messages = document.getElementById('prompt-agent-messages');
                    const reply = messages.querySelector('.prompt-agent-message-agent .prompt-agent-message-body');
                    const bounds = reply.getBoundingClientRect();
                    const left = bounds.left - messages.getBoundingClientRect().left;
                    const style = getComputedStyle(reply);
                    return {
                        left, right: messages.clientWidth - left - bounds.width,
                        font: style.fontSize, leading: style.lineHeight,
                        paragraphGap: getComputedStyle(reply.querySelector('p')).marginBottom,
                        userFont: getComputedStyle(messages.querySelector('.prompt-agent-message-user')).fontSize
                    };
                })()`);
                assert.deepEqual(desktopReply, {
                    left: 22, right: 22, font: '15px', leading: '24px', paragraphGap: '12px', userFont: '14px'
                });
            }
            assert.ok(await evaluate(`(()=>{const panel=document.getElementById('prompt-agent-panel'), plan=panel.querySelector('.prompt-agent-canvas-plan');
                return panel.scrollWidth<=panel.clientWidth+1 && plan.scrollWidth<=plan.clientWidth+1
                    && document.getElementById('prompt-agent-send').getBoundingClientRect().height>=28;})()`), `${viewport}px viewport: long plan and composer fit`);
            assert.ok(await evaluate(planRows), `${viewport}px viewport: the impact and consent controls stay in order`);
            await evaluate("document.getElementById('prompt-agent-model-settings-toggle').click()");
            await assertModelRows(`${viewport}px viewport`, true);
            await evaluate("document.getElementById('prompt-agent-model-settings-toggle').click()");
            await waitFor("document.getElementById('prompt-agent-model-settings').hidden && getComputedStyle(document.getElementById('prompt-agent-model-settings')).display==='none'");
            const inlineActions = await evaluate(`(() => {
                const input = document.getElementById('prompt-agent-input').getBoundingClientRect();
                const add = document.getElementById('prompt-agent-add-reference').getBoundingClientRect();
                const send = document.getElementById('prompt-agent-send').getBoundingClientRect();
                return add.right <= input.left && send.left >= input.right && send.top < input.bottom;
            })()`);
            assert.ok(inlineActions, `${width}px composer keeps its actions beside the draft`);
        }
        await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
        const wideMeasures = await evaluate(`(() => {
            document.getElementById('prompt-agent-resize').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
            const body = document.querySelector('.prompt-agent-message-agent .prompt-agent-message-body');
            const width = element => element.getBoundingClientRect().width;
            return { body: width(body), paragraph: width(body.querySelector('p')), code: width(body.querySelector('pre')) };
        })()`);
        assert.ok(wideMeasures.body > 800 && wideMeasures.paragraph < wideMeasures.body * 0.75 && wideMeasures.code > wideMeasures.paragraph,
            `wide prose has a readable measure and code can use more room: ${JSON.stringify(wideMeasures)}`);
        assert.ok(await evaluate(`(() => {
            const input = document.getElementById('prompt-agent-input');
            const handle = document.getElementById('prompt-agent-input-resize');
            const row = handle.closest('.prompt-agent-input-row').getBoundingClientRect();
            const grip = handle.getBoundingClientRect();
            const before = input.offsetHeight;
            handle.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowUp', bubbles: true, cancelable: true}));
            return Math.abs(grip.left + grip.width / 2 - row.left - row.width / 2) < 1
                && grip.top <= row.top && grip.bottom > row.top && input.offsetHeight > before;
        })()`), 'upper-edge resize handle increases the input height');
        await evaluate("document.getElementById('prompt-agent-cancel').hidden=false;document.getElementById('prompt-agent-send').disabled=true");
        assert.ok(await evaluate(`(() => {
            const input = document.getElementById('prompt-agent-input').getBoundingClientRect();
            const cancel = document.getElementById('prompt-agent-cancel');
            const stop = cancel.getBoundingClientRect();
            const add = document.getElementById('prompt-agent-add-reference').getBoundingClientRect();
            return getComputedStyle(document.getElementById('prompt-agent-send')).display === 'none'
                && add.right <= input.left && input.right <= stop.left && stop.top < input.bottom
                && cancel.contains(document.elementFromPoint(stop.x + stop.width / 2, stop.y + stop.height / 2));
        })()`), 'stop request replaces Send in the wide composer action row');
        await evaluate(`document.getElementById('prompt-agent-cancel').hidden = true;
            document.getElementById('prompt-agent-model-settings-toggle').click();
            document.querySelector('#prompt-agent-image-model + button').click();
            document.querySelector('#prompt-agent-image-model-menu [data-model-id=image][data-provider-id=p]').click();
            document.getElementById('prompt-agent-model-settings-toggle').click();`);
        await waitFor("document.getElementById('prompt-agent-model-settings').hidden && getComputedStyle(document.getElementById('prompt-agent-model-settings')).display==='none'");
        await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 560, deviceScaleFactor: 1, mobile: false });
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        await evaluate(`(() => {
            const summary = document.querySelector('.prompt-agent-plan-overview > summary');
            summary.scrollIntoView({ block: 'start' });
            summary.focus({ preventScroll: true });
            window.planSummaryTop = summary.getBoundingClientRect().top;
        })()`);
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
        await waitFor("document.querySelector('.prompt-agent-plan-overview').open");
        await delay(100);
        const expanded = await evaluate(`(() => {
            const summary = document.querySelector('.prompt-agent-plan-overview > summary');
            const transcript = document.getElementById('prompt-agent-messages').getBoundingClientRect();
            const button = document.querySelector('.prompt-agent-actions-primary .btn-primary');
            const rect = button.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return {
                focusKept: document.activeElement === summary,
                summaryShift: Math.round(summary.getBoundingClientRect().top - window.planSummaryTop),
                actionInTranscript: rect.top >= transcript.top && rect.bottom <= transcript.bottom + 1,
                reachesAction: button.contains(hit),
                hit: hit?.className
            };
        })()`);
        assert.ok(expanded.focusKept && Math.abs(expanded.summaryShift) <= 2 && expanded.actionInTranscript && expanded.reachesAction,
            `keyboard expansion keeps the summary anchored and the plan action reachable in the narrow transcript: ${JSON.stringify(expanded)}`);
    });
});

test('short Agent keeps conversation and sending reachable with model and attachment disclosures', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, toolbarPinned: true, models: [
        { id: 'chat', modelId: 'chat', name: '对话模型', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '生图模型', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
    ], providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }] }, async ({ evaluate, send, waitFor }) => {
        await evaluate(`(async () => {
            const { registry } = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
            const agent = registry.promptAgentController;
            const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
            agent.restoreWorkflow({
                messages: Array.from({length: 6}, (_, i) => ({role: i % 2 ? 'agent' : 'user',
                    text: i % 2 ? '已整理本轮需求。可以把背景改为浅灰色，主体保留自然阴影。' : '继续调整海报。'})),
                draft: { text: '继续编辑草稿', referenceImages: [{ name: '参考图', type: 'image/png', dataUrl }] }
            });
            agent.open();
            for (const field of ['prompt-agent-model', 'prompt-agent-image-model']) {
                document.querySelector('#' + field + ' + button').click();
                document.querySelector('#' + field + '-menu [data-provider-id="p"]').click();
            }
            document.activeElement.blur();
            document.documentElement.dataset.appTheme = 'paper';
        })()`);
        const resize = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        for (const [width, height] of [[512, 350], [450, 330], [384, 300]]) {
            await resize(width, height);
            await waitFor(`document.body.classList.contains('toolbar-pinned') && innerHeight === ${height}`);
            await delay(100);
            const short = await evaluate(`(() => {
                const panel = document.querySelector('#prompt-agent-panel').getBoundingClientRect();
                const messages = document.getElementById('prompt-agent-messages');
                messages.scrollTop = messages.scrollHeight;
                const bounds = messages.getBoundingClientRect(), reply = messages.lastElementChild.getBoundingClientRect();
                const reaches = id => {
                    const control = document.getElementById(id), r = control.getBoundingClientRect();
                    return r.top >= panel.top && r.bottom <= panel.bottom && !control.disabled
                        && control.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
                };
                const visible = id => document.getElementById(id).getBoundingClientRect().height > 0;
                const hits = ['prompt-agent-model-settings-toggle','prompt-agent-attachments-toggle'].map(id => {
                    const rect = document.getElementById(id).getBoundingClientRect();
                    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                    return { id, top:rect.top, left:rect.left, target:hit?.outerHTML?.slice(0,180) };
                });
                const layout = { send: reaches('prompt-agent-send'), input: reaches('prompt-agent-input'),
                    resize: reaches('prompt-agent-resize-toggle'), close: reaches('btn-close-prompt-agent'),
                    modelToggle: reaches('prompt-agent-model-settings-toggle'), attachmentToggle: reaches('prompt-agent-attachments-toggle'),
                    modelCollapsed: !visible('prompt-agent-model-settings'), attachmentsCollapsed: !visible('prompt-agent-references'),
                    visibleReply: Math.min(bounds.bottom, reply.bottom) - Math.max(bounds.top, reply.top), hits };
                document.getElementById('prompt-agent-model-settings-toggle').click();
                layout.modelCanExpand = visible('prompt-agent-model-settings');
                document.getElementById('prompt-agent-model-settings-toggle').click();
                document.getElementById('prompt-agent-attachments-toggle').click();
                layout.attachmentsCanExpand = visible('prompt-agent-references');
                document.getElementById('prompt-agent-attachments-toggle').click();
                return layout;
            })()`);
            const { visibleReply, hits, ...controls } = short;
            assert.deepEqual(controls, { send: true, input: true, resize: true, close: true, modelToggle: true, attachmentToggle: true,
                modelCollapsed: true, attachmentsCollapsed: true, modelCanExpand: true, attachmentsCanExpand: true }, `${width}×${height} ${JSON.stringify(hits)}`);
            assert.ok(visibleReply >= 40, `${width}×${height}: visible reply ${visibleReply}px`);
        }
        if (process.env.CAINFLOW_QA_SCREENSHOT_DIR) {
            await mkdir(process.env.CAINFLOW_QA_SCREENSHOT_DIR, { recursive: true });
            const shot = await send('Page.captureScreenshot', { format: 'png' });
            await writeFile(join(process.env.CAINFLOW_QA_SCREENSHOT_DIR, 'agent-short-composer.png'), Buffer.from(shot.data, 'base64'));
        }

        await resize(1024, 700);
        await evaluate(`(() => {
            const panel = document.querySelector('#prompt-agent-panel');
            document.querySelector('#prompt-agent-reference-clear').click();
            panel.style.width = '300px';
            const grip = document.querySelector('#prompt-agent-input-resize');
            for (let step = 0; step < 48; step++) grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            const input = document.querySelector('#prompt-agent-input');
            input.value = '';
            input.focus();
        })()`);
        await send('Input.insertText', { text: '/' });
        await waitFor("!document.querySelector('#prompt-agent-command-menu').hidden");
        const menu = await evaluate(`(() => {
            const panel = document.querySelector('#prompt-agent-panel').getBoundingClientRect();
            const menu = document.querySelector('#prompt-agent-command-menu').getBoundingClientRect();
            const label = document.querySelector('#prompt-agent-command-clear .prompt-agent-command-name');
            const first = label.getBoundingClientRect();
            return { contained: menu.top >= panel.top && menu.bottom <= panel.bottom,
                firstReachable: document.elementFromPoint(first.x + first.width / 2, first.y + first.height / 2) === label };
        })()`);
        assert.deepEqual(menu, { contained: true, firstReachable: true });
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
        assert.equal(await evaluate("document.querySelector('#prompt-agent-input').getAttribute('aria-activedescendant')"), 'prompt-agent-command-compact');
        assert.ok(await evaluate(`(() => {
            const menu = document.querySelector('#prompt-agent-command-menu').getBoundingClientRect();
            const active = document.querySelector('#prompt-agent-command-compact .prompt-agent-command-name').getBoundingClientRect();
            return active.top >= menu.top && active.bottom <= menu.bottom;
        })()`), 'keyboard selection scrolls to the active command');
    });
});
