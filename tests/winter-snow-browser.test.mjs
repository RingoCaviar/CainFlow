import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { canvas, flag, openSettings, session } from './helpers/winter-snow-fixture.mjs';
const mediaFeatures = [{ name: 'prefers-reduced-motion', value: 'no-preference' }];

test('winter snow permits node dragging and ignores the retired preference on relaunch', async () => {
    await withAppBrowser(session, async app => {
        await app.waitFor(canvas);
        assert.equal(await app.evaluate('getComputedStyle(' + canvas + ').pointerEvents'), 'none');
        const rect = () => app.evaluate("document.querySelector('#winter-source').getBoundingClientRect().toJSON()");
        const start = await rect();
        const x = start.left + 12, y = start.top + 12;
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await app.waitFor("document.querySelector('#winter-source.image-first-card:hover > .winter-snow-cap')");
        const snowVisibility = () => app.evaluate("getComputedStyle(document.querySelector('#winter-source > .winter-snow-cap')).visibility");
        assert.equal(await snowVisibility(), 'visible', 'hovering the card leaves its snow in place');
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 65, y: y + 25, button: 'left', buttons: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 65, y: y + 25, button: 'left', clickCount: 1 });
        assert.ok((await rect()).left > start.left + 30);
        assert.equal(await snowVisibility(), 'visible', 'dragging the selected card keeps its snow visible');
        assert.ok(await app.evaluate(`(() => {
            const cap = document.querySelector('#winter-source > .winter-snow-cap');
            return cap.getBoundingClientRect().height < 10;
        })()`), 'the snow stays below the selected card title');
        await openSettings(app);
        assert.equal(await app.evaluate("Boolean(document.querySelector('#setting-winter-snow'))"), false);
        await app.evaluate("document.querySelector('#setting-global-animation-enabled').click()");
        await app.waitFor('!' + canvas);
        await app.evaluate("document.querySelector('#setting-global-animation-enabled').click()");
        await app.waitFor(canvas);
        await app.evaluate("localStorage.setItem('cainflow_winter_snow_enabled', '0')");
        await reloadAppBrowser(app);
        await app.waitFor(canvas);
    }, { initScript: flag(true), mediaFeatures });
});

test('normal startup respects the configured winter event flag', async () => {
    const { winterEvent } = await import('../js/features/ui/winter-event.js');
    await withAppBrowser(session, async app => {
        if (winterEvent.enabled) await app.waitFor(canvas);
        await openSettings(app);
        assert.equal(await app.evaluate("Boolean(document.querySelector('#setting-winter-snow'))"), false);
        assert.equal(await app.evaluate("document.querySelector('#setting-global-animation-enabled').closest('.card-field').parentElement.textContent.includes('飘雪')"), false);
        assert.equal(await app.evaluate('Boolean(' + canvas + ')'), winterEvent.enabled);
    }, { mediaFeatures });
});

test('disabled feature omits the renderer and seasonal settings row', async () => {
    await withAppBrowser(session, async app => {
        await openSettings(app);
        assert.equal(await app.evaluate("Boolean(document.querySelector('#winter-snow,#setting-winter-snow'))"), false);
        assert.equal(await app.evaluate("performance.getEntriesByType('resource').some(e => e.name.endsWith('/winter-snow.js'))"), false);
    }, { initScript: flag(false) });
});
