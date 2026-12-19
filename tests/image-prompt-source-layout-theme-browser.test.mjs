import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { configuration, openParameters } from './helpers/image-first-integrated-fixture.mjs';

test('upstream prompt text and its local draft fit desktop and narrow panels in every theme', { timeout: 60000 }, async () => {
    const prompt = '冬日清晨，柔光从左侧照进工作室，保留玻璃瓶上细密的反光。\n'.repeat(9).trim();
    await withAppBrowser({
        ...configuration,
        nodes: [
            { id: 'brief', type: 'Text', x: -340, y: 70, customTitle: '拍摄说明', text: prompt },
            { id: 'gen', type: 'ImageGenerate', x: 40, y: 70, apiConfigId: 'image', providerId: 'p', prompt: '本地草稿内容' }
        ],
        connections: [{ id: 'brief-gen', from: { nodeId: 'brief', port: 'text' }, to: { nodeId: 'gen', port: 'prompt' }, type: 'text' }]
    }, async app => {
        const themes = await app.evaluate("Array.from(document.querySelectorAll('.theme-menu-item[data-theme-id]'), item => item.dataset.themeId)");
        assert.equal(themes.length, 7);
        for (const width of [1100, 390]) {
            await app.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: false });
            for (const theme of themes) {
                await app.evaluate(`document.querySelector('.theme-menu-item[data-theme-id="${theme}"]').click()`);
                await openParameters(app, 'gen');
                const result = await app.evaluate(`(() => {
                    const field = document.getElementById('gen-prompt-field');
                    const source = field.querySelector('.image-prompt-source');
                    const body = source.querySelector('pre');
                    const draft = field.querySelector('.image-local-prompt-draft');
                    const panel = document.getElementById('image-parameter-panel').getBoundingClientRect();
                    return {
                        title: source.querySelector('summary').textContent,
                        text: body.textContent, size: getComputedStyle(body).fontSize,
                        scrollable: body.scrollHeight > body.clientHeight && body.scrollWidth <= body.clientWidth + 1,
                        visible: body.checkVisibility() && !field.querySelector(':scope > label')?.checkVisibility(),
                        draftOpen: draft.open, draftLabel: draft.querySelector('summary').textContent,
                        fits: panel.left >= -1 && panel.right <= innerWidth + 1
                    };
                })()`);
                assert.deepEqual(result, {
                    title: '上游文本 · 拍摄说明', text: prompt, size: '15px', scrollable: true,
                    visible: true, draftOpen: false, draftLabel: '本地草稿 · 未参与', fits: true
                }, `${theme} at ${width}px`);
            }
        }
    });
});
