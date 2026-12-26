// Commit the incoming view's starting style before releasing it to the shared
// CSS transition. A new selection can interrupt it without a timer or a clone.
export function revealSettingsContent(element, from) {
    if (!element) return;
    element.dataset.settingsFrom = from;
    element.getBoundingClientRect();
    delete element.dataset.settingsFrom;
}

export function activateSettingsTab(modal, target, focus = false) {
    const tabs = [...modal.querySelectorAll('.modal-tab-btn')];
    const previous = tabs.findIndex(tab => tab.classList.contains('active'));
    const next = tabs.findIndex(tab => tab.dataset.tab === target);
    if (next < 0) return;
    tabs.forEach((tab, index) => {
        const selected = index === next;
        tab.classList.toggle('active', selected);
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
    });
    const paneId = tabs[next].getAttribute('aria-controls');
    for (const pane of modal.querySelectorAll('.settings-tab-pane')) {
        pane.hidden = pane.id !== paneId;
        pane.classList.toggle('active', !pane.hidden);
        if (!pane.hidden && previous >= 0 && next !== previous && !modal.classList.contains('hidden')) {
            revealSettingsContent(pane, next > previous ? 'right' : 'left');
        }
    }
    modal.querySelector('#settings-body').scrollTop = 0;
    if (focus) tabs[next].focus();
}
