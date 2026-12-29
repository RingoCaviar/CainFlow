import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withAppBrowser, reloadAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';
import { withAppBrowser as withModelBrowser } from './helpers/model-browser.mjs';
import { key, nativeClick as hitControl } from './helpers/image-first-integrated-fixture.mjs';
import { composite, contrastRatio } from './helpers/browser-theme-fixture.mjs';
import { withSite } from './helpers/web-site.mjs';
import { setupImageWorkflow, importCanvas } from './helpers/web-image-workflow.mjs';

const session = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['provider'] },
        { id: 'image', modelId: 'gpt-image-2', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['provider'] }
    ],
    providers: [{ id: 'provider', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'editor-first', type: 'ImageGenerate', x: 80, y: 40, width: 420,
            apiConfigId: 'image', providerId: 'provider', prompt: 'first local draft' },
        { id: 'editor-second', type: 'ImageGenerate', x: 590, y: 40, width: 420,
            apiConfigId: 'image', providerId: 'provider', prompt: 'second local draft' }
    ],
    connections: []
};

async function openNode(app, id) {
    await app.evaluate(`document.querySelector('#${id} .image-first-placeholder').click()`);
    await app.waitFor(`document.getElementById('image-parameter-panel')?.hidden===false && document.getElementById('image-parameter-panel').dataset.nodeId==='${id}'`);
}

