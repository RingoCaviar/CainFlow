import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';
import { startRelay } from './fixtures/model-api/relay.mjs';
import { moveSettingsCard } from '../js/features/settings/settings-card-order.js';

test('model card order moves all uses together and preserves other providers and legacy slots', () => {
    const rows = ['a-chat', 'foreign', 'b-video', 'legacy', 'a-image', 'c-chat'];
    const group = row => row.includes('-') && row[0];
    assert.deepEqual(moveSettingsCard(rows, group, 'a', 'b', true),
        ['b-video', 'foreign', 'a-chat', 'legacy', 'a-image', 'c-chat']);
    assert.equal(moveSettingsCard(rows, group, 'a', 'b', false), rows);
    assert.equal(moveSettingsCard(rows, group, 'a', 'unknown', true), rows);
});

async function dragCard(app, list, from, to, { after = false, horizontal = false, cancel = false, touch = false } = {}) {
    let dropped = false;
    for (let attempt = 0; attempt < 3 && !dropped; attempt++) {
        const points = await app.evaluate(`(() => {
            const list = document.querySelector(${JSON.stringify(list)});
            const rows = [...list.children];
            rows[${to}].scrollIntoView({block:'nearest', inline:'nearest'});
            const handle = rows[${from}].querySelector('.settings-order-handle').getBoundingClientRect();
            const drop = rows[${to}].getBoundingClientRect();
            const ratio = ${after ? 0.8 : 0.2};
            return [{x:handle.x+handle.width/2, y:handle.y+handle.height/2},
                {x:drop.x+drop.width*(${horizontal} ? ratio : .5), y:drop.y+drop.height*(${horizontal} ? .5 : ratio)}];
        })()`);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...points[0] });
        if (touch) {
            await app.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [points[0]] });
            await app.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [points[1]] });
        } else {
            await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...points[0] });
            await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1,
                x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 });
            await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1, ...points[1] });
        }
        try {
            await app.waitFor(`document.querySelector('${list} [data-drop-edge]')`, 3000);
            dropped = true;
        } catch (error) {
            if (touch) await app.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            else await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...points[1] });
            if (attempt === 2) throw error;
            continue;
        }
        if (cancel) {
            await app.send('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',windowsVirtualKeyCode:27});
            await app.send('Input.dispatchKeyEvent', {type:'keyUp',key:'Escape',windowsVirtualKeyCode:27});
            await app.waitFor(`!document.querySelector('${list} [data-drop-edge]')`);
        }
        if (touch) await app.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        else await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...points[1] });
    }
}

