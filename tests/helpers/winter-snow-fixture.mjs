export const flag = enabled => `import('/js/features/ui/winter-event.js').then(({ winterEvent }) => { winterEvent.enabled = ${enabled}; })`;
export const session = { autoCheckUpdatesOnLoad: false, nodes: [{ id: 'winter-source', type: 'ImageImport', x: 110, y: 155 }] };
export const openSettings = app => app.evaluate("document.querySelector('#btn-settings').click();document.querySelector('#settings-tab-button-general').click();document.querySelector('#general-settings-category-canvas').click()");
export const canvas = "document.querySelector('#winter-snow')";
