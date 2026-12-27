import test from 'node:test';
import assert from 'node:assert/strict';
import { runUiFixture } from './helpers/ui-browser-fixture.mjs';

let results;
test.before(async () => {
    results = await runUiFixture('tests/fixtures/image-compact-card.html');
    assert.equal(results.length, 8, JSON.stringify(results));
});

test('image cards keep the generation count without a standalone progress row across seven themes', () => {
    for (const result of results.slice(0, 7)) {
        assert.equal(result.count, true, result.theme);
        assert.equal(result.hasProgress, false, result.theme);
    }
});

test('image card retains editable advanced values and primary controls across seven themes', () => {
    for (const result of results.slice(0, 7)) {
        assert.equal(result.collapsed, true, result.theme);
        assert.equal(result.expanded, true, result.theme);
        assert.equal(result.saved, 'opaque');
        assert.ok(result.quality && result.prompt);
        assert.equal(result.ports, 8, 'includes the dedicated visual style and file attachment inputs');
        assert.ok(result.expandedHeight > result.height + 30, `${result.theme}: local collapse must visibly reduce card height`);
    }
    const bound = results[7];
    assert.ok(bound.openHeight > bound.compactHeight + 30, JSON.stringify(bound));
    assert.ok(bound.closedHeight < bound.openHeight - 30, JSON.stringify(bound));
    assert.ok(bound.afterModelSwitchHeight < bound.beforeModelSwitchHeight - 30, JSON.stringify(bound));
    assert.ok(bound.afterModelSwitchMinimum < bound.beforeModelSwitchMinimum - 15, JSON.stringify(bound));
    assert.equal(bound.afterModelSwitchWidth, 460);
    assert.ok(bound.restoredModelHeight > bound.afterModelSwitchHeight + 30, JSON.stringify(bound));
    assert.equal(bound.switchedModel, 'remote');
    assert.equal(bound.restoredModel, 'model');
    assert.ok(bound.afterProviderSwitchHeight < bound.beforeProviderSwitchHeight - 15, JSON.stringify(bound));
    assert.ok(bound.restoredProviderHeight > bound.afterProviderSwitchHeight + 15, JSON.stringify(bound));
    assert.equal(bound.beforeAdvancedToggleWidth, 460);
    assert.equal(bound.expandedAdvancedWidth, 460);
    assert.equal(bound.collapsedAdvancedWidth, 460);
    assert.ok(bound.expandedAdvancedHeight > bound.beforeAdvancedToggleHeight + 1, JSON.stringify(bound));
    assert.ok(bound.collapsedAdvancedHeight < bound.expandedAdvancedHeight - 1, JSON.stringify(bound));
    assert.ok(bound.geometry > 0);
    assert.match(bound.summary, /背景：透明/);
    assert.ok(bound.hiddenOther && bound.restored);
    assert.equal(bound.saved, 'transparent');
    assert.equal(bound.persisted, 'transparent');
    assert.deepEqual(bound.initialSize, {
        resolution: '', aspectDisabled: true, aspectLabel: '由模型决定', requested: '自动（由模型决定）'
    });
    assert.deepEqual(bound.autoAspectDropdown, { triggerDisabled: true, expanded: 'false', panelHidden: true, enabledOptionCount: 0 });
    assert.deepEqual(bound.presetSize, {
        resolution: '2K', aspect: '16:9', requested: '2048 × 1152 px', readonly: true, customHidden: true
    });
    assert.equal(bound.noAutoAspectOption, true);
    assert.equal(bound.presetDropdownOpened, true);
    assert.deepEqual(bound.squareAspectSize, {
        resolution: '2K', aspect: '1:1', requested: '2048 × 2048 px', savedResolution: '2K'
    });
    assert.deepEqual(bound.restoredAspectSize, {
        resolution: '2K', aspect: '16:9', requested: '2048 × 1152 px', savedResolution: '2K'
    });
    assert.deepEqual(bound.aspectFirst, { resolution: '1K', requested: '1536 × 864 px' });
    assert.deepEqual(bound.seededCustom, { width: '2048', height: '1152' });
    assert.deepEqual(bound.customSize, {
        editable: true, outputHidden: true, aspectDisabled: true, aspectLabel: '由自定义宽高决定', hint: ''
    });
    assert.deepEqual(bound.customAspectDropdown, { triggerDisabled: true, expanded: 'false', panelHidden: true, enabledOptionCount: 0 });
    assert.deepEqual(bound.otherModelSize, {
        resolution: '', customAvailable: false, aspectDisabled: false, autoAspectAvailable: true, requested: '默认（未指定）',
        triggerDisabled: false, dropdownOpened: true
    });
    assert.deepEqual(bound.variants, {
        hiddenForDefault: true, shownForWebp: true, fidelityOnImage2: true,
        alias: { resolutions: ['', '1K', '2K', '4K', 'custom'],
            aspects: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
            requested: '1536 × 1024 px', fidelity: true, outputFormat: '', compression: '' },
        restoredWebp: ['webp', '75']
    });
    const formats = ['', 'png', 'jpeg', 'webp', 'gif', 'svg'];
    assert.deepEqual(bound.formats.originalFormats, formats);
    assert.deepEqual(bound.formats.latestFormats, formats);
    assert.deepEqual(bound.formats.gifFields, [[true, '', '9', '2', '16', 'output'], [true, '', '200', '20', '2000', 'output']]);
    assert.equal(bound.formats.gifStep, '10');
    assert.ok(bound.formats.gifCompressionHidden && bound.formats.svgFieldsHidden);
    assert.match(bound.formats.svgSummary, /输出格式：svg/);
    assert.doesNotMatch(bound.formats.svgSummary, /帧/);
    assert.equal(bound.formats.initialCompression, '');
    assert.equal(bound.formats.webpCompression, '85');
    assert.deepEqual(bound.formats.gifDraft, ['7', '120']);
    assert.deepEqual(bound.formats.savedDraft, [7, 120]);
    assert.deepEqual(bound.formatDrafts, {
        formatDrafts: [
            { selected: '', available: ['gif', false, 'GIF 动图'], frameFieldsHidden: true,
                restored: 'gif', restoredFrames: ['7', '120'] },
            { selected: 'webp', available: ['svg', false, 'SVG 矢量'], frameFieldsHidden: true,
                restored: 'svg', restoredFrames: ['7', '120'] }
        ],
        retainedFormat: 'svg', explicitlyChangedFormat: 'png'
    });
    assert.deepEqual(bound.markup, {
        markupFormats: formats,
        markupGuide: ['mask', '标注图层', '连接输入端口：标注图层', '标注图层'],
        separateGuide: '', restoredGuide: ['markup', false],
        maskGuide: ['mask', '遮罩', '连接输入端口：遮罩', '遮罩']
    });
});
