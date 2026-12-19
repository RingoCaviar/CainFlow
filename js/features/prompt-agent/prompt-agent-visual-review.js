import { createChatRequestPlan, requestChatCompletion } from '../execution/chat-request-plan.js';
import { estimateReferenceCost } from '../execution/reference-pricing.js';
import { trackAgentRequest } from './prompt-agent-request.js';
import { orderInputConnections } from '../../nodes/reference-image-ports.js';
import { normalizeCanvasPlan } from './prompt-agent-canvas-plan.js';
import { snapshotAssetKey } from './prompt-agent-result-reference.js';

export const VISUAL_REVIEW_REQUEST = 'Agent 审图';

export function isVisualReviewRequest(message, images) {
    return String(message || '').split('\n').some(line => line.trimStart().startsWith(VISUAL_REVIEW_REQUEST)) && images.some(image => image.visualReviewTarget);
}

function plainFields(fields = {}) {
    const result = Object.fromEntries(Object.entries(fields).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)));
    if (fields.protocolParams && typeof fields.protocolParams === 'object') result.protocolParams = Object.fromEntries(Object.entries(fields.protocolParams).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)));
    return result;
}

export function buildVisualReviewSnapshot(context, targets, { allowCaptured = false } = {}) {
    if (!context?.workflowId || !Array.isArray(targets) || !targets.length || targets.length > 20) throw new Error('请选择当前工作流中的审图图片。');
    const nodes = new Map(context.nodes.map(node => [node.id, node]));
    const selected = targets.map(target => {
        const index = target.sourceImageIndex ?? 0;
        const node = nodes.get(target.sourceNodeId);
        const assetKey = target.assetKey || '';
        const result = target.resultId && node?.batchSweepRound?.combinations?.flatMap(item => item.results.map(result => ({ ...result, combination: item }))).find(item => item.id === target.resultId);
        const matches = target.resultId ? Boolean(result && result.assetKey === assetKey && (!target.roundId || target.roundId === node?.batchSweepRound?.id)) : node?.assets?.[index] === assetKey && Boolean(assetKey);
        const history = target.historyId != null && String(target.historyId) !== '';
        if (!history && !matches && !(allowCaptured && typeof target.dataUrl === 'string')) throw new Error('审图结果原图已变化或不可用，请重新选择。');
        const available = matches && !node.missing;
        const parameters = available ? plainFields(result?.combination?.parameters || node.parameters) : {};
        const prompt = available ? result?.combination?.resolvedPrompt || result?.combination?.prompt || node.effectivePrompt || node.promptSource?.text || node.parameters?.prompt || '' : target.historyPrompt || '';
        const references = available && result ? (node.batchSweepRound.referenceIdentities || []).map(reference => ({
            sourceNodeId: reference.nodeId || '', sourceImageIndex: reference.index ?? 0, assetKey: reference.assetKey || ''
        })) : available ? orderInputConnections(node.type, (context.connections || []).filter(edge => edge.to.nodeId === node.id &&
            (edge.type === 'image' || nodes.get(edge.from.nodeId)?.outputs?.some(port => port.name === edge.from.port && port.type === 'image')))).flatMap(edge => {
            const source = nodes.get(edge.from.nodeId);
            return (source?.assets || []).map((key, sourceImageIndex) => ({ sourceNodeId: source.id, sourceImageIndex, assetKey: key }));
        }) : [];
        return { sourceNodeId: target.sourceNodeId || '', sourceImageIndex: index, assetKey, ...(history ? { historyId: String(target.historyId), historyVersion: target.historyVersion || '' } : {}),
            ...(target.resultId ? { resultId: target.resultId, roundId: target.roundId || node?.batchSweepRound?.id || '' } : {}),
            name: String(target.name || node?.name || '审图原图'), prompt, modelId: available ? result?.combination?.modelId || node.modelId || '' : target.historyModel || '',
            ...(available && (result?.combination?.providerId || node.providerId) ? { providerId: result?.combination?.providerId || node.providerId } : {}), parameters, references,
            missing: [...(!prompt ? ['原始提示词'] : []), ...(!Object.keys(parameters).length ? ['生成参数'] : []), ...(!references.length ? ['原始参考图'] : [])] };
    });
    return { workflowId: context.workflowId, targets: selected };
}

