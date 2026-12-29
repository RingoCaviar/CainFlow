import assert from 'node:assert/strict';

/** Open the current node failure on either the Local or the static Web canvas. */
export async function openNodeFailure({ evaluate, waitFor }, nodeId) {
    const marker = `document.getElementById(${JSON.stringify(nodeId)})?.querySelector('.node-failure-indicator:not(.hidden)')`;
    await waitFor(`${marker}?.checkVisibility()`);
    assert.equal(await evaluate("!!document.querySelector('#modal-error.active')"), false,
        'the failure dialog opens only on request');
    await evaluate(`${marker}.click()`);
    await waitFor("document.querySelector('#modal-error.active')");
}
