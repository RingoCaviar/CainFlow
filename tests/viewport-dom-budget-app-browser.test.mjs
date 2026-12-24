import test from 'node:test';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import assert from 'node:assert/strict';
import { reloadAppBrowser, withAppBrowser } from './helpers/model-browser.mjs';

test('an offscreen generator can run, save its output and show it when back in view', { timeout: 45000 }, async () => {
    const prompt = 'offscreen execution';
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        models: [{ id: 'image', modelId: 'image', protocol: 'openai', taskType: 'image', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        nodes: [{ id: 'offscreen-generator', type: 'ImageGenerate', x: 4000, y: 100, prompt, apiConfigId: 'image', providerId: 'p' }],
        connections: []
    }, async app => {
        await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `
            window.generationPrompts = [];
            const nativeFetch = window.fetch;
            window.fetch = async (url, options = {}) => {
                if (String(url) === '/proxy' && options.body) {
                    generationPrompts.push(JSON.parse(options.body).prompt);
                    return Response.json({ data: [{ b64_json: '${png}' }] });
                }
                return nativeFetch(url, options);
            };
        ` });
        await reloadAppBrowser(app);
        await app.waitFor("document.getElementById('offscreen-generator')?.dataset.renderProjection === 'shell'");
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.getElementById('offscreen-generator').classList.contains('completed') && document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('generationPrompts'), [prompt]);
        await app.waitFor(`fetch('/api/storage/documents/session').then(response => response.json())
            .then(({ value }) => value.nodes.find(node => node.id === 'offscreen-generator')?.mediaAssetKeys?.length === 1)`);
        await reloadAppBrowser(app);
        await app.waitFor("document.getElementById('offscreen-generator')?.dataset.renderProjection === 'shell'");
        await app.evaluate(`(() => {
            const minus = document.querySelector('#canvas-navigation [data-nav="minus"]');
            for (let step = 0; step < 20; step++) minus.click();
        })()`);
        await app.waitFor(`document.getElementById('zoom-level').textContent === '10%' &&
            document.getElementById('offscreen-generator').dataset.renderProjection === 'full' &&
            document.querySelector('#offscreen-generator .image-node-result-preview img')?.naturalWidth > 0`);
        assert.deepEqual(await app.evaluate('generationPrompts'), [], 'returning to the node does not generate again');
    });
});

test('zooming out to ten percent keeps onscreen node content visible', { timeout: 45000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        nodes: [{ id: 'zoom-note', type: 'Text', x: 100, y: 100, text: '画布缩小时仍显示' }],
        connections: []
    }, async app => {
        await app.evaluate(`(() => {
            const minus = document.querySelector('#canvas-navigation [data-nav="minus"]');
            for (let step = 0; step < 20; step++) minus.click();
        })()`);
        await app.waitFor("document.getElementById('zoom-level').textContent === '10%'");
        const content = await app.evaluate(`(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const body = document.querySelector('#zoom-note .node-body');
            return { projection: body.closest('.node').dataset.renderProjection,
                visibility: getComputedStyle(body).visibility, contentVisibility: getComputedStyle(body).contentVisibility };
        })()`);
        assert.deepEqual(content, { projection: 'full', visibility: 'visible', contentVisibility: 'visible' });
    });
});

test('panning a distant node into view restores its content while the mouse is still held', { timeout: 30000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        nodes: [{ id: 'pan-reentry', type: 'Text', x: 4000, y: 100, text: '平移时恢复' }],
        connections: []
    }, async app => {
        await app.waitFor("document.getElementById('pan-reentry')?.dataset.renderProjection === 'shell'");
        await app.evaluate(`(() => {
            const canvas = document.getElementById('canvas-container');
            const area = canvas.getBoundingClientRect();
            const node = document.getElementById('pan-reentry').getBoundingClientRect();
            const clientX = area.left + area.width / 2, clientY = area.top + area.height / 2;
            canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 1, buttons: 4, clientX, clientY }));
            canvas.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, buttons: 4,
                clientX: clientX + area.left + area.width / 4 - node.left,
                clientY: clientY + area.top + area.height / 4 - node.top }));
        })()`);
        try {
            await app.waitFor(`(() => {
                const node = document.getElementById('pan-reentry');
                return document.getElementById('canvas-container').classList.contains('is-panning') &&
                    node.dataset.renderProjection === 'full' &&
                    getComputedStyle(node.querySelector('.node-body')).contentVisibility === 'visible';
            })()`);
        } finally {
            await app.evaluate(`document.getElementById('canvas-container').dispatchEvent(
                new MouseEvent('mouseup', { bubbles: true, button: 1, buttons: 0 }))`);
        }
    });
});

