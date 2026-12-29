import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { withAppBrowser } from './helpers/model-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';
import { checkNodeImagePreview, checkNodePreviewActions, cropCenterHalf, nativeClick, openParameters, runNode } from './helpers/image-first-integrated-fixture.mjs';
import { commerceImageSetSourceKey, normalizeCommerceImageSetPlan } from '../js/features/ecommerce-image-set/commerce-image-set-plan.js';

test('one Import card switches between file drops, URL and managed images', { timeout: 45000 }, async () => {
    const reference = 'a'.repeat(32), droppedReference = 'b'.repeat(32);
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, async app => {
        await app.evaluate(`document.querySelector('#canvas-container').dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, clientX: 200, clientY: 250
        }))`);
        const entry = '#context-menu-image-nodes [data-type="ImageImport"]';
        assert.equal(await app.evaluate(`document.querySelector('${entry}').textContent.trim()`), '导入');
        assert.equal(await app.evaluate("document.querySelector('[data-context-submenu] [data-type=FileImport], #context-menu [data-type=FileImport]')"), null);
        await app.evaluate(`document.querySelector('${entry}').click()`);
        await app.waitFor("document.querySelector('.node-import.image-first-card .image-first-empty-action')");
        await app.evaluate("document.querySelector('.node-import .image-first-empty-action').click()");
        await app.waitFor("document.querySelector('.node-import [data-file-import-preview]')?.value === 'picked file'");
        assert.equal(await app.evaluate("document.querySelector('.node-import [data-direction=output]').dataset.port"), 'text');
        assert.equal(await app.evaluate("getComputedStyle(document.querySelector('.node-import [data-file-import-image]')).display"), 'none');
        await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json())
            .then(doc => doc.value?.nodes.some(node => node.type === 'ImageImport' && node.fileImport?.id === '${reference}'))`);
        const nodeId = await app.evaluate("document.querySelector('.node-import').id");
        await app.evaluate(`(() => {
            const transfer = new DataTransfer();
            transfer.items.add(new File(['transfer data'], 'brief.pdf', { type: 'application/pdf' }));
            document.getElementById('${nodeId}').dispatchEvent(new DragEvent('drop', {
                dataTransfer: transfer, bubbles: true, cancelable: true
            }));
        })()`);
        await app.waitFor(`(() => {
            const card = document.querySelector('.node-import');
            const name = card.querySelector('[data-file-import-name]');
            return name.textContent === 'brief.pdf' && name.checkVisibility()
                && card.offsetHeight < 150 && !card.querySelector('.original-file-preview').checkVisibility();
        })()`);
        assert.equal(await app.evaluate("document.querySelectorAll('.node-import').length"), 1);
        assert.equal(await app.evaluate("document.querySelector('.node-import [data-direction=output]').dataset.port"), 'file');
        await app.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 440, deviceScaleFactor: 1, mobile: false });
        await app.evaluate(`document.getElementById('${nodeId}').click();
            document.querySelector('#image-parameter-panel .image-import-mode-btn[data-mode=url]').click()`);
        assert.equal(await app.evaluate("document.querySelector('.node-import [data-direction=output]').dataset.port"), 'file');
        assert.deepEqual(await app.evaluate(`Array.from(document.querySelectorAll('#image-parameter-panel .image-import-mode-btn'),
            button => button.getAttribute('aria-pressed'))`), ['false', 'true']);
        const editDraft = value => app.evaluate(`(() => {
            const url = document.getElementById('${nodeId}-url-input');
            url.value = ${JSON.stringify(value)};
            url.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('${nodeId}-url-apply').click();
        })()`);
        await editDraft('bad url');
        await app.waitFor(`(() => {
            const input = document.getElementById('${nodeId}-url-input');
            const error = document.getElementById('${nodeId}-url-feedback').getBoundingClientRect();
            const apply = document.getElementById('${nodeId}-url-apply').getBoundingClientRect();
            const scroll = input.closest('.image-parameter-scroll').getBoundingClientRect();
            return input.getAttribute('aria-invalid') === 'true' && error.height > 0
                && apply.height > 0 && error.top >= scroll.top && apply.bottom <= scroll.bottom;
        })()`);
        await editDraft(new URL('/tests/fixtures/missing-draft.png', await app.evaluate('location.href')).href);
        await app.waitFor(`document.getElementById('${nodeId}-url-feedback').textContent.includes('失败')`);
        await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json()).then(doc => {
            const node = doc.value?.nodes.find(item => item.id === '${nodeId}');
            return node?.importMode === 'original' && node.fileImport?.id === '${droppedReference}';
        })`);
        await app.evaluate("document.querySelector('#image-parameter-panel .image-import-mode-btn[data-mode=upload]').click()");
        assert.equal(await app.evaluate("document.querySelector('.node-import [data-file-import-name]').textContent"), 'brief.pdf');
        assert.equal(await app.evaluate(`document.getElementById('${nodeId}-url-input').value`), '');
        await app.evaluate("document.querySelector('#image-parameter-panel .image-import-mode-btn[data-mode=url]').click()");
        const imageUrl = new URL('/tests/fixtures/reference-red.png', await app.evaluate('location.href')).href;
        await editDraft(imageUrl);
        await app.waitFor(`!document.getElementById('${nodeId}-url-section').classList.contains('hidden')`);
        await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json()).then(doc => {
            const node = doc.value?.nodes.find(item => item.id === '${nodeId}');
            return node?.importMode === 'url' && node.imageUrl === '${imageUrl}' && !node.fileImport;
        })`);
        assert.equal(await app.evaluate("document.querySelector('.node-import [data-direction=output]').dataset.port"), 'image');
        await app.evaluate(`(() => {
            const transfer = new DataTransfer();
            transfer.items.add(new File(['transfer data'], 'from-url.pdf', { type: 'application/pdf' }));
            document.getElementById('${nodeId}').dispatchEvent(new DragEvent('drop', {
                dataTransfer: transfer, bubbles: true, cancelable: true
            }));
        })()`);
        await app.waitFor("document.querySelector('.node-import [data-file-import-name]')?.textContent === 'from-url.pdf'");
        assert.equal(await app.evaluate("document.querySelector('.node-import .image-import-url-section').classList.contains('hidden')"), true);
        await app.evaluate(`(async () => {
            document.getElementById('${nodeId}').click();
            const button = document.querySelector('#image-parameter-panel [data-image-import-copy]');
            if (!button || button.hidden) throw new Error('Upload copy is unavailable');
            const file = document.getElementById('${nodeId}-file');
            const data = await (await fetch('/tests/fixtures/reference-red.png')).blob();
            file.addEventListener('click', event => {
                event.preventDefault();
                const transfer = new DataTransfer();
                transfer.items.add(new File([data], 'copy.png', { type: 'image/png' }));
                file.files = transfer.files;
                file.dispatchEvent(new Event('change', { bubbles: true }));
            }, { once: true });
            button.click();
        })()`);
        await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json()).then(doc => {
            const node = doc.value?.nodes.find(item => item.id === '${nodeId}');
            return node?.importMode === 'upload' && !node.fileImport && node.mediaAssetKeys?.length === 1;
        })`);
        assert.equal(await app.evaluate("document.querySelectorAll('.node-import').length"), 1);
    }, { initScript: `(() => {
        window.__cainflowDesktop = { chooseFileImport: async () => ({ id: '${reference}', name: 'notes.md', kind: 'text' }) };
        const events = new EventTarget();
        window.chrome.webview = {
            addEventListener: events.addEventListener.bind(events),
            postMessageWithAdditionalObjects({ nodeId, requestId }, [file]) {
                const reply = (id, name) => events.dispatchEvent(new MessageEvent('message', { data: { type: 'cainflow-file-import-result',
                    nodeId, requestId: id, fileImport: { id: '${droppedReference}', name, kind: 'file' } } }));
                reply(crypto.randomUUID(), 'stale.pdf');
                reply(requestId, file.name);
            }
        };
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (url, ...options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                const kind = String(url).includes('${droppedReference}') ? 'file' : 'text';
                return Promise.resolve(Response.json({ kind, version: 'v1' }));
            }
            if (String(url).startsWith('/api/storage/file-imports/text?')) return Promise.resolve(Response.json({ text: 'picked file' }));
            return nativeFetch(url, ...options);
        };
    })()` });
});

