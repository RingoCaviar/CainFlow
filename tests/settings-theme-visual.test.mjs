import test from 'node:test';
import { verifyScreenshotMatrix } from './helpers/browser-theme-fixture.mjs';

const fixturePath = new URL('./fixtures/settings-theme-surface.html', import.meta.url);
const themeIds = ['dark', 'pro', 'paper', 'light', 'glass-light', 'glass-dark', 'pink'];

test('seven-theme settings state matrix produces distinct browser screenshots', () => {
    verifyScreenshotMatrix({
        fixtureUrl: fixturePath,
        baselineDirectoryUrl: new URL('./visual-baselines/settings-theme-surface/', import.meta.url),
        profilePrefix: 'cainflow-settings-screenshots-',
        themeIds,
    });
});
