import { confirmAction } from './app-dialogs.js';

export function bindWebBackup({ documentRef, mode, webArchive, showToast, closeConfigModal, locationRef }) {
    const action = documentRef.getElementById('config-modal-action');
    let button = documentRef.getElementById('web-backup-action');
    let input = documentRef.getElementById('web-backup-file');
    if (!button) {
        button = documentRef.createElement('button');
        button.id = 'web-backup-action';
        button.className = 'btn btn-secondary';
        input = documentRef.createElement('input');
        input.id = 'web-backup-file';
        input.type = 'file';
        input.accept = '.cainflow';
        input.hidden = true;
        action.before(button, input);
    }
    button.textContent = mode === 'import' ? '恢复站点备份' : '完整站点备份';
    async function run(file) {
        if (button.disabled) return;
        button.disabled = true;
        action.disabled = true;
        const previous = button.textContent;
        button.textContent = file ? '正在校验备份…' : '正在打包…';
        try {
            await webArchive.settle();
            let incomplete = false;
            const result = await webArchive.backup(file, async options => {
                if (!await confirmAction({ documentRef, ...options })) return false;
                if (!file) {
                    incomplete = true;
                    return true;
                }
                documentRef.body.inert = true;
                await webArchive.settle();
                return true;
            });
            if (!result) return;
            if (file) {
                locationRef.reload();
                return;
            }
            const link = documentRef.createElement('a');
            link.href = URL.createObjectURL(result);
            link.download = 'CainFlow_' + new Date().toISOString().slice(0, 19).replace(/:/g, '-') + '.cainflow';
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 60000);
            closeConfigModal();
            showToast(incomplete ? '已开始下载备份，缺失的素材未包含在内。请妥善保存。'
                : '已开始下载完整站点备份。文件包含个人数据，请妥善保存。', incomplete ? 'warning' : 'success');
        } catch (error) {
            showToast((file ? '恢复失败' : '备份失败') + '：' + error.message, 'error', 6000);
        } finally {
            documentRef.body.inert = false;
            button.disabled = false;
            action.disabled = false;
            button.textContent = previous;
        }
    }
    input.onchange = () => { if (input.files?.[0]) run(input.files[0]); };
    button.onclick = () => {
        if (mode === 'export') return run();
        input.value = '';
        input.click();
    };
}
