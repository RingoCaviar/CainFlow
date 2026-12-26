import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const types = ['ImageGenerate', 'ImageImport', 'ImagePreview', 'ImageResize', 'ColorReset', 'ImageCompare', 'ImageMerge', 'ImageSave', 'CameraControl'];
const reference = { id: 'image-edge', from: { nodeId: 'image-1', port: 'image' }, to: { nodeId: 'image-0', port: 'referenceImages' }, type: 'image', order: 0 };
const cameraReference = { id: 'camera-reference', from: reference.from, to: { nodeId: 'image-8', port: 'image' }, type: 'image' };
const session = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        ...types.map((type, index) => ({ collapsed: true, height: 40, collapsedExpandedHeight: 350, id: `image-${index}`, type, x: 500, y: 20, width: 320,
            ...(type === 'ImageSave' ? { customTitle: '保存成品' } : {}),
            ...(type === 'ImageGenerate' ? { apiConfigId: 'image', providerId: 'p', prompt: 'preserved local draft', generationCount: 1 } : {}) })),
        { id: 'text-source', type: 'Text', x: 80, y: 20, text: 'effective upstream prompt', collapsed: true, height: 35, collapsedExpandedHeight: 240 }
    ],
    connections: [reference, cameraReference, { id: 'prompt-edge', from: { nodeId: 'text-source', port: 'text' }, to: { nodeId: 'image-0', port: 'prompt' }, type: 'text' }]
};

async function open(app, id) {
    await app.evaluate(`document.getElementById('${id}').click()`);
    await app.waitFor(`document.getElementById('image-parameter-panel')?.dataset.nodeId==='${id}'&&!document.getElementById('image-parameter-panel').hidden`);
}

const settle = app => app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');

async function clickAt(app, point, clickCount = 1) {
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount });
}

test('parameter popup supports keyboard entry, named controls and visible batch count', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [session.nodes[0]], connections: [] }, async app => {
        await open(app, 'image-0');
        await settle(app);
        const key = async (key, code, windowsVirtualKeyCode) => {
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
        };
        const axName = async selector => {
            const { root } = await app.send('DOM.getDocument', {});
            const { nodeId } = await app.send('DOM.querySelector', { nodeId: root.nodeId, selector });
            const { nodes } = await app.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
            return nodes[0]?.name?.value;
        };
        await app.evaluate("document.querySelector('.image-parameter-settings-entry').focus()");
        await key('Enter', 'Enter', 13);
        await app.waitFor("document.querySelector('.image-parameter-settings-popup').matches(':popover-open')");
        assert.ok(await app.evaluate("document.activeElement.closest('.image-parameter-settings-popup') !== null"), 'keyboard entry moves focus into the popup');
        assert.ok(await app.evaluate("document.activeElement.checkVisibility({checkOpacity:true}) && document.activeElement.getBoundingClientRect().width > 0"), 'keyboard entry focuses a visible control');
        await key('Tab', 'Tab', 9);
        assert.ok(await app.evaluate("document.activeElement.checkVisibility({checkOpacity:true})"), 'Tab leaves the short form through a visible control');
        assert.ok(await app.evaluate("!document.activeElement.matches('.node-select-native')"), 'Tab skips hidden native selects');
        assert.equal(await axName('#image-0-resolution + .node-select .image-size-choices'), '分辨率');
        const sizeButton = '#image-0-resolution + .node-select .image-size-choices button:not([aria-pressed="true"]):not(:disabled)';
        await app.evaluate(`document.querySelector('${sizeButton}').click()`);
        await app.waitFor("document.querySelector('#image-0-resolution + .node-select [aria-pressed=true]').dataset.value===document.getElementById('image-0-resolution').value");
        assert.equal(await axName('#image-0-generation-count'), '生成次数');
        await app.evaluate("document.querySelector('[data-parameter-group-toggle=more]').click()");
        assert.match(await axName('#image-0-quality + .node-select .node-select-trigger'), /质量/);
        await app.evaluate("document.querySelector('#image-0-quality + .node-select .node-select-trigger').focus()");
        await key('ArrowDown', 'ArrowDown', 40);
        await key('End', 'End', 35);
        const picked = await app.evaluate("document.activeElement.dataset.value");
        assert.ok(picked);
        await key('Enter', 'Enter', 13);
        assert.equal(await app.evaluate("document.getElementById('image-0-quality').value"), picked);
        assert.ok(await app.evaluate("document.activeElement.matches('#image-0-quality + .node-select .node-select-trigger') && document.querySelector('.image-parameter-settings-popup').matches(':popover-open')"));

        assert.match(await axName('#image-0-moderation + .node-select .node-select-trigger'), /内容审核/);
        assert.match(await axName('#image-0-background + .node-select .node-select-trigger'), /背景/);
        await app.evaluate("document.querySelector('#image-parameter-panel .image-system-rules summary').click()");
        assert.equal(await axName('#image-0-param-systemPrompt'), '系统提示词');
        await app.evaluate("document.querySelector('.generation-count-btn[data-delta=\"1\"]').click()");
        await key('Escape', 'Escape', 27);
        assert.ok(await app.evaluate("document.activeElement.matches('.image-parameter-more-entry')"), 'Escape restores the independent More opener');
        const action = '#image-parameter-panel [data-parameter-action=generate]';
        assert.equal(await app.evaluate(`document.querySelector('${action}').textContent`), '生成 ×2');
        await app.evaluate("document.querySelector('.image-parameter-settings-entry').click();document.querySelector('.generation-count-btn[data-delta=\"-1\"]').click()");
        assert.equal(await app.evaluate(`document.querySelector('${action}').textContent`), '生成');
        await key('Escape', 'Escape', 27);
        await app.evaluate("document.querySelector('.image-parameter-model-entry').focus()");
        await key('Enter', 'Enter', 13);
        const selected = selector => app.evaluate(`(() => {
            const control = document.activeElement;
            return control.matches(${JSON.stringify(selector)}) && control.getBoundingClientRect().width > 0
                && getComputedStyle(control).outlineStyle !== 'none';
        })()`);
        const details = '#image-0-model-picker';
        assert.ok(await selected(details + ' summary'), 'the keyboard menu focuses its visible model summary');
        await key('Enter', 'Enter', 13);
        await key('Tab', 'Tab', 9);
        assert.ok(await selected(details + ' [data-site=p]'), 'Tab reaches the active provider');
        await key('ArrowRight', 'ArrowRight', 39);
        assert.ok(await selected(details + ' [data-choice=image]'), 'Right reaches its selected model');
        await key('Escape', 'Escape', 27);
        assert.ok(await selected(details + ' summary'));
        await key('Escape', 'Escape', 27);
        assert.ok(await selected('.image-parameter-model-entry'));
    });
});

