import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { key, nativeClick } from './helpers/image-first-integrated-fixture.mjs';

const themes = ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink'];
const providers = ['a', 'b'].map(id => ({
    id, name: '工作室 ' + id.toUpperCase(), endpoint: 'https://fixture.test/v1', apikey: 'test'
}));
const models = [
    ['chat-a', '对话甲', 'chat'], ['chat-b', '对话乙', 'chat'],
    ['image-a', '生图甲', 'image'], ['image-b', '生图乙', 'image']
].map(([id, name, taskType]) => ({
    id, modelId: id, name, taskType, protocol: 'openai', providerIds: ['a', 'b']
}));

const modelSettings = '#prompt-agent-model-settings';
const modelToggle = '#prompt-agent-model-settings-toggle';
const draftToggle = '#prompt-agent-draft-attachments-toggle';
const headerToggle = '#prompt-agent-attachments-toggle';
const gallery = '#prompt-agent-references';

test('seven themes preserve model routes and ordered reference disclosures in compact and short Agent panels', { timeout: 120000 }, async () => {
    await withAppBrowser({ models, providers, autoCheckUpdatesOnLoad: false, toolbarPinned: true }, async app => {
        await app.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 740, deviceScaleFactor: 1, mobile: false });
        await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
        await app.evaluate(`(async () => {
            const { registry } = await import('/js/app/bootstrap.js').then(module => module.bootstrapCainFlowApp());
            window.compactTestAgent = registry.promptAgentController;
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 4;
            const ctx = canvas.getContext('2d');
            window.compactTestRefs = Array.from({ length: 8 }, (_, index) => {
                ctx.fillStyle = 'hsl(' + index * 40 + ' 50% 50%)';
                ctx.fillRect(0, 0, 4, 4);
                return { name: '站台 ' + (index + 1), type: 'image/png', dataUrl: canvas.toDataURL() };
            });
        })()`);

        const resize = (width, height) => app.evaluate(`(() => {
            const panel = document.getElementById('prompt-agent-panel');
            panel.style.setProperty('width', '${width}px', 'important');
            panel.style.setProperty('height', '${height}px', 'important');
            panel.style.bottom = 'auto';
        })()`);
        const visible = selector => app.evaluate(`document.querySelector(${JSON.stringify(selector)}).checkVisibility()`);
        const focusIs = selector => app.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
        const centerOf = selector => app.evaluate(`(() => {
            const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`);
        const motion = selector => app.evaluate(`(() => {
            const style = getComputedStyle(document.querySelector(${JSON.stringify(selector)}));
            return [style.animationName, style.animationDuration];
        })()`);

        // Imported multi-site models have a distinct local row for each provider.
        const mapping = await app.evaluate("fetch('/api/storage/documents/session').then(r => r.json()).then(r => r.value.modelMigration.providerImport.mapping)");
        async function selectModel(id, originalId, provider) {
            const { to: value } = mapping.find(row => row.from === originalId && row.providerId === provider);
            await nativeClick(app, '#' + id + ' + .prompt-agent-model-trigger');
            assert.ok(await app.evaluate(`(() => {
                const overview = document.querySelector('${modelSettings}');
                const menu = document.getElementById('${id}-menu');
                return overview.inert && getComputedStyle(overview).opacity === '0'
                    && menu.querySelector('.prompt-agent-model-search-status').hidden
                    && menu.querySelector('.prompt-agent-model-route .prompt-agent-model-provider').checkVisibility();
            })()`));
            await nativeClick(app, `#${id}-menu [data-model-id="${value}"][data-provider-id="${provider}"]`);
            assert.equal(await visible(modelSettings), true);
            assert.equal(await app.evaluate(`document.getElementById('${id}').value`), value);
            assert.ok(await app.evaluate(`document.querySelector('#${id} + button').title.endsWith('工作室 ${provider.toUpperCase()}')`));
        }

        for (const [index, theme] of themes.entries()) {
            await nativeClick(app, '#btn-theme-toggle');
            await nativeClick(app, `#theme-menu [data-theme-id="${theme}"]`);
            assert.equal(await app.evaluate('document.documentElement.dataset.appTheme'), theme);
            await app.evaluate(`
                compactTestAgent.restoreWorkflow({
                    messages: [{ role: 'agent', text: '保留这一轮对话。' }],
                    draft: { text: '再靠近人物一点。', referenceImages: compactTestRefs }
                });
                compactTestAgent.open();
            `);
            await resize(340, 460);
            await app.waitFor("document.querySelectorAll('#prompt-agent-reference-stack img').length === 3");
            assert.ok(await visible('#prompt-agent-reference-stack'), theme);
            assert.equal(await visible(modelSettings), false, theme);
            assert.equal(await visible(gallery), false, theme);
            assert.equal(await visible(headerToggle), false, theme);
            await nativeClick(app, modelToggle);
            assert.deepEqual(await motion(modelSettings), ['surface-menu-hinge', '0.14s'], theme);

            const variant = index % 2 ? 'a' : 'b';
            const provider = variant === 'a' ? 'b' : 'a';
            await selectModel('prompt-agent-model', 'chat-' + variant, provider);
            await selectModel('prompt-agent-image-model', 'image-' + variant, variant);
            assert.equal(await app.evaluate("document.getElementById('prompt-agent-current-model').textContent"), variant === 'a' ? '对话甲' : '对话乙');

            await nativeClick(app, '#prompt-agent-model + button');
            if (index === 0) {
                const menu = '#prompt-agent-model-menu';
                await app.send('Input.insertText', { text: '工作室 B' });
                assert.equal(await app.evaluate(`document.querySelectorAll('${menu} [role=option]:not([hidden])').length`), 2);
                await app.send('Input.insertText', { text: '无匹配' });
                assert.match(await app.evaluate(`document.querySelector('${menu} [role=status]').textContent`), /没有匹配/);
                await key(app, 'Tab', 'Tab', 8);
                assert.ok(await focusIs(menu + ' .prompt-agent-model-back'));
                await key(app, 'Enter');
                assert.ok(await focusIs('#prompt-agent-model + button'));
                await nativeClick(app, '#prompt-agent-model + button');
                await nativeClick(app, menu + ' .prompt-agent-model-back');
                assert.ok(await focusIs('#prompt-agent-model + button'));
                await nativeClick(app, '#prompt-agent-model + button');
            }
            await key(app, 'Escape');
            assert.ok(await focusIs('#prompt-agent-model + button'));
            await key(app, 'Escape');
            assert.ok(await focusIs(modelToggle));
            assert.ok(await app.evaluate(`document.querySelector('${modelSettings}').hidden`));
            await app.waitFor(`!document.querySelector('${modelSettings}').checkVisibility()`);

            await nativeClick(app, draftToggle);
            assert.deepEqual(await motion(gallery), ['surface-appear', '0.14s'], theme);
            assert.equal(await visible('#prompt-agent-reference-stack'), false, theme);
            const geometry = await app.evaluate(`(() => {
                const strip = document.querySelector('${gallery}');
                const items = [...strip.querySelectorAll('.prompt-agent-reference')];
                const rect = strip.getBoundingClientRect();
                return {
                    singleRow: new Set(items.map(item => item.getBoundingClientRect().top)).size === 1,
                    gap: items[1].getBoundingClientRect().left - items[0].getBoundingClientRect().right,
                    numberedPhotos: items.every((item, index) => {
                        const image = item.querySelector('img').getBoundingClientRect();
                        const number = item.querySelector('.prompt-agent-reference-number');
                        const badge = number.getBoundingClientRect();
                        return image.width === 76 && image.height === 60 && item.offsetHeight === image.height
                            && badge.left === image.left + 4 && badge.bottom === image.bottom - 4
                            && number.textContent === String(index + 1);
                    }),
                    scrolls: strip.scrollWidth > strip.clientWidth,
                    names: items.map(item => item.querySelector('img').alt.split('：').at(-1)),
                    center: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
                };
            })()`);
            assert.equal(geometry.gap, 3, theme);
            assert.ok(geometry.singleRow && geometry.scrolls && geometry.numberedPhotos, theme);
            assert.deepEqual(geometry.names, Array.from({ length: 8 }, (_, i) => '站台 ' + (i + 1)));
            await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...geometry.center, deltaX: 640, deltaY: 0 });
            await app.waitFor(`document.querySelector('${gallery}').lastElementChild.getBoundingClientRect().right <= document.querySelector('${gallery}').getBoundingClientRect().right`);
            await app.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...geometry.center, deltaX: -640, deltaY: 0 });
            await app.waitFor(`document.querySelector('${gallery}').scrollLeft === 0`);

            const secondRemove = gallery + ' .prompt-agent-reference:nth-child(2) .prompt-agent-reference-remove';
            const removeOpacity = () => app.evaluate(`[...document.querySelectorAll('${gallery} .prompt-agent-reference-remove')].map(el => getComputedStyle(el).opacity)`);
            if (index === 0) {
                await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 300 });
                const hoverOnly = await app.evaluate("matchMedia('(hover: hover) and (pointer: fine)').matches && !matchMedia('(any-pointer: coarse)').matches");
                const idleOpacity = hoverOnly ? '0' : '1';
                assert.deepEqual(await removeOpacity(), Array(8).fill(idleOpacity));
                const secondImage = gallery + ' .prompt-agent-reference:nth-child(2) img';
                await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await centerOf(secondImage) });
                assert.deepEqual(await removeOpacity(), Array.from({ length: 8 }, (_, i) => i === 1 ? '1' : idleOpacity));
                await nativeClick(app, secondImage);
                await app.waitFor("document.querySelector('.fullscreen-overlay img')?.src === compactTestRefs[1].dataUrl");
                await key(app, 'Escape');
                await app.waitFor("!document.querySelector('.fullscreen-overlay')");
                await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 300 });
                await app.evaluate(`document.querySelector('${gallery} .prompt-agent-reference-remove').focus()`);
                await key(app, 'Tab');
                assert.ok(await focusIs(secondRemove));
                assert.equal((await removeOpacity())[1], '1');
                await key(app, 'Enter');
            } else if (index === 1) {
                await app.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                assert.ok((await removeOpacity()).every(value => value === '1'));
                await app.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [await centerOf(secondRemove)] });
                await app.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                await app.send('Emulation.setTouchEmulationEnabled', { enabled: false });
            } else {
                await nativeClick(app, secondRemove);
            }
            assert.ok(await focusIs(secondRemove));
            assert.equal(await app.evaluate("document.getElementById('prompt-agent-reference-count').textContent"), '参考图 · 7 张');
            assert.ok(await app.evaluate("document.querySelectorAll('#prompt-agent-references img')[1].alt.endsWith('站台 3')"));

            await resize(300, 300);
            assert.equal(await visible(draftToggle), false);
            assert.equal(await visible(headerToggle), true);
            assert.equal(await visible(gallery), true);
            assert.ok(await app.evaluate(`(() => {
                const context = document.querySelector('.prompt-agent-composer-context');
                const strip = document.querySelector('${gallery}');
                return strip.getBoundingClientRect().bottom <= context.getBoundingClientRect().bottom + 1;
            })()`), 'the short panel shows the full thumbnail strip and its horizontal scrollbar');
            await nativeClick(app, headerToggle);
            assert.equal(await visible(gallery), false);
            await nativeClick(app, modelToggle);
            await selectModel('prompt-agent-model', 'chat-' + provider, variant);
            await key(app, 'Escape');
            await nativeClick(app, headerToggle);
            await nativeClick(app, '#prompt-agent-reference-clear');
            assert.equal(await visible(headerToggle), false);
            assert.ok(await focusIs('#prompt-agent-input'));
            assert.equal(await app.evaluate("document.getElementById('prompt-agent-input').value"), '再靠近人物一点。');
            assert.equal(await visible('#prompt-agent-send'), true);
        }
    });
});
