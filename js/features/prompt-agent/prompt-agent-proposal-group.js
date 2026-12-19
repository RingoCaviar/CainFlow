import { normalizeCanvasPlan } from './prompt-agent-canvas-plan.js';
import { estimateSavedWorkflowCost } from '../execution/workflow-cost-estimate.js';
import { canvasBaseline } from './prompt-agent-canvas-context.js';

const copy = value => structuredClone(value);
const identity = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;

export function requestedProposalCount(message) {
    const text = String(message || '');
    if (!/(多方向|多套|多种|并行提案|[AＡ][\/、]?[BＢ][\/、]?[CＣ]|\d+\s*(?:套|个)(?:不同)?(?:方案|方向)|[二三四五六七八九十两]\s*(?:套|个)(?:不同)?(?:方案|方向)|\b(?:multiple|alternative)\s+(?:proposals|concepts)|\b\d+\s+(?:proposals|concepts))/i.test(text)) return 0;
    const count = text.match(/(\d+|[二三四五六七八九十两])\s*(?:套|个|proposals|concepts)/i)?.[1];
    return Math.min(10, Math.max(2, Number(count) || ({ 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }[count]) || 3));
}

export function estimateProposal(plan, context, models, providers) {
    const created = plan.steps.map(step => {
        const modelId = plan.modelOverrides[step.id];
        return { id: step.id, type: step.type, ...step.parameters, ...(modelId ? { apiConfigId: modelId, providerId: plan.providerOverrides?.[step.id]?.[modelId] } : {}) };
    });
    const existing = context.nodes.map(node => ({ id: node.id, type: node.type, ...node.parameters, ...node }));
    const connections = [...context.connections, ...plan.connections.map((link, index) => ({ id: `proposal-${index}`, from: { nodeId: link.from.ref, port: link.from.port }, to: { nodeId: link.to.ref, port: link.to.port } }))];
    return estimateSavedWorkflowCost({ workflowId: context.workflowId, nodes: [...existing, ...created], connections }, models, providers, { mode: 'selected-only', selectedNodeIds: plan.steps.filter(step => step.execute !== false).map(step => step.id) });
}

export function normalizeProposalGroup(raw, { count, context, message, images = [], models = [], providers = [], referencePolicy }) {
    if (!Array.isArray(raw) || raw.length !== count) throw new Error(`请返回 ${count} 个独立创作方向。`);
    const candidates = raw.map((entry, index) => {
        const candidate = { id: identity(), title: String(entry?.title || `方向 ${index + 1}`).slice(0, 80), rationale: String(entry?.rationale || '').slice(0, 1500) };
        try {
            if (!Array.isArray(entry?.canvasPlan?.steps)) throw new Error('候选方案缺少可校验的画布步骤');
            if (entry?.canvasPlan?.steps?.some(step => step.nodeId || step.patch) || entry?.canvasPlan?.deletes?.length || entry?.canvasPlan?.disconnects?.length || entry?.canvasPlan?.groupOperations?.length || entry?.canvasPlan?.noteOperations?.length) throw new Error('候选方案只能创建独立分支');
            const steps = entry.canvasPlan.steps.map(({ modelId, providerId, ...step }) => step);
            candidate.plan = normalizeCanvasPlan({ ...entry.canvasPlan, steps }, context, { message, mentionedIds: context.summary.mentionedIds, images, referencePolicy });
            candidate.plan.providerOverrides ||= {};
            for (const step of entry.canvasPlan.steps.filter(step => step.type === 'ImageGenerate')) {
                const model = models.find(item => item.id === step.modelId && item.taskType === 'image') || (!step.modelId && models.find(item => item.taskType === 'image'));
                const providerId = step.providerId || model?.providerIds?.[0];
                if (!model || !model.providerIds?.includes(providerId) || !providers.some(item => item.id === providerId)) throw new Error('候选方案缺少可用的生图模型或供应商');
                candidate.plan.modelOverrides[step.id] = model.id;
                candidate.plan.providerOverrides[step.id] = { [model.id]: providerId };
            }
            candidate.estimate = estimateProposal(candidate.plan, context, models, providers);
        } catch (error) { candidate.error = error.message; delete candidate.plan; }
        return candidate;
    });
    const selectedIds = context.summary.selectedIds || [], mentionedIds = context.summary.mentionedIds || [];
    const sourceIds = [...new Set([...selectedIds, ...mentionedIds, ...candidates.flatMap(candidate => candidate.plan?.dependencies || [])])];
    const mediaAssetKeys = [...new Set([...context.nodes.filter(node => sourceIds.includes(node.id)).flatMap(node => node.assets || []), ...images.flatMap(image => [image.reference?.assetKey, ...(image.reference?.assetKeys || [])]), ...candidates.flatMap(candidate => candidate.plan?.steps.map(step => step.assetKey) || [])].filter(key => typeof key === 'string' && key.startsWith('media:')))];
    return { version: 1, id: identity(), workflowId: context.workflowId, request: String(message), candidates, selectedIds: [], mediaAssetKeys, source: { nodeIds: sourceIds, selectedIds, mentionedIds, baseline: canvasBaseline(context, sourceIds), images: copy(images) }, applications: [] };
}

