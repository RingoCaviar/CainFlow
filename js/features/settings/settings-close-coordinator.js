export function createSettingsCloseCoordinator({
    busy = () => false,
    closeTopSettingsOverlay = () => false,
    closeSettingsOverlays,
    closeSettingsModal,
    pauseNotificationAudio
}) {
    function requestCloseSettings() {
        if (busy()) return { closed: false };
        closeSettingsOverlays();
        closeSettingsModal();
        pauseNotificationAudio();
        return { closed: true };
    }

    function handleEscape() {
        if (closeTopSettingsOverlay()) return { closed: false, overlayClosed: true };
        return requestCloseSettings();
    }

    return { requestCloseSettings, handleEscape };
}
