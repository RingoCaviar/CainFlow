import { enterSite } from '../services/web-maintenance.js';
import { initWebMaintenance } from '../features/ui/web-maintenance.js';
import { loadBuiltInProtocols } from '../features/execution/protocols/index.js';
import { createWebAssetKit } from '../services/web-asset-kit.js';
import { createWebOccupancy } from '../features/workflow/web-occupancy.js';
import { webExecution } from './web-execution.js';
import { createWebBlueprintStore } from '../services/web-blueprints.js';
import { createWebHistory } from '../services/web-history.js';
import { createWebArchive } from '../services/web-archive.js';
import { createWebWorkflows } from '../services/web-workflows.js';
import { DocumentStorage } from '../services/storage-documents.js';
import { applyWebAppearance, openOriginalsDirectory, openWebDocuments } from '../services/web-documents.js';
import { APP_VERSION, APP_VERSION_NUMBER } from '../core/constants.js';

function setStartupStage(stage, message) {
    const startup = document.getElementById('web-startup');
    if (!startup || startup.hidden) return;
    startup.dataset.stage = String(stage);
    const status = document.getElementById('startup-status');
    if (status) status.textContent = message;
}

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
    content.getElementById('toolbar-workflow-name').textContent = '网页草稿';
    content.getElementById('toolbar-workflow-status').textContent = '保存在此浏览器';
    document.body.append(content);
}

export async function startWeb(runtime, shellPath) {
    await enterSite(runtime.siteId);
    applyWebAppearance(runtime.siteId);
    const documents = await openWebDocuments(runtime.siteId, {
        onBlocked() {
            document.getElementById('startup-status').textContent =
                '正在等待站点升级。请在其他标签页保存修改并关闭那些页面，升级将自动继续。';
        },
        onUpgradeRequested() {
            const notice = document.getElementById('web-upgrade-notice');
            notice.hidden = false;
            notice.textContent = '新版站点正在等待升级。请确认修改已保存，然后关闭此页。保存失败时请先导出工作流。';
        }
    });
    try {
        await openEditor(runtime, shellPath, documents);
    } catch (error) {
        documents.close();
        throw error;
    }
}

async function openEditor(runtime, shellPath, documents) {
    setStartupStage(2, '正在恢复工作区…');
    const { workflowServices, media, access } = createWebWorkflows(documents);
    await media.recover();
    const diskStorage = new DocumentStorage(access.sessionDocuments);
    await diskStorage.hydrate();
    setStartupStage(3, '正在准备画布…');
    await Promise.all([mountCanvas(shellPath), loadBuiltInProtocols()]);
    setStartupStage(4, '正在进入画布…');
    const { initializeCainFlowApp } = await import('./bootstrap-impl.js');
    const originalsDirectory = await openOriginalsDirectory(runtime.siteId);
    // A full volume must not prevent downloading existing originals.
    const historyDirectory = originalsDirectory || await openOriginalsDirectory(runtime.siteId, { readOnly: true });
    const historyButton = document.getElementById('btn-history');
    historyButton.disabled = !historyDirectory;
    historyButton.title = historyDirectory ? '查看当前浏览器中的站点原件，清除站点数据会删除原件' : '站点保存目录不可用，请检查存储权限和空间';
    const history = createWebHistory(historyDirectory, documents, { writable: !!originalsDirectory });
    await initializeCainFlowApp({
        assetKit: createWebAssetKit(documents, media, history),
        runtime: Object.freeze({ ...runtime, execution: webExecution,
            get documentsClosed() { return documents.closed; },
            initMaintenance: ui => initWebMaintenance({ ...ui, documents, media }),
            archive: createWebArchive({ documents, workflowServices, media, historyDirectory }),
            originalsDirectory,
            async verifyOriginalsDirectory() {
                const directory = await openOriginalsDirectory(runtime.siteId);
                return !!directory && directory.isSameEntry(originalsDirectory).catch(() => false);
            }
        }),
        diskStorage,
        blueprintStore: createWebBlueprintStore(documents),
        workflowServices,
        createMediaStorage: getState => ({
            ...media,
            ...history,
            saveHistoryEntry: data => history.saveHistoryEntry({
                ...data, usePromptFilename: getState().imageSaveUsePromptFilename === true
            })
        }),
        createOccupancy: createWebOccupancy(access, workflowServices)
    });
}