async function changeField(app, id, value) {
    await app.evaluate(`(()=>{const input=document.getElementById(${JSON.stringify(id)});input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
}

async function geometry(app) {
    return app.evaluate(`['editor-first','editor-second'].map(id=>{const element=document.getElementById(id);return {id,left:element.style.left,top:element.style.top,width:element.offsetWidth}})`);
}

async function nativeClick(app, selector) {
    const point = await app.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });

    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

async function clickParameterRun(app, { whilePressed } = {}) {
    const button = "document.querySelector('#image-parameter-panel [data-parameter-action=generate]')";
    let point;
    // Moving the pointer can schedule a new panel position after a result arrives.
    // Re-aim before pressing. Once pressed, keep the original release coordinates.
    await app.waitFor(async () => {
        point = await app.evaluate(`(() => {
            const rect = ${button}.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        return app.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
            const target = ${button};
            const rect = target.getBoundingClientRect();
            const centered = Math.abs(rect.left + rect.width / 2 - ${point.x}) < 1
                && Math.abs(rect.top + rect.height / 2 - ${point.y}) < 1;
            resolve(centered && !target.disabled && !document.getElementById('image-parameter-panel').getAnimations().length
                && target.contains(document.elementFromPoint(${point.x}, ${point.y})));
        })))`);
    });
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    assert.ok(await app.evaluate(`${button}.matches(':active')`), 'pointer press reached the generate button');
    if (whilePressed) await whilePressed();
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

test('opening parameters measures nearby inputs without forcing layout of virtualized ports', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, canvas: { x: 0, y: 0, zoom: 1 }, nodes: [
        session.nodes[0],
        { id: 'nearby-preview', type: 'ImagePreview', x: 560, y: 210 },
        { id: 'distant-preview', type: 'ImagePreview', x: 9000, y: 210 }
    ] }, async app => {
        await app.waitFor("document.querySelector('#distant-preview.is-virtualized .port-dot')");
        const reads = await app.evaluate(`(() => {
            const reads = { nearby: 0, distant: 0 };
            const ports = Object.keys(reads).map(name => {
                const dot = document.querySelector('#' + name + '-preview .node-port.input .port-dot');
                const measure = dot.getBoundingClientRect.bind(dot);
                dot.getBoundingClientRect = () => { reads[name]++; return measure(); };
                return dot;
            });
            try {
                document.querySelector('#editor-first .image-first-placeholder').click();
                return reads;
            } finally {
                for (const port of ports) delete port.getBoundingClientRect;
            }
        })()`);
        assert.ok(reads.nearby > 0, 'visible ports participate in the initial placement');
        assert.equal(reads.distant, 0, 'offscreen shells stay unmeasured');
    });
});

test('the ordinary parameter popover keeps the adjacent preview input available for reverse wiring', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, canvas: { x: 0, y: 0, zoom: 1 }, nodes: [
        { ...session.nodes[0], x: 415, y: 190, width: 412 },
        { id: 'nearby-preview', type: 'ImagePreview', x: 800, y: 450 }
    ] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 1, mobile: false });
        const input = '#nearby-preview .node-port[data-direction=input] .port-dot';
        const output = '#editor-first .node-port[data-direction=output] .port-dot';
        const portPoint = (selector, ratio) => app.evaluate(`(() => {
            const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
            return { x: rect.left + rect.width * ${ratio}, y: rect.top + rect.height / 2 };
        })()`);
        const from = await portPoint(input, 0.25);
        const to = await portPoint(output, 0.75);
        await nativeClick(app, '#editor-first');
        await app.waitFor("document.querySelector('#image-parameter-panel[data-node-id=editor-first]')?.checkVisibility()");
        assert.deepEqual(await portPoint(input, 0.25), from, 'opening the editor does not move the canvas');
        assert.equal(await app.evaluate(`document.querySelector('${input}').contains(document.elementFromPoint(${from.x}, ${from.y}))`),
            true, 'the preview input remains the pointer target with the editor open');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel textarea').value"), 'first local draft');

        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 });
        await app.waitFor("document.querySelector('.canvas-connection-hint')?.textContent === '接入图片输入'");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 });
        await app.waitFor("document.querySelector('#connections-svg path[data-conn-id]')");
    });
});

const cachedReferenceImages = await Promise.all(['red', 'blue'].map(async color =>
    (await readFile(new URL(`./fixtures/reference-${color}.png`, import.meta.url))).toString('base64')));
const cachedReferenceConnection = { id: 'cached-reference', from: { nodeId: 'editor-first', port: 'image' }, to: { nodeId: 'editor-second', port: 'referenceImages' }, type: 'image', order: 0 };

async function threeColumnSession(baseUrl, bound) {
    const cards = [
        ['source', 'red', 80, 350], ['tea', 'blue', 640, 100], ['dance', 'orange', 640, 600],
        ['school', 'green', 1200, 100], ['dorm', 'yellow', 1200, 600]
    ];
    const nodes = await Promise.all(cards.map(async ([id, color, x, y], index) => {
        const response = await fetch(baseUrl + '/api/storage/media-assets', {
            method: 'PUT', body: await readFile(new URL(`./fixtures/reference-${color}.png`, import.meta.url)),
            headers: { 'Content-Type': 'image/png', 'X-CainFlow-Media-Owner-Type': 'test-fixture',
                'X-CainFlow-Media-Owner-Id': id }
        });
        assert.ok(response.ok);
        return { ...session.nodes[0], id, x, y, width: 400, height: 340, userResized: true, prompt: color,
            executionMode: index < 3 ? 'freeze' : 'normal', mediaAssetKeys: [(await response.json()).asset.asset_key], imageCount: 1 };
    }));
    const connections = [['source', 'tea'], ['source', 'dance'], ['tea', 'school'], ['dance', 'dorm']]
        .map(([from, to]) => ({ id: from + '-' + to, from: { nodeId: from, port: 'image' },
            to: { nodeId: to, port: 'referenceImages' }, type: 'image', order: 0 }));
    return { ...bound, nodes, connections, canvas: { x: 120, y: 45, zoom: 0.75 } };
}

async function prepareCardClicks(app, width, height) {
    await app.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    // Isolate native pointer input from a development overlay injected into local builds.
    await app.send('Network.setBlockedURLs', { urls: ['http://localhost:*/live.js*'] });
    await controlCurrentNodeRequests(app);
    await app.evaluate("document.querySelectorAll('.notice-close').forEach(button => button.click())");
    await app.waitFor("Array.from(document.querySelectorAll('.image-node-result-preview img')).filter(img => img.naturalWidth).length === 5");
}

test('the selected lower-right editor stays beside its card without obscuring the locked source', { timeout: 30000 }, async () => {
    await withModelBrowser(session, async app => {
        await prepareCardClicks(app, 1920, 855);
        const savedNodes = "fetch('/api/storage/documents/session').then(response => response.json()).then(record => record.value.nodes)";
        const before = await app.evaluate(savedNodes);
        await nativeClick(app, '#dorm');
        await app.waitFor("document.getElementById('image-parameter-panel').dataset.nodeId === 'dorm'");
        assert.ok(await app.evaluate(`['#dorm-prompt', '.image-parameter-settings-entry', '[data-parameter-action=generate]']
            .every(selector => {
                const control = document.getElementById('image-parameter-panel').querySelector(selector);
                const rect = control.getBoundingClientRect();
                return control.contains(document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2));
            })`), 'the prompt, size picker and generation action accept the first pointer press');
        const boxes = await app.evaluate("['dance', 'dorm', 'image-parameter-panel'].map(id => document.getElementById(id).getBoundingClientRect().toJSON())");
        const [source, target, editor] = boxes;
        assert.ok(editor.left >= target.right && editor.left <= target.right + 42,
            'the right side has enough room for a full editor beside the selected result: ' + JSON.stringify(boxes));
        assert.ok(editor.top < target.bottom && editor.bottom > target.top && source.right < editor.left);
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').click()");
        const large = await app.evaluate("document.getElementById('image-parameter-panel').getBoundingClientRect().toJSON()");
        assert.ok(large.right <= target.left || large.left >= target.right, 'the enlarged editor fits alongside the same result');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=expand]').click()");
        await nativeClick(app, '#school');
        await app.waitFor("document.getElementById('image-parameter-panel').dataset.nodeId === 'school'");
        await nativeClick(app, '#dorm');
        await app.waitFor("document.getElementById('image-parameter-panel').dataset.nodeId === 'dorm'");
        await nativeClick(app, '#dorm-prompt');
        assert.equal(await app.evaluate("document.activeElement.id"), 'dorm-prompt');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
        await app.send('Input.insertText', { text: ' studio' });
        await hitControl(app, '#image-parameter-panel .image-parameter-settings-entry');
        const size = '#dorm-resolution + .node-select .image-size-choices button:nth-child(2)';
        await hitControl(app, size);
        assert.equal(await app.evaluate(`document.querySelector('${size}').getAttribute('aria-pressed')`), 'true');
        const aspect = '#dorm-aspect + .node-select .image-size-choices button:nth-child(2)';
        await hitControl(app, aspect);
        assert.equal(await app.evaluate(`document.querySelector('${aspect}').getAttribute('aria-pressed')`), 'true');
        await hitControl(app, '#image-parameter-panel .image-parameter-settings-entry');
        await clickParameterRun(app);
        await app.waitFor("document.getElementById('dorm-run-status').textContent === '完成' && document.getElementById('btn-stop').disabled");
        const orange = await readFile(new URL('./fixtures/reference-orange.png', import.meta.url));
        assert.deepEqual(await app.evaluate('currentNodeRequests'), [
            { prompt: 'yellow studio', references: [orange.toString('base64')] }
        ]);
        await waitForAutosave(app);
        const nodes = await app.evaluate(savedNodes);
        assert.deepEqual(nodes.map(n => n.prompt), ['red', 'blue', 'orange', 'green', 'yellow studio']);
        assert.equal(nodes[2].executionMode, 'freeze');
        assert.deepEqual(nodes.slice(0, 4).map(n => n.mediaAssetKeys), before.slice(0, 4).map(n => n.mediaAssetKeys));
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 450, button: 'left', clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 40, y: 450, button: 'left', clickCount: 1 });
        await app.waitFor('document.getElementById("image-parameter-panel").hidden');
    }, { prepare: threeColumnSession });
});

test('a floating image draft identifies its card before generation, even beside a same-name neighbor', { timeout: 30000 }, async () => {
    const cards = session.nodes.map((node, index) => ({
        ...node, x: 340 + 490 * index, y: 300 + 280 * index, customTitle: '角色草稿'
    }));
    const canvas = { x: 120, y: 54, zoom: 0.75 };
    await withAppBrowser({ ...session, nodes: cards, canvas }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 911, deviceScaleFactor: 1, mobile: false });
        const checkOwner = async (id, prompt) => {
            await openNode(app, id);
            const view = await app.evaluate(`(() => {
                const panel = document.getElementById('image-parameter-panel');
                const context = panel.querySelector('.image-parameter-context');
                const marked = [...document.querySelectorAll('.node.is-editing-image .node-title')];
                return {
                    name: context.checkVisibility() ? context.innerText : '',
                    owners: marked.filter(el => el.checkVisibility() &&
                        getComputedStyle(el, '::before').content.includes('编辑中')).map(el => el.closest('.node').id),
                    draft: panel.querySelector('textarea').value
                };
            })()`);
            assert.deepEqual(view, { name: '当前编辑：角色草稿', owners: [id], draft: prompt });
            assert.ok(await app.evaluate(`(() => {
                const button = document.querySelector('#image-parameter-panel [data-parameter-action=generate]');
                const rect = button.getBoundingClientRect();
                return button.contains(document.elementFromPoint(rect.left + rect.width/2, rect.top + rect.height/2));
            })()`), 'the footer remains available without running anything');
            await hitControl(app, '#' + id + '-prompt');
            assert.equal(await app.evaluate('document.activeElement.id'), id + '-prompt');
        };
        await checkOwner('editor-first', 'first local draft');
        await app.send('Input.insertText', { text: ' X' });
        const edited = await app.evaluate("document.getElementById('editor-first-prompt').value");
        assert.match(edited, /X/);
        await checkOwner('editor-second', 'second local draft');
        await app.send('Emulation.setDeviceMetricsOverride', { width: 970, height: 523, deviceScaleFactor: 1, mobile: false });
        await checkOwner('editor-first', edited);
        // The compact side editor now follows the card down the canvas.
        const blankY = await app.evaluate("document.getElementById('image-parameter-panel').getBoundingClientRect().top - 24");
        for (const type of ['mousePressed', 'mouseReleased']) {
            await app.send('Input.dispatchMouseEvent', { type, x: 48, y: blankY, button: 'left', clickCount: 1 });
        }
        await app.waitFor("document.getElementById('image-parameter-panel').hidden");
        assert.equal(await app.evaluate("document.querySelectorAll('.node.is-editing-image').length"), 0);
    });
});

test('an editor that cannot fit beside the result keeps the matching preview visible through expansion', { timeout: 30000 }, async () => {
    await withModelBrowser(session, async app => {
        await prepareCardClicks(app, 540, 440);
        await nativeClick(app, '#dorm');
        const panel = "document.getElementById('image-parameter-panel')";
        await app.waitFor(`${panel}.dataset.nodeId === 'dorm'`);
        for (const mode of ['normal', 'expanded']) {
            assert.equal(await app.evaluate(`${panel}.dataset.mode`), mode);
            assert.equal(await app.evaluate(`(() => {
                const current = ${panel}.querySelector('.image-parameter-context');
                const target = document.querySelector('#dorm .image-node-result-preview img');
                return current.checkVisibility() && current.textContent.includes('图片生成')
                    && current.querySelector('img')?.src === target.src;
            })()`), true, 'the visible image distinguishes targets with identical titles');
            await nativeClick(app, '#dorm-prompt');
            assert.equal(await app.evaluate('document.activeElement.id'), 'dorm-prompt');
            if (mode === 'normal') await app.evaluate(`${panel}.querySelector('[data-parameter-action=expand]').click()`);
        }
        await app.evaluate(`(async () => {
            const { registry } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const warning = registry.toastControllerApi.showToast('自动保存失败，修改已保留', 'error', 0);
            const retry = document.createElement('button');
            retry.textContent = '重试';
            warning.element.append(retry);
            await Promise.all(warning.element.getAnimations().map(animation => animation.finished));
        })()`);
        await app.waitFor(`${panel}.getBoundingClientRect().bottom < document.querySelector('#toast-container .error').getBoundingClientRect().top`);
        await hitControl(app, '#image-parameter-panel .image-parameter-settings-entry');
        assert.ok(await app.evaluate("document.querySelector('#dorm-parameter-settings').matches(':popover-open')"));
        await hitControl(app, '#image-parameter-panel .image-parameter-settings-entry');
        await nativeClick(app, '.canvas-run-scope-trigger');
        assert.ok(await app.evaluate("document.querySelector('#canvas-run-scope').matches(':popover-open')"));
        assert.deepEqual(await app.evaluate('currentNodeRequests'), []);
    }, {
        prepare: async (url, bound) => ({ ...await threeColumnSession(url, bound), canvas: { x: -780, y: -333, zoom: 0.75 } })
    });
});

async function readPaintContrast(app, selectors, property = 'color') {
    const entries = await app.evaluate(`(() => {
        const colors = document.createElement('canvas').getContext('2d');
        return ${JSON.stringify(selectors)}.map(selector => {
            const element = document.querySelector(selector);
            if (!element?.checkVisibility({ checkVisibilityCSS: true })) throw new Error('Hidden: ' + selector);
            const paint = ${JSON.stringify(property)};
            colors.clearRect(0, 0, 1, 1);
            colors.fillStyle = getComputedStyle(element).getPropertyValue(paint);
            colors.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = colors.getImageData(0, 0, 1, 1).data;
            const originalStyle = element.getAttribute('style');
            const positions = [0.25, 0.5, 0.75];
            const bounds = element.getBoundingClientRect();
            const points = paint === 'stroke'
                ? positions.map(position => {
                    const point = element.getPointAtLength(element.getTotalLength() * position);
                    const { x, y } = point.matrixTransform(element.getScreenCTM());
                    return [x, y];
                })
                : positions.map(position => [bounds.left + bounds.width * position, bounds.top + bounds.height / 2]);
            element.style.setProperty('transition', 'none', 'important');
            element.style.setProperty(paint, 'transparent', 'important');
            return { selector, originalStyle, points, foreground: [r, g, b, a / 255] };
        });
    })()`);
    // Removing just the foreground paint exposes the actual layered backdrop for each sample.
    const { data } = await app.send('Page.captureScreenshot', { format: 'png' });
    const samples = await app.evaluate(`(async () => {
        const image = new Image();
        image.src = 'data:image/png;base64,${data}';
        await image.decode();
        const pixels = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        pixels.canvas.width = image.width;
        pixels.canvas.height = image.height;
        pixels.drawImage(image, 0, 0);
        return ${JSON.stringify(entries)}.map(({ selector, originalStyle, points }) => {
            const element = document.querySelector(selector);
            if (originalStyle === null) element.removeAttribute('style');
            else element.setAttribute('style', originalStyle);
            return points.map(([x, y]) => [...pixels.getImageData(Math.round(x), Math.round(y), 1, 1).data]);
        });
    })()`);
    return Object.fromEntries(entries.map(({ selector, foreground }, index) => [selector,
        Math.min(...samples[index].map(([r, g, b, a]) => {
            assert.equal(a, 255, `${selector} sample must lie on the visible page`);
            const background = [r, g, b, 1];
            return contrastRatio(composite(foreground, background), background);
        }))
    ]));
}

test('all seven themes keep workflow connections, media actions, settings and notices readable', { timeout: 45000 }, async () => {
    const source = { id: 'theme-source', type: 'Text', x: 150, y: 350, width: 210, text: '提示词' };
    const target = { ...session.nodes[0], x: 690, y: 350, width: 230 };
    const colorReset = { id: 'theme-color-reset', type: 'ColorReset', x: 300, y: 125, width: 320 };
    const wire = { id: 'theme-wire', from: { nodeId: source.id, port: 'text' }, to: { nodeId: target.id, port: 'prompt' }, type: 'text' };
    const colorInput = { id: 'theme-image', type: 'ImageImport', x: 900, y: 100 };
    const colorWire = { id: 'color-input', type: 'image', from: { nodeId: colorInput.id, port: 'image' }, to: { nodeId: colorReset.id, port: 'image' } };
    await withAppBrowser({ ...session, globalAnimationEnabled: false, nodes: [source, target, colorReset, colorInput], connections: [wire, colorWire] }, async app => {
        const themes = ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink'];
        await app.evaluate(`(async () => {
            const { registry } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            window.contrastTheme = registry.themeControllerApi.applyTheme;
            registry.floatingNoticesApi.upsertNotice({
                id: 'contrast-proxy-fixture', priority: 0,
                className: 'update-canvas-notice network-proxy-notice', icon: '!',
                title: '请注意网络设置', meta: '当前通过代理访问国外网络。', dismissible: true
            });
        })()`);
        const verifyContrast = async (theme, selectors, minimum, property) => {
            const ratios = await readPaintContrast(app, selectors, property);
            for (const [selector, ratio] of Object.entries(ratios)) {
                assert.ok(ratio >= minimum, `${theme} ${selector} must reach ${minimum}:1, found ${ratio.toFixed(2)}:1`);
            }
            return ratios;
        };
        const wireSelector = 'path[data-conn-id="theme-wire"]';
        const notice = '[data-notice-id="contrast-proxy-fixture"]';
        const wireWidth = state => app.evaluate(`(() => {
            const path = document.querySelector(${JSON.stringify(wireSelector)});
            path.classList.toggle('is-hovered', ${state === 'hover'});
            path.classList.toggle('selected', ${state === 'selected'});
            return parseFloat(getComputedStyle(path).strokeWidth);
        })()`);
        for (const theme of themes) {
            await app.evaluate(`window.contrastTheme(${JSON.stringify(theme)})`);
            const normalWidth = await wireWidth('normal');
            const normal = (await verifyContrast(theme, [wireSelector], 3, 'stroke'))[wireSelector];
            const hoverWidth = await wireWidth('hover');
            await verifyContrast(theme, [wireSelector], normal, 'stroke');
            const selectedWidth = await wireWidth('selected');
            await verifyContrast(theme, [wireSelector], normal, 'stroke');
            assert.ok(normalWidth < hoverWidth && hoverWidth < selectedWidth, `${theme} wire states must have increasing stroke widths`);
            await wireWidth('normal');
            await verifyContrast(theme, ['.notice-icon', '.update-canvas-notice-meta', '.notice-close'].map(selector => `${notice} ${selector}`), 4.5);
        }

        await app.evaluate(`document.querySelector(${JSON.stringify(`${notice} .notice-close`)}).click(); document.getElementById('${colorReset.id}').click()`);
        const action = '#image-parameter-panel [data-parameter-action=generate]';
        const status = `#${colorReset.id}-white-balance-status`;
        assert.equal(await app.evaluate(`document.querySelector('${action}').disabled`), false);
        for (const theme of themes) {
            await app.evaluate(`window.contrastTheme(${JSON.stringify(theme)})`);
            for (const [state, message] of Object.entries({
                'needs-sample': '未找到可靠中性色，请使用吸管取样',
                'invalid-sample': '取样区域无效',
                applied: '已应用白平衡'
            })) {
                await app.evaluate(`(() => {
                    const element = document.querySelector('${status}');
                    element.dataset.status = ${JSON.stringify(state)};
                    element.textContent = ${JSON.stringify(message)};
                })()`);
                await verifyContrast(theme, [action, status], 4.5);
            }
        }

        await app.evaluate("document.getElementById('btn-settings').click()");
        for (const theme of themes) {
            await app.evaluate(`window.contrastTheme(${JSON.stringify(theme)})`);
            await verifyContrast(theme, ['#settings-tab-button-api', '#btn-api-settings-help',
                '#settings-tab-api [aria-current=true]', '#provider-connection label'], 4.5);
        }
    });
});

