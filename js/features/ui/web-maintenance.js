import { listCachedMedia, quotaStatus, resetSite, withExclusiveSite } from '../../services/web-maintenance.js';

function bytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + ' MB';
    return (n / 1024 ** 3).toFixed(1) + ' GB';
}

export function initWebMaintenance({ state, hasTasks, panelManager, showToast, confirmAction, clearUndo, workflowId, documents, media }) {
    const byId = id => document.getElementById(id);
    const display = byId('cache-size-display');
    display.previousElementSibling.textContent = '本站素材缓存';
    const quota = document.createElement('p');
    quota.className = 'cache-help';
    display.parentElement.after(quota);
    const repair = byId('btn-clear-temporary-cache');
    byId('cache-temp-label').textContent = '迁移与修复';
    repair.textContent = '检查并迁移';
    byId('cache-temp-hint').textContent = '检查媒体副本，将旧版内嵌素材迁移到浏览器文件存储。文件缺失时可选择原件修复。';
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*,video/*';
    input.multiple = true;
    input.hidden = true;
    const replace = document.createElement('button');
    replace.className = 'btn btn-secondary btn-sm cache-restore-file';
    replace.textContent = '选择原件修复';
    replace.hidden = true;
    byId('cache-temp-result').after(replace, input);
    const undo = byId('btn-clear-cache-undo');
    const clear = byId('btn-clear-unused-assets');
    const reset = byId('btn-factory-reset');
    const busy = () => hasTasks() || state.isRunning || state.isRunStarting || state.activeRunCount > 0 || state.historyTransitionInProgress;
    let warned = false, running = false, missing = [];
    async function updateQuota() {
        const { remaining, low } = await quotaStatus();
        quota.textContent = remaining === undefined ? '浏览器未提供容量估算。'
            : (low ? '空间不足，建议先备份。' : '') + '浏览器预计还可用 ' + bytes(remaining);
        if (low && !warned) showToast(quota.textContent, 'warning', 9000);
        warned = low;
    }
    async function refresh() {
        const count = (state.undoStack?.length || 0) + (state.redoStack?.length || 0);
        undo.disabled = running || !count;
        byId('cache-undo-hint').textContent = '当前画布有 ' + count + ' 条记录。';
        await updateQuota();
        const rows = await listCachedMedia(documents);
        display.textContent = bytes(rows.reduce((n, row) => n + row.size, 0));
        return rows;
    }
    const warn = error => showToast(error.message || '无法访问浏览器存储', 'warning');
    byId('btn-toggle-cache').onclick = () => panelManager.toggle('cache', () => {
        byId('btn-close-cache').focus();
        refresh().catch(warn);
    });
    byId('btn-close-cache').onclick = () => panelManager.close('cache');
    function action(button, resultId, perform) {
        button[button === input ? 'onchange' : 'onclick'] = async () => {
            if (running) return;
            if (busy()) return warn(new Error('请等任务完成再维护数据。'));
            const result = byId(resultId);
            running = true;
            for (const item of [clear, undo, repair, reset, replace]) item.disabled = true;
            result.textContent = '处理中…';
            try { result.textContent = await perform(); }
            catch (error) { result.textContent = error.message || '维护未完成，请重试。'; }
            finally {
                running = false;
                for (const item of [clear, repair, reset, replace]) item.disabled = false;
                refresh().catch(warn);
            }
        };
    }
    action(clear, 'cache-assets-result', async () => {
        if (!navigator.locks) return '浏览器无法保护其他标签页的撤销记录，已停止清理。';
        let removed = 0;
        for (const { key } of await refresh()) {
            if (await media.removeUnusedMediaAsset(key)) removed++;
        }
        return '已清理 ' + removed + ' 个未引用的素材副本。';
    });
    action(undo, 'cache-undo-result', async () => {
        const id = workflowId();
        if (!await confirmAction({ title: '清空撤销记录', message: '当前画布此前的操作将无法撤销或重做。',
            danger: true, confirmLabel: '清空记录' }) || id !== workflowId() || busy()) return '';
        await clearUndo();
        return '已清空当前画布的撤销记录。';
    });
    action(repair, 'cache-temp-result', async () => {
        await media.recover();
        missing = [];
        let migrated = 0;
        for (const { key, inline, size } of await listCachedMedia(documents, { checkReferences: true })) {
            if (!await media.mediaAssetExists(key)) missing.push({ key, size });
            else if (inline && await media.restoreCacheFile(key)) migrated++;
        }
        replace.hidden = !missing.length;
        return '已迁移 ' + migrated + ' 项，缺失或损坏 ' + missing.length + ' 项。';
    });
    replace.onclick = () => input.click();
    action(input, 'cache-temp-result', async () => {
        let count = 0;
        for (const file of input.files) {
            for (const row of missing) {
                if ((row.size && file.size !== row.size) || !await media.restoreCacheFile(row.key, file)) continue;
                missing = missing.filter(item => item !== row);
                count++;
                break;
            }
        }
        input.value = '';
        replace.hidden = !missing.length;
        return '按内容校验已修复 ' + count + ' 项，尚缺 ' + missing.length + ' 项。';
    });
    reset.onclick = async () => {
        if (busy() || running) return warn(new Error('请等任务完成再重置。'));
        if (!await confirmAction({ title: '恢复网页版出厂设置', danger: true, confirmLabel: '删除本站数据',
            message: '将永久删除此浏览器内本站的工作流、草稿、设置、密钥、素材及历史原件。请先导出备份。',
            note: '不会删除电脑上自行选择的文件夹和文件。' })) return;
        if (busy() || running) return;
        try {
            await withExclusiveSite(documents.siteId, async () => {
                document.body.inert = true;
                await resetSite(documents);
                location.reload();
            });
        } catch (error) {
            document.body.inert = false;
            if (documents.closed) {
                await confirmAction({ title: '重置未全部完成', message: '浏览器未能清除全部数据。请重新加载后检查剩余内容。', confirmLabel: '重新加载' });
                location.reload();
            } else warn(error);
        }
    };
    updateQuota().catch(warn);
    window.addEventListener('focus', () => updateQuota().catch(warn));
    setInterval(() => { if (!document.hidden) updateQuota().catch(warn); }, 60000);
}
