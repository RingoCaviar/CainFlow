import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { composite, contrastRatio, parseColor } from './helpers/browser-theme-fixture.mjs';

const emptySession = { autoCheckUpdatesOnLoad: false, models: [], providers: [], nodes: [], connections: [] };

test('the Agent composer shares automatic textarea sizing and keeps its keyboard resize control', { timeout: 30000 }, async () => {
    await withAppBrowser(emptySession, async app => {
        await app.evaluate("document.getElementById('btn-prompt-agent').click()");
        await app.waitFor("document.getElementById('prompt-agent-input').checkVisibility()");
        const input = "document.getElementById('prompt-agent-input')";
        const measure = () => app.evaluate(`[ ${input}.offsetHeight, ${input}.scrollHeight > ${input}.clientHeight ]`);
        const fill = lines => app.evaluate(`${input}.value = ${JSON.stringify(lines.join('\n'))}`);
        const [initial] = await measure();
        await fill(Array(4).fill('描述商品特写'));
        const [four] = await measure();
        assert.ok(four > initial);
        await fill(Array(6).fill('描述商品特写'));
        const [six] = await measure();
        await fill(Array(12).fill('描述商品特写'));
        assert.deepEqual(await measure(), [six, true]);
        await app.evaluate("document.getElementById('prompt-agent-input-resize').focus()");
        const arrow = { key: 'ArrowUp', code: 'ArrowUp', nativeVirtualKeyCode: 38, windowsVirtualKeyCode: 38 };
        for (let index = 0; index < 3; index++) {
            await app.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...arrow });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...arrow });
        }
        const [manual] = await measure();
        assert.ok(manual >= six + 30, 'keyboard resize can exceed the automatic six-line cap');
        await fill(['短稿']);
        assert.deepEqual(await measure(), [manual, false]);

        for (let index = 0; index < 60; index++) {
            await app.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', autoRepeat: index > 0, ...arrow });
        }
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...arrow });
        const measureLayout = () => app.evaluate(`(() => {
            const panel = document.getElementById('prompt-agent-panel').getBoundingClientRect();
            const send = document.getElementById('prompt-agent-send').getBoundingClientRect();
            return {
                inputHeight: ${input}.offsetHeight,
                transcriptHeight: document.getElementById('prompt-agent-messages').clientHeight,
                sendFits: send.top >= panel.top && send.bottom <= panel.bottom
            };
        })()`);
        const layout = await measureLayout();
        assert.ok(layout.inputHeight > manual, 'repeated ArrowUp can enlarge the composer');
        assert.ok(layout.transcriptHeight > 0, 'the transcript retains visible space at the resize limit');
        assert.ok(layout.sendFits, 'the send button stays inside the Agent panel at the resize limit');

        const viewport = await app.evaluate('({ width: innerWidth, height: innerHeight })');
        const resizeWindow = height => app.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height, deviceScaleFactor: 1, mobile: false });
        const settle = () => app.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        await resizeWindow(400);
        await settle();
        const compact = await measureLayout();
        assert.ok(compact.inputHeight < layout.inputHeight && compact.sendFits && compact.transcriptHeight > 0,
            'the composer adapts to a shorter window without clipping the send button');
        await resizeWindow(viewport.height);
        await settle();
        assert.equal((await measureLayout()).inputHeight, layout.inputHeight, 'the composer restores its manual height when space returns');
    });
});