async function controlCurrentNodeRequests(app) {
    await app.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        window.currentNodeRequests=[];
        const currentNodeFetch=window.fetch;
        const outputs=${JSON.stringify(cachedReferenceImages)};
        window.fetch=async(url,options={})=>{
            if(String(url)==='/proxy'&&options.body){
                const form=options.body instanceof FormData;
                const body=form?Object.fromEntries(options.body.entries()):JSON.parse(options.body);
                if(typeof body.prompt==='string'){
                    const images=body.images||body.image||[];
                    const references=form
                        ? await Promise.all(options.body.getAll('image[]').concat(options.body.getAll('image')).map(async file=>btoa(String.fromCharCode(...new Uint8Array(await file.arrayBuffer())))))
                        : (Array.isArray(images)?images:[images]).map(image=>String(image).split(',').at(-1));
                    currentNodeRequests.push({prompt:body.prompt,references});
                    return new Response(JSON.stringify({data:[{b64_json:outputs[(currentNodeRequests.length-1)%outputs.length]}]}),{headers:{'Content-Type':'application/json'}});
                }
            }
            return currentNodeFetch(url,options);
        };` });
    await reloadAppBrowser(app);
}

function dimmedNodeIds(app) {
    return app.evaluate(`[...document.querySelectorAll('#nodes-layer > .node')].filter(node => {
        const style = getComputedStyle(node);
        return style.filter.includes('grayscale(1)') && Number(style.opacity) > 0 && Number(style.opacity) < 1;
    }).map(node => node.id).sort()`);
}

async function marqueeNodes(app, first, last) {
    const [start, end] = await app.evaluate(`${JSON.stringify([first, last])}.map((id, index) => {
        const rect = document.getElementById(id).getBoundingClientRect();
        const offset = index === 0 ? -16 : 16;
        return { x: rect.left + offset, y: rect.top + offset };
    })`);
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, buttons: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 });
}

test('canvas run scope keeps four selected nodes at full emphasis until the preview closes', async () => {
    const nodes = Array.from({ length: 5 }, (_, i) => ({
        id: `text-${i}`, type: 'Text', x: 100 + i % 2 * 290, y: 150 + Math.floor(i / 2) * 220, width: 200
    }));
    await withAppBrowser({ ...session, nodes, canvas: { x: 0, y: 0, zoom: 1 } }, async app => {
        await marqueeNodes(app, 'text-0', 'text-3');
        const selection = () => app.evaluate("[...document.querySelectorAll('#nodes-layer > .node.selected')].map(node => node.id).sort()");
        const selectedIds = nodes.slice(0, 4).map(node => node.id);
        assert.deepEqual(await selection(), selectedIds);
        await nativeClick(app, '.canvas-run-scope-trigger');
        assert.equal(await app.evaluate("document.querySelector('#canvas-run-scope [data-selected-label]').textContent"), '仅选中的 4 个节点');
        assert.deepEqual(await dimmedNodeIds(app), ['text-4']);
        assert.ok(await app.evaluate("[...document.querySelectorAll('.node.selected')].every(node => getComputedStyle(node).opacity === '1' && getComputedStyle(node).filter === 'none')"));
        await nativeClick(app, '#canvas-run-scope label:has([value=all])');
        assert.deepEqual(await dimmedNodeIds(app), []);
        await nativeClick(app, '#canvas-run-scope label:has([value=selected-only])');
        assert.deepEqual(await dimmedNodeIds(app), ['text-4']);
        await nativeClick(app, '.canvas-run-scope-trigger');
        assert.deepEqual(await dimmedNodeIds(app), []);
        assert.deepEqual(await selection(), selectedIds);
    });
});

test('canvas run scope runs to two selected endpoints and executes their shared input only once', { timeout: 45000 }, async () => {
    const nodes = [
        { ...session.nodes[0], x: 100, y: 150, width: 240 },
        { ...session.nodes[1], x: 480, y: 150, width: 240 },
        { ...session.nodes[0], id: 'shared', x: 100, y: 480, width: 240, prompt: 'shared input' },
        { ...session.nodes[0], id: 'outside', x: 760, y: 480, width: 240, prompt: 'outside' }
    ];
    const connections = session.nodes.map(({ id }) => ({ ...cachedReferenceConnection, id: 'to-' + id,
        from: { nodeId: 'shared', port: 'image' }, to: { nodeId: id, port: 'referenceImages' } }));
    await withModelBrowser({ ...session, nodes, connections, canvas: { x: 0, y: 0, zoom: 1 } }, async app => {
        await controlCurrentNodeRequests(app);
        await marqueeNodes(app, 'editor-first', 'editor-second');
        await nativeClick(app, '.canvas-run-scope-trigger');
        const option = '#canvas-run-scope label:has([value=target-node])';
        assert.equal(await app.evaluate(`document.querySelector('${option}').innerText`), '运行到选中的 2 个节点');
        assert.deepEqual(await dimmedNodeIds(app), ['outside', 'shared']);
        await nativeClick(app, option);
        assert.deepEqual(await dimmedNodeIds(app), ['outside']);
        assert.equal(await app.evaluate('window.currentNodeRequests.length'), 0);
        await nativeClick(app, '[data-confirm-run-scope]');
        await app.waitFor("currentNodeRequests.length >= 3 && document.getElementById('btn-stop').disabled", 15000);
        const prompts = await app.evaluate('currentNodeRequests.map(request => request.prompt)');
        assert.equal(prompts[0], 'shared input');
        assert.deepEqual(prompts.slice(1).sort(), ['first local draft', 'second local draft']);
        await app.evaluate("document.getElementById('editor-first').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 220 }))");
        assert.equal(await app.evaluate("document.getElementById('context-menu-run-to-here').innerText.trim()"), '运行到选中的 2 个节点');
        await nativeClick(app, '#context-menu-run-to-here');
        await app.waitFor("currentNodeRequests.length >= 6 && document.getElementById('btn-stop').disabled", 15000);
        assert.deepEqual(await app.evaluate('currentNodeRequests.slice(3).map(request => request.prompt).sort()'), [...prompts].sort());
    });
});

test('canvas run scope previews live paths without requests and only confirms the chosen scope', { timeout: 45000 }, async () => {
    const unrelated = { ...session.nodes[0], id: 'editor-unrelated', x: 80, y: 420, prompt: 'unrelated draft' };
    await withModelBrowser({ ...session, nodes: [...session.nodes, unrelated], connections: [cachedReferenceConnection] }, async app => {
        await controlCurrentNodeRequests(app);
        await openNode(app, 'editor-second');
        await app.evaluate("document.getElementById('editor-second-prompt').focus()");
        const combo = { key: 'Enter', code: 'Enter', modifiers: 2 };
        await app.send('Input.dispatchKeyEvent', { ...combo, type: 'keyDown' });
        await app.send('Input.dispatchKeyEvent', { ...combo, type: 'keyUp' });
        assert.ok(await app.evaluate(`document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true, isComposing: true
        }))`));

        await nativeClick(app, '.canvas-run-scope-trigger');
        await app.waitFor("document.querySelector('#canvas-run-scope:popover-open') !== null");
        assert.equal(await app.evaluate("document.querySelector('#canvas-run-scope [data-cost-limits], .model-reference-pricing, #statistics-reference-cost') === null"), true);
        assert.doesNotMatch(await app.evaluate("document.querySelector('#canvas-run-scope').textContent"), /参考费用|预计调用|费用未知|成本上限/);
        const routes = () => app.evaluate(`Object.fromEntries(
            ['editor-first','editor-second','editor-unrelated'].map(id => [id, document.getElementById(id).dataset.canvasRunRoute || '']))`);
        assert.deepEqual(await routes(), { 'editor-first': 'reuse', 'editor-second': 'run', 'editor-unrelated': '' });
        assert.deepEqual(await dimmedNodeIds(app), ['editor-first', 'editor-unrelated']);
        assert.equal(await app.evaluate("document.querySelector('[data-conn-id=cached-reference]').dataset.canvasRunRoute"), 'reuse');
        await nativeClick(app, '#canvas-run-scope label:has([value=all])');
        assert.deepEqual(await routes(), { 'editor-first': 'run', 'editor-second': 'run', 'editor-unrelated': 'run' });
        assert.deepEqual(await dimmedNodeIds(app), []);
        await nativeClick(app, '#canvas-run-scope label:has([value=target-node])');
        assert.deepEqual(await routes(), { 'editor-first': 'run', 'editor-second': 'run', 'editor-unrelated': '' });
        assert.deepEqual(await dimmedNodeIds(app), ['editor-unrelated']);
        assert.equal(await app.evaluate("document.querySelector('[data-conn-id=cached-reference]').dataset.canvasRunRoute"), 'run');
        assert.equal(await app.evaluate('window.currentNodeRequests.length'), 0);

        await app.send('Input.dispatchKeyEvent', { key: 'Escape', code: 'Escape', type: 'keyDown' });
        await app.send('Input.dispatchKeyEvent', { key: 'Escape', code: 'Escape', type: 'keyUp' });
        assert.equal(await app.evaluate('document.activeElement.className'), 'canvas-run-scope-trigger');
        assert.deepEqual(await routes(), { 'editor-first': '', 'editor-second': '', 'editor-unrelated': '' });
        assert.deepEqual(await dimmedNodeIds(app), []);
        await nativeClick(app, '.canvas-run-scope-trigger');
        await nativeClick(app, '#canvas-run-scope label:has([value=target-node])');
        await nativeClick(app, '[data-confirm-run-scope]');
        await app.waitFor("window.currentNodeRequests.length===2 && document.getElementById('editor-second-run-status').textContent==='完成' && document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('window.currentNodeRequests.map(request=>request.prompt)'), ['first local draft', 'second local draft']);
        await waitForAutosave(app);
        await app.evaluate("document.getElementById('canvas-container').focus()");
        await app.send('Input.dispatchKeyEvent', { ...combo, type: 'keyDown' });
        await app.send('Input.dispatchKeyEvent', { ...combo, type: 'keyUp' });
        await app.waitFor("window.currentNodeRequests.length===5 && document.getElementById('editor-second-run-status').textContent==='完成' && document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('window.currentNodeRequests.slice(2).map(request=>request.prompt).sort()'),
            ['first local draft', 'second local draft', 'unrelated draft']);
    });
});

test('parameter run executes only its current node and reuses cached upstream images', { timeout: 45000 }, async () => {
    await withModelBrowser({ ...session, nodes: session.nodes.map((node,index)=>index===0?{...node,generationCount:2}:node), connections: [cachedReferenceConnection] }, async app => {
        await controlCurrentNodeRequests(app);
        await app.evaluate("document.getElementById('editor-first').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}));document.getElementById('context-menu-run-to-here').click()");
        await app.waitFor("document.getElementById('editor-first-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled");
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(record=>record.value.nodes.find(node=>node.id==='editor-first').mediaAssetKeys?.length===2)");
        const sourceKeys = await app.evaluate("fetch('/api/storage/documents/session').then(response=>response.json()).then(record=>record.value.nodes.find(node=>node.id==='editor-first').mediaAssetKeys)");
        assert.equal(sourceKeys.length, 2, 'the complete upstream batch is genuinely generated and durably cached before clicking the parameter action');
        await reloadAppBrowser(app);

        await openNode(app, 'editor-second');
        await app.evaluate('window.currentNodeRequests=[]');
        await clickParameterRun(app);
        await app.waitFor('currentNodeRequests.length===1');
        await app.waitFor("document.getElementById('editor-second-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('currentNodeRequests.map(request=>request.prompt)'), ['second local draft'], 'the parameter action must not send another provider request for its cached upstream node');
        assert.deepEqual(await app.evaluate('currentNodeRequests[0].references'), cachedReferenceImages, 'the request reopens every cached upstream original in order');

        // Completion can precede the preview's final layout and panel relocation.
        await app.waitFor("document.querySelector('#editor-second .image-node-result-preview img')?.naturalWidth > 0");
        await changeField(app, 'editor-second-generation-count', '2');
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await app.evaluate('window.currentNodeRequests=[]');
        await clickParameterRun(app, {
            whilePressed: () => app.evaluate(`new Promise(resolve => {
                document.getElementById('editor-second').style.top = '260px';
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            })`)
        });
        // Both outputs must come from the same native click.
        await app.waitFor('currentNodeRequests.length===2', 15000);
        await app.waitFor("document.getElementById('editor-second-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('currentNodeRequests.map(request=>request.prompt)'), ['second local draft', 'second local draft'], 'batch count repeats only the current node');
        assert.deepEqual(await app.evaluate('currentNodeRequests.map(request=>request.references)'), [cachedReferenceImages,cachedReferenceImages]);
        assert.deepEqual(await app.evaluate("fetch('/api/storage/documents/session').then(response=>response.json()).then(record=>record.value.nodes.find(node=>node.id==='editor-first').mediaAssetKeys)"), sourceKeys, 'running the current node preserves ownership of the cached upstream original');
    });
});

test('parameter run with missing upstream cache fails without generation while explicit run-to-here still includes upstream', { timeout: 45000 }, async () => {
    await withModelBrowser({ ...session, connections: [cachedReferenceConnection] }, async app => {
        await controlCurrentNodeRequests(app);
        await openNode(app, 'editor-second');
        await clickParameterRun(app);
        await app.waitFor("document.getElementById('editor-second-run-status').textContent==='失败'&&document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('currentNodeRequests'), [], 'missing cached inputs must never cause an upstream request or a reference-free current request');
        assert.equal(await app.evaluate("document.getElementById('editor-first-run-status').textContent"), '待运行');
        assert.match(await app.evaluate("document.getElementById('editor-second-error').textContent"), /参考图输入.*未读取到图片数据/);

        await app.evaluate("document.getElementById('editor-second').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}));document.getElementById('context-menu-run-to-here').click()");
        await app.waitFor('currentNodeRequests.length===2');
        await app.waitFor("document.getElementById('editor-second-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('currentNodeRequests.map(request=>request.prompt)'), ['first local draft','second local draft']);
    });
});

test('parameter run rejects a missing source alongside a cached source on the shared reference input', { timeout: 45000 }, async () => {
    const missingSource = { ...session.nodes[0], id: 'uncached-source', x: 80, y: 500, prompt: 'must not run' };
    const missingConnection = { ...cachedReferenceConnection, id: 'uncached-reference', from: { nodeId: missingSource.id, port: 'image' }, order: 1 };
    await withModelBrowser({ ...session, nodes: [...session.nodes,missingSource], connections: [cachedReferenceConnection,missingConnection] }, async app => {
        await controlCurrentNodeRequests(app);
        await app.evaluate("document.getElementById('editor-first').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}));document.getElementById('context-menu-run-to-here').click()");
        await app.waitFor("document.getElementById('editor-first-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled");
        await openNode(app, 'editor-second');
        await app.evaluate('window.currentNodeRequests=[]');
        await clickParameterRun(app);
        await app.waitFor("document.getElementById('editor-second-run-status').textContent==='失败'&&document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('currentNodeRequests'), [], 'one cached connection cannot hide the missing source or trigger automatic upstream generation');
        assert.match(await app.evaluate("document.getElementById('editor-second-error').textContent"), /已连接 1 个参考图输入.*未读取到图片数据/);
        assert.equal(await app.evaluate("document.getElementById('uncached-source-run-status').textContent"), '待运行');
    });
});

test('parameter run reuses an unfixed upstream text reply as its effective prompt', { timeout: 30000 }, async () => {
    const cachedPrompt = 'cached upstream prompt';
    const textSource = { ...session.nodes[0], type: 'TextChat', apiConfigId: 'chat', fixed: false,
        isSucceeded: true, lastText: cachedPrompt, lastResponse: cachedPrompt };
    const connection = { id: 'cached-prompt', from: { nodeId: 'editor-first', port: 'text' }, to: { nodeId: 'editor-second', port: 'prompt' }, type: 'text' };
    await withModelBrowser({ ...session, nodes: [textSource,session.nodes[1]], connections: [connection] }, async app => {
        await controlCurrentNodeRequests(app);
        await openNode(app, 'editor-second');
        await clickParameterRun(app);
        await app.waitFor('currentNodeRequests.length===1');
        await app.waitFor("document.getElementById('editor-second-run-status').textContent==='完成'&&document.getElementById('btn-stop').disabled");
        assert.deepEqual(await app.evaluate('currentNodeRequests.map(request=>request.prompt)'), [cachedPrompt]);
        assert.equal(await app.evaluate("document.getElementById('editor-first-response').textContent.trim()"), cachedPrompt);
    });
});

const tallCard = { ...session.nodes[0], height: 486, userResized: true, textareaHeights: { prompt: 400 } };

test('prompt grows up to six lines, yields lines in a tight editor, then scrolls until manually resized', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, nodes: [tallCard] }, checkPromptSizing);
});

test('Web prompt respects the same auto-sizing and manual resize limits', { timeout: 45000 }, async () => {
    await withSite('/preview/', async app => {
        await setupImageWorkflow(app, 'https://controlled.test/v1', 'fixture');
        const { apiConfigId, providerId, ...node } = tallCard;
        await importCanvas(app, { nodes: [node] });
        // Web centers imported workflows. Match the saved Local card position.
        await app.drag('#editor-first', { x: node.x + node.width / 2, y: node.y + node.height / 2 });
        await checkPromptSizing(app);
    });
});

async function checkPromptSizing(app) {
    // A wider viewport lets the editor move beside the card and fit all six lines.
    const tightViewport = { width: 740, height: 760, deviceScaleFactor: 1, mobile: false };
    await app.send('Emulation.setDeviceMetricsOverride', tightViewport);
    await openNode(app, 'editor-first');
    const measures = [];
    const measure = async () => {
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        return app.evaluate("(()=>{const p=document.getElementById('editor-first-prompt'),s=getComputedStyle(p);return {h:p.offsetHeight,line:parseFloat(s.lineHeight),extra:parseFloat(s.paddingTop)+parseFloat(s.paddingBottom)+parseFloat(s.borderTopWidth)+parseFloat(s.borderBottomWidth),scroll:p.scrollHeight,client:p.clientHeight}})()");
    };
    for (const lines of [1, 4, 12, 20, 1]) {
        await changeField(app, 'editor-first-prompt', Array(lines).fill('short line').join('\n'));
        measures.push(await measure());
        if (lines >= 12) {
            await app.waitFor(`(() => {
                const card = document.getElementById('editor-first').getBoundingClientRect();
                const panel = document.getElementById('image-parameter-panel');
                const box = panel.getBoundingClientRect();
                const run = panel.querySelector('[data-parameter-action=generate]');
                const button = run.getBoundingClientRect();
                return box.top >= card.bottom && box.bottom <= innerHeight
                    && button.top >= box.top && button.bottom <= box.bottom
                    && run.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2));
            })()`);
        }
    }
    assert.ok(Math.abs(measures[0].h-(measures[0].line*2+measures[0].extra))<=2, JSON.stringify(measures));
    assert.ok(measures[1].h>measures[0].h);
    const minimum = measures[2].line*2+measures[2].extra;
    const maximum = measures[2].line*6+measures[2].extra;
    assert.ok(measures[2].h>=minimum-2, 'the auto-sized prompt never gives up its two-line minimum');
    assert.ok(measures[2].h<maximum-2, 'a tight editor gives up prompt lines to keep its fixed actions in view');
    assert.equal(measures[2].h, measures[3].h);
    assert.ok(measures[3].scroll>measures[3].client);
    assert.equal(measures[4].h, measures[0].h);

    await app.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: 1, mobile: false });
    await changeField(app, 'editor-first-prompt', Array(12).fill('short line').join('\n'));
    const roomy = await measure();
    assert.ok(Math.abs(roomy.h-maximum)<=2, `a roomy editor caps the auto-sized prompt at six lines: ${JSON.stringify(roomy)}`);
    assert.ok(roomy.scroll>roomy.client, 'long text scrolls at the six-line ceiling');
    assert.ok(await app.evaluate(`(() => {
        const box = document.getElementById('image-parameter-panel').getBoundingClientRect();
        const nav = document.getElementById('canvas-navigation').getBoundingClientRect();
        return box.right < nav.left && box.bottom > nav.top - 8 && box.bottom <= innerHeight - 11;
    })()`), 'the prompt can use the free space to the left of the canvas controls');

    await app.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 1200, deviceScaleFactor: 1, mobile: false });
    const grip = await app.evaluate(`(async () => {
        const input = document.getElementById('editor-first-prompt');
        input.scrollIntoView({ block: 'center' });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const { right, bottom } = input.getBoundingClientRect();
        return { x: right - 5, y: bottom - 5 };
    })()`);
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...grip });
    await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...grip, button: 'left', buttons: 1, clickCount: 1 });
    const end = { x: grip.x, y: grip.y + 72 };
    await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, button: 'left', buttons: 1 });
    await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', buttons: 0, clickCount: 1 });
    const height = "document.getElementById('editor-first-prompt').offsetHeight";
    await app.waitFor(`${height} > ${roomy.h + 30}`);
    const manualHeight = await app.evaluate(height);
    await changeField(app, 'editor-first-prompt', 'short prompt after the drag');
    await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    assert.equal(await app.evaluate(height), manualHeight, 'continuing to edit keeps the dragged height');
    await app.send('Emulation.setDeviceMetricsOverride', tightViewport);
    assert.equal((await measure()).h, manualHeight, 'a tight editor preserves the manual height');
    await app.evaluate("document.getElementById('editor-first-prompt').style.removeProperty('height')");
    assert.equal((await measure()).h, measures[0].h, 'clearing the height restores automatic sizing');
    assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-image-generation-dirty]')"), null);
}

test('parameter dropdowns escape scrolling containers and keep every option reachable', { timeout: 30000 }, async () => {
    await withAppBrowser({ ...session, models: session.models.map(model => model.id === 'image' ? {...model, modelId: 'gemini-image', protocol: 'google'} : model) }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 540, deviceScaleFactor: 1, mobile: false });
        await openNode(app, 'editor-first');
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await nativeClick(app, '#image-parameter-panel .image-parameter-settings-entry');
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        for (const id of ['aspect', 'resolution']) {
            await app.evaluate(`document.getElementById('editor-first-${id}').nextElementSibling.scrollIntoView({block:'nearest'})`);
            await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            const wrapper = `#editor-first-${id} + .node-select`;
            if (await app.evaluate(`document.querySelector('${wrapper} .node-select-trigger').hidden`)) {
                const last = `${wrapper} .image-size-choices button:enabled:last-child`;
                await nativeClick(app, last);
                assert.equal(await app.evaluate(`document.querySelector('${last}').getAttribute('aria-pressed')`), 'true');
                continue;
            }
            await nativeClick(app, `#editor-first-${id} + .node-select .node-select-trigger`);
            await app.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 380, deviceScaleFactor: 1, mobile: false });
            await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            const result = await app.evaluate(`(()=>{const p=document.querySelector('#editor-first-${id} + .node-select .node-select-panel'),r=p.getBoundingClientRect(),items=[...p.querySelectorAll('button')];items.at(-1).scrollIntoView({block:'nearest'});const b=items.at(-1).getBoundingClientRect();return {classes:p.className,open:p.matches(':popover-open'),parentOpen:p.closest('.image-parameter-settings-popup').matches(':popover-open'),style:p.style.cssText,bounds:r.toJSON(),reachable:items.at(-1).contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))}})()`);
            assert.ok(result.bounds.top>=8&&result.bounds.bottom<=372&&result.reachable, `${id}: ${JSON.stringify(result)}`);
            await nativeClick(app, `#editor-first-${id} + .node-select .node-select-option:last-child`);
        }
    });
});