test('a browser drop of two images over an Import card creates both image nodes', { timeout: 45000 }, async () => {
    await withAppBrowser({ nodes: [{ id: 'existing', type: 'ImageImport', x: 100, y: 100 }],
        connections: [], autoCheckUpdatesOnLoad: false }, async app => {
        await app.evaluate(`(async () => {
            const transfer = new DataTransfer();
            for (const name of ['reference-red.png', 'reference-blue.png']) {
                const data = await (await fetch('/tests/fixtures/' + name)).blob();
                transfer.items.add(new File([data], name, { type: 'image/png' }));
            }
            document.getElementById('existing-drop').dispatchEvent(new DragEvent('drop', {
                dataTransfer: transfer, clientX: 420, clientY: 280, bubbles: true, cancelable: true
            }));
        })()`);
        await app.waitFor("document.querySelectorAll('.node-import .file-drop-zone.has-image img').length === 2");
        assert.equal(await app.evaluate("document.querySelectorAll('.node-import').length"), 3);
        assert.equal(await app.evaluate("document.getElementById('existing-drop').classList.contains('has-image')"), false);
    });
});

test('a desktop Markdown drop creates a read-only source and saves only its reference', { timeout: 45000 }, async () => {
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, async app => {
        await app.evaluate(`(() => {
            const transfer = new DataTransfer();
            transfer.items.add(new File(['unused transfer body'], '需求.md', { type: 'text/markdown' }));
            document.getElementById('canvas-container').dispatchEvent(new DragEvent('drop', {
                dataTransfer: transfer, clientX: 200, clientY: 250, bubbles: true, cancelable: true
            }));
        })()`);
        await app.waitFor(`document.querySelector('[data-file-import-preview]')?.value === '# 原文件\\n\\n- 一项'`);
        const drop = await app.evaluate('window.fileDrop');
        assert.ok(drop.workflowId);
        assert.equal(await app.evaluate('document.querySelector("[data-file-import-preview]").readOnly'), true);
        await app.evaluate("document.querySelector('[data-file-import-preview]').click()");
        await app.waitFor("document.querySelector('#image-parameter-panel [data-file-import-open]')?.checkVisibility()");
        assert.equal(await app.evaluate("document.querySelector('#image-parameter-panel [data-file-import-open]').textContent"), '需求.md');
        assert.equal(await app.evaluate(`document.querySelector('#${drop.nodeId} [data-port=text]')?.dataset.direction`), 'output');
        await app.waitFor(`fetch('/api/storage/documents/session').then(response => response.json())
            .then(document => document.value?.nodes.some(node => node.type === 'ImageImport' && node.fileImport?.id === '${'a'.repeat(32)}'))`);
        const stored = await app.evaluate(`fetch('/api/storage/documents/session').then(response => response.json())
            .then(document => document.value.nodes.find(node => node.type === 'ImageImport'))`);
        assert.deepEqual(stored.fileImport, { id: 'a'.repeat(32), name: '需求.md' });
        assert.doesNotMatch(JSON.stringify(stored), /原文件|unused transfer body/);
    }, {
        initScript: `(() => {
            const events = new EventTarget();
            window.chrome.webview = {
                addEventListener: events.addEventListener.bind(events),
                postMessageWithAdditionalObjects(message, files) {
                    window.fileDrop = message;
                    queueMicrotask(() => events.dispatchEvent(new MessageEvent('message', {
                        data: { type: 'cainflow-file-import-result', nodeId: message.nodeId, requestId: message.requestId,
                            fileImport: { id: '${'a'.repeat(32)}', name: files[0].name } }
                    })));
                }
            };
            const fetchOriginal = window.fetch.bind(window);
            window.fetch = (url, ...options) => {
                if (String(url).startsWith('/api/storage/file-imports/info?')) return Promise.resolve(Response.json({ kind: 'text', mime: 'text/plain', size: 18, version: 'v1' }));
                return String(url).startsWith('/api/storage/file-imports/text?')
                    ? Promise.resolve(Response.json({ text: '# 原文件\\n\\n- 一项' })) : fetchOriginal(url, ...options);
            };
        })()`
    });
});

test('dragging a TXT preview moves its node until text selection is activated', { timeout: 30000 }, async () => {
    const text = '原文件正文可以选择并复制。\n第二行提供足够的拖动距离。\n'.repeat(40);
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [
        { id: 'file', type: 'FileImport', x: 100, y: 150, fileImport: { id: 'c'.repeat(32), name: 'notes.txt', kind: 'text' } },
        { id: 'other', type: 'Text', x: 500, y: 150 }
    ], connections: [] }, async app => {
        const preview = "document.querySelector('#file [data-file-import-preview]')";
        await app.waitFor(`${preview}?.value === ${JSON.stringify(text)}`);
        const position = () => app.evaluate("(() => { const el = document.getElementById('file'); return [parseFloat(el.style.left), parseFloat(el.style.top)]; })()");
        const point = () => app.evaluate(`(() => {
            const area = ${preview}; const rect = area.getBoundingClientRect(); const style = getComputedStyle(area);
            const x = rect.left + parseFloat(style.paddingLeft) + 4, y = rect.top + parseFloat(style.paddingTop) + 8;
            if (document.elementFromPoint(x, y) !== area) throw new Error('Text preview is not the pointer target');
            return { x, y };
        })()`);
        const mouse = (type, location, clickCount = 1) => app.send('Input.dispatchMouseEvent', {
            type, ...location, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount
        });
        const drag = async (from, dx, dy) => {
            const to = { x: from.x + dx, y: from.y + dy };
            await mouse('mousePressed', from);
            await mouse('mouseMoved', to);
            await mouse('mouseReleased', to);
        };
        const [x, y] = await position();
        const scrollTop = await app.evaluate(`${preview}.scrollTop = 360; ${preview}.scrollTop`);
        assert.ok(scrollTop > 0);
        const firstClick = await point();
        await mouse('mousePressed', firstClick);
        await mouse('mouseReleased', firstClick);
        assert.equal(await app.evaluate(`${preview}.scrollTop`), scrollTop);
        await drag(await point(), 72, 34);
        const moved = await position();
        assert.ok(moved[0] > x + 20 && moved[1] > y + 10, 'dragging the visible text moves the import node');
        assert.equal(await app.evaluate(`${preview}.selectionStart === ${preview}.selectionEnd`), true);

        const clickPoint = await point();
        for (const clickCount of [1, 2]) {
            await mouse('mousePressed', clickPoint, clickCount);
            await mouse('mouseReleased', clickPoint, clickCount);
        }
        await app.waitFor(`document.activeElement === ${preview}`);
        await drag(await point(), 85, 0);
        assert.deepEqual(await position(), moved, 'an active text selection keeps the node in place');
        assert.equal(await app.evaluate(`${preview}.selectionEnd > ${preview}.selectionStart`), true, 'dragging focused text preserves native selection');

        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        await app.waitFor(`document.activeElement !== ${preview}`);
        await drag(await point(), 45, 25);
        assert.ok((await position())[0] > moved[0] + 20, 'Escape restores dragging from the preview');
    }, { initScript: `(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                return Promise.resolve(Response.json({ kind: 'text', mime: 'text/plain', version: 'v1' }));
            }
            if (String(url).startsWith('/api/storage/file-imports/text?')) return Promise.resolve(Response.json({ text: ${JSON.stringify(text)} }));
            return originalFetch(url, options);
        };
    })()` });
});

