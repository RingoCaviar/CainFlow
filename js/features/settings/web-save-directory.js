import { getExportDirectory, setExportDirectory, clearExportDirectory } from '../../services/web-file-handles.js';

export function bindWebSaveDirectory(row, win, showToast) {
    row.innerHTML = `
        <span id="global-dir-badge" role="status" aria-live="polite"></span>
        <button id="web-dir-choose" class="btn btn-secondary btn-xs general-settings-dir-action">选择目录</button>
        <button id="web-dir-grant" class="btn btn-secondary btn-xs general-settings-dir-action" hidden>重新授权</button>
        <button id="web-dir-clear" class="btn btn-ghost btn-xs general-settings-dir-action" hidden>恢复默认</button>`;
    const status = row.querySelector('#global-dir-badge');
    const [choose, grant, clear] = row.querySelectorAll('button');
    const supportsPicker = typeof win.showDirectoryPicker === 'function';
    choose.hidden = !supportsPicker;
    let directory;
    async function refresh() {
        directory = await getExportDirectory();
        clear.hidden = !directory;
        const authorized = directory && await directory.queryPermission({ mode: 'readwrite' }).catch(() => 'denied') === 'granted';
        grant.hidden = !directory || authorized;
        status.className = authorized ? 'is-set' : 'is-missing';
        status.textContent = directory
            ? (authorized ? '自动保存到 ' : '需重新授权 ') + directory.name
            : supportsPicker ? '仅保存在浏览器中' : '此浏览器不支持选择目录，可从历史记录下载。';
    }
    async function run(action) {
        choose.disabled = grant.disabled = clear.disabled = true;
        try {
            await action?.();
            await refresh();
        } catch (error) {
            if (error.name !== 'AbortError') showToast('无法访问目录，请检查站点存储和目录权限。原件仍保存在浏览器中。', 'warning');
        } finally {
            choose.disabled = grant.disabled = clear.disabled = false;
        }
    }
    choose.onclick = () => run(async () => setExportDirectory(await win.showDirectoryPicker({
        id: 'cainflow-results', mode: 'readwrite'
    })));
    grant.onclick = () => run(() => setExportDirectory(directory));
    clear.onclick = () => run(clearExportDirectory);
    run();
}