test('four-dot handles persist both orders, preserve bindings, and modifier clicks open normal settings', {
    skip: process.platform !== 'win32', timeout: 60000
}, async t => {
    const { session, calls, origin } = await startRelay(t);
    session.toolbarPinned = true;
    session.providers.push({ ...session.providers[0], id:'relay', name:'Other', endpoint:origin, apikey:'fixture-relay' });
    session.models[0].providerIds.push('relay');
    session.models.push(
        { ...session.models[0], id:'north', modelId:'North', name:'North', providerIds:['prior'] },
        { ...session.models[0], id:'photo', taskType:'image', protocol:'google', providerIds:['prior'] }
    );
    session.nodes = [{ id:'chat', type:'TextChat', apiConfigId:'text', providerId:'prior', x:100, y:100 }];
    await withAppBrowser(session, async app => {
        const click = selector => app.evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
        const saved = () => app.evaluate("fetch('/api/storage/documents/session').then(r=>r.json()).then(r=>r.value)");
        await waitForAutosave(app);
        const initial = await saved();
        for (const modifiers of [2, 8]) {
            const center = "(()=>{const r=document.getElementById('btn-settings').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()";
            await app.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...await app.evaluate(center) });
            await app.waitFor(`(()=>{const p=${center};return document.getElementById('btn-settings').contains(document.elementFromPoint(p.x,p.y))})()`);
            const point = await app.evaluate(center);
            for (const type of ['mousePressed', 'mouseReleased']) {
                await app.send('Input.dispatchMouseEvent', { type, button:'left', clickCount:1, modifiers, ...point });
            }
            await app.waitFor("document.querySelector('#provider-connection input')?.checkVisibility()");
            assert.equal(await app.evaluate("!!document.querySelector('#protocol-developer-panel,#btn-open-protocol-dev')"), false);
            await click('#settings-close');
        }
        await click('#btn-settings');
        assert.deepEqual(await app.evaluate("[...document.querySelectorAll('.settings-order-handle')].map(b=> b.querySelectorAll('circle').length)"), [4,4,4,4]);
        await dragCard(app, '#providers-list', 0, 1, { after: true, cancel: true });
        assert.ok(await app.evaluate("document.querySelector('#providers-list').checkVisibility()"));
        assert.equal(await app.evaluate("document.querySelector('#providers-list > div').dataset.orderId"), 'prior');
        await app.evaluate(`(() => {
            const send = window.fetch;
            window.fetch = (url, options) => {
                if (url === '/api/storage/documents/session' && options?.method === 'PUT'
                    && JSON.parse(options.body).value.providers[0]?.id === 'relay') {
                    window.fetch = send;
                    return Promise.resolve(new Response('', {status: 503}));
                }
                return send(url, options);
            };
        })()`);
        await dragCard(app, '#providers-list', 0, 1, { after: true });
        await app.waitFor("document.getElementById('toast-container').textContent.includes('排序未能保存')");
        assert.deepEqual((await saved()).providers, initial.providers);
        assert.equal(await app.evaluate("document.querySelector('#providers-list > div').dataset.orderId"), 'prior');
        await dragCard(app, '#providers-list', 0, 1, { after: true });
        await app.waitFor("document.querySelector('#providers-list > div').dataset.orderId === 'relay'");
        assert.equal(await app.evaluate("document.querySelector('.provider-config-card[aria-current=true]').dataset.providerId"), 'prior');
        await dragCard(app, '#models-list', 0, 1, { after: true });
        await app.waitFor("document.querySelector('#models-list .card-header').textContent.includes('North')");
        assert.equal(await app.evaluate("document.querySelector('#models-list [aria-expanded=true]')"), null);
        const next = await saved();
        assert.deepEqual(next.providers, initial.providers.toReversed());
        const north = initial.models.find(row => row.id === 'north');
        assert.deepEqual(next.models.filter(row => row.providerId === 'prior'),
            [north, ...initial.models.filter(row => row.providerId === 'prior' && row.id !== north.id)]);
        assert.deepEqual(next.models.filter(row => row.providerId === 'relay'), initial.models.filter(row => row.providerId === 'relay'));
        const selectedId = initial.models.find(row => row.providerId === 'prior' && row.taskType === 'chat' && row.id !== north.id).id;
        assert.equal(await app.evaluate("document.getElementById('chat-apiconfig').value"), selectedId);
        await reloadAppBrowser(app);
        await click('#btn-settings');
        assert.equal(await app.evaluate("document.querySelector('.provider-config-card').dataset.providerId"), 'relay');
        await click('.provider-config-card[data-provider-id=prior]');
        assert.equal(await app.evaluate("document.querySelector('#models-list .card-header').textContent"), 'North');
        await click('#models-list .card-header');
        assert.ok(await app.evaluate("document.querySelector('#models-list select[data-task=chat]')?.checkVisibility()"));
        // Focused handles also move by keyboard without folding the open model.
        await app.evaluate("document.querySelector('#models-list .settings-order-handle').focus()");
        await app.send('Input.dispatchKeyEvent', {type:'keyDown',key:'ArrowDown',windowsVirtualKeyCode:40});
        await app.waitFor("document.querySelector('#models-list > :last-child .card-header').textContent.includes('North')");
        assert.equal(await app.evaluate("document.querySelector('#models-list > :last-child .card-header').getAttribute('aria-expanded')"), 'true');
        await app.send('Emulation.setDeviceMetricsOverride', {width:390,height:740,deviceScaleFactor:1,mobile:false});
        await app.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        await dragCard(app, '#providers-list', 1, 0, { horizontal: true, touch: true });
        await app.waitFor("document.querySelector('#providers-list > div').dataset.orderId === 'prior'");
        assert.deepEqual((await saved()).providers, initial.providers);
        assert.deepEqual(calls, []);
    });
});
