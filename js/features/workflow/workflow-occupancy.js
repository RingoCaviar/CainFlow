// One identity per document, including when the browser duplicates a tab.
// In-flight opens remain registered until the selection commits or rolls back.
export function createWorkflowOccupancy(windowRef, getTabs, verifyRestoredTabs) {
    const windowId = windowRef.crypto?.randomUUID?.();
    const opening = new Set();
    let sequence = 0;
    let hidden = false;
    let previous = '';
    let pending = Promise.resolve(true);
    let lastRegistration = 0;
    let needsReview = false;

    function renewalOverdue() {
        // Recheck one heartbeat before the server's 150-second deadline.
        return lastRegistration && Date.now() - lastRegistration >= 120000;
    }

    function sync(force = false) {
        if (!windowId || !windowRef.fetch) return pending;
        const tabs = hidden ? [] : [...getTabs(), ...opening].flatMap(tab => {
            const workflowId = tab?.workflowId || tab?.data?.workflowId;
            return workflowId ? [{ workflowId, dirty: tab.dirty === true }] : [];
        });
        const signature = JSON.stringify(tabs);
        if (signature === previous && !force) return pending;
        previous = signature;
        const sent = ++sequence;
        const started = Date.now();
        // Even if the first response on wake is lost, a later successful
        // renewal must still verify the version that was on disk.
        if (renewalOverdue()) needsReview = true;
        pending = windowRef.fetch('/api/workflow-occupancy', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ windowId, sequence: sent, tabs }),
            keepalive: hidden
        }).then(async response => {
            const result = response.ok && await response.json();
            if (!result || result.sequence < sent) throw new Error('Registration failed');
            if (result.resumed) needsReview = true;
            if (sent === sequence && !hidden) {
                lastRegistration = started;
                if (needsReview) {
                    await verifyRestoredTabs(getTabs());
                    needsReview = false;
                }
            }
            return true;
        }).catch(error => {
            if (sent === sequence) previous = '';
            console.warn('工作流占用登记失败', error);
            return false;
        });
        return pending;
    }

    function renew() {
        if (!hidden && (opening.size || getTabs().length || !previous)) {
            void sync(true);
        }
    }
    windowRef.setInterval?.(renew, 30000);
    windowRef.document?.addEventListener?.('visibilitychange', () => {
        if (!windowRef.document.hidden) renew();
    });
    windowRef.addEventListener?.('pagehide', () => { hidden = true; needsReview = true; void sync(); });
    windowRef.addEventListener?.('pageshow', () => { hidden = false; void sync(); });

    async function duringOpen(action) {
        const reservations = [];
        try {
            return await action(async tabs => {
                for (const tab of tabs) {
                    const reservation = { workflowId: tab?.workflowId || tab?.data?.workflowId, dirty: tab?.dirty };
                    opening.add(reservation);
                    reservations.push(reservation);
                }
                return sync();
            });
        } finally {
            for (const reservation of reservations) opening.delete(reservation);
            await sync();
        }
    }

    // Autosave may run before a throttled heartbeat on wake. Register first,
    // then verify the disk copy. The final write still checks its revision.
    function beforeSave() {
        if (!windowId || !windowRef.fetch || hidden) return true;
        if (renewalOverdue()) return sync(true);
        return needsReview ? sync() : true;
    }

    return { sync, duringOpen, beforeSave };
}