test('compact Agent drafts grow from one line and the upper grip resizes without blocking the caret', { timeout: 30000 }, async () => {
    await withAppBrowser(emptySession, async ({ evaluate, send, waitFor }) => {
        await evaluate("document.getElementById('btn-prompt-agent').click()");
        await waitFor("document.getElementById('prompt-agent-input').checkVisibility()");
        const input = "document.getElementById('prompt-agent-input')";
        const measure = () => evaluate(`(() => {
            const row = document.querySelector('.prompt-agent-input-row').getBoundingClientRect();
            const field = ${input}.getBoundingClientRect();
            const grip = document.getElementById('prompt-agent-input-resize');
            const handle = grip.getBoundingClientRect();
            const x = handle.left + handle.width / 2;
            const y = handle.top + handle.height / 2;
            return {
                height: row.height, textHeight: field.height, x, y,
                gripReachable: document.elementFromPoint(x, y) === grip,
                caretReachable: document.elementFromPoint(x, field.top + field.height / 2) === ${input}
            };
        })()`);
        for (const [width, height] of [[300, 300], [480, 600], [340, 460]]) {
            await evaluate(`(() => {
                const panel = document.getElementById('prompt-agent-panel');
                panel.style.setProperty('width', '${width}px', 'important');
                panel.style.setProperty('height', '${height}px', 'important');
                ${input}.value = '';
                ${input}.focus();
            })()`);
            assert.equal((await measure()).height, 48, `${width}px: the placeholder fits one row`);
            await send('Input.insertText', { text: '草稿' });
            const single = await measure();
            assert.equal(single.height, 48);
            assert.ok(single.gripReachable && single.caretReachable, `${width}px: grip and text have distinct targets`);
            const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 };
            await send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r' });
            await send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
            await send('Input.insertText', { text: '第二行' });
            assert.equal(await evaluate(`${input}.value`), '草稿\n第二行');
            assert.ok((await measure()).height > single.height, `${width}px: Shift+Enter expands the draft`);
            await evaluate(`${input}.select()`);
            await send('Input.insertText', { text: '让车窗里的光落在旅人身上。'.repeat(4) });
            assert.ok((await measure()).height > single.height, `${width}px: soft wrapping expands the draft`);
            await evaluate(`${input}.select()`);
            await send('Input.insertText', { text: '草稿' });
            assert.equal((await measure()).height, single.height, `${width}px: short drafts release the extra space`);
        }
        const { x, y, textHeight } = await measure();
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: y - 40, button: 'left', buttons: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: y - 40, button: 'left', clickCount: 1 });
        assert.equal((await measure()).textHeight, textHeight + 40);
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: y - 60 });
        assert.equal((await measure()).textHeight, textHeight + 40, 'releasing the grip ends resizing');
    });
});

test('Agent size controls support click and touch, and focus and failure text retain contrast', { timeout: 30000 }, async () => {
    await withAppBrowser(emptySession, async ({ evaluate, send }) => {
        await evaluate(`(() => {
            document.getElementById('btn-prompt-agent').click();
            document.getElementById('btn-close-prompt-agent').focus();
            const failure = document.createElement('details');
            failure.className = 'prompt-agent-run-error';
            const summary = document.createElement('summary');
            summary.textContent = '生成步骤 · 失败记录';
            failure.append(summary);
            document.getElementById('prompt-agent-messages').append(failure);
        })()`);
        const key = async (key, windowsVirtualKeyCode, modifiers = 0) => {
            await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode, modifiers });
            await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode, modifiers });
        };
        await key('Tab', 9, 8);
        assert.equal(await evaluate('document.activeElement.id'), 'prompt-agent-resize-toggle');
        await key('Tab', 9, 8);
        assert.equal(await evaluate('document.activeElement.id'), 'prompt-agent-model-settings-toggle');
        await key('Tab', 9, 8);
        assert.equal(await evaluate('document.activeElement.id'), 'prompt-agent-resize');
        for (const theme of ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink']) {
            const colors = await evaluate(`(() => {
                document.documentElement.dataset.appTheme = '${theme}';
                const panel = document.getElementById('prompt-agent-panel');
                const grip = getComputedStyle(document.activeElement);
                const summary = panel.querySelector('.prompt-agent-run-error summary');
                const failureText = getComputedStyle(summary).color;
                const failureBackground = getComputedStyle(summary.parentElement).backgroundColor;
                summary.style.color = 'var(--agent-panel-surface)';
                const surface = getComputedStyle(summary).color;
                summary.style.removeProperty('color');
                return { focus: grip.outlineColor, outline: grip.outlineStyle, gripBackground: grip.backgroundColor,
                    surface, underlay: getComputedStyle(panel).backgroundColor, failureText, failureBackground };
            })()`);
            assert.equal(colors.outline, 'solid', `${theme} width resize focus indicator`);
            for (const backdrop of [[0, 0, 0, 1], [255, 255, 255, 1]]) {
                const surface = composite(parseColor(colors.surface), composite(parseColor(colors.underlay), backdrop));
                const focusBackground = composite(parseColor(colors.gripBackground), surface);
                assert.ok(contrastRatio(parseColor(colors.focus), focusBackground) >= 3, `${theme} width resize focus contrast`);
                const failureBackground = composite(parseColor(colors.failureBackground), surface);
                assert.ok(contrastRatio(parseColor(colors.failureText), failureBackground) >= 4.5, `${theme} failure text contrast`);
            }
        }

        const point = selector => evaluate(`(() => {
            const button = document.querySelector(${JSON.stringify(selector)});
            const bounds = button.getBoundingClientRect();
            const x = Math.round(bounds.left + bounds.width / 2);
            const y = Math.round(bounds.top + bounds.height / 2);
            return { x, y, reachable: button.contains(document.elementFromPoint(x, y)) };
        })()`);
        const activate = async (selector, touch = false) => {
            const { x, y, reachable } = await point(selector);
            assert.ok(reachable, `${selector} is directly reachable`);
            if (touch) {
                await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
                await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            } else {
                await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
                await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
            }
        };
        const measure = () => evaluate(`[
            document.getElementById('prompt-agent-panel').offsetWidth,
            document.getElementById('prompt-agent-input').offsetHeight
        ]`);
        const [width, height] = await measure();
        await activate('#prompt-agent-resize-toggle');
        await activate('[data-resize-width="1"]');
        assert.deepEqual(await measure(), [width + 16, height]);
        await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await activate('[data-resize-width="-1"]', true);
        await activate('[data-resize-height="1"]', true);
        assert.deepEqual(await measure(), [width, height + 12]);
        await send('Emulation.setTouchEmulationEnabled', { enabled: false });
        await activate('[data-resize-height="-1"]');
        assert.deepEqual(await measure(), [width, height]);
        await key('Escape', 27);
        assert.equal(await evaluate("document.getElementById('prompt-agent-resize-controls').hidden"), true);
        assert.equal(await evaluate('document.activeElement.id'), 'prompt-agent-resize-toggle');
    });
});

