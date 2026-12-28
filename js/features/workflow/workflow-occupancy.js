// One identity per document, including when the browser duplicates a tab.
// In-flight opens remain registered until the selection commits or rolls back.
export function createWorkflowOccupancy(windowRef, getTabs) {
    const windowId = windowRef.crypto?.randomUUID?.();
    const opening = new Set();
    let sequence = 0;
    let hidden = false;
    let previous = '';
    let pending = Promise.resolve(true);

    function sync() {
        if (!windowId || !windowRef.fetch) return pending;
        const tabs = hidden ? [] : [...getTabs(), ...opening].flatMap(tab => {
            const workflowId = tab?.workflowId || tab?.data?.workflowId;
            return workflowId ? [{ workflowId, dirty: tab.dirty === true }] : [];
        });
        const signature = JSON.stringify(tabs);
        if (signature === previous) return pending;
        previous = signature;
        const sent = ++sequence;
        pending = windowRef.fetch('/api/workflow-occupancy', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ windowId, sequence: sent, tabs }),
            keepalive: hidden
        }).then(async response => {
            if (!response.ok || (await response.json()).sequence < sent) throw new Error('Registration failed');
            return true;
        }).catch(error => {
            if (sent === sequence) previous = '';
            console.warn('工作流占用登记失败', error);
            return false;
        });
        return pending;
    }

    windowRef.addEventListener?.('pagehide', () => { hidden = true; void sync(); });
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

    return { sync, duringOpen };
}
