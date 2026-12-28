/**
 * Thin facade that assembles settings submodules while preserving the public API.
 */
import { createSettingsContext } from './settings-context.js';
import { createSettingsRemoval } from './settings-removal.js';
import { createProviderWorkspace } from './provider-workspace.js';
import { protocolControl } from './provider-models.js';
import { importProviderSession } from './provider-import.js';
import { createSettingsDialogs } from './settings-dialogs.js';
import { createProviderSettings } from './provider-settings.js';
import { createModelSettings } from './model-settings.js';
import { createProxyNetworkSettings } from './proxy-network-settings.js';
import { createGeneralSettings } from './general-settings.js';
import { createBackdropDismissalGuard } from './backdrop-dismissal.js';
import { createSettingsCloseCoordinator } from './settings-close-coordinator.js';
import { activateSettingsTab } from './settings-navigation.js';

export function createSettingsControllerApi(options) {
    const { ctx, store } = createSettingsContext(options);

    let navigateToModelSettings = () => {};
    let setup;

    const getDeps = () => ({
        setup,
        getSafeProviderName: (...args) => providerSettingsApi.getSafeProviderName(...args),
        modelAlreadyExists: (...args) => modelSettingsApi.modelAlreadyExists(...args),
        getFetchedModelTaskTypeLabel: (...args) => modelSettingsApi.getFetchedModelTaskTypeLabel(...args),
        fetchProviderModels: (...args) => modelSettingsApi.fetchProviderModels(...args),
    });

    const dialogs = createSettingsDialogs({ ctx, store, getDeps });
    const providerSettingsApi = createProviderSettings({ ctx });
    const modelSettingsApi = createModelSettings({ ctx, store, dialogs, providerSettings: providerSettingsApi });
    const proxyNetworkSettingsApi = createProxyNetworkSettings({ ctx, store, dialogs });
    const generalSettingsApi = createGeneralSettings({ ctx, dialogs, systemNotificationApi: options.systemNotificationApi });

    function initSettingsUI({ settingsModalApi }) {
        const { documentRef, settingsModal, modelsList, state, windowRef } = ctx;
        const refreshModels = () => {
            setup.render();
            modelSettingsApi.updateAllNodeModelDropdowns();
        };
        setup = createProviderWorkspace(ctx, store, dialogs, modelSettingsApi);
        const removal = createSettingsRemoval(ctx, store, refreshModels);
        const backdropDismissal = createBackdropDismissalGuard({
            overlay: settingsModal,
            panel: settingsModal.querySelector('.modal-panel')
        });

        const settingsTabs = [...settingsModal.querySelectorAll('.modal-tab-btn')];

        const closeCoordinator = createSettingsCloseCoordinator({
            closeTopSettingsOverlay: dialogs.closeTopSettingsOverlay,
            busy: () => setup.busy,
            closeSettingsOverlays: () => {
                removal.reset();
                setup.reset();
                dialogs.closeAllSettingsOverlays();
            },
            closeSettingsModal: () => settingsModalApi.closeSettingsModal(),
            pauseNotificationAudio: () => state.notificationAudio?.pause()
        });
        const { requestCloseSettings } = closeCoordinator;
        const handleEscape = () => {
            if (setup.cancelOrder()) return { closed: false, overlayClosed: true };
            const matches = documentRef.getElementById('provider-matches');
            if (matches && !matches.hidden) {
                matches.hidden = true;
                documentRef.getElementById('provider-search').focus();
                return { closed: false, overlayClosed: true };
            }
            return closeCoordinator.handleEscape();
        };
        function focusConfigurationTarget(target = {}) {
            const model = state.models.find(m => m.id === target.modelId);
            setup.select(target.providerId || model?.providerId || store.activeProviderId, model?.providerModelId || model?.id);
            queueMicrotask(() => {
                if (settingsModal.classList.contains('hidden')) return;
                const card = target.providerId ? documentRef.getElementById('provider-connection') :
                    model && [...modelsList.querySelectorAll('[data-model-id]')].find(item =>
                        item.dataset.modelId === (model.providerModelId || model.id));
                const capability = target.field === 'protocol' && card && protocolControl(card, target.taskType || model?.taskType);
                const field = target.field === 'addModel' ? card?.querySelector('#btn-add-model') : capability ||
                    (card && [...card.querySelectorAll('[data-field]')].find(item => item.dataset.field === target.field && item.type !== 'checkbox'));
                const focus = field || card?.querySelector('select, input, button') || documentRef.getElementById(state.providers.length ? 'btn-add-model' : 'btn-add-provider');
                if (!capability) (card || focus)?.scrollIntoView?.({ block: 'center' });
                focus?.focus?.();
            });
        }
        navigateToModelSettings = (target = {}) => {
            dialogs.closeAllSettingsOverlays();
            settingsModalApi.openSettingsModal({ taskType: target.taskType, onClose: target.onClose });
            focusConfigurationTarget(target);
        };
        windowRef.__cainflowSettingsModalApi = {
            ...settingsModalApi,
            closeSettingsModal: requestCloseSettings,
            requestCloseSettings,
            handleEscape
        };

        documentRef.getElementById('btn-settings').addEventListener('click', () => settingsModalApi.openSettingsModal());
        documentRef.getElementById('settings-close').addEventListener('click', () => {
            requestCloseSettings();
        });
        settingsModal.addEventListener('pointerdown', backdropDismissal.recordPointerDown);
        settingsModal.addEventListener('click', (event) => {
            if (backdropDismissal.shouldDismiss(event)) {
                requestCloseSettings();
            }
        });

        documentRef.getElementById('btn-api-settings-help')?.addEventListener('click', () => {
            setup.hideKey();
            dialogs.renderApiSettingsHelpDialog();
        });
        documentRef.getElementById('settings-body')?.addEventListener('scroll', dialogs.refreshGeneralSettingsHelpPopoverPosition, { passive: true });

        settingsTabs.forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.classList.contains('active')) return;
                setup.hideKey();
                dialogs.closeAllSettingsOverlays();
                activateSettingsTab(settingsModal, btn.dataset.tab);
            });
            btn.addEventListener('keydown', (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                const current = settingsTabs.indexOf(btn);
                setup.hideKey();
                event.preventDefault();
                const index = event.key === 'Home' ? 0 : event.key === 'End' ? settingsTabs.length - 1
                    : (current + (event.key === 'ArrowRight' ? 1 : -1) + settingsTabs.length) % settingsTabs.length;
                dialogs.closeAllSettingsOverlays();
                activateSettingsTab(settingsModal, settingsTabs[index].dataset.tab, true);
            });
        });

        documentRef.getElementById('btn-add-provider').addEventListener('click', setup.addProvider);
    }

    return {
        revokeProviderAccess: ctx.providerSession?.revoke,
        openModelSettings: target => navigateToModelSettings(target),
        importProviders: (storage, key) => importProviderSession(storage, key, modelSettingsApi.getProviderModelListUrl),
        initProxyPanel: proxyNetworkSettingsApi.initProxyPanel,
        checkNetworkConnectivity: proxyNetworkSettingsApi.checkNetworkConnectivity,
        checkNetworkProxyMismatch: proxyNetworkSettingsApi.checkNetworkProxyMismatch,
        syncProxyToServer: ctx.providerSession ? async () => false : proxyNetworkSettingsApi.syncProxyToServer,
        renderProviders: () => setup?.render(),
        renderModels: () => setup?.render(),
        playNotificationSound: generalSettingsApi.playNotificationSound,
        renderGeneralSettings: generalSettingsApi.renderGeneralSettings,
        updateImageSaveWarnings: generalSettingsApi.updateImageSaveWarnings,
        updateAllNodeModelDropdowns: modelSettingsApi.updateAllNodeModelDropdowns,
        updateCacheUsage: generalSettingsApi.updateCacheUsage,
        initSettingsUI
    };
}