export function restoreProposalGroup(raw) {
    if (raw?.version !== 1 || !raw.id || !Array.isArray(raw.candidates)) return null;
    return copy(raw);
}

export function sourceChanged(group, context) {
    if (!group.source?.baseline) return false;
    const previous = JSON.parse(group.source.baseline), current = JSON.parse(canvasBaseline(context, group.source.nodeIds || []));
    const sourceIds = new Set(group.source.nodeIds || []);
    const inputs = links => links.filter(link => sourceIds.has(link.to.nodeId));
    return JSON.stringify(previous.nodes) !== JSON.stringify(current.nodes) || JSON.stringify(inputs(previous.connections)) !== JSON.stringify(inputs(current.connections));
}

export function validatePublicProposalGroup(raw, { context, models, providers, previous = null }) {
    const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && /^[\w-]+$/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
    if (raw?.version !== 1 || raw.workflowId !== context.workflowId || !validId(raw.id) || !Array.isArray(raw.candidates) || raw.candidates.length < 2 || raw.candidates.length > 10 || raw.candidates.some(item => !validId(item?.id)) || new Set(raw.candidates.map(item => item.id)).size !== raw.candidates.length) throw new Error('无效或重复的提案身份');
    if (previous && JSON.stringify(previous.candidates.map(item => item.id)) !== JSON.stringify(raw.candidates.map(item => item.id))) throw new Error('提案身份已变化，请重新读取');
    const request = String(raw.request || '').slice(0, 10000);
    const entries = raw.candidates.map(candidate => ({ title: candidate.title, rationale: candidate.rationale, canvasPlan: candidate.plan ? {
        version: 1, steps: candidate.plan.steps.map(step => ({ ...step, modelId: candidate.plan.modelOverrides?.[step.id], providerId: candidate.plan.providerOverrides?.[step.id]?.[candidate.plan.modelOverrides?.[step.id]] })),
        connections: candidate.plan.connections, deletes: candidate.plan.deletes, disconnects: candidate.plan.disconnects, groupOperations: candidate.plan.groupOperations, noteOperations: candidate.plan.noteOperations
    } : undefined }));
    const group = normalizeProposalGroup(entries, { count: entries.length, context, message: request, models, providers });
    group.id = raw.id;
    group.candidates = group.candidates.map((candidate, index) => {
        const original = raw.candidates[index];
        const saved = previous?.candidates[index];
        const unchanged = saved && JSON.stringify(original.plan) === JSON.stringify(saved.plan);
        const stale = original.plan && original.plan.baseline !== canvasBaseline(context, original.plan.dependencies || []);
        if (unchanged) return saved;
        if (stale) return { id: original.id, title: candidate.title, rationale: candidate.rationale, error: '创作上下文已变化，请重新提案' };
        if (candidate.plan && validId(original.plan?.id)) candidate.plan.id = original.plan.id;
        if (!candidate.plan && typeof original.error === 'string') candidate.error = original.error.slice(0, 1000);
        return { ...candidate, id: original.id, ...(saved ? { revision: (saved.revision || 1) + 1 } : {}) };
    });
    group.selectedIds = [...new Set(Array.isArray(raw.selectedIds) ? raw.selectedIds : [])].filter(id => group.candidates.some(candidate => candidate.id === id && candidate.plan && !candidate.error));
    group.applications = previous?.applications || [];
    if (previous) {
        group.source = previous.source;
        group.mediaAssetKeys = [...new Set([...previous.mediaAssetKeys || [], ...group.mediaAssetKeys])];
    }
    return group;
}