test('unselected text cards can be clicked and dragged from the top of the card at 50% zoom', { timeout: 30000 }, async () => {
    const nodes = [
        { id: 'click-text', type: 'Text', x: 80, y: 180, width: 260, height: 190, text: 'Click fixture' },
        { id: 'drag-text', type: 'Text', x: 420, y: 180, width: 260, height: 190, text: 'Drag fixture' }
    ];
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes, connections: [] }, async app => {
        await app.evaluate(`document.querySelector('#canvas-navigation [data-zoom="0.5"]').click()`);
        await settle(app);
        const titlePoint = id => app.evaluate(`(() => {
            const card = document.getElementById('${id}');
            const rect = card.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + 8 };
        })()`);
        const mouse = (type, point, buttons) => app.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1, buttons });
        const selection = () => app.evaluate("[...document.querySelectorAll('#nodes-layer > .node.selected')].map(node => node.id)");
        assert.deepEqual(await selection(), []);

        const click = await titlePoint('click-text');
        await mouse('mousePressed', click, 1);
        await mouse('mouseReleased', click, 0);
        assert.deepEqual(await selection(), ['click-text'], 'a direct click at the top selects the node');

        const start = await titlePoint('drag-text');
        const end = { x: start.x + 40, y: start.y + 32 };
        await mouse('mousePressed', start, 1);
        await mouse('mouseMoved', end, 1);
        await mouse('mouseReleased', end, 0);
        assert.deepEqual(await selection(), ['drag-text']);
        assert.deepEqual(await app.evaluate("[document.getElementById('drag-text').style.left, document.getElementById('drag-text').style.top]"), ['500px', '244px']);
    });
});