test('cropping a linked image edits the same node', async () => {
    const image = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const fileImport = { id: 'b'.repeat(32), kind: 'image', name: 'cover.png' };
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false, connections: [],
        nodes: [{ id: 'file', type: 'ImageImport', x: 90, y: 90, fileImport }]
    }, async app => {
        await app.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/storage/file-imports/content?*' }] });
        const unregister = app.onProtocolEvent(({ method, params }) => {
            if (method === 'Fetch.requestPaused') void app.send('Fetch.fulfillRequest', {
                requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
                body: image.toString('base64')
            });
        });
        await app.evaluate("window.referenceVersion = 'v1'");
        const selector = '#file [data-file-import-image]';
        await app.waitFor(`document.querySelector('${selector}')?.naturalWidth > 0`);
        await nativeClick(app, '#file .original-file-preview', { count: 2 });
        await app.waitFor("document.querySelector('.fullscreen-overlay.active img')?.naturalWidth > 0");
        await checkNodePreviewActions(app);
        await cropCenterHalf(app);
        await app.waitFor("document.querySelectorAll('.node-import').length > 1 || Math.abs(document.querySelector('.fullscreen-overlay img')?.naturalWidth - 512) <= 2");
        assert.equal(await app.evaluate("document.querySelectorAll('.node-import').length"), 1);
        const [width, height] = await app.evaluate(`import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp())
            .then(async ({ mediaControllerApi }) => {
                const image = new Image();
                image.src = (await mediaControllerApi.getNodeFullscreenImageContext('file')).images[0];
                await image.decode();
                return [image.naturalWidth, image.naturalHeight];
            })`);
        assert.ok(Math.abs(width - 512) <= 2 && Math.abs(height - 384) <= 2, 'the crop uses original pixels');
        await nativeClick(app, '.fullscreen-close');
        await app.waitFor("document.querySelector('#file-drop img')?.naturalWidth > 0");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ' });
        await app.waitFor(`document.querySelector('${selector}')?.naturalWidth === 1024`);
        assert.equal(await app.evaluate(`import('/js/app/bootstrap.js').then(m => m.bootstrapCainFlowApp())
            .then(app => app.state.nodes.get('file').fileImport.id)`), fileImport.id);
        await app.send('Fetch.disable', {});
        unregister();
    }, { initScript: `(() => {
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (url, options) => String(url).startsWith('/api/storage/file-imports/info?')
            ? Promise.resolve(window.referenceVersion
                ? Response.json({ kind: 'image', mime: 'image/png', version: window.referenceVersion })
                : Response.json({ code: 'missing' }, { status: 404 }))
            : nativeFetch(url, options);
    })()` });
});

test('a connected original image appears as a chat reference before running and sends its bytes', { timeout: 45000 }, async () => {
    const image = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', modelId: 'gpt-4o', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        nodes: [
            { id: 'file', type: 'ImageImport', fileImport: { id: 'b'.repeat(32), kind: 'image', name: 'cover.png' } },
            { id: 'chat', type: 'TextChat', x: 430, y: 100, apiConfigId: 'model', providerId: 'p', prompt: '描述参考图' }
        ],
        connections: [{ id: 'wire', from: { nodeId: 'file', port: 'image' }, to: { nodeId: 'chat', port: 'referenceImages' }, type: 'image' }]
    }, async app => {
        await app.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/storage/file-imports/content?*' }] });
        const unregister = app.onProtocolEvent(({ method, params }) => {
            if (method === 'Fetch.requestPaused') void app.send('Fetch.fulfillRequest', {
                requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
                body: image.toString('base64')
            });
        });
        await app.evaluate("window.referenceVersion = 'v1'");
        await app.waitFor("document.querySelector('#file [data-file-import-image]').naturalWidth > 0");
        const tile = '[data-reference-connection="wire"] .image-reference-thumbnail';
        assert.equal(await app.evaluate(`document.querySelector('${tile}').textContent`), '1');
        await app.evaluate("document.querySelector('#chat .node-chat-parameter-button').click()");
        await app.waitFor(`document.querySelector('${tile} img')?.naturalWidth > 0`);
        await app.evaluate("window.referenceVersion = 'v2'");
        await app.waitFor(`document.querySelector('${tile} img')?.src.endsWith('v=v2')`);
        await app.evaluate(`document.querySelector('${tile}').click()`);
        await app.waitFor("document.querySelector('.fullscreen-overlay img')?.naturalWidth > 0");
        assert.equal(await app.evaluate("document.querySelector('.fullscreen-overlay img').src"),
            await app.evaluate("document.querySelector('#file [data-file-import-image]').src"));
        await app.evaluate("document.querySelector('.fullscreen-overlay .fullscreen-close').click()");
        await app.evaluate(`const prompt = document.getElementById('chat-prompt');
            prompt.focus(); prompt.value = '描述 @'; prompt.setSelectionRange(prompt.value.length, prompt.value.length);
            prompt.dispatchEvent(new Event('input', { bubbles: true }));`);
        await app.waitFor("!!document.querySelector('.image-mention-picker')");
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('.image-mention-option .image-mention-name')].map(el => el.textContent)"), ['cover.png']);
        await app.waitFor("document.querySelector('.image-mention-option img')?.naturalWidth > 0");
        await app.evaluate("document.querySelector('.image-mention-option').click()");
        await app.waitFor("document.getElementById('chat-prompt').value.includes('@图片1')");
        await runNode(app, 'chat', true);
        await app.waitFor("Boolean(window.sentImages)");
        assert.deepEqual(await app.evaluate('window.sentImages'), ['data:image/png;base64,' + image.toString('base64')]);
        assert.match(await app.evaluate('window.sentPrompt'), /描述 参考图 1/);
        await app.waitFor("document.getElementById('chat-response').textContent.includes('收到图片')");
        await app.send('Fetch.disable', {});
        unregister();
    }, { initScript: `(() => {
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) return Promise.resolve(window.referenceVersion
                ? Response.json({ kind: 'image', mime: 'image/png', version: window.referenceVersion })
                : Response.json({ code: 'missing' }, { status: 404 }));
            if (url === '/proxy') {
                const message = JSON.parse(options.body).messages.findLast(item => item.role === 'user');
                window.sentPrompt = message.content.find(part => part.type === 'text')?.text;
                window.sentImages = message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url);
                return Promise.resolve(Response.json({ choices: [{ message: { content: '收到图片' } }] }));
            }
            return nativeFetch(url, options);
        };
    })()` });
});

