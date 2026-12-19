import { buildVisualReviewSnapshot, buildVisualRefinementPlan } from '../prompt-agent/prompt-agent-visual-review.js';

function targetError(message) {
    return Object.assign(new Error(message), { code: 'invalid_arguments' });
}

async function validateTarget(context, target, rpc) {
    const keys = ['sourceNodeId', 'sourceImageIndex', 'assetKey', 'historyId', 'historyVersion', 'roundId', 'resultId'];
    if (!target || typeof target !== 'object' || Array.isArray(target) ||
        Object.keys(target).some(key => !keys.includes(key))) throw targetError('审图目标参数无效。');
    if (target.historyId != null) {
        if (!target.historyVersion || Object.keys(target).some(key => !['historyId', 'historyVersion'].includes(key))) {
            throw targetError('历史图须指定 list_history 返回的 ID 和版本。');
        }
        const { items } = await rpc('listHistory', { id: target.historyId });
        const item = items.find(row => String(row.id) === String(target.historyId));
        if (!item || item.fileVersion !== target.historyVersion) throw targetError('历史原图已变化或不可用。');
        return { ...target, name: item.filename, historyPrompt: item.prompt, historyModel: item.model };
    }
    if (typeof target.sourceNodeId !== 'string' || typeof target.assetKey !== 'string' || !target.assetKey ||
        !Number.isSafeInteger(target.sourceImageIndex ?? 0) || (target.sourceImageIndex ?? 0) < 0 ||
        Boolean(target.resultId) !== Boolean(target.roundId)) throw targetError('审图原图身份无效。');
    // Only media identified by the current canvas projection may be read.
    buildVisualReviewSnapshot(context, [target]);
    if (!await rpc('hasMedia', { assetKey: target.assetKey })) throw targetError('审图原图已失效。');
    return target;
}

export async function dispatchSavedVisualReview(method, { context, revision, args, rpc, applyPlan, imageModels }) {
    const targets = method === 'get_visual_review_image' ? [args.target] : args.targets;
    if (!Array.isArray(targets) || !targets.length || targets.length > 20) throw targetError('请选择 1 至 20 张审图图片。');
    const validated = [];
    for (const target of targets) validated.push(await validateTarget(context, target, rpc));
    const snapshot = buildVisualReviewSnapshot(context, validated);
    if (method === 'get_visual_review_image') {
        const target = validated[0];
        if (target.historyId != null) {
            const { mimeType, body } = await rpc('historyMedia', { id: target.historyId, fileVersion: target.historyVersion });
            if (body.length > 6_000_000) throw targetError('审图原图过大。');
            return { mimeType, data: body };
        }
        const dataUrl = await rpc('loadMedia', { assetKey: target.assetKey });
        const match = /^data:(image\/(?:png|jpeg|webp|gif|svg\+xml));base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
        if (!match || match[2].length > 6_000_000) throw targetError('审图原图格式无效或过大。');
        return { mimeType: match[1], data: match[2] };
    }
    if (method === 'preview_visual_refinement' || method === 'apply_visual_refinement') {
        if (typeof args.refinement !== 'string' || args.refinement.length > 8000 || !args.refinement.trim()) {
            throw targetError('请明确提供微调提示词。');
        }
        const index = args.targetIndex ?? 0;
        const selected = validated[index];
        if (!selected) throw targetError('审图目标序号无效。');
        const capturedImages = [];
        if (args.strategy === 'edit' && selected.historyId != null) {
            const { mimeType, body } = await rpc('historyMedia', { id: selected.historyId, fileVersion: selected.historyVersion });
            capturedImages.push({ historyId: String(selected.historyId), assetKey: '', dataUrl: `data:${mimeType};base64,${body}` });
        } else if (args.strategy === 'edit' && selected.resultId) {
            capturedImages.push({ assetKey: selected.assetKey, dataUrl: await rpc('loadMedia', { assetKey: selected.assetKey }) });
        }
        if (args.strategy === 'regenerate') {
            for (const ref of snapshot.targets[index].references || []) {
                const existing = context.nodes.some(node => node.id === ref.sourceNodeId && node.assets?.[ref.sourceImageIndex] === ref.assetKey);
                if (!existing && ref.assetKey && await rpc('hasMedia', { assetKey: ref.assetKey })) {
                    capturedImages.push({ assetKey: ref.assetKey, dataUrl: await rpc('loadMedia', { assetKey: ref.assetKey }) });
                }
            }
        }
        const plan = await buildVisualRefinementPlan(context, { snapshot, diagnosis: { refinement: args.refinement } }, {
            targetIndex: index, strategy: args.strategy, capturedImages
        });
        const reviewed = snapshot.targets[index];
        const model = imageModels.find(item => item.id === (args.modelId || reviewed.modelId)) ||
            (!args.modelId && imageModels.length === 1 ? imageModels[0] : null);
        const provider = model?.providers.find(item => item.id === (args.providerId || reviewed.providerId)) ||
            (!args.providerId && model?.providers.length === 1 ? model.providers[0] : null);
        if (!model || !provider) throw targetError('请明确选择已配置的生图模型和供应商。');
        const referenceCount = plan.connections.filter(edge => edge.type === 'image').length;
        if (referenceCount && provider.maxReferences != null && referenceCount > provider.maxReferences) throw targetError('模型不支持所选参考图数量。');
        plan.modelOverrides = { generate: model.id };
        plan.providerOverrides = { generate: { [model.id]: provider.id } };
        const generation = plan.steps.find(step => step.id === 'generate');
        const fieldNames = { aspectRatio: 'aspect', count: 'generationCount', width: 'customWidth', height: 'customHeight' };
        for (const [key, value] of Object.entries(generation.generationPatch || {})) {
            const field = fieldNames[key] || key;
            if (provider.parameters?.[field]) generation.parameters[field] = value;
        }
        const { referenceSnapshots: snapshots = {}, ...publicPlan } = plan;
        if (method === 'preview_visual_refinement') return { workflowId: context.workflowId, revision, snapshot, plan: publicPlan };
        const stagedImports = new Map();
        for (const step of plan.steps) {
            if (step.type !== 'ImageImport' || await rpc('hasMedia', { assetKey: step.assetKey })) continue;
            if (!snapshots[step.id]) throw targetError('微调参考原图已失效。');
            const nodeId = `node_${crypto.randomUUID()}`;
            const staged = await rpc('stageMedia', { nodeId, dataUrl: snapshots[step.id] });
            if (staged.assetKeys[0] !== step.assetKey) throw targetError('微调参考原图身份已变化。');
            stagedImports.set(step.id, { nodeId, id: selected.historyId, fileVersion: selected.historyVersion });
        }
        const result = await applyPlan(plan, stagedImports);
        return { workflowId: context.workflowId, revision, ...result };
    }
    return { workflowId: context.workflowId, revision, snapshot };
}