export function replaceProposalCandidate(group, candidateId, replacement) {
    if (!group.candidates.some(candidate => candidate.id === candidateId)) throw new Error('候选方案不存在');
    group.candidates = group.candidates.map(candidate => candidate.id === candidateId ? { ...replacement, id: candidate.id, revision: (candidate.revision || 1) + 1 } : candidate);
    if (replacement.error) group.selectedIds = group.selectedIds.filter(id => id !== candidateId);
    return group;
}

export function selectProposalPlan(group, ids, context, { models, providers, allowStoredReferences = false } = {}) {
    const selected = [...new Set(ids)];
    if (!selected.length || group.workflowId !== context.workflowId) throw new Error('请选择当前工作流的有效候选方案');
    const steps = [], connections = [], groupOperations = [], modelOverrides = {}, providerOverrides = {}, branches = {}, referenceSnapshots = {};
    for (const [index, id] of selected.entries()) {
        const candidate = group.candidates.find(item => item.id === id);
        const plan = candidate?.plan;
        if (!plan || candidate.error) throw new Error('候选方案无效');
        if (plan.steps.some(step => step.nodeId || step.patch) || plan.deletes?.length || plan.disconnects?.length || plan.groupOperations?.length || plan.noteOperations?.length) throw new Error('候选方案只能创建独立分支');
        if (JSON.stringify(plan.baseline) !== JSON.stringify(canvasBaseline(context, plan.dependencies))) throw new Error('创作上下文已变化，请重新提案');
        const renames = new Map(plan.steps.map(step => [step.id, `p${index}_${step.id}`]));
        for (const [oldId, newId] of renames) {
            const modelId = plan.modelOverrides?.[oldId];
            const providerId = plan.providerOverrides?.[oldId]?.[modelId];
            if (modelId && models && providers && (!models.some(model => model.id === modelId && model.providerIds?.includes(providerId)) || !providers.some(provider => provider.id === providerId))) throw new Error(`「${candidate.title}」的模型或供应商已不可用，请重新提案`);
            if (modelId) modelOverrides[newId] = modelId;
            if (plan.providerOverrides?.[oldId]) providerOverrides[newId] = plan.providerOverrides[oldId];
            if (plan.referenceSnapshots?.[oldId]) referenceSnapshots[newId] = plan.referenceSnapshots[oldId];
        }
        steps.push(...plan.steps.map(step => ({ ...step, id: renames.get(step.id) })));
        connections.push(...plan.connections.map(link => ({ ...link, from: { ...link.from, ref: renames.get(link.from.ref) || link.from.ref }, to: { ...link.to, ref: renames.get(link.to.ref) || link.to.ref } })));
        groupOperations.push({ action: 'create', id: `proposal_${index}`, title: candidate.title, nodeIds: [...renames.values()] });
        branches[id] = [...renames.values()];
    }
    const combined = normalizeCanvasPlan({ version: 1, steps, connections, groupOperations }, context, { message: group.request, mentionedIds: group.source?.mentionedIds || context.summary.mentionedIds, images: allowStoredReferences ? group.source?.images || [] : [] });
    return { ...combined, applyInPlace: true, modelOverrides, providerOverrides, referenceSnapshots, proposalGroupId: group.id, proposalBranches: branches };
}