test('local originals can be mentioned from each canvas prompt editor and the Agent composer', { timeout: 60000 }, async () => {
    const png = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const commerce = { platformId: 'amazon', selectedShotIds: ['detail'] };
    commerce.plan = normalizeCommerceImageSetPlan({ sellingPoints: [], shots: [{ id: 'detail', prompt: '商品细节' }] }, 'amazon', ['detail'], commerce);
    commerce.plan.sourceKey = await commerceImageSetSourceKey({ settings: commerce, references: ['data:image/png;base64,' + png.toString('base64')] });
    const targets = [
        { id: 'chat', type: 'TextChat', apiConfigId: 'chat' },
        { id: 'image', type: 'ImageGenerate', apiConfigId: 'image' },
        { id: 'video', type: 'VideoGenerate', apiConfigId: 'video' },
        { id: 'commerce', type: 'ECommerceImageSet', commerceImageSet: commerce }
    ];
    await withAppBrowser({ autoCheckUpdatesOnLoad: false,
        models: [['chat', 'openai', 'gpt-4o'], ['image', 'openai', 'gpt-image-2'], ['video', 'veo-openai', 'veo-3']]
            .map(([id, protocol, modelId]) => ({ id, protocol, modelId, taskType: id, name: id, providerIds: ['p'] })),
        providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        nodes: [{ id: 'file', type: 'ImageImport', fileImport: { id: 'a'.repeat(32), kind: 'image', name: 'cover.png' } },
            ...targets.map(node => ({ ...node, providerId: 'p', x: 150, y: 10 }))],
        connections: targets.map(({ id }) => ({ id: 'edge-' + id, from: { nodeId: 'file', port: 'image' },
            to: { nodeId: id, port: 'referenceImages' }, type: 'image' }))
    }, async app => {
        const unregister = app.onProtocolEvent(({ method, params }) => {
            if (method === 'Fetch.requestPaused') void app.send('Fetch.fulfillRequest', { requestId: params.requestId,
                responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: png.toString('base64') });
        });
        await app.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/storage/file-imports/content?*' }] });
        await app.evaluate('window.originalReady = true');
        await app.waitFor("document.querySelector('#file [data-file-import-image]').naturalWidth > 0");
        async function choose(selector, mode = 'upstream') {
            await app.evaluate(`(() => {
                const input = document.querySelector(${JSON.stringify(selector)});
                if (!input) throw Error('missing field ' + ${JSON.stringify(selector)});
                for (let el = input.parentElement; el; el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true;
                input.scrollIntoView({ block: 'center' }); input.focus(); input.value += ' @';
                input.setSelectionRange(input.value.length, input.value.length);
                input.dispatchEvent(new Event('input', { bubbles: true }));
            })()`);
            assert.ok(await app.evaluate("!!document.querySelector('.image-mention-picker')"), selector);
            await app.evaluate(`document.querySelector('.image-mention-picker [data-mention-mode=${mode}]').click()`);
            const option = "[...document.querySelectorAll('.image-mention-option')].find(row=>row.querySelector('.image-mention-name').textContent==='cover.png')";
            await app.waitFor(`${option}?.querySelector('img')?.naturalWidth > 0`);
            await app.evaluate(`${option}.click()`);
            await app.waitFor(`document.querySelector(${JSON.stringify(selector)}).value.includes('@图片1')`);
        }
        await openParameters(app, 'chat');
        await choose('#chat-prompt');
        await openParameters(app, 'chat', 'answer');
        await choose('#chat-sysprompt');
        await openParameters(app, 'image');
        await choose('#image-prompt');
        await openParameters(app, 'image', 'more');
        await choose('#image-param-systemPrompt');
        await openParameters(app, 'commerce');
        await app.evaluate("document.querySelector('[data-commerce-shot-id=detail] .commerce-image-set-shot-toggle').click()");
        await choose('[data-commerce-shot-id=detail] [data-commerce-shot-field=prompt]');
        assert.match(await app.evaluate("document.getElementById('video-prompt').placeholder"), /@ 引用图片/,
            'the fallback video prompt retains its picker binding when a protocol supplies the visible editor');
        await app.evaluate("document.getElementById('image').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0})); document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}))");
        await app.evaluate("document.getElementById('btn-prompt-agent').click()");
        await choose('#prompt-agent-input');
        await choose('#prompt-agent-input', 'scene');
        await app.waitFor("document.querySelector('.prompt-agent-reference:not(.is-loading) img')?.src.startsWith('data:image/')");
        assert.equal(await app.evaluate("document.querySelector('.prompt-agent-reference:not(.is-loading)').dataset.sourceNodeId"), 'file');
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('.prompt-agent-reference img')].map(image => image.src)"),
            ['data:image/png;base64,' + png.toString('base64')]);
        await app.send('Fetch.disable', {});
        unregister();
    }, { initScript: `const originalFetch = window.fetch.bind(window);
        window.fetch = (url, opts) => String(url).startsWith('/api/storage/file-imports/info?')
            ? Promise.resolve(window.originalReady ? Response.json({ kind: 'image', mime: 'image/png', version: 'v1' })
                : Response.json({ code: 'missing' }, { status: 404 })) : originalFetch(url, opts);` });
});