const modelEntry = '#image-parameter-panel .image-parameter-model-entry';
const modelFields = '#editor-first-parameter-settings [data-parameter-group=model]';
const modelPicker = modelFields + ' #editor-first-model-picker';
const pickerSummary = modelPicker + ' summary';
const element = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
const modelFieldsVisible = element(modelFields) + '.checkVisibility()';

async function dismissChoices(app) {
    await key(app, 'Escape');
    assert.equal(await app.evaluate(element(modelPicker) + '.open'), false, 'Escape collapses the provider list');
    assert.equal(await app.evaluate(modelFieldsVisible), true, 'the model entry stays open');
    assert.ok(await app.evaluate('document.activeElement === ' + element(pickerSummary)), 'focus returns to the current summary');
}

test('native provider and model choices stay inside the open settings submenu', { timeout: 30000 }, async () => {
    const site = { ...session.providers[0], id: 'studio', name: '另一个供应商' };
    const second = { ...session.models[1], id: 'alternate', providerIds: [site.id] };
    const draft = { ...session, providers: [...session.providers, site], models: [...session.models, second] };
    await withAppBrowser(draft, async app => {
        await openNode(app, 'editor-first');
        await hitControl(app, modelEntry);
        await hitControl(app, pickerSummary);
        assert.ok(await app.evaluate(modelFieldsVisible), 'opening provider options keeps the parent open');
        await hitControl(app, modelPicker + ' [data-site=studio]');
        const selected = element(modelPicker + ' [data-site=studio][aria-pressed=true]');
        assert.ok(await app.evaluate(selected + '.checkVisibility()'));
        await dismissChoices(app);
        await hitControl(app, pickerSummary);
        await hitControl(app, modelPicker + ' [data-choice=alternate]');
        const binding = await app.evaluate("['apiconfig', 'provider'].map(key => document.getElementById('editor-first-' + key).value)");
        assert.deepEqual(binding, ['alternate', 'studio']);
        assert.ok(await app.evaluate('document.activeElement === ' + element(pickerSummary)));
        assert.ok(await app.evaluate(modelFieldsVisible), 'choosing a model leaves the parameter menu accessible');
    });
});

