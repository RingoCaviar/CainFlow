import assert from 'node:assert/strict';
import test from 'node:test';

import { createSettingsCloseCoordinator } from '../js/features/settings/settings-close-coordinator.js';

test('only an in-progress save holds settings open, pending protocols can be completed later', () => {
    const events = [];
    let saving = true;
    const coordinator = createSettingsCloseCoordinator({
        busy: () => saving,
        closeSettingsOverlays: () => events.push('overlays-closed'),
        closeSettingsModal: () => events.push('modal-closed'),
        pauseNotificationAudio: () => events.push('audio-paused')
    });
    assert.deepEqual(coordinator.requestCloseSettings(), { closed: false });
    assert.deepEqual(events, []);
    saving = false;
    assert.deepEqual(coordinator.requestCloseSettings(), { closed: true });
    assert.deepEqual(events, ['overlays-closed', 'modal-closed', 'audio-paused']);
});

test('Escape closes one settings overlay before attempting to close model settings', () => {
    const events = [];
    let overlayOpen = true;
    const coordinator = createSettingsCloseCoordinator({
        closeTopSettingsOverlay: () => {
            if (!overlayOpen) return false;
            overlayOpen = false;
            events.push('top-overlay-closed');
            return true;
        },
        closeSettingsOverlays: () => events.push('all-overlays-closed'),
        closeSettingsModal: () => events.push('modal-closed'),
        pauseNotificationAudio: () => events.push('audio-paused')
    });

    assert.deepEqual(coordinator.handleEscape(), { closed: false, overlayClosed: true });
    assert.deepEqual(events, ['top-overlay-closed']);
    assert.equal(coordinator.handleEscape().closed, true);
    assert.deepEqual(events, ['top-overlay-closed', 'all-overlays-closed', 'modal-closed', 'audio-paused']);

});