test('a restored text file sends original content to a live conversation', { timeout: 45000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        nodes: [
            { id: 'file', type: 'FileImport', x: 100, y: 100, fileImport: { id: 'b'.repeat(32), name: '输入.txt' } },
            { id: 'chat', type: 'TextChat', x: 480, y: 100, apiConfigId: 'model', providerId: 'p', prompt: '' },
            { id: 'text-relay', type: 'Text', x: 480, y: 390 }
        ],
        connections: [
            { id: 'wire', from: { nodeId: 'file', port: 'text' }, to: { nodeId: 'chat', port: 'prompt' }, type: 'text' },
            { id: 'relay-wire', from: { nodeId: 'file', port: 'text' }, to: { nodeId: 'text-relay', port: 'text' }, type: 'text' }
        ]
    }, async app => {
        await app.waitFor(`(() => {
            const card = document.getElementById('file');
            const text = card.querySelector('[data-file-import-preview]');
            return text.value === '预览内容' && text.readOnly && text.offsetHeight >= card.offsetHeight - 4
                && card.offsetHeight >= 160 && card.offsetHeight < 230 && getComputedStyle(text).resize === 'none';
        })()`);
        await app.evaluate("window.sourceContent = '运行前写入的新文本'; void 0");
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("window.sentFileContents.length > 0");
        assert.deepEqual(await app.evaluate('window.sentFileContents'), ['运行前写入的新文本']);
        await app.waitFor("document.querySelector('#text-relay textarea')?.value === '运行前写入的新文本'");
        const relaySnapshot = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            return (await bootstrapCainFlowApp()).workflowManagerApi.getActiveWorkflowSnapshot().nodes.find(node => node.id === 'text-relay');
        })()`);
        assert.doesNotMatch(JSON.stringify(relaySnapshot), /运行前写入的新文本/);
        await app.waitFor("document.getElementById('chat').textContent.includes('收到原文件') || document.querySelector('#chat textarea')?.value === '收到原文件'");
        await app.waitFor("document.getElementById('toolbar-workflow-run-status').hidden");
        await app.evaluate("window.sourceContent = '仅运行对话时读取'; void 0");
        await runNode(app, 'chat', true);
        await app.waitFor("window.sentFileContents.length > 1");
        assert.deepEqual(await app.evaluate('window.sentFileContents'), ['运行前写入的新文本', '仅运行对话时读取']);
        assert.deepEqual(await app.evaluate('window.privateFileRequests'), [null, null]);
        await app.waitFor("document.querySelector('#file [data-file-import-preview]').value === '仅运行对话时读取'");
        await app.evaluate('window.sourceMissing = true; void 0');
        await app.waitFor(`(() => {
            const card = document.getElementById('file');
            const status = card.querySelector('[data-file-import-status]');
            return status.textContent.includes('找不到原文件') && status.checkVisibility()
                && card.offsetHeight < 150 && !card.querySelector('[data-file-import-preview]').checkVisibility();
        })()`);
        await app.evaluate("window.sourceMissing = false; window.sourceContent = '原件恢复'; void 0");
        await app.waitFor(`(() => {
            const text = document.querySelector('#file [data-file-import-preview]');
            return text.value === '原件恢复' && text.checkVisibility() && text.offsetHeight >= 160;
        })()`);
    }, {
        initScript: `(() => {
            window.sourceContent = '预览内容';
            window.sentFileContents = [];
            window.privateFileRequests = [];
            const originalFetch = window.fetch.bind(window);
            window.fetch = (url, options) => {
                if (String(url).startsWith('/api/storage/file-imports/info?')) {
                    return Promise.resolve(window.sourceMissing
                        ? Response.json({ error: '找不到原文件。', code: 'missing' }, { status: 404 })
                        : Response.json({ kind: 'text', mime: 'text/plain', size: window.sourceContent.length, version: window.sourceContent }));
                }
                if (String(url).startsWith('/api/storage/file-imports/text?')) {
                    return Promise.resolve(Response.json({ text: window.sourceContent }));
                }
                if (url === '/proxy') {
                    const { messages } = JSON.parse(options.body);
                    window.sentFileContents.push(messages.findLast(message => message.role === 'user')?.content);
                    window.privateFileRequests.push(new Headers(options.headers).get('X-Cainflow-Private-Input'));
                    return Promise.resolve(Response.json({ choices: [{ message: { content: '收到原文件' } }] }));
                }
                return originalFetch(url, options);
            };
        })()`
    });
});

test('running selected nodes keeps a missing external original from stopping an independent branch', { timeout: 30000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', modelId: 'chat', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        nodes: [
            { id: 'file', type: 'ImageImport', x: 60, y: 80, fileImport: { id: 'b'.repeat(32), name: 'missing.txt', kind: 'text' } },
            { id: 'dependent', type: 'TextChat', x: 390, y: 80, apiConfigId: 'model', providerId: 'p', prompt: 'dependent fallback' },
            { id: 'independent', type: 'TextChat', x: 390, y: 420, apiConfigId: 'model', providerId: 'p', prompt: 'independent request' }
        ],
        connections: [{ id: 'missing-wire', from: { nodeId: 'file', port: 'text' }, to: { nodeId: 'dependent', port: 'prompt' }, type: 'text' }]
    }, async app => {
        await app.evaluate(`(() => {
            for (const [id, ctrlKey] of [['dependent', false], ['independent', true]]) {
                const header = document.querySelector('#' + id + ' .node-header');
                const pos = header.getBoundingClientRect();
                const options = { bubbles:true, button:0, ctrlKey, clientX:pos.x+6, clientY:pos.y+6 };
                header.dispatchEvent(new MouseEvent('mousedown', options));
                window.dispatchEvent(new MouseEvent('mouseup', options));
            }
        })()`);
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('.node.selected')].map(node => node.id).sort()"), ['dependent', 'independent']);
        await runNode(app, 'dependent', true);
        await app.waitFor("document.getElementById('dependent').classList.contains('error')");
        await app.evaluate("document.querySelector('#dependent .node-failure-indicator').click()");
        await app.waitFor("document.querySelector('#modal-error.active')?.textContent.includes('找不到原文件')");
        await app.waitFor("document.querySelector('#independent .chat-response-area')?.textContent.includes('独立分支完成')");
        assert.deepEqual(await app.evaluate('window.selectedFileRequests'), ['independent request']);
    }, { initScript: `(() => {
        const originalFetch = window.fetch.bind(window);
        window.selectedFileRequests = [];
        window.fetch = (url, options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                return Promise.resolve(Response.json({ error: '找不到原文件。', code: 'missing' }, { status: 404 }));
            }
            if (url === '/proxy') {
                window.selectedFileRequests.push(JSON.parse(options.body).messages.at(-1).content);
                return Promise.resolve(Response.json({ choices: [{ message: { content: '独立分支完成' } }] }));
            }
            return originalFetch(url, options);
        };
    })()` });
});

test('official OpenAI receives a TXT through Responses even when local preview is unavailable', { timeout: 45000 }, async () => {
    await withAppBrowser({
        autoCheckUpdatesOnLoad: false,
        models: [{ id: 'model', modelId: 'gpt-4.1-mini', protocol: 'responses', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', endpoint: 'https://api.openai.com/v1', apikey: 'test' }],
        nodes: [
            { id: 'file', type: 'FileImport', x: 100, y: 200, fileImport: { id: 'b'.repeat(32), name: 'notes.txt', kind: 'text' } },
            { id: 'chat', type: 'TextChat', x: 480, y: 200, apiConfigId: 'model', providerId: 'p', prompt: 'Read the attachment' }
        ],
        connections: [{ id: 'file-wire', from: { nodeId: 'file', port: 'file' }, to: { nodeId: 'chat', port: 'fileAttachments' }, type: 'file' }]
    }, async app => {
        await app.waitFor("document.querySelector('#file [data-file-import-status]')?.textContent.includes('原件仍可连接')");
        assert.equal(await app.evaluate("document.querySelector('#file [data-port=file]').checkVisibility()"), true);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor('Boolean(window.sentAttachment)');
        assert.equal(await app.evaluate('window.attachmentTarget'), 'https://api.openai.com/v1/responses');
        assert.deepEqual(await app.evaluate('window.sentAttachment'), {
            type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;base64,/wD+'
        });
        await app.waitFor("document.querySelector('#chat').textContent.includes('Responses 已收到原件')");
        await app.evaluate(`(async () => {
            const { configureStorage } = await import('./js/features/media/object-storage.js');
            await configureStorage({ id:'p', endpoint:'https://api.openai.com/v1' }, {
                endpoint:'https://objects.invalid', bucket:'testing', region:'auto', ttl:60, prefix:'test',
                accessKey:'example', secretKey:'local-only', files:true
            });
            window.sentAttachment = null;
        })()`);
        await app.waitFor('document.getElementById("btn-stop").disabled');
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor('Boolean(window.sentAttachment)');
        const attachment = await app.evaluate('window.sentAttachment');
        assert.equal(attachment.type, 'input_file');
        assert.equal(new URL(attachment.file_url).origin, 'https://objects.invalid');
        assert.deepEqual(await app.evaluate('window.uploadedFile'), [255, 0, 254]);
        await app.evaluate("window.sourceVersion = 'v2'; void 0");
        await app.waitFor("document.querySelector('#file [data-file-import-preview]')?.value === '恢复预览'");
        assert.equal(await app.evaluate("document.querySelector('#file [data-file-import-status]').hidden"), true);
    }, { initScript: `(() => {
        window.sourceVersion = 'v1';
        const originalFetch = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                return Promise.resolve(Response.json({ name: 'notes.txt', kind: 'text', mime: 'text/plain', size: 3, version: window.sourceVersion }));
            }
            if (String(url).startsWith('/api/storage/file-imports/text?')) {
                return Promise.resolve(window.sourceVersion === 'v1'
                    ? Response.json({ code: 'text_encoding', error: '无法读取文本编码。' }, { status: 404 })
                    : Response.json({ text: '恢复预览' }));
            }
            if (String(url).startsWith('/api/storage/file-imports/content?')) {
                return Promise.resolve(new Response(new Uint8Array([255, 0, 254])));
            }
            if (String(url).startsWith('https://objects.invalid/')) {
                if (options.method === 'PUT') return options.body.arrayBuffer().then(bytes => {
                    window.uploadedFile = [...new Uint8Array(bytes)];
                    return new Response('');
                });
                return Promise.resolve(new Response('x', { status: window.uploadedFile ? 206 : 404 }));
            }
            if (url === '/proxy') {
                window.attachmentTarget = atob(new Headers(options.headers).get('x-target-url-b64'));
                window.sentAttachment = JSON.parse(options.body).input[0].content.at(-1);
                return Promise.resolve(Response.json({ output: [
                    { type: 'message', content: [{ type: 'output_text', text: 'Responses 已收到原件' }] }
                ] }));
            }
            return originalFetch(url, options);
        };
    })()` });
});

test('mixed desktop drops keep successful originals in order and undo them together', { timeout: 45000 }, async () => {
    await withAppBrowser({ nodes: [], connections: [], autoCheckUpdatesOnLoad: false }, async app => {
        await app.evaluate(`(() => {
            document.querySelector('#canvas-navigation [data-zoom="1.5"]').click();
            const transfer = new DataTransfer();
            ['notes.txt', 'broken', 'cover.png', 'clip.mp4', 'brief.pdf'].forEach(name => transfer.items.add(new File(['fixture'], name)));
            document.getElementById('canvas-container').dispatchEvent(new DragEvent('drop', {
                dataTransfer: transfer, clientX: 160, clientY: 250, bubbles: true, cancelable: true
            }));
        })()`);
        await app.waitFor("document.querySelectorAll('.node-file-import').length === 4");
        await app.waitFor("document.querySelector('.toast-message')?.textContent.includes('broken：无法读取文件')");
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('.node-file-import [data-file-import-name]')].map(node => node.textContent)"),
            ['notes.txt', 'cover.png', 'clip.mp4', 'brief.pdf']);
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('.node-file-import [data-direction=output]')].map(node => node.dataset.port)"),
            ['text', 'file', 'image', 'file', 'video', 'file', 'file']);
        const positions = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const { canvas, nodes } = (await bootstrapCainFlowApp()).workflowManagerApi.getActiveWorkflowSnapshot();
            const container = document.querySelector('#canvas-container'), rect = container.getBoundingClientRect();
            return { canvas, first: [nodes[0].x, nodes[0].y], expected: [(160 - rect.left - canvas.x + container.scrollLeft) / canvas.zoom, (250 - rect.top - canvas.y + container.scrollTop) / canvas.zoom],
                differences: nodes.slice(1).map((node, index) => node.x - nodes[index].x) };
        })()`);
        assert.equal(positions.canvas.zoom, 1.5);
        assert.ok(positions.canvas.x || positions.canvas.y);
        assert.ok(positions.first.every((value, index) => Math.abs(value - positions.expected[index]) < 0.01));
        assert.ok(positions.differences.every(offset => Math.abs(offset - 300) < 0.01));
        await app.evaluate("document.getElementById('canvas-container').focus()");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 160, y: 250 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ' });
        await app.waitFor("document.querySelectorAll('.node-file-import').length === 0");
    }, {
        initScript: `(() => {
            const events = new EventTarget();
            window.chrome.webview = {
                addEventListener: events.addEventListener.bind(events),
                postMessageWithAdditionalObjects(message, [file]) {
                    const parts = { txt: 'text', png: 'image', mp4: 'video', pdf: 'file' };
                    const kind = parts[file.name.split('.').at(-1)];
                    setTimeout(() => events.dispatchEvent(new MessageEvent('message', {
                        data: { type: 'cainflow-file-import-result', nodeId: message.nodeId, requestId: message.requestId,
                            ...(kind ? { fileImport: { id: kind.charCodeAt(0).toString(16).repeat(16), name: file.name, kind } } : { error: '无法读取文件' }) }
                    })), kind === 'text' ? 20 : 0);
                }
            };
            const nativeFetch = window.fetch.bind(window);
            window.fetch = (url, ...options) => String(url).startsWith('/api/storage/file-imports/')
                ? Promise.resolve(Response.json({ error: 'fixture', code: 'missing' }, { status: 404 }))
                : nativeFetch(url, ...options);
        })()`
    });
});

