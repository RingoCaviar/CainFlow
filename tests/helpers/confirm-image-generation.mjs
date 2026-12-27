import assert from 'node:assert/strict';

export async function confirmGeneration(app, label = '重新生成 1 张') {
    const button = "document.querySelector('#app-action-dialog:not(.hidden) button[data-dialog-style-1-action=confirm]')";
    await app.waitFor(button);
    assert.equal(await app.evaluate(button + '.textContent'), label);
    await app.evaluate(button + '.click()');
}
