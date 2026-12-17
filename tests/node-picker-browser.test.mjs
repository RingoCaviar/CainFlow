import test from 'node:test';
import assert from 'node:assert/strict';
import {runUiFixture} from './helpers/ui-browser-fixture.mjs';
import {withAppBrowser} from './helpers/app-browser.mjs';

test('first node catalog prioritizes creative starting points and opens the chosen node', async () => {
    await withAppBrowser({nodes: [], connections: [], autoCheckUpdatesOnLoad: false}, async app => {
        await app.evaluate("document.getElementById('canvas-add-first-node').click()");
        const types = await app.evaluate("Array.from(document.querySelectorAll('.node-picker-result'), button => button.dataset.type)");
        assert.deepEqual(types.slice(0, 3), ['ImageGenerate', 'ImageImport', 'Text']);
        assert.equal(new Set(types).size, types.length);
        await app.evaluate("document.querySelector('.node-picker-result[data-type=ImageGenerate]').click()");
        await app.waitFor("document.querySelector('#nodes-layer .node')");
    });
});

test('node picker searches, adds at the requested location, tracks successes and supports keyboard close',async()=>{
    const result=await runUiFixture('tests/fixtures/node-picker.html');
    assert.deepEqual(result.filtered,['图片生成']);
    assert.deepEqual(result.added[0],{type:'ImageGenerate',x:110,y:200});
    assert.equal(result.added.length,3);
    assert.equal(result.added[1].type,'Text');
    assert.equal(result.keyboardType,'TextMerge');
    assert.equal(result.added[2].type,'TextMerge');
    assert.ok(result.compositionSafe);
    assert.ok(result.closed && result.escaped && result.failStaysOpen && result.noFailedRecent);
    assert.match(result.recent,/最近使用/);
    assert.match(result.noResults,/没有匹配/);
    assert.ok(result.aliasImageGen.includes('ImageGenerate'));
    assert.ok(result.aliasImageMerge.includes('ImageMerge'));
    assert.ok(result.aliasImageCompare.includes('ImageCompare'));
    assert.equal(result.wrappedToLast, true);
    assert.equal(result.wrappedToFirst, true);
    assert.deepEqual(result.compatGroups.map(g => g.label), ['最近使用', '推荐连接', '其他兼容节点']);
    assert.deepEqual(result.compatGroups[0].types, ['ImageGenerate']);
    const allCompatTypes = result.compatGroups.flatMap(g => g.types);
    assert.equal(new Set(allCompatTypes).size, 5);
    assert.equal(result.closeCallbacks, 1);
});