test('the public viewport preserves identical DOM while real transforms, theme metrics and projection intents still update', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [],
        models: [{ id: 'chat', modelId: 'chat', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://controlled.test', apikey: 'test' }] }, async app => {
        await app.evaluate(`(async()=>{
            const {createViewportApi}=await import('/js/canvas/viewport.js');
            const canvasContainer=document.createElement('div'),nodesLayer=document.createElement('div'),zoomLevel=document.createElement('span');
            const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),connectionsGroup=document.createElementNS(svg.namespaceURI,'g'),originAxes=document.createElementNS(svg.namespaceURI,'g');
            canvasContainer.style.setProperty('--canvas-dot-spacing','31px');
            svg.append(connectionsGroup,originAxes);canvasContainer.append(nodesLayer,svg,zoomLevel);document.body.append(canvasContainer);
            const state={canvas:{x:23,y:-17,zoom:1}},intents=[],events=[];
            document.addEventListener('cainflow:canvas-transform',event=>events.push(event.detail));
            const api=createViewportApi({state,elements:{canvasContainer,nodesLayer,connectionsGroup,originAxes,zoomLevel},scheduleConnectionRefresh:options=>intents.push(options),updateAllConnections(){throw new Error('scheduled projection is the configured public intent path')}});
            const observer=new MutationObserver(()=>{});observer.observe(canvasContainer,{attributes:true,childList:true,characterData:true,subtree:true,attributeOldValue:true});
            const snapshot=()=>({nodeTransform:nodesLayer.style.transform,origin:nodesLayer.style.transformOrigin,zoom:nodesLayer.style.getPropertyValue('--canvas-zoom'),connections:connectionsGroup.getAttribute('transform'),axes:originAxes.getAttribute('transform'),spacing:canvasContainer.style.getPropertyValue('--canvas-dot-spacing-scaled'),offsetX:canvasContainer.style.getPropertyValue('--canvas-dot-offset-x'),offsetY:canvasContainer.style.getPropertyValue('--canvas-dot-offset-y'),label:zoomLevel.textContent});
            window.viewportBudget={api,state,intents,events,observer,canvasContainer,nodesLayer,zoomLevel,snapshot};
            api.updateCanvasTransform();observer.takeRecords();
            viewportBudget.originalLabel=zoomLevel.firstChild;
        })()`);
        assert.deepEqual(await app.evaluate('(()=>{viewportBudget.api.updateCanvasTransform();return viewportBudget.observer.takeRecords().map(record=>[record.type,record.attributeName])})()'), [], 'repeating the same transform must not write any style, SVG attribute or text');
        assert.deepEqual(await app.evaluate('viewportBudget.snapshot()'), {
            nodeTransform: 'translate(23px, -17px) scale(1)', origin: '0px 0px', zoom: '1',
            connections: 'translate(23, -17) scale(1)', axes: 'translate(23, -17) scale(1)',
            spacing: '31px', offsetX: '23px', offsetY: '-17px', label: '100%'
        });
        assert.deepEqual(await app.evaluate('({events:viewportBudget.events,intents:viewportBudget.intents.length})'), {
            events: [{ x: 23, y: -17, zoom: 1 }, { x: 23, y: -17, zoom: 1 }], intents: 2
        }, 'unchanged presentation must not suppress the event or connection projection contract');

        await app.evaluate('viewportBudget.state.canvas.x=91;viewportBudget.state.canvas.y=42;viewportBudget.api.updateCanvasTransform({forceConnections:true,immediateConnections:true,settleConnections:true,connectionRefreshReason:"public-pan"})');
        assert.equal(await app.evaluate('viewportBudget.zoomLevel.firstChild===viewportBudget.originalLabel'), true, 'panning preserves the original zoom label text node');
        assert.deepEqual(await app.evaluate('viewportBudget.snapshot()'), {
            nodeTransform: 'translate(91px, 42px) scale(1)', origin: '0px 0px', zoom: '1',
            connections: 'translate(91, 42) scale(1)', axes: 'translate(91, 42) scale(1)',
            spacing: '31px', offsetX: '91px', offsetY: '42px', label: '100%'
        });
        assert.deepEqual(await app.evaluate('viewportBudget.intents.at(-1)'), { force: true, immediate: true, settle: true, reason: 'public-pan' });

        await app.evaluate('viewportBudget.state.canvas.zoom=.5;viewportBudget.api.updateCanvasTransform()');
        assert.deepEqual(await app.evaluate('viewportBudget.snapshot()'), {
            nodeTransform: 'translate(91px, 42px) scale(0.5)', origin: '0px 0px', zoom: '0.5',
            connections: 'translate(91, 42) scale(0.5)', axes: 'translate(91, 42) scale(0.5)',
            spacing: '15.5px', offsetX: '91px', offsetY: '42px', label: '50%'
        });
        assert.deepEqual(await app.evaluate('viewportBudget.events.at(-1)'), { x: 91, y: 42, zoom: .5 });

        const beforeTheme = await app.evaluate('({events:viewportBudget.events.length,intents:viewportBudget.intents.length})');
        await app.evaluate('viewportBudget.canvasContainer.style.setProperty("--canvas-dot-spacing","40px");viewportBudget.api.refreshCanvasThemeMetrics();viewportBudget.api.updateCanvasTransform({dispatchTransformEvent:false,updateConnections:false})');
        assert.equal(await app.evaluate('viewportBudget.snapshot().spacing'), '20px', 'a changed theme metric refreshes the real grid spacing at the current zoom');
        assert.deepEqual(await app.evaluate('({events:viewportBudget.events.length,intents:viewportBudget.intents.length})'), beforeTheme, 'the existing explicit event and projection opt-outs remain intact');
    });
});

test('offscreen shells skip their own paint, not only their body', { timeout: 30000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        nodes: [
            { id: 'painted-shell', type: 'Text', x: 100, y: 100, text: '可见节点' },
            { id: 'skipped-shell', type: 'Text', x: 6000, y: 100, text: '离屏节点' }
        ],
        connections: []
    }, async app => {
        await app.waitFor(`document.getElementById('skipped-shell')?.dataset.renderProjection === 'shell' &&
            document.getElementById('painted-shell')?.dataset.renderProjection === 'full'`);
        assert.deepEqual(await app.evaluate(`(() => {
            const offscreen = document.getElementById('skipped-shell');
            const onscreen = document.getElementById('painted-shell');
            return {
                offscreenShell: getComputedStyle(offscreen).contentVisibility,
                onscreenShell: getComputedStyle(onscreen).contentVisibility
            };
        })()`), {
            offscreenShell: 'hidden',
            onscreenShell: 'visible'
        }, 'the skipped projection must cover the card shell, not only its body');
    });
});