test('model entry restores its fields after Escape and reopening', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await openNode(app, 'editor-first');
        const heading = element(modelFields + ' .node-model-settings-heading');
        for (let i = 0; i < 3; i++) {
            await hitControl(app, modelEntry);
            assert.equal(await app.evaluate("document.getElementById('editor-first-parameter-settings').getAttribute('aria-label')"), '模型与供应商');
            assert.equal(await app.evaluate(heading + '.checkVisibility()'), false, 'the entry name replaces the repeated visible heading');
            await hitControl(app, pickerSummary);
            for (const selector of ['[data-site=provider]', '[data-choice=image]']) {
                const selected = element(modelPicker + ' ' + selector + '[aria-pressed=true]');
                assert.ok(await app.evaluate(selected + '?.checkVisibility()'), selector + ' is visible and selected on open ' + (i + 1));
            }
            await dismissChoices(app);
            await key(app, 'Escape');
            assert.equal(await app.evaluate("document.getElementById('editor-first-parameter-settings').matches(':popover-open')"), false);
            assert.ok(await app.evaluate('document.activeElement === ' + element(modelEntry)), 'Escape returns from the menu to its button');
            await app.waitFor('!(' + modelFieldsVisible + ')');
        }
        for (const entry of ['settings', 'more']) {
            await hitControl(app, '#image-parameter-panel .image-parameter-' + entry + '-entry');
            assert.equal(await app.evaluate(modelFieldsVisible), false, 'the model fields stay out of ' + entry);
        }
    });
});

