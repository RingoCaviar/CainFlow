import { normalizeCanvasPlan } from '../prompt-agent/prompt-agent-canvas-plan.js';
import { normalizeFileImport } from '../workflow/file-import.js';

// Registration IDs travel only from the local picker callback, never from tool arguments.
export function createLocalImageImporter({ canvasAdapter, selectedImages, pickWebImages, persist, desktop = () => globalThis.__cainflowDesktop }) {
    return async function importLocalImages({ selectionId }, { context, isCurrent }) {
        const { workflowId } = context;
        const native = selectedImages || pickWebImages ? null : desktop();
        if (!selectedImages && selectionId !== undefined) throw new Error('内置 Agent 必须重新选择本机原图。');
        if (!selectedImages && !pickWebImages) {
            if (!native?.chooseAgentImages) throw new Error('请在 CainFlow 桌面版选择本机原图，或将图片拖到画布。');
            selectionId = (await native.chooseAgentImages(workflowId))?.selectionId;
        }
        if (!pickWebImages && (typeof selectionId !== 'string' || !/^[a-f0-9]{48}$/.test(selectionId))) throw new Error('请重新选择本机原图。');
        const check = () => {
            if (!isCurrent() || canvasAdapter.context().workflowId !== workflowId) throw new Error('画布已变化，请重新选择原图。');
        };
        check();
        const selection = await pickWebImages?.(workflowId, check);
        const items = selection ? selection.items : await (selectedImages ? selectedImages() : native.stageAgentImages(workflowId, selectionId));
        let committed = false;
        try {
            check();
            if (!Array.isArray(items) || items.length < 1 || items.length > 20) throw new Error('请选择 1 至 20 张本机原图。');
            const originals = items.map(({ nodeId, fileImport }, index) => {
                const file = normalizeFileImport(fileImport);
                if (!file?.id || file.kind !== 'image' || !/^node_[a-f0-9-]{36}$/.test(nodeId)) throw new Error(`第 ${index + 1} 张原图登记无效。`);
                return { nodeId, fileImport: file };
            });
            const plan = normalizeCanvasPlan({ version: 1, steps: originals.map((_, index) => ({
                id: 'local_' + index, type: 'ImageImport', title: '本机原图', parameters: {}, execute: false
            })) }, context);
            const stagedImports = new Map(plan.steps.map((step, index) => [step.id, originals[index]]));
            const result = await canvasAdapter.apply(plan, '', undefined, isCurrent, {
                stagedImports,
                persist: async () => {
                    if (selection) await selection.verify();
                    else await native.verifyAgentImages(selectionId);
                    check();
                    const saved = await persist();
                    committed = saved === true || saved?.committed === true || saved?.publicationUnknown === true;
                    if (saved?.publicationUnknown) throw new Error('请重新打开工作流核对原图导入结果。');
                    return saved;
                }
            });
            return { workflowId, imported: [...stagedImports].map(([id, item]) => ({
                referenceId: item.fileImport.id, nodeId: result.bindings[id]
            })) };
        } finally {
            if (selection) await selection.finish(committed);
            if (native) await native.finishAgentImages(selectionId, committed);
        }
    };
}
