export async function setupImageProvider({ evaluate, waitFor, click }, endpoint, key, { chat = false } = {}) {
    await click('#btn-settings');
    await click('#btn-add-provider');
    await evaluate(`(() => {
        for (const [field, value] of Object.entries({name: 'Test', endpoint: '${endpoint}', apikey: '${key}'})) {
            const input = document.querySelector('#provider-connection [data-field='+field+']');
            input.value=value;
            input.dispatchEvent(new Event('input', { bubbles:true }));
            input.dispatchEvent(new Event('blur'));
        }
    })()`);
    await waitFor('document.querySelector("[data-field=apikey]")?.readOnly');
    await click('#btn-add-model');
    await waitFor('!!document.querySelector("#manual-model-id")');
    await evaluate(`const input=document.querySelector('#manual-model-id');
        input.value='gpt-image-1'; input.dispatchEvent(new Event('blur'))`);
    const ready = 'document.querySelector("#models-list").getAttribute("aria-busy")==="false"';
    await waitFor(ready);
    const tasks = [['image', 'openai']];
    if (chat) tasks.push(['chat', 'openai-chat']);
    for (const [task, protocol] of tasks) {
        const checkbox = 'input[data-task=' + task + ']';
        if (!await evaluate(`document.querySelector("${checkbox}").checked`)) await click(checkbox);
        await waitFor(ready);
        await evaluate(`(() => {
            const select = document.querySelector('select[data-task=${task}]');
            select.value = '${protocol}';
            select.dispatchEvent(new Event('change'));
        })()`);
        await waitFor(ready);
    }
    await click('#settings-close');
}

export async function setupImageWorkflow(app, endpoint, key, options) {
    await setupImageProvider(app, endpoint, key, options);
    const { evaluate, waitFor, click } = app;
    await click('#btn-new-workflow');
    await waitFor('document.activeElement?.id === "workflow-name-input"');
    await evaluate(`document.activeElement.value = 'Image';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor('document.querySelector("#toolbar-workflow-name").textContent === "Image" && document.querySelector("#workflow-name-dialog").classList.contains("hidden")');
}

function defaultImageCanvas() {
    const nodes = [{id:'gen',type:'ImageGenerate',prompt:'Example',x:450,y:100},
        {id:'source',type:'ImageImport',x:20,y:100}, {id:'sink',type:'ImagePreview',x:950,y:100}];
    const connections = [{id:'ref',type:'image',from:{nodeId:'source',port:'image'},to:{nodeId:'gen',port:'referenceImages'}},
        {id:'out',type:'image',from:{nodeId:'gen',port:'image'},to:{nodeId:'sink',port:'image'}}];
    return { nodes, connections };
}

export async function importCanvas({ evaluate, waitFor, click }, { nodes, connections = [] } = defaultImageCanvas()) {
    const generator = nodes.find(node => node.type === 'ImageGenerate');
    if (!generator) throw new Error('Image workflow fixture requires an ImageGenerate node');
    await evaluate(`(() => {
        const source = document.querySelector('#import-file');
        const files = new DataTransfer();
        const canvas = ${JSON.stringify({ nodes, connections })};
        files.items.add(new File([JSON.stringify(canvas)], 'image.json', { type: 'application/json' }));
        source.files = files.files;
        source.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const confirm = 'document.querySelector("#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]")';
    await waitFor(confirm + ' !== null');
    await evaluate(confirm + '.click()');
    await waitFor('document.body.innerText.includes("导入成功")');
    const picker = '#' + generator.id + '-model-picker';
    await click(picker + ' summary');
    await click(picker + ' [data-site]');
    await click(picker + ' [data-choice]');
}

export const state = `(async () => {
    const { openWebDocuments, openOriginalsDirectory } = await import('./js/services/web-documents.js');
    const { createWebWorkflows } = await import('./js/services/web-workflows.js');
    const { createWebHistory } = await import('./js/services/web-history.js');
    const { siteId } = window.__cainflowRuntime;
    const db = await openWebDocuments(siteId);
    const { workflowServices, media } = createWebWorkflows(db);
    window.graph = (name = 'Image') => workflowServices.loadWorkflowFromFile(name);
    window.originals = createWebHistory(await openOriginalsDirectory(siteId), db);
    window.media = media;
})()`;