test('footer entries toggle their menus and size entry reports current settings', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await openNode(app, 'editor-first');
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-settings-entry').textContent"), '尺寸 · 自动');
        const modelEntry = '#image-parameter-panel .image-parameter-model-entry';
        await nativeClick(app, modelEntry); await nativeClick(app, modelEntry);
        assert.equal(await app.evaluate("document.getElementById('editor-first-parameter-settings').matches(':popover-open')"), false, 'second model click closes menu');
        await nativeClick(app, modelEntry);
        assert.ok(await app.evaluate("document.querySelector('#editor-first-parameter-settings [data-parameter-group=model]').checkVisibility()"));
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        await nativeClick(app, '#image-parameter-panel .image-parameter-settings-entry');
        assert.ok(await app.evaluate("document.querySelector('#editor-first-parameter-settings [data-parameter-group=size]').checkVisibility()"), 'size summary opens size settings directly');
        await nativeClick(app, modelEntry);
        assert.ok(await app.evaluate("document.querySelector('#editor-first-parameter-settings [data-parameter-group=model]').checkVisibility()&&!document.querySelector('#editor-first-parameter-settings [data-parameter-group=size]').checkVisibility()"), 'one pointer click switches directly from size to model');
        await nativeClick(app, '#image-parameter-panel .image-parameter-more-entry');
        assert.ok(await app.evaluate("document.getElementById('editor-first-quality').closest('.node-field').checkVisibility()&&!document.querySelector('#editor-first-parameter-settings [data-parameter-group=model]').checkVisibility()"), 'More owns quality and excludes model settings');
        await nativeClick(app, '#image-parameter-panel .image-parameter-settings-entry');
        assert.ok(await app.evaluate("document.querySelector('#editor-first-parameter-settings [data-parameter-group=size]').checkVisibility()"), 'size entry switches directly from More without an extra close click');
        assert.equal(await app.evaluate("document.querySelector('#editor-first-parameter-settings [data-parameter-group-toggle]')"), null, 'dedicated popup contains no category switches');
        await changeField(app, 'editor-first-aspect', '3:4');
        await changeField(app, 'editor-first-resolution', '1K');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-settings-entry').textContent"), '3:4 · 1K');
        await changeField(app, 'editor-first-aspect', ''); await changeField(app, 'editor-first-resolution', '');
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel .image-parameter-settings-entry').textContent"), '尺寸 · 自动');
    });
});

test('an already open submenu follows viewport constraints when the window shrinks', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await openNode(app, 'editor-first');
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await nativeClick(app, '#image-parameter-panel .image-parameter-settings-entry');
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 300, deviceScaleFactor: 1, mobile: false });
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const bounds = await app.evaluate("document.getElementById('editor-first-parameter-settings').getBoundingClientRect().toJSON()");
        assert.ok(bounds.left>=12&&bounds.right<=348&&bounds.top>=12&&bounds.bottom<=288, JSON.stringify(bounds));
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 420, deviceScaleFactor: 1, mobile: false });
        // Focusing a transformed canvas item can scroll its containing layout;
        // the editor still belongs to the screen rather than that clipped area.
        await app.evaluate("document.getElementById('main-layout').scrollLeft=100;window.dispatchEvent(new Event('resize'));new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        assert.ok(await app.evaluate("document.getElementById('canvas-container').getBoundingClientRect().right<innerWidth-60"), 'the fixture reproduces a canvas partly outside the window');
        const clippedLayout = await app.evaluate(`(() => {
            const panel = document.getElementById('image-parameter-panel');
            const rect = selector => panel.querySelector(selector).getBoundingClientRect();
            const entries = ['.image-parameter-settings-entry', '.image-parameter-model-entry', '.image-parameter-more-entry'].map(rect);
            const count = rect('.generation-count-control');
            const generate = rect('[data-parameter-action=generate]');
            return {
                panel: panel.getBoundingClientRect().toJSON(),
                fits: panel.scrollWidth <= panel.clientWidth + 1,
                readable: [...entries, count, generate].every(box => box.width >= 32),
                aligned: entries.every(box => Math.abs(box.top - entries[0].top) < 1) &&
                    Math.abs(count.top - generate.top) < 1 && generate.top >= entries[0].bottom + 7
            };
        })()`);
        assert.ok(clippedLayout.panel.width>=280&&clippedLayout.panel.left>=12&&clippedLayout.panel.right<=348, JSON.stringify(clippedLayout));
        assert.ok(clippedLayout.fits && clippedLayout.readable && clippedLayout.aligned,
            'the shifted narrow viewport keeps settings aligned above the count and generation controls');
    });
});

test('generation keeps prompt above one footer row and reuses settings through a dismissible submenu', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await openNode(app, 'editor-first');
        assert.equal(await app.evaluate("document.querySelector('#editor-first-prompt-field > label, #editor-first-assistant')"), null);
        assert.equal(await app.evaluate("document.getElementById('editor-first-prompt').getAttribute('aria-label')"), '提示词');
        const controls = await app.evaluate("(()=>{const f=document.querySelector('.image-parameter-footer'),m=f.querySelector('.image-parameter-model-entry').getBoundingClientRect(),g=f.querySelector('[data-parameter-action=generate]').getBoundingClientRect(),s=f.querySelector('.image-parameter-settings-entry').getBoundingClientRect();return {aligned:Math.abs(m.top-g.top)<2&&Math.abs(s.top-g.top)<2,width:m.width,ordered:s.right<m.left&&m.right<g.left}})()");
        assert.ok(controls.aligned&&controls.ordered, 'footer controls stay aligned and ordered');
        await nativeClick(app, '#image-parameter-panel .image-parameter-settings-entry');
        assert.ok(await app.evaluate("document.getElementById('editor-first-parameter-settings').matches(':popover-open')&&document.querySelector('.image-parameter-footer').contains(document.getElementById('editor-first-generation-count'))"));
        await changeField(app, 'editor-first-resolution', 'custom');
        await changeField(app, 'editor-first-custom-resolution-width', '1536');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        assert.equal(await app.evaluate("document.getElementById('editor-first-parameter-settings').matches(':popover-open')"), false);
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), false, 'Escape dismisses the submenu before the editor');
        await openNode(app, 'editor-second'); await openNode(app, 'editor-first');
        assert.equal(await app.evaluate("document.getElementById('editor-first-custom-resolution-width').value"), '1536');
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 1, mobile: false });
        await app.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await nativeClick(app, '#image-parameter-panel .image-parameter-settings-entry');
        const bounds = await app.evaluate("document.getElementById('editor-first-parameter-settings').getBoundingClientRect().toJSON()");
        assert.ok(bounds.left>=12&&bounds.right<=348&&bounds.top>=12);
    });
});

async function editorMeasurements(app, id) {
    return app.evaluate(`(()=>{const panel=document.getElementById('image-parameter-panel');return {panels:document.querySelectorAll('.image-parameter-panel:not([hidden])').length,width:panel.getBoundingClientRect().width,font:getComputedStyle(document.getElementById('${id}-prompt')).fontSize,ownsPrompt:panel.contains(document.getElementById('${id}-prompt'))}})()`);
}

