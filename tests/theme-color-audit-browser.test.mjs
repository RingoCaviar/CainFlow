import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseColor, contrastRatio, renderComputedFixture } from './helpers/browser-theme-fixture.mjs';

const themes = ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink'];
test('feature colors cannot reintroduce missing palette names or leak protocol button colors', () => {
    for(const file of ['css/prompt-agent.css','css/protocol-developer-panel.css','css/features/image-mention-picker.css']) {
        const css=readFileSync(new URL(`../${file}`,import.meta.url),'utf8');
        assert.doesNotMatch(css,/var\(--(?:bg-primary|bg-secondary|bg-tertiary|accent-color|accent-subtle|danger-color|success-color|warning-color)[,)]/);
    }
    const protocol=readFileSync(new URL('../css/protocol-developer-panel.css',import.meta.url),'utf8');
    assert.doesNotMatch(protocol,/^\.btn-(?:primary|secondary|danger|ghost)[\s:{]/m);
    for(const theme of themes) {
        const css=readFileSync(new URL(`../css/themes/${theme}.css`,import.meta.url),'utf8');
        assert.doesNotMatch(css,/\.update-download-toast__cancel/);
    }
});
test('filled primary actions keep readable text across seven themes', () => {
    const rows=renderComputedFixture(new URL('./fixtures/primary-action-theme-surface.html',import.meta.url),'cainflow-primary-colors-');
    const failures=[];
    assert.equal(rows.length,21);
    for(const row of rows) {
        const stops=row.image.match(/rgba?\([^)]*\)|color\(srgb[^)]*\)/g) || [row.background];
        for(const stop of stops) {
            const ratio=contrastRatio(parseColor(row.color),parseColor(stop));
            if(ratio<4.5)failures.push(`${row.theme} ${row.label}: ${ratio.toFixed(2)}`);
        }
    }
    assert.deepEqual([...new Set(failures)],[]);
});