test('proxy connectivity test reports latency above open settings', { timeout: 30000 }, async () => {
    await withAppBrowser({
        ...emptySession,
        nodes: [{ id: 'commerce-toast-fixture', type: 'ECommerceImageSet', x: 80, y: 100 }]
    }, async app => {
        await app.evaluate(`document.getElementById('btn-settings').click();
            document.querySelector('#settings-modal [data-tab=proxy]').click()`);
        await app.waitFor("document.getElementById('btn-test-proxy').matches(':enabled') && document.getElementById('proxy-enabled').checked");
        await app.evaluate("document.getElementById('btn-test-proxy').click()");

        const findToast = "[...document.querySelectorAll('#toast-container .toast')].find(toast => toast.textContent.includes('延迟: 37ms'))";
        await app.waitFor(`Boolean((${findToast})?.getAnimations().every(animation => animation.playState !== 'running'))`);
        for (const width of [1100, 420]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: false });
            const aboveSettings = await app.evaluate(`(() => {
                const toast = ${findToast};
                const { x, y, width, height } = toast.getBoundingClientRect();
                // Let hit testing see the passive toast without changing its paint order.
                const previous = toast.style.pointerEvents;
                toast.style.pointerEvents = 'auto';
                try {
                    const target = document.elementFromPoint(x + width / 2, y + height / 2);
                    return toast.contains(target);
                } finally {
                    toast.style.pointerEvents = previous;
                }
            })()`);
            assert.ok(aboveSettings, `${width}px settings leaves the proxy latency toast visible`);
        }

        await app.evaluate(`document.getElementById('settings-close').click();
            document.getElementById('commerce-toast-fixture').click()`);
        await app.waitFor("document.querySelector('#image-parameter-panel.is-docked:not([hidden])') !== null");
        const pointerTargets = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { toastControllerApi } = (await bootstrapCainFlowApp()).registry;
            const warning = toastControllerApi.showToast('有待处理的通知', 'warning', 0).element;
            const stack = warning.parentElement;
            const targetTypes = () => [stack, warning].map(element => getComputedStyle(element).pointerEvents);
            const beforeSettings = targetTypes();
            document.getElementById('btn-settings').click();
            return [beforeSettings, targetTypes()];
        })()`);
        assert.deepEqual(pointerTargets, [['auto', 'auto'], ['none', 'none']],
            'settings receives pointer input while the narrow commerce notification stack is visible');
    }, {
        initScript: `(() => {
            const originalFetch = window.fetch.bind(window);
            window.fetch = (url, options) => {
                if (url === '/api/proxy' && (!options?.method || options.method === 'GET')) {
                    return Promise.resolve(Response.json({ enabled: true, ip: '127.0.0.1', port: '7890' }));
                }
                if (url === '/api/test_proxy') return Promise.resolve(Response.json({ latency: 37 }));
                return originalFetch(url, options);
            };
        })()`
    });
});

test('settings forms reflow, expose labels and keep navigation visible after scrolling', { timeout: 60000 }, async () => {
    await withAppBrowser({ ...emptySession,
        providers: [{ id: 'usable-provider', name: '本地接口', endpoint: 'https://controlled.test/v1', apikey: 'fixture' }],
        models: Array.from({ length: 6 }, (_, index) => ({ id: `usable-model-${index}`, name: `受控模型 ${index + 1}`,
            modelId: `controlled-${index}`, taskType: 'image', protocol: 'openai', providerIds: ['usable-provider'] }))
    }, async app => {
        await app.evaluate("document.getElementById('btn-settings').click()");
        for (const width of [320, 420, 1120]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 842, deviceScaleFactor: 1, mobile: false });
            const form = await app.evaluate("(()=>{const body=document.getElementById('settings-body'),card=document.querySelector('#provider-connection');return {fits:body.scrollWidth<=body.clientWidth+1&&card.scrollWidth<=card.clientWidth+1,labels:[...card.querySelectorAll('input:not([aria-hidden=true])')].every(input=>input.labels.length>0),labelSize:getComputedStyle(card.querySelector('label')).fontSize}})()");
            assert.equal(form.fits, true, `${width}px supplier form must not scroll sideways`);
            assert.equal(form.labels, true, 'supplier fields retain associated labels');
            assert.ok(parseFloat(form.labelSize) >= 13);
            const header = await app.evaluate(`(() => {
                const modal = document.getElementById('settings-modal');
                const tabs = modal.querySelector('[role=tablist]').getBoundingClientRect();
                const link = modal.querySelector('.github-link').getBoundingClientRect();
                const title = document.getElementById(modal.getAttribute('aria-labelledby')).getBoundingClientRect();
                const close = document.getElementById('settings-close').getBoundingClientRect();
                const body = document.getElementById('settings-body').getBoundingClientRect();
                return {
                    rightAligned: tabs.right <= link.left + 1 && link.right <= title.left + 1
                        && title.right <= close.left + 1 && body.right - close.right <= 20,
                    oneRow: [link, title, close].every(box => box.height > 0 && box.top >= tabs.top - 1 && box.bottom <= tabs.bottom + 1)
                        && Math.abs(body.top - tabs.bottom) <= 2
                };
            })()`);
            assert.deepEqual(header, { rightAligned: true, oneRow: true }, `${width}px settings tools share the tab row`);
            if (width <= 420) {
                const footer = await app.evaluate(`(() => {
                    const footer = document.querySelector('#settings-modal .modal-footer');
                    const warning = footer.querySelector('.footer-left').getBoundingClientRect();
                    const actions = footer.querySelector('.footer-right').getBoundingClientRect();
                    return { stacked: warning.bottom <= actions.top, fits: footer.scrollWidth <= footer.clientWidth };
                })()`);
                assert.deepEqual(footer, { stacked: true, fits: true }, `${width}px settings footer keeps its warning and actions readable`);
            }
            await app.evaluate("document.querySelector('#settings-modal [data-tab=proxy]').click()");
            assert.equal(await app.evaluate("(()=>{const body=document.getElementById('settings-body'),row=document.getElementById('proxy-test-row');return body.scrollWidth<=body.clientWidth+1&&row.scrollWidth<=row.clientWidth+1&&['proxy-enabled','proxy-ip','proxy-port'].every(id=>[...document.getElementById(id).labels].some(label=>label.textContent.trim()))})()"), true, `${width}px proxy form remains labelled and contained`);
            await app.evaluate("document.querySelector('#settings-modal [data-tab=api]').click()");
        }
        await app.evaluate("document.getElementById('settings-close').click();document.getElementById('btn-theme-toggle').click();document.querySelector('#theme-menu [data-theme-id=dark]').click();document.getElementById('btn-settings').click();document.querySelector('#settings-modal [data-tab=general]').click();document.getElementById('general-settings-category-generation').click()");
        await app.waitFor("document.getElementById('settings-modal').getAnimations({subtree:true}).every(a=>a.playState!=='running'||a.effect?.getComputedTiming().iterations===Infinity)");
        const colors = await app.evaluate("(()=>{const style=getComputedStyle(document.getElementById('general-settings-category-generation'));return {color:style.color,bg:style.backgroundColor,panel:getComputedStyle(document.querySelector('#settings-modal .modal-panel')).backgroundColor,overlay:getComputedStyle(document.getElementById('settings-modal')).backgroundColor,page:getComputedStyle(document.body).backgroundColor}})()");
        const panel = composite(parseColor(colors.panel), composite(parseColor(colors.overlay), parseColor(colors.page)));
        assert.ok(contrastRatio(parseColor(colors.color), composite(parseColor(colors.bg), panel)) >= 4.5, 'dark selected category stays readable');
        assert.equal(await app.evaluate("[...document.querySelectorAll('#general-settings label[for]')].every(label=>Boolean(label.control))"), true, 'general settings labels target existing controls');
        if (await app.evaluate("CSS.supports('appearance: base-select') && CSS.supports('selector(select:open)')")) {
            const select = "document.querySelector('#setting-connection-line-type')";
            await app.evaluate(`document.getElementById('general-settings-category-canvas').click();${select}.focus()`);
            const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 };
            const openPicker = async () => {
                await app.send('Input.dispatchKeyEvent', { type: 'keyDown', ...space, text: ' ' });
                await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...space });
                await app.waitFor(`${select}.matches(':open')`);
            };
            await openPicker();
            const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
            await app.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...tab });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...tab });
            assert.ok(await app.evaluate("document.activeElement.closest('#settings-body') !== null"), 'Tab from a native picker remains in the form');
            await app.evaluate(`${select}.focus()`);
            if (!await app.evaluate(`${select}.matches(':open')`)) await openPicker();
            const escape = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
            await app.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...escape });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', ...escape });
            await app.waitFor(`!${select}.matches(':open') && document.activeElement === ${select} && ${select}.value === 'bezier'`);
            assert.equal(await app.evaluate("document.querySelector('#settings-modal').classList.contains('hidden')"), false);
            await app.evaluate("document.getElementById('general-settings-category-generation').click()");
        }
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1120, height: 600, deviceScaleFactor: 1, mobile: false });
        await app.evaluate("document.getElementById('settings-body').scrollTop=99999");
        const sticky = await app.evaluate("(()=>{const body=document.getElementById('settings-body'),nav=document.querySelector('.general-settings-navigation');return {scrolled:body.scrollTop>0,visible:nav.getBoundingClientRect().top>=body.getBoundingClientRect().top-1,background:getComputedStyle(nav).backgroundColor}})()");
        assert.equal(sticky.scrolled, true, 'fixture exercises a genuinely scrolled page');
        assert.equal(sticky.visible, true, 'category navigation remains reachable while scrolling');
        assert.equal(parseColor(sticky.background)[3], 1, 'sticky navigation must not show scrolling form text through it');
        await app.evaluate("document.querySelector('#settings-modal [data-tab=api]').click()");
        assert.equal(await app.evaluate("document.getElementById('settings-body').scrollTop"), 0);
        await app.evaluate("document.querySelector('#settings-modal [data-tab=general]').click();document.getElementById('settings-body').scrollTop=99999;document.getElementById('general-settings-category-advanced').click()");
        assert.equal(await app.evaluate("document.getElementById('settings-body').scrollTop"), 0, 'category changes start at their own heading');
        await app.evaluate("document.getElementById('settings-tab-button-general').focus();document.getElementById('settings-tab-button-general').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}))");
        assert.equal(await app.evaluate("document.activeElement.id"), 'settings-tab-button-proxy');
        assert.equal(await app.evaluate("document.getElementById('settings-tab-button-proxy').getAttribute('aria-selected')"), 'true');
        await app.evaluate("document.querySelector('#settings-modal [data-tab=api]').click();document.getElementById('btn-api-settings-help').click()");
        await app.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 842, deviceScaleFactor: 1, mobile: false });
        const help = await app.evaluate("(()=>{const body=document.querySelector('#api-settings-help-dialog .api-settings-help-body');return {text:body.textContent,fits:body.scrollWidth<=body.clientWidth+1}})()");
        assert.doesNotMatch(help.text, /常规设置\s*>\s*安全|允许内网\s*\/\s*本地/);
        assert.match(help.text, /代理设置/);
        assert.match(help.text, /可选用.*调用成功/);
        assert.match(help.text, /批量管理/);
        assert.match(help.text, /恢复原任务/);
        assert.equal(help.fits, true, 'help text remains readable without sideways scrolling');
    });
});

test('an automatically saved new workflow has a Chinese untitled name instead of an unsaved status', { timeout: 45000 }, async () => {
    await withAppBrowser(emptySession, async app => {
        assert.equal(await app.evaluate("document.getElementById('toolbar-workflow-name').textContent"), '未命名工作流');
        const names = await app.evaluate("fetch('/api/workflows').then(r=>r.json()).then(data=>data.workflows)");
        assert.ok(names.includes('未命名工作流'));
    });
});

test('empty canvas exposes creation actions with a dismissible toolbar, then hides guidance after adding a node', { timeout: 45000 }, async () => {
    await withAppBrowser(emptySession, async app => {
        assert.equal(await app.evaluate("document.getElementById('canvas-empty-state')?.hidden"), false);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 1 });
        await app.waitFor("document.getElementById('toolbar').getBoundingClientRect().top >= -1");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 500 });
        await app.waitFor("document.getElementById('toolbar').getBoundingClientRect().bottom <= 1");
        await app.evaluate("document.getElementById('canvas-add-first-node').click()");
        await app.waitFor("Boolean(document.querySelector('.node-picker-panel'))");
        await app.evaluate("document.querySelector('.node-picker-result[data-type=Text]').click()");
        await app.waitFor("document.getElementById('canvas-empty-state').hidden");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 1);
        await app.evaluate("document.getElementById('btn-help').click()");
        const help = await app.evaluate("document.getElementById('help-panel-content').innerText");
        assert.match(help, /添加节点\s+画布右键 \/ Alt \+ N/);
        assert.match(help, /运行整个工作流\s+画布获得焦点后 Ctrl \+ Enter/);
    });
});

test('missing image model offers configuration before generation can clear results or start a run', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...emptySession, nodes: [
        { id: 'needs-model', type: 'ImageGenerate', x: 80, y: 40, width: 360, prompt: '保留这个草稿' }
    ] }, async app => {
        await app.evaluate("document.querySelector('#needs-model .image-first-placeholder').click()");
        await app.waitFor("document.getElementById('image-parameter-panel')?.hidden===false");
        assert.equal(await app.evaluate("document.querySelector('[data-parameter-action=generate]').disabled"), true);
        assert.match(await app.evaluate("document.getElementById('image-parameter-panel').innerText"), /配置生图模型/);
        await app.evaluate("document.querySelector('[data-parameter-action=configure-model]').click()");
        await app.waitFor("!document.getElementById('settings-modal').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.getElementById('needs-model-prompt').value"), '保留这个草稿');
        assert.equal(await app.evaluate("document.getElementById('modal-error').classList.contains('active')"), false);
    });
});

test('model setup from the empty canvas reveals catalog and manual entry after adding a provider', { timeout: 45000 }, async () => {
    await withAppBrowser(emptySession, async app => {
        await app.evaluate("document.getElementById('canvas-configure-models').click()");
        await app.waitFor("document.getElementById('btn-add-provider').checkVisibility()");
        assert.match(await app.evaluate("document.getElementById('provider-connection').innerText"), /添加供应商/);
        assert.equal(await app.evaluate("!!document.getElementById('btn-add-model')?.checkVisibility()"), false);
        assert.equal(await app.evaluate("document.querySelectorAll('.model-config-card').length"), 0);
        assert.equal(await app.evaluate("document.querySelector('#settings-api-guide, #btn-check-model-config, #settings-api-status')"), null);
        assert.equal(await app.evaluate("Boolean(document.getElementById('btn-api-settings-help'))"), true);
        await app.evaluate("document.getElementById('btn-add-provider').click()");
        assert.equal(await app.evaluate("document.querySelector('.card-btn-fetch-models').checkVisibility()"), true);
        assert.equal(await app.evaluate("document.getElementById('btn-add-model').checkVisibility()"), true);
        assert.match(await app.evaluate("document.getElementById('provider-connection').innerText"), /获取模型列表[\s\S]*手动添加/);
        await app.evaluate("document.getElementById('btn-add-model').click()");
        assert.match(await app.evaluate("document.querySelector('#provider-connection output').textContent"), /地址/);
    });
});

test('small windows retain an identifiable editing target beside the assistant without moving the canvas', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...emptySession, nodes: [
        { id: 'target', type: 'ImageGenerate', x: 80, y: 40, width: 360, prompt: '保留提示词' }
    ] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
        await app.evaluate("document.querySelector('#target .image-first-placeholder').click()");
        const before = await app.evaluate("document.getElementById('nodes-layer').style.transform");
        await app.evaluate("document.getElementById('btn-prompt-agent').click()");
        await app.waitFor("document.getElementById('prompt-agent-panel').classList.contains('active')");
        assert.match(await app.evaluate("document.querySelector('.image-parameter-context')?.innerText || ''"), /图片生成/);
        assert.equal(await app.evaluate("document.getElementById('nodes-layer').style.transform"), before);
        assert.equal(await app.evaluate("document.getElementById('target-prompt').value"), '保留提示词');
        const bounds = await app.evaluate("(() => { const c=document.getElementById('canvas-container').getBoundingClientRect(),a=document.getElementById('prompt-agent-panel').getBoundingClientRect();return {canvasRight:c.right,agentLeft:a.left};})()");
        assert.ok(bounds.canvasRight <= bounds.agentLeft, 'assistant has reserved space instead of covering the canvas');
        await app.evaluate("document.getElementById('prompt-agent-resize').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}))");
        await app.waitFor("document.getElementById('image-parameter-panel').getBoundingClientRect().width>=280");
        for (const width of [900, 480]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 720, deviceScaleFactor: 1, mobile: false });
            await app.waitFor("document.getElementById('image-parameter-panel').getBoundingClientRect().width>=280");
            await app.evaluate("document.getElementById('image-parameter-panel').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
            assert.equal(await app.evaluate("document.getElementById('target-prompt').value"), '保留提示词');
        }
    });
});

test('assistant starting examples keep drafts local and important controls readable across seven themes', { timeout: 45000 }, async () => {
    await withAppBrowser(emptySession, async app => {
        await app.evaluate("document.getElementById('btn-prompt-agent').click()");
        await app.waitFor("Boolean(document.querySelector('.prompt-agent-empty button'))");
        for (const theme of ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink']) {
            await app.evaluate(`document.documentElement.dataset.appTheme=${JSON.stringify(theme)}`);
            const sizes = await app.evaluate("[...document.querySelectorAll('.prompt-agent-model-label,.prompt-agent-model-hint,.prompt-agent-empty button')].map(el=>parseFloat(getComputedStyle(el).fontSize))");
            assert.ok(sizes.length >= 5 && sizes.every(size => size >= 13), theme);
        }
        await app.evaluate("document.querySelector('.prompt-agent-empty button').click()");
        assert.match(await app.evaluate("document.getElementById('prompt-agent-input').value"), /陶瓷杯/);
        assert.equal(await app.evaluate("document.querySelectorAll('.prompt-agent-message-user').length"), 0, 'example does not send a request');
        await app.evaluate("document.getElementById('prompt-agent-input').value='我已有的草稿';document.querySelectorAll('.prompt-agent-empty button')[1].click()");
        assert.match(await app.evaluate("document.getElementById('prompt-agent-input').value"), /^我已有的草稿\n\n.*人物肖像.*先预览方案。$/);
        assert.equal(await app.evaluate("document.querySelectorAll('.prompt-agent-message-user').length"), 0, 'appending an example remains local');
    });
});