/** Build the ordinary canvas action plan from a reviewed, explicitly selected result. */
export async function buildVisualRefinementPlan(context, review, { targetIndex = 0, strategy, capturedImages = [] } = {}) {
    if (review?.snapshot?.workflowId !== context.workflowId) throw new Error('审图所属工作流已变化，请重新审图。');
    const target = review.snapshot.targets?.[targetIndex];
    if (!target || !['regenerate', 'edit', 'in-place'].includes(strategy)) throw new Error('请选择审图对象及微调策略。');
    const source = context.nodes.find(node => node.id === target.sourceNodeId);
    if (strategy === 'in-place' && (source?.type !== 'ImageGenerate' || source.assets[target.sourceImageIndex] !== target.assetKey)) {
        throw new Error('原生成节点或成图已变化，请重新审图后确认原地修改。');
    }
    if (strategy === 'in-place') {
        const current = buildVisualReviewSnapshot(context, [target]).targets[0];
        for (const field of ['prompt', 'parameters', 'references', 'modelId', 'providerId']) {
            if (JSON.stringify(current[field]) !== JSON.stringify(target[field])) throw new Error('原生成节点配置或参考图已变化，请重新审图后确认原地修改。');
        }
    }
    if (strategy !== 'edit' && !target.prompt) throw new Error('原始提示词缺失，请选择基于成图修改。');
    const prompt = [target.prompt, review.diagnosis.refinement].filter(Boolean).join('\n');
    const steps = [{ id: 'generate', type: 'ImageGenerate', title: '审图微调', parameters: { prompt }, execute: true,
        ...(strategy === 'in-place' ? { nodeId: source.id } : {}) }];
    const connections = [], images = [], snapshots = {};
    const references = strategy === 'edit' ? [target] : strategy === 'regenerate' ? target.references || [] : [];
    for (const [index, reference] of references.entries()) {
        const id = `reference_${index + 1}`;
        const existing = context.nodes.find(node => node.id === reference.sourceNodeId && node.assets?.[reference.sourceImageIndex] === reference.assetKey);
        const captured = capturedImages.find(image => image.assetKey === reference.assetKey && image.dataUrl && (!reference.historyId || image.historyId === reference.historyId));
        if (!existing && !captured) throw new Error('微调参考原图已失效，请重新确认审图来源。');
        const assetKey = captured ? await snapshotAssetKey(captured.dataUrl) : reference.assetKey;
        if (reference.assetKey?.startsWith('media:') && assetKey !== reference.assetKey) throw new Error('微调原图身份已变化，请重新审图。');
        if (captured) {
            images.push({ reference: { assetKey, dataUrl: captured.dataUrl, runId: 'visual-review' } });
            snapshots[id] = captured.dataUrl;
        }
        steps.unshift({ id, type: 'ImageImport', title: reference.name || `审图参考 ${index + 1}`, assetKey, parameters: {}, execute: true });
        connections.push({ from: { ref: id, port: 'image' }, to: { ref: 'generate', port: 'referenceImages' }, type: 'image', order: index });
    }
    const plan = normalizeCanvasPlan({ version: 1, steps, connections }, context, { images, explicitInputChanges: true, mentionedIds: source ? [source.id] : [] });
    // A refinement owns one branch after explicit application; subsequent runs use that branch.
    plan.applyInPlace = true;
    if (Object.keys(snapshots).length) plan.referenceSnapshots = snapshots;
    const { aspect, generationCount, ...parameters } = target.parameters || {};
    const generationPatch = Object.fromEntries(Object.entries(parameters).filter(([key]) => ['resolution', 'customWidth', 'customHeight', 'width', 'height', 'size', 'aspectRatio', 'quality', 'moderation', 'background', 'search', 'protocolParams', 'seed', 'negativePrompt', 'steps', 'guidanceScale'].includes(key)));
    if (generationPatch.resolution !== 'custom') {
        delete generationPatch.customWidth;
        delete generationPatch.customHeight;
    }
    if (aspect) generationPatch.aspectRatio = aspect;
    if (generationCount) generationPatch.count = generationCount;
    plan.steps.find(step => step.id === 'generate').generationPatch = generationPatch;
    if (target.modelId) plan.modelOverrides.generate = target.modelId;
    if (target.modelId && target.providerId) (plan.providerOverrides ||= {}).generate = { [target.modelId]: target.providerId };
    plan.visualReviewSource = { strategy, target: structuredClone(target), diagnosis: structuredClone(review.diagnosis) };
    return plan;
}