test('text cards select on a single click, edit on a double click and keep internal clicks in the editor', { timeout: 30000 }, async () => {
    const nodes = [
        { id: 'text-card', type: 'Text', x: 80, y: 80, width: 260, height: 190, text: 'original draft' },
        { id: 'other-card', type: 'Text', x: 420, y: 80, width: 260, height: 190, text: 'other draft' }
    ];
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes, connections: [] }, async app => {
        const mouse = (type, point, extra = {}) => app.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1, ...extra });
        const edge = id => app.evaluate(`(() => {
            const card = document.getElementById('${id}').getBoundingClientRect();
            return { x: card.left + 4, y: card.top + 48 };
        })()`);
        const otherEdge = await edge('other-card');
        await mouse('mousePressed', otherEdge);
        await mouse('mouseReleased', otherEdge);
        const selectedNodes = () => app.evaluate("[...document.querySelectorAll('#nodes-layer > .node.selected')].map(node => node.id)");
        assert.deepEqual(await selectedNodes(), ['other-card']);

        const textPoint = await app.evaluate(`(() => {
            const input = document.getElementById('text-card-text');
            const bounds = input.getBoundingClientRect();
            const styles = getComputedStyle(input);
            return { x: bounds.left + parseFloat(styles.paddingLeft) + 2, y: bounds.top + parseFloat(styles.paddingTop) + 8 };
        })()`);
        await mouse('mouseMoved', textPoint, { button: 'none' });
        const headerVisible = () => app.evaluate("document.querySelector('#text-card > .node-header').checkVisibility()");
        assert.equal(await headerVisible(), false, 'hover keeps the unselected title hidden');
        assert.equal(await app.evaluate("document.querySelector('#text-card .node-delete').checkVisibility({ checkVisibilityCSS: true })"), false, 'node actions remain hidden until selected');
        await mouse('mousePressed', textPoint);
        await mouse('mouseReleased', textPoint);
        assert.deepEqual(await selectedNodes(), ['text-card'], 'one click selects the text node');
        assert.notEqual(await app.evaluate('document.activeElement.id'), 'text-card-text', 'one body click stays in preview');
        assert.equal(await headerVisible(), true, 'the selected card shows its drag title');
        await mouse('mousePressed', textPoint, { clickCount: 2 });
        await mouse('mouseReleased', textPoint, { clickCount: 2 });
        assert.equal(await app.evaluate('document.activeElement.id'), 'text-card-text', 'double click enters editing');

        // Observe every selection call: reselecting the same node also violates the editing boundary.
        await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { registry } = await bootstrapCainFlowApp();
            const original = registry.imageFirstCanvasApi.selectionChanged;
            window.textSelectionEvents = 0;
            registry.imageFirstCanvasApi.selectionChanged = (...args) => {
                window.textSelectionEvents++;
                return original(...args);
            };
        })()`);
        await mouse('mousePressed', textPoint);
        await mouse('mouseReleased', textPoint);
        assert.equal(await app.evaluate('document.activeElement.id'), 'text-card-text', 'an editor click keeps the caret active');
        await mouse('mousePressed', textPoint, { clickCount: 2 });
        await mouse('mouseReleased', textPoint, { clickCount: 2 });
        assert.ok(await app.evaluate('document.activeElement.selectionEnd > document.activeElement.selectionStart'), 'double click while editing retains native word selection');
        const insidePadding = await edge('text-card');
        await mouse('mousePressed', insidePadding);
        await mouse('mouseReleased', insidePadding);
        assert.equal(await app.evaluate('document.activeElement.id'), 'text-card-text', 'internal card padding does not exit editing');
        assert.equal(await app.evaluate('window.textSelectionEvents'), 0, 'internal clicks do not reselect the node');

        const end = { x: textPoint.x + 45, y: textPoint.y };
        const originalPosition = await app.evaluate("document.getElementById('text-card').style.left");
        await mouse('mousePressed', textPoint);
        await mouse('mouseMoved', end, { buttons: 1 });
        await mouse('mouseReleased', end);
        assert.ok(await app.evaluate('document.activeElement.selectionEnd > document.activeElement.selectionStart'), 'dragging in the editor selects text');
        assert.equal(await app.evaluate("document.getElementById('text-card').style.left"), originalPosition);
        await app.send('Input.insertText', { text: '输入成功' });
        assert.match(await app.evaluate('document.activeElement.value'), /输入成功/);
        await app.waitFor("fetch('/api/storage/documents/session').then(r => r.json()).then(r => r.value?.nodes.find(node => node.id === 'text-card')?.text.includes('输入成功'))");

        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        assert.equal(await app.evaluate('document.activeElement.id'), 'text-card');
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        const title = await app.evaluate(`(() => {
            const card = document.querySelector('#text-card > .node-header').getBoundingClientRect();
            return { x: card.left + 50, y: card.top + card.height / 2 };
        })()`);
        const movedTitle = { x: title.x + 50, y: title.y + 30 };
        await mouse('mousePressed', title);
        await mouse('mouseMoved', movedTitle, { buttons: 1 });
        await mouse('mouseReleased', movedTitle);
        assert.deepEqual(await selectedNodes(), ['text-card']);
        assert.notEqual(await app.evaluate("document.getElementById('text-card').style.left"), originalPosition, 'dragging the title moves the node');

        await app.evaluate("document.getElementById('text-card').focus()");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F2', code: 'F2' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F2', code: 'F2' });
        assert.equal(await app.evaluate('document.activeElement.id'), 'text-card-text', 'F2 reenters editing');
        await mouse('mousePressed', otherEdge);
        await mouse('mouseReleased', otherEdge);
        assert.deepEqual(await selectedNodes(), ['other-card'], 'an external click can select another node');
        assert.notEqual(await app.evaluate('document.activeElement.id'), 'text-card-text', 'an external click exits editing');
    });
});

test('text cards preserve their reading scroll position when selected', { timeout: 30000 }, async () => {
    const text = Array.from({ length: 100 }, (_, index) => `Line ${index + 1}: long text for scrolling`).join('\n');
    const node = { id: 'scroll-text', type: 'Text', x: 80, y: 80, width: 260, height: 190, userResized: true, text };
    const other = { id: 'other-scroll-text', type: 'Text', x: 420, y: 80, width: 260, height: 190, text: 'Other node' };
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [node, other], connections: [] }, async app => {
        const cardPoint = (id, inset) => app.evaluate(`(() => {
            const rect = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
            return { x: rect.left + ${inset}, y: rect.top + 65 };
        })()`);
        const scrollTop = () => app.evaluate("document.getElementById('scroll-text-text').scrollTop");
        for (const [surface, inset] of [['body', 50], ['edge', 4]]) {
            await clickAt(app, await cardPoint('other-scroll-text', 50));
            await app.evaluate(`document.getElementById('canvas-container').focus();
                document.getElementById('scroll-text-text').scrollTop = 750;`);
            await settle(app);
            const before = await scrollTop();
            assert.ok(before > 500, 'fixture is scrolled well beyond the first page');
            await clickAt(app, await cardPoint('scroll-text', inset));
            await settle(app);
            assert.equal(await scrollTop(), before, `${surface} selection preserves the text reading position`);
            assert.ok(await app.evaluate("document.getElementById('scroll-text').classList.contains('selected')"));
            assert.equal(await app.evaluate("document.getElementById('nodes-layer').lastElementChild.id"), 'scroll-text', 'selection still brings the node to the front');
            assert.notEqual(await app.evaluate('document.activeElement.id'), 'scroll-text-text', `${surface} selection stays in preview`);
        }
        const beforeTitleClick = await scrollTop();
        const title = await app.evaluate(`(() => {
            const header = document.querySelector('#scroll-text > .node-header');
            if (!header.checkVisibility()) return null;
            const rect = header.getBoundingClientRect();
            return { x: rect.left + 50, y: rect.top + rect.height / 2 };
        })()`);
        assert.ok(title, 'the selected card exposes its title');
        await clickAt(app, title);
        await settle(app);
        assert.equal(await scrollTop(), beforeTitleClick, 'clicking the visible title preserves the reading position');
        assert.ok(await app.evaluate("document.getElementById('scroll-text').classList.contains('selected')"));
        assert.notEqual(await app.evaluate('document.activeElement.id'), 'scroll-text-text');
    });
});

test('text cards only scroll with the wheel while editing', { timeout: 30000 }, async () => {
    const text = Array.from({ length: 100 }, (_, i) => `Line ${i}`).join('\n');
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [{ id: 'wheel-text', type: 'Text', x: 80, y: 80, width: 260, height: 190, userResized: true, text }], connections: [] }, async app => {
        const zoom = () => app.evaluate("document.getElementById('zoom-level').textContent");
        const center = async selector => {
            const point = await app.evaluate(`(() => {
                const target = document.querySelector(${JSON.stringify(selector)});
                if (!target.checkVisibility()) return null;
                const rect = target.getBoundingClientRect();
                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            })()`);
            assert.ok(point, `${selector} must be visible before pointer input`);
            return point;
        };
        const wheel = async (selector = '#wheel-text-text', deltaY = 120) => {
            const point = await center(selector);
            await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY });
            await app.evaluate('new Promise(resolve => setTimeout(resolve, 300))');
        };
        const position = () => app.evaluate("document.getElementById('wheel-text-text').scrollTop");
        const initialZoom = await zoom();
        await wheel();
        assert.equal(await position(), 0, 'idle wheel does not scroll text');
        const readingZoom = await zoom();
        assert.notEqual(readingZoom, initialZoom, 'idle wheel zooms the canvas');
        const editorPoint = await center('#wheel-text-text');
        await clickAt(app, editorPoint);
        await clickAt(app, editorPoint, 2);
        assert.equal(await app.evaluate('document.activeElement.id'), 'wheel-text-text');
        await wheel();
        assert.ok(await position() > 0, 'editing wheel scrolls text');
        for (const [offset, delta] of [[0, -120], [100000, 120]]) {
            await app.evaluate(`document.activeElement.scrollTop = ${offset}`);
            const edge = await position();
            await wheel('#wheel-text-text', delta);
            assert.equal(await position(), edge);
            assert.equal(await zoom(), readingZoom);
        }
        await app.evaluate("document.activeElement.value = 'short'");
        await wheel();
        assert.equal(await zoom(), readingZoom, 'short focused text retains the wheel');
        await wheel('#wheel-text .node-header');
        const headerZoom = await zoom();
        assert.notEqual(headerZoom, readingZoom, 'wheel over title zooms while editor has focus');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        const before = await position();
        await wheel();
        assert.equal(await position(), before, 'leaving editing restores the wheel boundary');
        assert.notEqual(await zoom(), headerZoom);
    });
});

test('text cards show an editing cursor only while editing', { timeout: 30000 }, async () => {
    const node = { id: 'cursor-text', type: 'Text', x: 80, y: 80, width: 260, height: 190, text: 'cursor fixture' };
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [node], connections: [] }, async app => {
        const cursor = () => app.evaluate("getComputedStyle(document.getElementById('cursor-text-text')).cursor");
        assert.equal(await cursor(), 'grab', 'idle text uses the node drag cursor');
        await app.evaluate("document.getElementById('cursor-text').focus()");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
        assert.equal(await cursor(), 'text', 'editing text uses the caret cursor');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        assert.equal(await cursor(), 'grab', 'leaving editing restores the node cursor');
    });
});

test('focused text cards use the full node height with one outer focus ring', { timeout: 30000 }, async () => {
    const text = Array.from({ length: 10 }, (_, index) => `Line ${index + 1}`).join('\n');
    const node = { id: 'tall-text', type: 'Text', x: 80, y: 80, width: 260, height: 300, userResized: true, text };
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [node], connections: [] }, async app => {
        await app.evaluate("document.getElementById('tall-text').focus()");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
        assert.equal(await app.evaluate('document.activeElement.id'), 'tall-text-text');
        const style = await app.evaluate(`(() => {
            const input = document.activeElement;
            const css = getComputedStyle(input);
            const card = getComputedStyle(input.closest('.node'));
            return { editorFrame: [css.outlineStyle, css.borderTopWidth, css.boxShadow],
                cardRing: [card.outlineStyle, card.outlineWidth, card.outlineOffset, card.boxShadow],
                height: input.clientHeight, scrollHeight: input.scrollHeight, value: input.value };
        })()`);
        assert.equal(style.value, text);
        assert.equal(style.height, style.scrollHeight, 'all ten lines fit in a tall card');
        assert.deepEqual(style.cardRing, ['solid', '2px', '0px', 'none']);
        assert.deepEqual(style.editorFrame, ['none', '0px', 'none']);
    });
});

test('text node height remains stable across repeated zero-distance resize gestures', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [{ id: 'stable-text', type: 'Text', x: 80, y: 80, width: 260, height: 190, textareaHeights: {text: 188}, text: 'short text' }], connections: [] }, async app => {
        const heights = await app.evaluate("(async()=>{const node=document.getElementById('stable-text'),heights=[];const click={bubbles:true,button:0,clientX:85,clientY:85};node.dispatchEvent(new MouseEvent('mousedown',click));document.dispatchEvent(new MouseEvent('mouseup',click));const resize={bubbles:true,clientX:300,clientY:300};for(let i=0;i<12;i++){node.querySelector('.node-resize-handle--bottom-right').dispatchEvent(new MouseEvent('mousedown',{...resize,button:0}));document.dispatchEvent(new MouseEvent('mousemove',{...resize,buttons:1}));document.dispatchEvent(new MouseEvent('mouseup',{...resize,button:0}));await new Promise(resolve=>requestAnimationFrame(resolve));heights.push(node.offsetHeight)}return heights})()");
        assert.ok(Math.max(...heights)-Math.min(...heights)<=1, `zero-distance resize grows text node: ${heights.join(',')}`);
    });
});

test('compact editors retain nine node forms, original controls, prompt drafts and ordered connections', { timeout: 60000 }, async () => {
    await withAppBrowser(session, async app => {
        const emptyNames = ['图片生成', '导入', '图片预览', '缩放图片', '复位颜色', '图片对比', '多图合一', '保存成品'];
        for (const [index, name] of emptyNames.entries()) {
            assert.equal(await app.evaluate(`document.querySelector('#image-${index} .image-first-empty-title')?.textContent`), name);
        }
        assert.ok(await app.evaluate("(()=>{const e=document.querySelector('#image-7 .image-first-empty-name'),p=e.parentElement;const r=e.getBoundingClientRect(),s=p.getBoundingClientRect();return Math.abs((r.top+r.bottom-s.top-s.bottom)/2)<1&&getComputedStyle(e).justifyContent==='center'})()"), 'an empty save preview centers its custom node name');
        await app.evaluate("document.querySelector('#image-7 .save-preview-placeholder').textContent='本地视频缓存缺失；请确认后恢复原文件'");
        await settle(app);
        assert.equal(await app.evaluate("document.querySelector('#image-7 .save-preview-placeholder').classList.contains('image-first-empty-name')"), false, 'recovery details remain visible');
        await app.evaluate("document.querySelector('#image-7 .save-preview-placeholder').textContent='无输入图片'");
        await settle(app);
        assert.equal(await app.evaluate("document.querySelector('#image-7 .save-preview-placeholder .image-first-empty-title').textContent"), '保存成品');
        await app.evaluate(`(async()=>{const transfer=new DataTransfer();transfer.items.add(new File([await(await fetch(${JSON.stringify(png)})).blob()],'reference.png',{type:'image/png'}));const input=document.getElementById('image-1-file');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await app.waitFor("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value?.nodes.find(n=>n.id==='image-1')?.mediaAssetKeys?.length===1)");
        assert.ok(await app.evaluate("!!document.querySelector('#image-1-drop img')&&!document.querySelector('#image-1-drop .image-first-empty-name')"), 'an uploaded image replaces the name');
        await app.evaluate("document.querySelector('#canvas-navigation .canvas-zoom-menu>summary').click();document.querySelector('#canvas-navigation [data-zoom=\"0.5\"]').click()");
        const geometry = await app.evaluate("[...document.querySelectorAll('#nodes-layer>.image-first-card')].map(n=>[n.id,n.style.left,n.style.top,n.offsetWidth])");

        const portGroups = await app.evaluate(`(() => [...document.querySelectorAll('#nodes-layer > .image-first-card')].flatMap(node => {
            const card = node.getBoundingClientRect();
            return [...node.querySelectorAll('.node-inputs-section, .node-outputs-section')].flatMap(section => {
                const dots = [...section.querySelectorAll('.port-dot')].filter(dot => dot.getClientRects().length)
                    .map(dot => dot.getBoundingClientRect());
                if (!dots.length) return [];
                const isInput = section.classList.contains('node-inputs-section');
                return [{ id: node.id, vertical: (dots[0].top + dots.at(-1).bottom - card.top - card.bottom) / 2,
                    outwardGaps: dots.map(dot => {
                        const center = (dot.left + dot.right) / 2;
                        return isInput ? card.left - center : center - card.right;
                    }) }];
            });
        }))()`);
        assert.ok(portGroups.length >= 9);
        for (const group of portGroups) {
            assert.ok(Math.abs(group.vertical) < 1, `${group.id} port group is vertically centered`);
            assert.ok(group.outwardGaps.every(gap => gap > 1 && gap < 2.5), `${group.id} ports sit just outside the shell at 50% zoom`);
        }
        const alignment = await app.evaluate(`(()=>{const path=document.querySelector('[data-conn-id=image-edge]'),matrix=path.getScreenCTM();return [[path.getPointAtLength(0).matrixTransform(matrix),document.querySelector('#image-1 .node-port.output .port-dot')],[path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix),document.querySelector('#image-0 .universal-input .port-dot')]].map(([point,dot])=>{const r=dot.getBoundingClientRect();return Math.hypot(point.x-(r.left+r.right)/2,point.y-(r.top+r.bottom)/2)})})()`);
        assert.ok(alignment.every(distance=>distance<1), 'connections follow the centered image ports');
        assert.equal(await app.evaluate("document.querySelectorAll('.node-collapse-btn,.node.collapsed,.node-body.is-collapsed').length"), 0);
        assert.ok(await app.evaluate("(()=>{const n=document.getElementById('text-source'),t=n.querySelector('textarea'),s=getComputedStyle(t),g=getComputedStyle(n.querySelector('.node-glass-bg'));return s.borderTopStyle==='none'&&parseFloat(s.fontSize)>=14&&g.boxShadow==='none'&&g.backgroundColor!=='rgba(0, 0, 0, 0)'})()"), 'text editors share the unframed opaque theme surface and readable type');
        assert.ok(await app.evaluate("(()=>{const n=document.getElementById('text-source'),r=n.getBoundingClientRect(),t=n.querySelector('textarea').getBoundingClientRect();return [...n.querySelectorAll('.port-dot')].every(dot=>{const d=dot.getBoundingClientRect();return Math.abs((d.top+d.bottom-r.top-r.bottom)/2)<1})&&[...n.querySelectorAll('.port-label')].every(label=>!label.checkVisibility())&&Math.abs(t.top-r.top)<=2})()"), 'text ports center on the shell with no label strip above the editable content');
        await app.evaluate("document.querySelector('#text-source .node-header').dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))");
        assert.equal(await app.evaluate("document.querySelector('#text-source .node-body').checkVisibility()"), true);
        await open(app, 'image-0');
        assert.equal(await app.evaluate("document.querySelector('#image-0 .image-first-summary')===null"), true);
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-first-summary')===null"), true);
        assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-references').checkVisibility()&&!document.querySelector('.image-parameter-settings-popup:popover-open')"));
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-image-generation-dirty]')"), null);
        assert.equal(await app.evaluate("document.querySelector('#image-0-prompt-source details').open"), true);
        assert.equal(await app.evaluate("document.querySelector('#image-0-prompt-field .image-local-prompt-draft').open"), false);
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=input]')===null"), true);
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-node-run-status').checkVisibility()"), false);
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-run-feedback').checkVisibility()"), false);
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-generation-batch').checkVisibility()"), false, 'an idle editor does not show a batch without requests');
        assert.equal(await app.evaluate("document.getElementById('image-0-prompt').value"), 'preserved local draft');
        assert.ok(await app.evaluate("document.getElementById('image-0-prompt-source').textContent.includes('effective upstream prompt')"));
        await app.evaluate("window.originalCompactPrompt=document.getElementById('image-0-prompt');document.querySelector('#image-parameter-panel .generation-count-btn[data-delta=\"1\"]').click()");
        await app.waitFor("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value?.nodes.find(n=>n.id==='image-0')?.generationCount===2)");
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-footer').contains(document.getElementById('image-0-generation-count'))"), true, 'the original count stays directly accessible in the footer');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=model]').textContent"), '受控图片 · 导入供应商 1');
        await app.evaluate('getSelection().removeAllRanges()');
        const modelButton = await app.evaluate("(()=>{const r=document.querySelector('#image-parameter-panel [data-parameter-group-toggle=model]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
        for (const clickCount of [1, 2]) {
            await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...modelButton, button: 'left', clickCount });
            await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...modelButton, button: 'left', clickCount });
        }
        assert.equal(await app.evaluate('getSelection().toString()'), '', 'real double click does not select the model button label');
        assert.ok(await app.evaluate("[...document.querySelectorAll('#image-parameter-panel button,#image-parameter-panel summary,#toolbar button')].every(e=>getComputedStyle(e).userSelect==='none')"));
        assert.equal(await app.evaluate("getComputedStyle(document.getElementById('image-0-prompt')).userSelect"), 'text');

        assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-footer').contains(document.querySelector('#image-parameter-panel .image-parameter-model-entry'))"), 'model and generate share the footer');

        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=more]').click()");
        assert.equal(await app.evaluate("document.querySelectorAll('#image-0-reference-sources .image-reference-more, #image-0-reference-sources .image-reference-source-actions, #image-0-reference-sources .image-reference-source-status').length"), 0);

        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-input-detail')===null"), true);
        assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel .node-advanced-parameters').checkVisibility()"));
        assert.deepEqual((await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value.connections)")).map(edge=>edge.id), [reference.id, cameraReference.id, 'prompt-edge']);
        await app.evaluate("document.querySelector('#text-source .node-delete').click()");
        await app.waitFor("!document.querySelector('#image-0-prompt-field .image-local-prompt-draft')&&!document.getElementById('image-0-prompt').readOnly");
        assert.equal(await app.evaluate("document.getElementById('image-0-prompt')===originalCompactPrompt&&originalCompactPrompt.value==='preserved local draft'"), true);
        await app.waitFor("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value?.connections.length===2)");
        assert.deepEqual(await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value.connections)"), [reference, cameraReference], 'deleting the prompt source never disconnects image references');

        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=more]').click();originalCompactPrompt.value=Array(14).fill('long prompt line').join('\\n');originalCompactPrompt.dispatchEvent(new Event('input',{bubbles:true}))");
        await settle(app);
        const automatic = await app.evaluate("(()=>{const e=originalCompactPrompt,s=getComputedStyle(e);return {height:e.offsetHeight,line:parseFloat(s.lineHeight),padding:parseFloat(s.paddingTop)+parseFloat(s.paddingBottom),font:parseFloat(s.fontSize)}})()");
        const textBounds = await app.evaluate("(()=>{const e=originalCompactPrompt,s=getComputedStyle(e),r=e.getBoundingClientRect(),b=document.querySelector('#image-parameter-panel .image-parameter-tools').getBoundingClientRect();return {right:parseFloat(s.paddingRight),left:parseFloat(s.paddingLeft),textBottom:r.bottom,toolsTop:b.top,topPadding:parseFloat(s.paddingTop)}})()");
        assert.ok(Math.abs(textBounds.right - textBounds.left) <= 1, 'prompt uses the full width with balanced side padding');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-header').checkVisibility()"), false, 'parameter editors have no title bar or corner tools');
        assert.ok(textBounds.topPadding <= 10, 'prompt no longer reserves a toolbar row');
        assert.ok(automatic.font >= 13);
        assert.ok(automatic.height >= automatic.line * 2 + automatic.padding);
        assert.ok(automatic.height <= automatic.line * 6 + automatic.padding + 3);
        await app.evaluate("originalCompactPrompt.value='short';originalCompactPrompt.dispatchEvent(new Event('input',{bubbles:true}))");
        await settle(app);
        const shortened = await app.evaluate(`(() => {
            const input = originalCompactPrompt, style = getComputedStyle(input);
            return { height: input.offsetHeight, border: parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth), resize: style.resize };
        })()`);
        assert.ok(Math.abs(shortened.height - (automatic.line * 2 + automatic.padding + shortened.border)) <= 2,
            'a shortened generation prompt returns to its automatic two-row height');
        assert.equal(shortened.resize, 'vertical', 'the generation prompt keeps the shared manual vertical resize affordance');

        for (const [index, type] of types.entries()) {
            await open(app, `image-${index}`);
            await settle(app);
            const measurements = await app.evaluate("(()=>{const p=document.getElementById('image-parameter-panel'),s=p.querySelector('.image-parameter-scroll'),h=p.querySelector('.image-parameter-header');return {type:p.dataset.nodeType,height:p.offsetHeight,header:h.checkVisibility(),overflow:s.scrollWidth-s.clientWidth,footerHidden:p.querySelector('.image-parameter-footer').hidden}})()");
            assert.equal(measurements.type, type);
            assert.equal(measurements.header, false, `${type} has no visible title bar`);
            assert.ok(measurements.overflow <= 1, `${type} does not overflow horizontally`);
            if (type === 'ImageImport') {
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').checkVisibility()"), false);
                await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').click()");
                assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').dataset.mode"), 'normal');
                assert.equal(measurements.footerHidden, true); assert.ok(measurements.height < 220);
                const alignment = await app.evaluate("(()=>{const p=document.getElementById('image-parameter-panel').getBoundingClientRect(),m=document.querySelector('#image-parameter-panel .image-import-mode-shell').getBoundingClientRect(),c=document.querySelector('#image-parameter-panel [data-parameter-action=close]').getBoundingClientRect();return {width:p.width,offset:Math.abs((m.left+m.right-p.left-p.right)/2),clear:m.right<=c.left-4&&m.left>=p.left+8}})()");
                assert.ok(alignment.width <= 280); assert.ok(alignment.offset<=1, 'import mode controls stay centered without a title strip');
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-first-summary').checkVisibility()"), false);
                await app.evaluate("document.querySelector('#image-parameter-panel .image-import-mode-btn[data-mode=url]').click()");
                await settle(app);
                assert.ok(await app.evaluate("document.getElementById('image-parameter-panel').offsetWidth >= 280"));
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-import-url-fields').hidden"), false);
                assert.ok(await app.evaluate("document.querySelector('.image-import-source-settings .image-import-url-fields').checkVisibility() && !document.querySelector('.image-import-source-settings .select-file-btn').checkVisibility()"), 'one source control group follows the active import mode');
                assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel .image-import-url-fields input').checkVisibility()"));
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-first-summary').checkVisibility()"), false);
                await app.evaluate("document.querySelector('#image-parameter-panel .image-import-mode-btn[data-mode=upload]').click()");
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-import-url-fields').hidden"), true);
            }
            if (type === 'ImageImport' || type === 'ImageSave') {
                assert.equal(await app.evaluate(`!!document.querySelector('#image-${index} .image-first-summary')`), false, `${type} keeps metadata off the card`);
                assert.ok(await app.evaluate("!!document.querySelector('#image-parameter-panel .image-first-summary')"));
            }
            if (type === 'ImageResize') {
                assert.ok(await app.evaluate("document.querySelector('.image-resize-size-settings .image-resize-scale-section').checkVisibility() && !document.querySelector('.image-resize-quality-field').checkVisibility()"), 'resize keeps the size group while output quality is unavailable');
                await app.evaluate("document.querySelector('.image-resize-mode-btn[data-mode=dimensions]').click()");
                assert.ok(await app.evaluate("document.querySelector('.image-resize-size-settings .image-resize-dimensions-section').checkVisibility() && !document.querySelector('.image-resize-scale-section').checkVisibility()"), 'switching size mode replaces its fields in the same group');
            }
            if (type === 'ColorReset') {
                assert.deepEqual(await app.evaluate("[...document.querySelector('.color-reset-panel').children].map(el=>el.matches('section')?el.querySelector('h3 > span').textContent:el.querySelector('button').textContent.trim())"), ['白平衡校正', '色彩调整']);
                assert.ok(await app.evaluate(`(() => {
                    const button = document.querySelector('#image-parameter-panel footer .color-reset-reset-all');
                    const range = document.createRange();
                    range.selectNode([...button.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
                    const text = [...range.getClientRects()].filter(rect => rect.width > 0);
                    return text.length === 1 && text[0].right <= button.getBoundingClientRect().right;
                })()`), 'reset-all keeps its label on one line inside the button');
            }
            if (type === 'CameraControl') {
                assert.equal(await app.evaluate("document.querySelectorAll('#image-parameter-panel .image-camera-help,#image-parameter-panel .image-camera-state-summary').length"), 0);
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').checkVisibility()"), false);
                assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel .image-camera-prompt-details').checkVisibility()"));
                assert.ok(await app.evaluate("(()=>{const {bottom}=document.querySelector('#image-parameter-panel .image-input-detail').getBoundingClientRect(),summary=document.querySelector('#image-parameter-panel .image-first-summary'),prompt=document.querySelector('.image-camera-prompt-details');return !prompt.open&&summary.getBoundingClientRect().top>=bottom&&prompt.getBoundingClientRect().top>=summary.getBoundingClientRect().bottom;})()"), 'the reference and angle summary precede the collapsed read-only prompt');
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').textContent"), '编辑视角');
                const previewButton = '#image-parameter-panel [data-input-action="preview"]';
                await app.waitFor(`document.querySelector('${previewButton}')?.checkVisibility()`);
                await app.evaluate(`document.querySelector('${previewButton}').focus();document.querySelector('${previewButton}').click()`);
                await app.waitFor(`document.querySelector('.fullscreen-overlay .fullscreen-img-wrapper img')?.src===${JSON.stringify(png)}`);
                await app.evaluate("document.querySelector('.fullscreen-overlay .fullscreen-close').click()");
                await app.waitFor(`!document.querySelector('.fullscreen-overlay') && document.activeElement===document.querySelector('${previewButton}')`);
            }
            if (type === 'ImageSave') {
                assert.equal(await app.evaluate("document.querySelector('.image-save-settings > h3').textContent"), '保存设置');
                assert.ok(await app.evaluate("document.querySelector('.image-save-settings').contains(document.getElementById('image-7-filename')) && document.querySelector('.image-save-settings').contains(document.getElementById('image-7-path-warning'))"), 'file naming and its destination warning stay together');
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').checkVisibility()"), false);
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=generate]').checkVisibility()"), false);
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-save-preview-tools').checkVisibility()"), false);
                assert.equal(await app.evaluate("document.querySelector('#image-7 .save-btn-group')===null"), true);
                assert.ok(await app.evaluate("document.querySelector('#image-parameter-panel #image-7-manual-save').checkVisibility()&&document.querySelector('#image-parameter-panel #image-7-view-full').checkVisibility()"));
                assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-first-summary').checkVisibility()"), false);
                assert.equal(await app.evaluate("document.querySelector('#image-7-save-preview .image-save-preview-tools')===null"), true);
                assert.equal(await app.evaluate("document.querySelectorAll('#image-parameter-panel .image-save-preview-tools').length"), 1, 'the original image/video controls exist once inside parameters');
            }
        }
        await open(app, 'image-0');
        assert.ok(await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value.nodes.every(n=>!('collapsed' in n)&&!('collapsedExpandedHeight' in n)))"));
        assert.equal(await app.evaluate("document.getElementById('image-0-generation-count').value"), '2');
        assert.equal(await app.evaluate('document.getElementById("image-0-prompt")===originalCompactPrompt'), true);
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('#nodes-layer>.image-first-card')].map(n=>[n.id,n.style.left,n.style.top,n.offsetWidth])"), geometry);
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=more]').click()");
        await settle(app);
        assert.ok(await app.evaluate("(()=>{const p=document.getElementById('image-parameter-panel').getBoundingClientRect(),b=document.querySelector('#image-parameter-panel [data-parameter-action=generate]').getBoundingClientRect();return b.top>=p.top&&b.bottom<=p.bottom+1})()"), 'expanded long settings keep the primary action reachable');
        await open(app, 'image-8');
        await settle(app);
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').dataset.mode"), 'normal');
        const cameraMore = `#image-parameter-panel [data-input-connection-id="${cameraReference.id}"] .image-input-more`;
        const disconnect = `${cameraMore} [data-input-action="disconnect"]`;
        assert.ok(await app.evaluate(`document.querySelector('${cameraMore} > summary')?.checkVisibility()`));
        await app.evaluate(`document.querySelector('${cameraMore} > summary').click()`);
        await app.waitFor(`document.querySelector('${disconnect}')?.checkVisibility() && !document.querySelector('${disconnect}').disabled`);
        await app.evaluate(`document.querySelector('${disconnect}').click()`);
        await app.waitFor(`!document.querySelector('${cameraMore}') && !document.querySelector('[data-conn-id="${cameraReference.id}"]')`);
        assert.ok(await app.evaluate("document.querySelector('#image-1-drop img') && document.querySelector('[data-conn-id=image-edge]')"), 'disconnecting the camera reference preserves the source and its other connection');
        await open(app, 'image-1');
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').dataset.mode"), 'normal', 'switching from an expanded node restores the compact import mode');
        await open(app, 'image-0');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').checkVisibility()"), false);

        await app.evaluate("document.querySelectorAll('.toast').forEach(toast=>toast.remove());document.querySelectorAll('#canvas-navigation details[open]').forEach(menu=>menu.open=false);document.getElementById('btn-prompt-agent').click()");
        await app.waitFor("document.getElementById('prompt-agent-panel').classList.contains('active')");
        for (const width of [1100, 600, 360]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: false });
            await app.evaluate("document.getElementById('prompt-agent-resize').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}))");
            await settle(app);
            await app.evaluate("document.querySelectorAll('.toast').forEach(toast=>toast.remove())");
            assert.equal(await app.evaluate("document.querySelector('.image-panel-switcher')===null"), true, 'no redundant front/back switcher remains');
            assert.ok(await app.evaluate("(()=>{const p=document.getElementById('image-parameter-panel').getBoundingClientRect(),a=document.getElementById('prompt-agent-panel').getBoundingClientRect();return p.width>=280&&p.left>=0&&p.right<=innerWidth+1&&a.left>=0&&a.right<=innerWidth+1})()"), `${width}: editors remain within the window`);
        }
        await app.evaluate("document.getElementById('btn-prompt-agent').click()");
        await settle(app);
        assert.equal(await app.evaluate("document.querySelector('.image-panel-switcher')"), null);
    });
});


test('legacy automatic saves display their own name while ordinary custom names survive reload', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [
        { id: 'legacy-save', type: 'ImageSave', customTitle: '图片生成 · 保存', autoAddedForGeneration: true },
        { id: 'named-save', type: 'ImageSave', customTitle: '我的成品' },
        { id: 'other-auto-save', type: 'ImageSave', customTitle: '海报 · 保存', autoAddedForGeneration: true }
    ], connections: [] }, async app => {
        for (let reload = 0; reload < 2; reload++) {
            for (const [id, name] of [['legacy-save', '保存节点'], ['named-save', '我的成品'], ['other-auto-save', '保存节点']]) {
                assert.equal(await app.evaluate(`document.querySelector('#${id} .image-first-empty-title')?.textContent`), name);
                assert.equal(await app.evaluate(`document.querySelector('#${id} .node-title').textContent`), name);
                await open(app, id);
                assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').getAttribute('aria-label')"), `${name} · 节点参数浮层`);
            }
            if (!reload) await reloadAppBrowser(app);
        }
    });
});