test('selecting a card surrounded by neighbors keeps its editor directly below it', async () => {
    const anchor = { id: 'anchor', type: 'ImageResize', x: 820, y: 100, width: 280, height: 220, userResized: true };
    const neighbors = Array.from({ length: 5 }, (_, i) => ({
        id: 'neighbor-' + i, type: 'ImageImport', x: 460 + i * 200, y: 350, width: 180, height: 180, userResized: true
    }));
    neighbors.push({ ...neighbors[0], id: 'left', x: 590, y: 100 }, { ...neighbors[0], id: 'right', x: 1150, y: 100 });
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, toolbarPinned: true, canvas: { x: 0, y: 0, zoom: 1 },
        nodes: [anchor, ...neighbors], connections: [] }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 900, deviceScaleFactor: 1, mobile: false });
        await nativeClick(app, '#anchor .image-resize-preview');
        await app.waitFor("document.getElementById('image-parameter-panel').dataset.nodeId === 'anchor'");
        await app.evaluate("Promise.all(document.getElementById('image-parameter-panel').getAnimations().map(a => a.finished))");
        const [card, panel] = await app.evaluate("['anchor', 'image-parameter-panel'].map(id => document.getElementById(id).getBoundingClientRect().toJSON())");
        assert.ok(panel.top >= card.bottom && panel.top <= card.bottom + 24, JSON.stringify({ card, panel }));
        assert.ok(Math.abs(panel.left + panel.width / 2 - card.left - card.width / 2) <= 1, JSON.stringify({ card, panel }));
    });
});

test('corner placement keeps neighboring output ports reachable when the selected card fills the canvas', async () => {
    const anchor = { id: 'anchor', type: 'ImageResize', x: 60, y: 65, width: 740, height: 500, userResized: true };
    const right = { id: 'right', type: 'ImageImport', x: 665, y: 90, width: 180, height: 180, userResized: true };
    const left = { ...right, id: 'left', x: -153 };
    const bottomRight = { ...right, id: 'bottom-right', y: 365 };
    const bottomLeft = { ...left, id: 'bottom-left', y: 365 };
    for (const neighbors of [[right], [right, left], [right, left, bottomRight, bottomLeft]]) {
        await withAppBrowser({ autoCheckUpdatesOnLoad: false, toolbarPinned: true, canvas: { x: 0, y: 0, zoom: 1 },
            nodes: [anchor, ...neighbors], connections: [] }, async app => {
            await app.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 600, deviceScaleFactor: 1, mobile: false });
            const portIsReachable = id => app.evaluate(`(() => {
                const dot = document.querySelector('#${id} .node-port.output .port-dot');
                const r = dot.getBoundingClientRect();
                return dot.contains(document.elementFromPoint(r.x + r.width * 0.65, r.y + r.height / 2));
            })()`);
            for (const { id } of neighbors) assert.ok(await portIsReachable(id), id + ' is reachable before opening');
            await nativeClick(app, '#anchor .image-resize-preview');
            await app.waitFor("document.getElementById('image-parameter-panel').dataset.nodeId === 'anchor'");
            await app.evaluate("Promise.all(document.getElementById('image-parameter-panel').getAnimations().map(animation => animation.finished))");
            for (const { id } of neighbors) assert.ok(await portIsReachable(id), id + ' remains reachable beside the panel');
        });
    }
});

test('ordinary parameters use free space around the selected card without moving the canvas', { timeout: 40000 }, async () => {
    for (const [side, width, height, x, y, zoom] of [
        ['below', 1120, 720, 60, 95, 1], ['right', 1120, 720, 60, 398, 1],
        ['left', 1120, 720, 940, 505, 0.8], ['bottom', 390, 720, 62, 398, 1],
        ['below', 740, 520, 40, 40, 1], ['right', 740, 520, 40, 120, 1], ['bottom', 390, 620, 52, 330, 1],
        ['below', 1120, 720, 60, 314, 1]
    ]) {
        const nodes = [{ id: 'anchor', type: 'ImageResize', x, y, width: 280, height: 260, userResized: true }];
        await withAppBrowser({ autoCheckUpdatesOnLoad: false, toolbarPinned: true, canvas: { x: 0, y: 0, zoom }, nodes, connections: [] }, async app => {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
            await app.evaluate("document.querySelectorAll('.notice-close').forEach(button => button.click())");
            const box = () => app.evaluate("document.getElementById('anchor').getBoundingClientRect().toJSON()");
            const initial = await box();
            await nativeClick(app, '#anchor .image-resize-preview');
            await app.waitFor("document.getElementById('image-parameter-panel').dataset.nodeId === 'anchor'");
            await app.evaluate("Promise.all(document.getElementById('image-parameter-panel').getAnimations().map(a => a.finished.catch(() => {})))");
            const { panel, footprint, canConnect } = await app.evaluate(`(() => {
                const editor = document.getElementById('image-parameter-panel'), node = document.getElementById('anchor');
                const parts = [node, ...node.querySelectorAll('.node-header, .port-dot, .image-result-actions')]
                    .map(part => part.getBoundingClientRect()).filter(rect => rect.width && rect.height);
                const button = editor.querySelector('[data-parameter-action=connect-input]'), r = button.getBoundingClientRect();
                return { panel: editor.getBoundingClientRect().toJSON(), canConnect: button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
                    footprint: { left: Math.min(...parts.map(r => r.left)), right: Math.max(...parts.map(r => r.right)),
                        top: Math.min(...parts.map(r => r.top)), bottom: Math.max(...parts.map(r => r.bottom)) } };
            })()`);
            const card = await box();
            assert.deepEqual(card, initial, 'opening an editor keeps the card at the same screen coordinates');
            const gap = { below: panel.top - footprint.bottom,
                left: footprint.left - panel.right, right: panel.left - footprint.right };
            if (side === 'bottom') {
                assert.ok(panel.bottom > card.top + card.height / 2, JSON.stringify({ card, panel }));
            } else {
                assert.ok(gap[side] >= 11, `${side} at ${width}px / ${zoom}: ${JSON.stringify({ gap, card, panel })}`);
            }
            assert.ok(panel.left >= 11 && panel.right <= width - 11 && panel.top >= 11 && panel.bottom <= height - 11);
            assert.ok(canConnect, 'the connection action stays reachable');
        });
    }
});

test('titleless parameter editor keeps execution reachable while long content scrolls in compact windows', { timeout: 30000 }, async () => {
    await withAppBrowser(session, async app => {
        await openNode(app, 'editor-first');
        await changeField(app, 'editor-first-prompt', '需要保留和反复编辑的长提示词。\n'.repeat(80));
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 420, deviceScaleFactor: 1, mobile: false });
        await app.evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        await app.waitFor("(()=>{const button=document.querySelector('#image-parameter-panel [data-parameter-action=generate]'),r=button.getBoundingClientRect();return button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()");
        const measure = () => app.evaluate(`(()=>{
            const panel=document.getElementById('image-parameter-panel');
            const box=element=>{const r=element.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right}};
            const reachable=selector=>{const element=panel.querySelector(selector),r=element.getBoundingClientRect();return element.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
            return {header:box(panel.querySelector('header')),footer:box(panel.querySelector('footer')),
                title:panel.querySelector('h2').textContent,close:reachable('[data-parameter-action=close]'),run:reachable('[data-parameter-action=generate]'),
                overflow:panel.scrollWidth>panel.clientWidth};
        })()`);
        const before = await measure();
        assert.equal(before.title, '图片生成');
        assert.equal(before.close, false, 'corner close control is absent');
        assert.equal(before.run, true, 'generate stays directly clickable in a short window: '+JSON.stringify(await app.evaluate("(()=>{const panel=document.getElementById('image-parameter-panel'),button=panel.querySelector('[data-parameter-action=generate]'),r=button.getBoundingClientRect();return {panel:panel.getBoundingClientRect().toJSON(),button:r.toJSON(),hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML.slice(0,400),toolbar:document.getElementById('toolbar')?.getBoundingClientRect().toJSON()}})()")));
        assert.equal(before.overflow, false);
        assert.ok(await app.evaluate("document.querySelector('.image-parameter-scroll').clientHeight >= 140"),
            'a collapsed toolbar leaves enough space for useful editing');
        await app.evaluate("document.getElementById('editor-first-prompt').focus();document.getElementById('editor-first-prompt').scrollIntoView({block:'nearest'})");
        assert.ok(await app.evaluate(`(()=>{const input=document.getElementById('editor-first-prompt').getBoundingClientRect(),scroll=document.querySelector('.image-parameter-scroll').getBoundingClientRect();return Math.min(input.bottom,scroll.bottom)-Math.max(input.top,scroll.top)>=60})()`),
            'several prompt lines remain visible when editing in a short window');
        await app.evaluate("document.querySelector('.image-parameter-scroll').scrollTop=10000");
        assert.deepEqual(await measure(), before, 'scrolling content leaves the editor header and action bar in place');
        assert.equal(await app.evaluate("document.getElementById('editor-first-prompt').value.split('\\n').length"), 81);
    });
});