test('a replacement warns before cutting incompatible connections and shares only locating hints', { timeout: 45000 }, async () => {
    const firstId = 'b'.repeat(32);
    const secondId = 'c'.repeat(32);
    const connection = { id: 'wire', from: { nodeId: 'file', port: 'text' }, to: { nodeId: 'target', port: 'text' }, type: 'text' };
    const genericLink = { id: 'generic', from: { nodeId: 'file', port: 'text' }, to: { nodeId: 'params', port: 'param_value' }, type: 'text' };
    const sessionQuery = "fetch('/api/storage/documents/session').then(r => r.json()).then(r => r.value)";
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [
        { id: 'file', type: 'FileImport', x: 100, y: 100, fileImport: { id: firstId, name: 'notes.md', kind: 'text' } },
        { id: 'target', type: 'Text', x: 450, y: 100 },
        { id: 'params', type: 'CustomParams', x: 450, y: 400, params: [{ key: 'value', value: '' }] }
    ], connections: [connection, genericLink] }, async app => {
        await app.waitFor("document.querySelector('[data-file-import-preview]')?.value === 'source content'");
        await app.evaluate("document.getElementById('file').click()");
        await app.waitFor("document.querySelector('#image-parameter-panel [data-file-import-open]')?.checkVisibility()");
        await app.evaluate("document.querySelector('#image-parameter-panel [data-file-import-open]').click()");
        assert.deepEqual((await app.evaluate('window.openedOriginal')).slice(1), ['file', firstId]);
        await app.evaluate("document.querySelector('[data-file-import-replace]').click()");
        await app.waitFor("document.querySelector('#app-action-dialog')?.textContent.includes('类型冲突')");
        assert.equal(await app.evaluate("document.querySelector('[data-conn-id=wire]')?.classList.contains('file-import-connection-warning')"), true);
        await app.evaluate("document.querySelector('#app-action-dialog button[data-dialog-style-1-action=cancel]').click()");
        await app.waitFor("document.querySelector('#app-action-dialog').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.querySelector('#file [data-direction=output]').dataset.port"), 'text');
        await app.evaluate("document.getElementById('file').click()");
        await app.evaluate("document.querySelector('#image-parameter-panel [data-file-import-replace]').click()");
        await app.waitFor("document.querySelector('#app-action-dialog button[data-dialog-style-1-action=confirm]')");
        await app.evaluate("document.querySelector('#app-action-dialog button[data-dialog-style-1-action=confirm]').click()");
        await app.waitFor(`(${sessionQuery}).then(doc => doc?.connections.length === 1 && doc.connections[0].id === 'generic'
            && doc.connections[0].from.port === 'image' && doc.connections[0].type === 'image' && doc.nodes[0].fileImport.kind === 'image')`);
        assert.equal(await app.evaluate("document.querySelector('#file [data-direction=output]').dataset.port"), 'image');
        const { downloadDirectory } = app;
        await app.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true }))");
        let downloadName;
        await app.waitFor(async () => {
            downloadName = (await readdir(downloadDirectory)).find(name => /^CainFlow_Project_.*\.json$/.test(name));
            return Boolean(downloadName);
        });
        const workflow = JSON.parse(await readFile(join(downloadDirectory, downloadName), 'utf8'));
        const exported = workflow.nodes.find(node => node.type === 'ImageImport')?.fileImport;
        assert.deepEqual(exported, { name: 'new.png', kind: 'image', mime: 'image/png', size: 32 });
        assert.doesNotMatch(JSON.stringify(exported), new RegExp(firstId + '|' + secondId + '|source content'));
        await app.evaluate("document.getElementById('canvas-container').focus()");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 160, y: 250 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ' });
        await app.waitFor(`(${sessionQuery}).then(doc => doc?.connections.length === 2 && doc.nodes[0].fileImport.id === '${firstId}')`);
        const openUrlDraft = () => app.evaluate(`document.getElementById('file').click();
            document.querySelector('#image-parameter-panel [data-mode=url]').click()`);
        await openUrlDraft();
        assert.equal(await app.evaluate("document.querySelector('[data-conn-id=wire]').checkVisibility()"), true);
        await app.evaluate(`document.getElementById('file-url-input').value = location.origin + '/tests/fixtures/reference-red.png';
            document.getElementById('file-url-apply').click()`);
        await app.waitFor("document.querySelector('#app-action-dialog:not(.hidden)')?.textContent.includes('类型冲突')");
        await app.evaluate("document.querySelector('#app-action-dialog button[data-dialog-style-1-action=cancel]').click()");
        assert.equal(await app.evaluate("document.querySelector('[data-conn-id=wire]').checkVisibility()"), true);
        await openUrlDraft();
        await app.waitFor("!document.getElementById('file-url-apply').hasAttribute('aria-disabled')");
        await app.evaluate("document.getElementById('file-url-apply').click()");
        await app.waitFor("document.querySelector('#app-action-dialog:not(.hidden)')?.textContent.includes('类型冲突')");
        await app.evaluate("document.querySelector('#app-action-dialog button[data-dialog-style-1-action=confirm]').click()");
        await app.waitFor(`(${sessionQuery}).then(doc => doc?.connections.length === 1
            && doc.connections[0].id === 'generic' && doc.nodes[0].importMode === 'url')`);
        await app.evaluate("document.getElementById('canvas-container').focus()");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 160, y: 250 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ' });
        await app.waitFor(`(${sessionQuery}).then(doc => doc?.connections.length === 2 && doc.nodes[0].fileImport.id === '${firstId}')`);
    }, { initScript: `(() => {
        window.__cainflowDesktop = {
            openFileImport: (...args) => { window.openedOriginal = args; return true; },
            chooseFileImport: async () => ({ id: '${secondId}', name: 'new.png', kind: 'image', mime: 'image/png', size: 32 })
        };
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (url, ...options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                const image = String(url).includes('${secondId}');
                return Promise.resolve(Response.json({ kind: image ? 'image' : 'text', mime: image ? 'image/png' : 'text/plain', size: 32, version: 'v1' }));
            }
            if (String(url).startsWith('/api/storage/file-imports/text?')) return Promise.resolve(Response.json({ text: 'source content' }));
            return nativeFetch(url, ...options);
        };
    })()` });
});