export function visualReviewEstimate(model, provider) {
    const cost = estimateReferenceCost(model?.referencePrices, provider?.id, {}, { request: 1 });
    return { calls: 1, unknownCalls: 0, totals: cost.totals, unknownCosts: cost.unknown.length, rows: [{ modelId: model.id, providerId: provider.id, calls: 1, ...cost }] };
}

function normalizeDiagnosis(raw) {
    const items = key => Array.isArray(raw?.[key]) ? raw[key].filter(item => typeof item === 'string' && item.trim()).map(item => item.trim().slice(0, 4000)).slice(0, 20) : [];
    const diagnosis = { matches: items('matches'), issues: items('issues'), directions: items('directions'), refinement: String(raw?.refinement || '').trim().slice(0, 8000) };
    if (!diagnosis.directions.length || !diagnosis.refinement) throw new Error('审图诊断格式无效，请重试。');
    return diagnosis;
}

export async function requestVisualReview({ message, canvasContext, referenceImages, model, provider, workflowId, getCanvasImage = async () => null,
    fetchRef = fetch, headers = {}, getHeaders, signal, recordRequest, authorizeCost = async () => true, onContextImages = () => {} }) {
    signal?.throwIfAborted();
    if (model?.capabilities?.imageInput === false) throw new Error('当前审图模型不支持图片输入，请切换多模态模型。');
    const targets = referenceImages.filter(image => image.visualReviewTarget);
    const snapshot = buildVisualReviewSnapshot(canvasContext, targets, { allowCaptured: true });
    const media = targets.map(target => ({ type: 'image', url: target.dataUrl }));
    const contextImages = [];
    const seen = new Set(targets.map(target => target.assetKey));
    for (const target of snapshot.targets) {
        for (const reference of target.references) {
            if (seen.has(reference.assetKey)) continue;
            seen.add(reference.assetKey);
            const original = await Promise.resolve().then(() => getCanvasImage(reference.assetKey)).catch(() => null);
            if (typeof original === 'string' && original.startsWith('data:image/')) {
                media.push({ type: 'image', url: original });
                contextImages.push({ ...reference, dataUrl: original, name: `原始参考图 ${reference.sourceNodeId}`, referenceId: `canvas:${reference.sourceNodeId}:${reference.sourceImageIndex}:${reference.assetKey}`, contextOrigin: '审图原始参考图', visualReviewReference: true });
            }
            else target.missing.push(`参考图 ${reference.sourceNodeId} 第 ${reference.sourceImageIndex + 1} 张`);
        }
    }
    onContextImages(contextImages);
    signal?.throwIfAborted();
    const plan = createChatRequestPlan({ model, provider, protocol: model.protocol,
        systemPrompt: '你是 CainFlow 的视觉审阅助手。仅根据指定成图、可用原始参考和用户目标进行诊断。明确指出上下文缺失。多图审阅时按指定图片顺序比较差异，并在 directions 中给出选图建议。不要执行生成或修改画布。返回 JSON 对象，字段 matches、issues、directions 为简洁字符串数组，refinement 为具体可操作的微调建议文本。',
        messages: [{ role: 'user', content: `${message}\n上下文（图片先按审图目标顺序，然后为可用参考图）：${JSON.stringify(snapshot)}` }], media, capabilities: model.capabilities || {} });
    if (!await authorizeCost(visualReviewEstimate(model, provider), signal)) throw new DOMException('已取消审图成本确认', 'AbortError');
    signal?.throwIfAborted();
    const response = await trackAgentRequest(plan, () => requestChatCompletion(plan, { fetchRef, headers: getHeaders?.(plan) || headers, signal }),
        { recordRequest, workflowId, purpose: 'visual-review', signal });
    let raw;
    try { raw = JSON.parse(response.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
    catch { throw new Error('审图诊断未返回有效结果，请重试。'); }
    const diagnosis = normalizeDiagnosis(raw);
    const sections = [['符合原始意图的部分', diagnosis.matches], ['存在的问题', diagnosis.issues], ['建议修改方向', diagnosis.directions], ['微调建议', [diagnosis.refinement]]];
    return { intent: 'chat', message: sections.map(([heading, lines]) => `**${heading}**\n${lines.length ? lines.map(line => `- ${line}`).join('\n') : '- 未发现明确项'}`).join('\n\n'), visualReview: { snapshot, diagnosis } };
}
