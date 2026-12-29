import test from 'node:test';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, delay, waitForAutosave, reloadAppBrowser } from './helpers/app-browser.mjs';
import { checkNodePreviewActions, cropCenterHalf, saved } from './helpers/image-first-integrated-fixture.mjs';

const image = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-orange.png', import.meta.url))).toString('base64');
const configuration = {
    autoCheckUpdatesOnLoad: false,
    models: [{ id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }]
};
async function point(app, selector) {
    return app.evaluate(`(()=>{const rect=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`);
}
async function pointer(app, type, location, clickCount = 1) {
    await app.send('Input.dispatchMouseEvent', { type, x: location.x, y: location.y,
        button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount });
}
async function click(app, selector, count = 1) {
    await app.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...await point(app, selector)});
    await app.waitFor(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}),r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
    const location = await point(app, selector);
    await pointer(app, 'mousePressed', location, count); await pointer(app, 'mouseReleased', location, count);
}
async function closeParameters(app) {
    await app.evaluate("document.querySelector('#image-parameter-panel:not([hidden]) [data-parameter-action=close]')?.click()");
}
async function importImage(app) {
    await app.evaluate(`(()=>{const input=document.getElementById('media-import-file'),files=new DataTransfer();files.items.add(new File([Uint8Array.from(atob(${JSON.stringify(image.split(',')[1])}),character=>character.charCodeAt(0))],'orange.png',{type:'image/png'}));input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await app.waitFor("document.querySelector('#media-import-drop img')?.naturalWidth>0");
}

test('cropping an uploaded image keeps the viewer open and leaves a manually pasted node unchanged', async () => {
    await withAppBrowser({ ...configuration, nodes: [{ id: 'media-import', type: 'ImageImport', x: 90, y: 90 }], connections: [] }, async app => {
        await importImage(app);
        await app.evaluate(`(() => {
            const invoke = (id, action) => {
                document.getElementById(id).dispatchEvent(new MouseEvent('contextmenu', {
                    bubbles: true, cancelable: true, clientX: 800, clientY: 450
                }));
                document.getElementById('context-menu-' + action + '-nodes').click();
            };
            invoke('media-import', 'copy');
            invoke('canvas-container', 'paste');
        })()`);
        await app.waitFor("document.querySelector('.node-import:not(#media-import) .file-drop-zone img')?.naturalWidth > 0");
        await waitForAutosave(app);
        const copy = (await saved(app)).nodes.find(node => node.id !== 'media-import');
        assert.equal(copy.mediaAssetKeys.length, 1);
        await click(app, '#media-import-drop', 2);
        await app.waitFor("document.querySelector('.fullscreen-overlay.active img')?.naturalWidth === 1024");
        await checkNodePreviewActions(app);
        await cropCenterHalf(app);
        const cropped = "Math.abs(document.querySelector('.fullscreen-overlay img')?.naturalWidth - 512) <= 2";
        await app.waitFor(cropped);
        await click(app, '.fullscreen-close');
        await waitForAutosave(app);
        await reloadAppBrowser(app);
        await app.waitFor("document.querySelector('#media-import-drop img')?.naturalWidth > 0");
        await click(app, '#media-import-drop', 2);
        await app.waitFor(cropped);
        const { nodes } = await saved(app);
        assert.equal(nodes.length, 2);
        assert.deepEqual(nodes.find(node => node.id === copy.id).mediaAssetKeys, copy.mediaAssetKeys);
        assert.notDeepEqual(nodes.find(node => node.id === 'media-import').mediaAssetKeys, copy.mediaAssetKeys);
        await click(app, '.fullscreen-close');
        await click(app, '#' + copy.id + '-drop', 2);
        await app.waitFor("document.querySelector('.fullscreen-overlay.active img')?.naturalWidth === 1024");
    });
});

for (const gesture of ['click', 'marquee']) {
    test(`Delete removes a ${gesture}-selected import node`, async () => {
        await withAppBrowser({ ...configuration, nodes: [{ id: 'media-import', type: 'ImageImport', x: 150, y: 150 }], connections: [] }, async app => {
            if (gesture === 'click') {
                await click(app, '#media-import-drop');
            } else {
                const rect = await app.evaluate("document.getElementById('media-import').getBoundingClientRect().toJSON()");
                const end = { x: rect.right + 10, y: rect.bottom + 10 };
                await pointer(app, 'mousePressed', { x: rect.left - 20, y: rect.top - 20 });
                await pointer(app, 'mouseMoved', end);
                await pointer(app, 'mouseReleased', end);
            }
            await app.waitFor("document.querySelector('#media-import.selected')");
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete' });
            assert.equal(await app.evaluate("!!document.getElementById('media-import')"), false, 'selected import still exists');
        });
    });
}

test('an empty import card opens parameters while its explicit file button remains available', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [{ id: 'media-import', type: 'ImageImport', x: 100, y: 90 }], connections: [] }, async app => {
        await app.waitFor("document.getElementById('media-import').classList.contains('image-first-card')");
        await app.send('Page.setInterceptFileChooserDialog', { enabled: true });
        await app.evaluate("window.importPickerClicks=0;document.getElementById('media-import-file').addEventListener('click',()=>window.importPickerClicks++)");
        const press = async (key, code) => {
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
        };
        await closeParameters(app);
        await app.evaluate(`(() => {
            const start = document.createElement('button');
            start.id = 'before-import';
            document.getElementById('media-import').before(start);
            start.focus({ preventScroll: true });
        })()`);
        await press('Tab', 'Tab');
        assert.equal(await app.evaluate('document.activeElement.id'), 'media-import');
        await press('Enter', 'Enter');
        await app.waitFor("document.activeElement.matches('#image-parameter-panel .image-import-mode-btn[data-mode=upload]')");
        await press('Delete', 'Delete');
        assert.equal(await app.evaluate("!!document.querySelector('#media-import.selected')"), true, 'a focused parameter control keeps Delete local');
        await press('Tab', 'Tab');
        assert.equal(await app.evaluate("document.activeElement.dataset.mode"), 'url');
        await press('Escape', 'Escape');
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden && document.activeElement.id === 'media-import'"), true);
        await press(' ', 'Space');
        await app.waitFor("document.activeElement.matches('#image-parameter-panel .image-import-mode-btn[data-mode=upload]')");
        await press('Escape', 'Escape');
        await app.evaluate("document.getElementById('before-import').remove()");
        await click(app, '#media-import-drop');
        await app.waitFor("!document.getElementById('image-parameter-panel').hidden && document.getElementById('canvas-container').contains(document.activeElement)");
        assert.equal(await app.evaluate('importPickerClicks'), 0, 'clicking the image area does not unexpectedly open a file picker');
        assert.equal(await app.evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"), false);
        await click(app, '#media-import .image-first-empty-action');
        assert.equal(await app.evaluate('importPickerClicks'), 1, 'the card action reuses the original file input');
        assert.equal(await app.evaluate("document.getElementById('media-import-select-label').textContent"), '选择图片、视频或音频');
        assert.equal(await app.evaluate("document.getElementById('media-import-file').accept"), 'image/*,video/*,audio/mpeg,audio/wav,.mp3,.wav');
        await app.evaluate("document.getElementById('media-import-select-btn').click()");
        assert.equal(await app.evaluate('importPickerClicks'), 2, 'the editor action still selects a file');
    });
});

test('import and preview picture gestures distinguish node dragging, parameter selection and original viewing', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...configuration, nodes: [
        { id: 'media-import', type: 'ImageImport', x: 90, y: 90, width: 410, height: 350, userResized: true },
        { id: 'preview', type: 'ImagePreview', x: 620, y: 90, width: 410, height: 350, userResized: true }
    ], connections: [{ id: 'image-edge', from: { nodeId: 'media-import', port: 'image' }, to: { nodeId: 'preview', port: 'image' }, type: 'image' }] }, async app => {
        await app.waitFor("document.getElementById('media-import').classList.contains('image-first-card') && document.getElementById('preview').classList.contains('image-first-card')");
        await importImage(app);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.querySelector('#preview-preview img')?.naturalWidth>0");
        await app.waitFor("!document.getElementById('media-import').classList.contains('running') && !document.getElementById('preview').classList.contains('running') && !document.getElementById('media-import-file').disabled");
        await app.waitFor("import('/js/app/bootstrap.js').then(m=>m.bootstrapCainFlowApp()).then(app=>app.state.runningNodeIds.size===0 && ['media-import','preview'].every(id=>app.state.nodes.get(id)?.isSucceeded===true))");
        for (const [id, surface] of [['media-import', '#media-import-drop'], ['preview', '#preview-preview']]) {
            await closeParameters(app);
            const before = await app.evaluate(`(()=>{const element=document.getElementById('${id}');return {x:parseFloat(element.style.left),y:parseFloat(element.style.top)}})()`);
            await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await point(app, surface) });
            await app.waitFor(`(()=>{const e=document.querySelector(${JSON.stringify(surface)}),r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
            const start = await point(app, surface);
            await pointer(app, 'mousePressed', start);
            await pointer(app, 'mouseMoved', { x: start.x + 44, y: start.y + 25 });
            await pointer(app, 'mouseReleased', { x: start.x + 44, y: start.y + 25 });
            const after = await app.evaluate(`(()=>{const element=document.getElementById('${id}');return {x:parseFloat(element.style.left),y:parseFloat(element.style.top)}})()`);
            assert.ok(after.x > before.x + 20 && after.y > before.y + 10, `${id} moves by dragging its picture`);
            assert.equal(await app.evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"), false);
            await delay(100); await closeParameters(app);
            const returnPoint = await point(app, surface);
            await pointer(app, 'mousePressed', returnPoint, 2);
            await pointer(app, 'mouseMoved', { x: returnPoint.x + 35, y: returnPoint.y + 20 });
            await pointer(app, 'mouseMoved', returnPoint);
            await pointer(app, 'mouseReleased', returnPoint, 2);
            await delay(100);
            assert.equal(await app.evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"), false, 'a drag returning to its start does not open the original');
            assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true, 'a drag returning to its start does not reopen parameters');
            await click(app, surface);
            await app.waitFor(`!document.getElementById('image-parameter-panel').hidden && document.getElementById('image-parameter-panel').dataset.nodeId==='${id}'`);
            assert.equal(await app.evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"), false);
            if (id === 'preview') assert.equal(await app.evaluate('document.activeElement?.id'), 'preview-preview', 'picture selection preserves the preview keyboard navigation focus');
            await click(app, surface, 2);
            await app.waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
            assert.equal(await app.evaluate("document.querySelector('.fullscreen-overlay img').src"), image);
            await checkNodePreviewActions(app);
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
            await app.waitFor("!document.querySelector('.fullscreen-overlay')");
        }
        await closeParameters(app);
        await app.evaluate("document.querySelector('[data-nav=fit]').click()");
        assert.ok(await app.evaluate("!document.getElementById('preview-controls').checkVisibility()"), 'viewing tools are tucked away when the editor is closed');
        await click(app, '#preview-preview');
        await app.waitFor("document.querySelector('#image-parameter-panel #preview-zoom-in')?.checkVisibility()");
        await click(app, '#preview-zoom-in');
        assert.equal(await app.evaluate("document.querySelector('#preview-preview img').style.transform"), 'scale(1.25)');
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').dataset.nodeId"), 'preview');
        assert.equal(await app.evaluate("Boolean(document.querySelector('.fullscreen-overlay'))"), false);
        await click(app, '#preview-zoom-reset');
        assert.equal(await app.evaluate("document.querySelector('#preview-preview img').style.transform"), 'scale(1)');
        await click(app, '#preview-fullscreen');
        await app.waitFor("Boolean(document.querySelector('.fullscreen-overlay img'))");
        assert.equal(await app.evaluate("document.querySelector('.fullscreen-overlay img').src"), image);
    });
});