test('a drop that finishes after switching workflows is saved only to the original canvas', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const result = await app.evaluate(`(async () => {
            const { bootstrapCainFlowApp } = await import('/js/app/bootstrap.js');
            const manager = (await bootstrapCainFlowApp()).workflowManagerApi;
            const original = manager.getActiveWorkflow();
            const second = await manager.createEmptyWorkflow({ name: 'Second canvas' });
            await manager.openWorkflow(original.label);
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(new File(['test'], 'source.pdf', { type: 'application/pdf' }));
            dataTransfer.items.add(new File(['test'], 'appendix.pdf', { type: 'application/pdf' }));
            document.querySelector('#canvas-container').dispatchEvent(new DragEvent('drop', {
                dataTransfer, clientX: 250, clientY: 200, bubbles: true, cancelable: true
            }));
            const switching = manager.openWorkflow(second.name);
            const wasLoading = document.documentElement.dataset.canvasLoadState === 'loading';
            const scopeDuringSwitch = manager.getActiveWorkflow().workflowId;
            window.completeDrop();
            await switching;
            await new Promise(resolve => setTimeout(resolve, 0));
            const other = manager.getActiveWorkflowSnapshot();
            const saved = await manager.flushAutosave([original.workflowId]);
            const draft = await fetch('/api/workflows/' + encodeURIComponent(original.label)).then(response => response.json());
            await manager.openWorkflow(original.label);
            const restored = manager.getActiveWorkflowSnapshot();
            return { original, second, other, saved, draft, restored, sent: window.dropScope, wasLoading, scopeDuringSwitch };
        })()`);
        assert.equal(result.sent.workflowId, result.original.workflowId);
        assert.equal(result.wasLoading, true);
        assert.equal(result.scopeDuringSwitch, result.original.workflowId);
        assert.equal(result.other.workflowId, result.second.workflowId);
        assert.deepEqual(result.other.nodes, []);
        for (const data of [result.draft, result.restored]) {
            assert.deepEqual(data.nodes.map(node => node.type), ['ImageImport', 'ImageImport']);
            assert.deepEqual(data.nodes.map(node => node.fileImport.name), ['source.pdf', 'appendix.pdf']);
        }
        await app.evaluate("document.getElementById('canvas-container').focus()");
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 150, y: 250 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ' });
        await app.waitFor("document.querySelectorAll('.node-file-import').length === 0");
    }, { initScript: `(() => {
        const events = new EventTarget();
        const pending = [];
        window.completeDrop = () => pending.splice(0).forEach(result => events.dispatchEvent(new MessageEvent('message', { data: result })));
        window.chrome.webview = {
            addEventListener: events.addEventListener.bind(events),
            postMessageWithAdditionalObjects(message, [file]) {
                window.dropScope = message;
                pending.push({ type: 'cainflow-file-import-result', nodeId: message.nodeId, requestId: message.requestId,
                    fileImport: { id: '${'d'.repeat(32)}', name: file.name, kind: 'file', mime: file.type, size: file.size } });
            }
        };
    })()` });
});

