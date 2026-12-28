import { createWebOccupancy } from '../features/workflow/web-occupancy.js';
import { createWebBlueprintStore } from '../services/web-blueprints.js';
import { createWebWorkflows } from '../services/web-workflows.js';
import { DocumentStorage } from '../services/storage-documents.js';
import { applyWebAppearance, openOriginalsDirectory, openWebDocuments } from '../services/web-documents.js';
import { APP_VERSION, APP_VERSION_NUMBER } from '../core/constants.js';

async function mountCanvas(shellPath) {
    const response = await fetch(shellPath);
    if (!response.ok) throw new Error('画布资源不可用');
    // Template contents stay inert until Local scripts and metadata are removed.
    const template = document.createElement('template');
    template.innerHTML = await response.text();
    const content = template.content;
    if (!content.querySelector('#canvas-container')) throw new Error('画布资源不完整');
    content.querySelectorAll('script, meta, title, base, link:not([rel="stylesheet"])').forEach(node => node.remove());
    const styles = [...content.querySelectorAll('link[rel="stylesheet"]')].map(link => new Promise((resolve, reject) => {
        link.onload = resolve;
        link.onerror = () => reject(new Error('画布样式不可用'));
        document.head.append(link);
    }));
    await Promise.all(styles);
    document.documentElement.dataset.canvasLoadState = 'loading';
    document.documentElement.style.setProperty('--app-version', JSON.stringify(APP_VERSION_NUMBER));
    content.querySelectorAll('[data-app-version-text]').forEach(label => { label.textContent = APP_VERSION; });
    const unavailable = ['btn-history', 'btn-asset-kit', 'btn-prompt-agent',
        'btn-workflow-snapshots', 'btn-toggle-cache', 'btn-settings',
        'btn-hard-reload', 'canvas-open-agent', 'canvas-configure-models'];
    for (const id of unavailable) {
        const button = content.getElementById(id);
        if (!button) continue;
        button.disabled = true;
        button.title = '网页预览暂不支持此功能';
    }
    content.getElementById('toolbar-workflow-name').textContent = '网页草稿';
    content.getElementById('toolbar-workflow-status').textContent = '保存在此浏览器';
    document.body.append(content);
}

export async function startWeb(runtime, shellPath) {
    applyWebAppearance(runtime.siteId);
    const documents = await openWebDocuments(runtime.siteId);
    const { workflowServices, media, access } = createWebWorkflows(documents);
    const diskStorage = new DocumentStorage(access.sessionDocuments);
    await diskStorage.hydrate();
    await mountCanvas(shellPath);
    const { initializeCainFlowApp } = await import('./bootstrap-impl.js');
    await initializeCainFlowApp({
        runtime: Object.freeze({ ...runtime, originalsDirectory: await openOriginalsDirectory(runtime.siteId) }),
        diskStorage,
        blueprintStore: createWebBlueprintStore(documents),
        workflowServices,
        createMediaStorage: () => ({
            ...media,
            getImageAsset: async () => null,
            getImageAssetList: async () => [],
            getHistoryMetadata: async () => [],
            getHistoryEntry: async () => null,
            mediaAssetExists: async () => false
        }),
        createOccupancy: createWebOccupancy(access, workflowServices)
    });
}
