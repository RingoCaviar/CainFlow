import { buildWorkflowPackage, readWorkflowPackage } from './workflow-package.js';
import { isOriginalFileImport } from './file-import.js';

export const packageActions = [
    { id: 'export-package', title: '导出当前项目包', alias: 'export package' },
    { id: 'import-package', title: '导入项目包', alias: 'import package' }
];

export function bindPackageActions({ menu, documentRef, windowRef, exportSource, getImageAssetBlob,
    createFromPackage, showToast }) {
    if (!menu || typeof getImageAssetBlob !== 'function') return;
    const input = documentRef.createElement('input');
    input.type = 'file';
    input.accept = '.cainflow';
    input.id = 'workflow-package-file';
    input.hidden = true;
    menu.append(input);

    async function save() {
        const { name, graph } = exportSource();
        const blob = await buildWorkflowPackage(graph, getImageAssetBlob);
        const filename = name + '.cainflow';
        if (windowRef.__cainflowRuntime?.target !== 'web' && windowRef.__cainflowDesktop?.saveFile) {
            if (!await windowRef.__cainflowDesktop.saveFile(filename, blob.type, blob)) return;
        } else {
            const link = documentRef.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = filename;
            documentRef.body.append(link);
            try {
                link.click();
            } finally {
                link.remove();
                windowRef.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
            }
        }
        showToast('已导出项目包，外部原文件需在接收端重新定位', 'success');
    }

    let busy = false;
    async function perform(action) {
        if (busy) return;
        busy = true;
        try {
            await action();
        } catch (error) {
            if (error.name === 'AbortError') return;
            const message = error.name === 'QuotaExceededError' ? '存储空间不足，无法导入项目包'
                : error instanceof SyntaxError ? '项目包清单无效' : error.message;
            showToast(message || '项目包操作失败', 'error');
        } finally {
            busy = false;
        }
    }

    input.addEventListener('change', () => {
        const file = input.files[0];
        input.value = '';
        if (!file) return;
        void perform(async () => {
            const project = await readWorkflowPackage(file);
            if (!await createFromPackage(project)) return;
            const external = project.graph.nodes.filter(isOriginalFileImport).length;
            showToast(external ? '项目包已导入，请重新定位 ' + external + ' 个外部原文件' : '项目包已导入',
                external ? 'warning' : 'success');
        });
    });
    for (const { id, title } of packageActions) {
        const button = documentRef.createElement('button');
        button.id = 'btn-' + id;
        button.type = 'button';
        button.innerHTML = '<svg class="menu-action-icon" aria-hidden="true" focusable="false"><use href="#icon-download"/></svg>';
        button.append(title);
        if (id === 'import-package') button.querySelector('use').setAttribute('transform', 'rotate(180 12 12)');
        button.addEventListener('click', () => id === 'export-package' ? perform(save) : input.click());
        menu.append(button);
    }
}