test('shared and missing originals can be located from the card while keeping compatible links', { timeout: 45000 }, async () => {
    const binding = 'e'.repeat(32);
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [
        { id: 'file', type: 'FileImport', x: 100, y: 100, fileImport: { name: 'old.md', kind: 'text' } },
        { id: 'target', type: 'Text', x: 450, y: 100 },
        { id: 'missing', type: 'FileImport', x: 100, y: 300, fileImport: { id: 'b'.repeat(32), name: 'moved.md', kind: 'text' } },
        { id: 'disabled-file', type: 'FileImport', enabled: false, x: 100, y: 500, fileImport: { name: 'disabled.md', kind: 'text' } }
    ], connections: [{ id: 'wire', from: { nodeId: 'file', port: 'text' }, to: { nodeId: 'target', port: 'text' }, type: 'text' }] }, async app => {
        const recovery = id => `#${id} [data-file-import-recover]`;
        await app.waitFor(`document.querySelector('${recovery('file')}')?.checkVisibility()
            && document.querySelector('${recovery('missing')}')?.checkVisibility()`);
        assert.equal(await app.evaluate(`document.querySelector('${recovery('disabled-file')}').checkVisibility()`), false);
        for (const id of ['file', 'missing']) {
            await app.evaluate(`document.querySelector('${recovery(id)}').focus({ preventScroll: true })`);
            assert.equal(await app.evaluate(`document.activeElement === document.querySelector('${recovery(id)}')`), true);
            await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
            await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
            await app.waitFor(`document.querySelector('#${id} [data-file-import-preview]')?.value === '# local file'`);
            assert.equal(await app.evaluate('document.activeElement.id'), id);
            assert.equal(await app.evaluate("document.getElementById('image-parameter-panel').hidden"), true);
            assert.equal(await app.evaluate(`document.querySelector('${recovery(id)}').checkVisibility()`), false);
            assert.equal(await app.evaluate('window.selectedNodeId'), id);
        }
        assert.ok(await app.evaluate("document.querySelector('[data-conn-id=wire]')"));
        await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json()).then(r => r.value.nodes[0].fileImport.id === '${binding}')`);
    }, { initScript: `(() => {
        window.__cainflowDesktop = { chooseFileImport: async (workflowId, nodeId) => {
            window.selectedNodeId = nodeId;
            return { id: '${binding}', name: 'local.md', kind: 'text' };
        } };
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (url, ...options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) return Promise.resolve(String(url).includes('${binding}')
                ? Response.json({ kind: 'text', mime: 'text/plain', size: 12, version: 'new' })
                : Response.json({ code: 'missing', error: '找不到原文件。' }, { status: 404 }));
            if (String(url).startsWith('/api/storage/file-imports/text?')) return Promise.resolve(Response.json({ text: '# local file' }));
            return nativeFetch(url, ...options);
        };
    })()` });
});

test('a portrait original keeps its preview inside the Import card and opens file actions in the parameters', { timeout: 45000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [
        { id: 'portrait', type: 'ImageImport', importMode: 'original', x: 120, y: 100, width: 264,
            fileImport: { id: 'a'.repeat(32), name: '很长的本地原件名称用于确认文件操作布局.png', kind: 'image' } }
    ], connections: [] }, async app => {
        const png = await app.evaluate(`(() => {
            const image = document.createElement('canvas');
            image.width = 120;
            image.height = 480;
            const paint = image.getContext('2d');
            paint.fillStyle = '#eee';
            paint.fillRect(0, 0, 120, 480);
            paint.fillStyle = '#e1688f';
            paint.fillRect(52, 16, 16, 448);
            return image.toDataURL().split(',')[1];
        })()`);
        const unregister = app.onProtocolEvent(message => {
            if (message.method !== 'Fetch.requestPaused') return;
            void app.send('Fetch.fulfillRequest', { requestId: message.params.requestId, responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: png });
        });
        await app.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/storage/file-imports/content?*' }] });
        await app.evaluate('window.releasePortraitInfo()');
        await app.waitFor("document.querySelector('#portrait [data-file-import-image]').naturalHeight === 480");
        await app.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        const bounds = await app.evaluate(`(() => {
            const card = document.getElementById('portrait');
            const box = card.getBoundingClientRect();
            return [...card.querySelectorAll('[data-file-import-image], [data-file-import-details], [data-file-import-name], [data-file-import-status], .original-file-actions button')]
                .filter(element => element.checkVisibility()).map(element => {
                    const rect = element.getBoundingClientRect();
                    return { control: element.tagName, rightOverflow: Math.round(rect.right - box.right),
                        bottomOverflow: Math.round(rect.bottom - box.bottom) };
                });
        })()`);
        assert.ok(bounds.every(row => row.rightOverflow <= 1 && row.bottomOverflow <= 1), JSON.stringify(bounds));
        assert.deepEqual(bounds.map(row => row.control), ['IMG']);
        const verifyTallPreview = async () => {
            const sizing = await app.evaluate(`(() => {
                const card = document.getElementById('portrait');
                const surface = card.querySelector('.is-tall-import-preview');
                return [card.offsetWidth, surface.offsetHeight, getComputedStyle(surface.querySelector('img')).objectFit,
                    card.querySelector('.image-import-view-full').checkVisibility()];
            })()`);
            assert.deepEqual(sizing, [264, 360, 'contain', true]);
            await app.evaluate("document.querySelector('#portrait .image-import-view-full').click()");
            await app.waitFor("document.querySelector('.fullscreen-overlay img')?.naturalHeight === 480");
            await checkNodePreviewActions(app);
            await app.evaluate("document.querySelector('.fullscreen-overlay .fullscreen-close').click()");
        };
        await checkNodeImagePreview(app, '#portrait .original-file-preview');
        await verifyTallPreview();
        const panel = '#image-parameter-panel';
        await app.waitFor(`document.querySelector('${panel}[data-node-id=portrait] [data-file-import-replace]')?.checkVisibility()`);
        assert.equal(await app.evaluate(`document.querySelector('${panel} [data-file-import-open]').textContent`),
            '很长的本地原件名称用于确认文件操作布局.png');
        const info = await app.evaluate(`(() => {
            const details = document.querySelector('#image-parameter-panel [data-file-import-details]');
            return { size: details.innerText, full: details.title };
        })()`);
        assert.match(info.size, / B$/);
        assert.equal(info.full, 'image/png · ' + info.size);
        const sourceActions = await app.evaluate(`(() => {
            const panel = document.querySelector('#image-parameter-panel');
            return ['[data-file-import-replace]', '[data-image-import-copy]'].map(selector => {
                const button = panel.querySelector(selector);
                const label = document.getElementById(button.getAttribute('aria-labelledby'));
                const hint = document.getElementById(button.getAttribute('aria-describedby'));
                return [label.innerText, hint.innerText, hint.checkVisibility()];
            });
        })()`);
        assert.deepEqual(sourceActions, [
            ['更换本地原件', '随本地原件更新', true],
            ['导入媒体副本', '原件移走后仍可用', true]
        ]);
        for (const [width, height] of [[1100, 820], [360, 440]]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
            await app.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            assert.ok(await app.evaluate(`(() => {
                const panel = document.querySelector('#image-parameter-panel');
                const bounds = panel.getBoundingClientRect();
                const [file, details, replace, copy] = ['[data-file-import-open]', '[data-file-import-details]',
                    '[data-file-import-replace]', '[data-image-import-copy]'].map(selector => panel.querySelector(selector));
                const box = control => control.getBoundingClientRect();
                return bounds.height < 190 && Math.abs(box(file).top + box(file).height / 2 - box(details).top - box(details).height / 2) <= 1
                    && Math.abs(box(replace).top - box(copy).top) <= 1 && box(replace).right <= box(copy).left
                    && [file, details, replace, copy].every(control => control.checkVisibility()
                        && box(control).left >= bounds.left && box(control).right <= bounds.right);
            })()`), `compact import controls fit at ${width} pixels`);
        }
        await app.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/storage/file-imports/content?*' }, { urlPattern: '*/tall-url.png' }] });
        await app.evaluate("document.querySelector('#image-parameter-panel [data-mode=url]').click()");
        // URL mode focuses the input on the next frame and can reposition the narrow panel.
        await app.waitFor("document.activeElement?.id === 'portrait-url-input'");
        await app.evaluate("document.getElementById('portrait-url-input').value = location.origin + '/tall-url.png'");
        await app.waitFor(`(() => {
            const button = document.getElementById('portrait-url-apply');
            const r = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        })()`);
        const buttonPoint = await app.evaluate(`(() => {
            const r = document.getElementById('portrait-url-apply').getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`);
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...buttonPoint, button: 'left', clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...buttonPoint, button: 'left', clickCount: 1 });
        await app.waitFor("document.querySelector('#portrait-url-preview.is-tall-import-preview img')?.naturalHeight === 480");
        await verifyTallPreview();
        await app.send('Fetch.disable', {});
        unregister();
    }, { initScript: `(() => {
        const nativeFetch = window.fetch.bind(window);
        const contentReady = new Promise(resolve => { window.releasePortraitInfo = resolve; });
        window.fetch = (url, ...options) => String(url).startsWith('/api/storage/file-imports/info?')
            ? contentReady.then(() => Response.json({ kind: 'image', mime: 'image/png', size: 3200, version: 'v1' }))
            : nativeFetch(url, ...options);
    })()` });
});

test('original image and video reach existing downstream previews without saved media copies', { timeout: 45000 }, async () => {
    const imageId = 'b'.repeat(32), videoId = 'c'.repeat(32);
    const image = (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [
        { id: 'file-image', type: 'FileImport', x: 100, y: 100, fileImport: { id: imageId, name: 'cover.png', kind: 'image' } },
        { id: 'file-video', type: 'FileImport', x: 100, y: 400, fileImport: { id: videoId, name: 'clip.webm', kind: 'video' } },
        { id: 'image-out', type: 'ImagePreview', x: 500, y: 100 },
        { id: 'video-out', type: 'ImageSave', x: 500, y: 400 }
    ], connections: [
        { id: 'image-wire', from: { nodeId: 'file-image', port: 'image' }, to: { nodeId: 'image-out', port: 'image' }, type: 'image' },
        { id: 'video-wire', from: { nodeId: 'file-video', port: 'video' }, to: { nodeId: 'video-out', port: 'video' }, type: 'video' }
    ] }, async app => {
        const video = await app.evaluate(`(async () => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 32;
            const ctx = canvas.getContext('2d'), stream = canvas.captureStream(10);
            const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
            const chunks = [];
            recorder.ondataavailable = event => chunks.push(event.data);
            const finished = new Promise(resolve => recorder.onstop = resolve);
            recorder.start();
            for (let i = 0; i < 5; ++i) {
                ctx.fillStyle = i % 2 ? 'blue' : 'red';
                ctx.fillRect(0, 0, 32, 32);
                await new Promise(resolve => setTimeout(resolve, 75));
            }
            recorder.stop();
            await finished;
            stream.getTracks().forEach(track => track.stop());
            return new Promise(resolve => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result.split(',')[1]);
                reader.readAsDataURL(new Blob(chunks, { type: 'video/webm' }));
            });
        })()`);
        const unregister = app.onProtocolEvent(message => {
            if (message.method !== 'Fetch.requestPaused') return;
            const { requestId, request } = message.params;
            const isVideo = request.url.includes(videoId);
            void app.send('Fetch.fulfillRequest', { requestId, responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: isVideo ? 'video/webm' : 'image/png' }],
                body: isVideo ? video : image });
        });
        await app.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/storage/file-imports/content?*' }] });
        await app.evaluate('window.originalMediaAvailable = true');
        await app.waitFor("document.querySelector('#file-image [data-file-import-image]').naturalWidth > 0");
        await checkNodeImagePreview(app, '#file-image .original-file-preview');
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor(`document.querySelector('#image-out img[src*="file-imports/content"]')?.naturalWidth > 0`);
        await app.waitFor(`document.querySelector('#video-out video[src*="file-imports/content"]')?.readyState > 0`);
        assert.equal(await app.evaluate("document.querySelector('#video-out video').videoWidth"), 32);
        await app.waitFor("document.getElementById('toolbar-workflow-run-status').hidden");
        assert.equal(await app.evaluate('window.originalMediaCopies'), 0);
        const saved = await app.evaluate("fetch('/api/storage/documents/session').then(r => r.json()).then(r => r.value)");
        assert.doesNotMatch(JSON.stringify(saved), /data:image|file-imports\/content/);
        await app.send('Fetch.disable', {});
        unregister();
    }, { initScript: `(() => {
        window.originalMediaCopies = 0;
        const nativeFetch = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (String(url).startsWith('/api/storage/file-imports/info?')) {
                if (!window.originalMediaAvailable) return Promise.resolve(Response.json({ error: 'pending', code: 'missing' }, { status: 404 }));
                const video = String(url).includes('${videoId}');
                return Promise.resolve(Response.json({ kind: video ? 'video' : 'image', mime: video ? 'video/webm' : 'image/png', size: 32, version: 'v1' }));
            }
            if (String(url).startsWith('/api/storage/media-assets') && options?.method === 'PUT') window.originalMediaCopies++;
            return nativeFetch(url, options);
        };
    })()` });
});