test('empty cards suggest their next action and the prompt action opens the existing editor', { timeout: 30000 }, async () => {
    const generate = { ...session.nodes[0], prompt: '', y: 80 };
    const nodes = [generate,
        { id: 'empty-import', type: 'ImageImport', x: 570, y: 80 },
        { id: 'empty-unlinked', type: 'ImagePreview', x: 80, y: 450 },
        { id: 'empty-linked', type: 'ImagePreview', x: 420, y: 450 }];
    const connections = [{ id: 'await-reference', from: { nodeId: 'empty-import', port: 'image' },
        to: { nodeId: 'empty-linked', port: 'image' }, type: 'image' }];
    const initScript = `window.emptyCardProviderCalls=0;const actualFetch=window.fetch.bind(window);
        window.fetch=(url, options)=>{if(url==='/proxy')window.emptyCardProviderCalls++;return actualFetch(url,options)};`;
    await withAppBrowser({ ...session, nodes, connections }, async app => {
        const promptAction = '#editor-first .image-first-empty-action';
        await app.waitFor(`document.querySelector('${promptAction}')?.textContent === '填写提示词'`);
        assert.equal(await app.evaluate("document.querySelector('#empty-import .image-first-empty-action').textContent"), '选择图片、视频或音频');
        assert.equal(await app.evaluate("document.querySelector('#empty-import .image-first-empty-detail').textContent"), '将图片拖到这里');
        assert.equal(await app.evaluate("document.querySelector('#empty-unlinked .image-first-empty-detail').textContent"), '从上游图片节点拖线连接');
        assert.equal(await app.evaluate("document.querySelector('#empty-linked .image-first-empty-detail').textContent"), '等待上游图片');
        const rendererChange = (message, options) => app.evaluate(`import('/js/features/media/display-image-renderer.js')
            .then(({createDisplayImageRenderer}) => createDisplayImageRenderer().updatePreviewPlaceholder(
                document.querySelector('#empty-linked .preview-placeholder'), ${JSON.stringify(message)}, ${JSON.stringify(options)}))`);
        await rendererChange('已释放内存，移入视野或点击恢复预览', { icon: 'cache', modifierClass: 'preview-placeholder-memory-released' });
        await app.waitFor(`(()=>{const placeholder=document.querySelector('#empty-linked .preview-placeholder');
            return !placeholder.querySelector('.image-first-empty-title') && placeholder.querySelector('.preview-placeholder-text').checkVisibility()
                && placeholder.innerText.includes('已释放内存') && !placeholder.innerText.includes('等待上游图片')})()`);
        await rendererChange('无输入图片', { resetReleasedState: true });
        await app.waitFor("document.querySelector('#empty-linked .image-first-empty-detail')?.textContent === '等待上游图片'");
        await app.evaluate("document.querySelectorAll('.notice-close').forEach(button=>button.click())");
        await nativeClick(app, promptAction);
        await app.waitFor("document.activeElement?.id === 'editor-first-prompt'");
        await changeField(app, 'editor-first-prompt', '方向明确的图片提示词');
        await app.waitFor(`document.querySelector('${promptAction}')?.hidden && document.querySelector('#editor-first .image-first-empty-detail')?.textContent === '打开节点参数以生成图片'`);
        assert.equal(await app.evaluate('emptyCardProviderCalls'), 0);
    }, { initScript });
});

test('one screen-space image editor follows selection and preserves edits, width and layout across closing, zoom and reload', { timeout: 45000 }, async () => {
    await withAppBrowser(session, async app => {
        const originalLayout = await geometry(app);
        assert.deepEqual(originalLayout, [
            { id: 'editor-first', left: '80px', top: '40px', width: 420 },
            { id: 'editor-second', left: '590px', top: '40px', width: 420 }
        ]);

        assert.equal(await app.evaluate("document.querySelector('#editor-first .image-first-placeholder button')"), null);
        await openNode(app, 'editor-first');
        assert.equal((await editorMeasurements(app, 'editor-first')).panels, 1);
        await changeField(app, 'editor-first-prompt', 'preserved first image prompt');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-group-toggle=size]').click()");
        await changeField(app, 'editor-first-resolution', 'custom');
        await changeField(app, 'editor-first-custom-resolution-width', '1536');
        await changeField(app, 'editor-first-custom-resolution-height', '1024');

        // Use the editor's keyboard resize control, rather than modifying its
        // dimensions or reading its preference implementation directly.
        await app.evaluate("document.querySelector('#image-parameter-panel [role=separator]').focus({preventScroll:true})");
        for (let step = 0; step < 3; step += 1) {
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight' });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight' });
        }
        const beforeZoom = await editorMeasurements(app, 'editor-first');
        assert.equal(beforeZoom.width, 542);
        assert.ok(Number.parseFloat(beforeZoom.font) >= 13, 'editor text retains the readable application font size');

        await openNode(app, 'editor-second');
        assert.deepEqual(await editorMeasurements(app, 'editor-second'), { ...beforeZoom, ownsPrompt: true });
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').contains(document.getElementById('editor-first-prompt'))"), false);
        await changeField(app, 'editor-second-prompt', 'preserved second image prompt');
        await app.evaluate("document.querySelector('#image-parameter-panel [data-parameter-action=close]').click()");
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true);

        await openNode(app, 'editor-first');
        assert.equal(await app.evaluate("document.getElementById('editor-first-prompt').value"), 'preserved first image prompt');
        assert.deepEqual(await app.evaluate("['resolution','custom-resolution-width','custom-resolution-height'].map(suffix=>document.getElementById('editor-first-'+suffix).value)"), ['custom', '1536', '1024']);
        assert.deepEqual(await editorMeasurements(app, 'editor-first'), beforeZoom);

        await app.evaluate("document.querySelector('#canvas-navigation .canvas-zoom-menu>summary').click();document.querySelector('#canvas-navigation [data-zoom=\"0.5\"]').click()");
        await app.waitFor("document.getElementById('zoom-level').textContent==='50%'");
        assert.deepEqual(await editorMeasurements(app, 'editor-first'), beforeZoom, 'zoom changes the canvas, not the editor width, text size or ownership');
        assert.deepEqual(await geometry(app), originalLayout, 'selection, closing and canvas zoom do not rewrite graph coordinates or node widths');

        // The real application session document is the persisted graph boundary.
        // No private in-memory node state is read to prove that edits survived.
        await app.waitFor(`(async()=>{const response=await fetch('/api/storage/documents/session').then(r=>r.json());const nodes=response.value?.nodes||[];return nodes.find(n=>n.id==='editor-first')?.prompt==='preserved first image prompt' && nodes.find(n=>n.id==='editor-second')?.prompt==='preserved second image prompt'})()`);
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>({nodes:r.value.nodes.map(n=>({id:n.id,x:n.x,y:n.y,width:n.width,prompt:n.prompt,resolution:n.resolution,customWidth:n.customWidth,customHeight:n.customHeight})),connections:r.value.connections}))");
        assert.deepEqual(saved.connections, []);
        assert.deepEqual(saved.nodes.find(node => node.id === 'editor-first'), {
            id: 'editor-first', x: 80, y: 40, width: 420, prompt: 'preserved first image prompt',
            resolution: 'custom', customWidth: '1536', customHeight: '1024'
        });
        assert.equal(saved.nodes.find(node => node.id === 'editor-second').prompt, 'preserved second image prompt');

        await reloadAppBrowser(app);
        await openNode(app, 'editor-second');
        assert.equal(await app.evaluate("document.getElementById('editor-second-prompt').value"), 'preserved second image prompt');
        assert.deepEqual(await editorMeasurements(app, 'editor-second'), beforeZoom);
        await openNode(app, 'editor-first');
        assert.deepEqual(await app.evaluate("['prompt','resolution','custom-resolution-width','custom-resolution-height'].map(suffix=>document.getElementById('editor-first-'+suffix).value)"), ['preserved first image prompt', 'custom', '1536', '1024']);
        assert.deepEqual(await geometry(app), originalLayout);
    });
});

test('cached workflows with the same node ID keep distinct editors when switching and deleting the other workflow node', { timeout: 45000 }, async () => {
    await withAppBrowser({ ...session, nodes: [], connections: [] }, async app => {
        const documents = ['A', 'B'].map(name => ({
            name,
            graph: {
                workflowId: `image-editor-workflow-${name.toLowerCase()}`,
                nodes: [{ id: 'shared', type: 'ImageGenerate', x: 150, y: 40, width: 420,
                    apiConfigId: 'image', providerId: 'provider', prompt: `${name} original prompt` }],
                connections: []
            }
        }));
        for (const { name, graph } of documents) {
            assert.equal(await app.evaluate(`fetch('/api/workflows/${name}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(graph)})}).then(response=>response.ok)`), true);
        }

        async function activate(name, prompt) {
            await app.evaluate("document.getElementById('btn-toggle-workflow').click()");
            await app.waitFor(`Boolean(document.querySelector('.workflow-item[data-name="${name}"]'))`);
            await app.evaluate(`document.querySelector('.workflow-item[data-name="${name}"]').click()`);
            await app.waitFor(`document.querySelector('.workflow-item[data-name="${name}"]')?.classList.contains('is-active')===true`);
            await app.evaluate("document.getElementById('btn-close-workflow').click()");
            await app.waitFor(`document.getElementById('shared-prompt')?.value===${JSON.stringify(prompt)}`);
            assert.equal(await app.evaluate("document.querySelectorAll('[id=\"shared-prompt\"]').length"), 1,
                'only the active workflow form participates in document-level control lookup');
            await openNode(app, 'shared');
            assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').contains(document.getElementById('shared-prompt'))"), true);
            assert.equal(await app.evaluate("document.getElementById('shared-prompt').value"), prompt);
        }

        await activate('A', 'A original prompt');
        await changeField(app, 'shared-prompt', 'A edited prompt');
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value?.nodes?.find(node=>node.id==='shared')?.prompt==='A edited prompt')");
        await activate('B', 'B original prompt');
        await activate('A', 'A edited prompt');
        await activate('B', 'B original prompt');

        await app.evaluate("document.getElementById('shared').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}));document.getElementById('context-menu-delete-nodes').click()");
        await app.waitFor("!document.getElementById('shared') && document.querySelectorAll('[id=\"shared-prompt\"]').length===0");
        assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true,
            'deleting the active node closes its editor');

        await activate('A', 'A edited prompt');
        assert.equal(await app.evaluate("document.querySelectorAll('.image-parameter-panel:not([hidden])').length"), 1);
        await app.waitFor("fetch('/api/storage/documents/session').then(response=>response.json()).then(document=>document.value?.nodes?.find(node=>node.id==='shared')?.prompt==='A edited prompt')");
    });
});
