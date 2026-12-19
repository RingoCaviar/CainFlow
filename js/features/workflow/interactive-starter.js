import { getModelConfigurationIssue } from '../execution/model-configuration-readiness.js';
import { getResolvedProviderForModel } from '../execution/provider-request-utils.js';
import { resolveImageGenerationInputContract } from '../../nodes/universal-input-policy.js';

const storageKey = 'cainflow_interactive_starter';
const steps = [
    ['编辑提示词', '点击文本节点，尝试修改描述。'],
    ['模型与参数', '点击生图节点，查看已选模型、供应商和生成参数。'],
    ['认识连线', '沿连线观察提示词、参考图及结果的流向。'],
    ['运行估算', '打开画布运行范围，查看实际运行计划与参考费用。'],
    ['生成与预览', '由你确认并执行生成，完成后打开预览查看图片。'],
    ['继续创作', '可在成图上选择 Agent 审图，或在 Agent 中请求多方向创作方案。']
];
const stepTargets = ['#starter-prompt', '#starter-generate', '#starter-generate .node-port', '.canvas-run-scope-trigger', '#starter-preview', '#btn-prompt-agent'];

export function selectStarterModel(state) {
    for (const model of state.models || []) {
        const provider = getResolvedProviderForModel(model, state.providers);
        if (getModelConfigurationIssue({ model, providers: state.providers, taskType: 'image', providerId: provider?.id })) continue;
        const config = { apiConfigId: model.id, providerId: provider.id };
        const input = resolveImageGenerationInputContract(state, config);
        if (!input.error) return { ...config, references: input.supportsReferences && input.maxReferences > 0 };
    }
    return null;
}

// An original locally rendered reference swatch, never a remote download.
function drawReference(document) {
    const canvas = document.createElement('canvas');
    canvas.width = 512; canvas.height = 384;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f3e6ce'; ctx.fillRect(0, 0, 512, 384);
    ctx.fillStyle = '#d5a35e'; ctx.beginPath(); ctx.arc(374, 90, 40, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#69848a'; ctx.beginPath(); ctx.moveTo(0, 254); ctx.lineTo(175, 90); ctx.lineTo(350, 254); ctx.fill();
    ctx.fillStyle = '#405b56'; ctx.beginPath(); ctx.moveTo(110, 280); ctx.lineTo(330, 145); ctx.lineTo(512, 280); ctx.fill();
    ctx.fillStyle = '#a7b6a0'; ctx.fillRect(0, 280, 512, 104);
    return canvas.toDataURL('image/png');
}

export function buildStarterGraph(config, referenceImage = '') {
    const nodes = [
        { id: 'starter-prompt', type: 'Text', x: 80, y: 120, text: '暖色日出下的静谧山谷，层叠山峦、柔和光线，简洁的旅行海报构图' },
        { id: 'starter-generate', type: 'ImageGenerate', x: 400, y: 120, apiConfigId: config.apiConfigId, providerId: config.providerId },
        { id: 'starter-preview', type: 'ImagePreview', x: 780, y: 120 }
    ];
    const connections = [
        { id: 'starter-c1', from: { nodeId: 'starter-prompt', port: 'text' }, to: { nodeId: 'starter-generate', port: 'prompt' }, type: 'text' },
        { id: 'starter-c2', from: { nodeId: 'starter-generate', port: 'image' }, to: { nodeId: 'starter-preview', port: 'image' }, type: 'image' }
    ];
    if (config.references && referenceImage) {
        nodes.push({ id: 'starter-reference', type: 'ImageImport', x: 80, y: 410, importMode: 'upload', imageData: referenceImage });
        connections.push({ id: 'starter-c3', from: { nodeId: 'starter-reference', port: 'image' }, to: { nodeId: 'starter-generate', port: 'referenceImages' }, type: 'image', order: 0 });
    }
    return { nodes, connections, canvas: { x: 20, y: 40, zoom: 0.7 } };
}

export function createInteractiveStarter({ document, state, workflow, storage, showToast }) {
    let record;
    try { record = JSON.parse(storage.getItem(storageKey)); } catch { /* invalid stored state */ }
    record ||= { status: 'not-started', step: 0 };
    let eligible = false;
    let busy = false;
    let panel = null;
    let offered = false;
    let guideTimer = null;
    let highlighted = null;
    let resultNotice = null;
    const save = () => storage.setItem(storageKey, JSON.stringify(record));
    function stopGuide() {
        clearInterval(guideTimer); guideTimer = null;
        highlighted?.classList.remove('interactive-starter-highlight'); highlighted = null;
        resultNotice = null;
    }
    const close = () => { stopGuide(); panel?.remove(); panel = null; document.getElementById('btn-interactive-starter')?.focus(); };
    const button = (label, action, primary = false) => {
        const el = document.createElement('button');
        el.type = 'button'; el.className = 'btn ' + (primary ? 'btn-primary' : 'btn-ghost'); el.textContent = label;
        el.addEventListener('click', action); return el;
    };
    function render(title, body, actions) {
        stopGuide();
        panel?.remove();
        panel = document.createElement('section'); panel.id = 'interactive-starter'; panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', title);
        const heading = document.createElement('strong'); heading.textContent = title;
        const detail = document.createElement('p'); detail.textContent = body;
        const footer = document.createElement('div'); footer.className = 'starter-actions'; footer.append(...actions);
        panel.append(heading, detail, footer); document.body.append(panel);
        panel.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
        footer.querySelector('button')?.focus({ preventScroll: true });
    }
    const finish = status => { record.status = status; save(); close(); };
    function guide() {
        const [title, body] = steps[record.step] || steps[0];
        render(`${record.step + 1}/${steps.length} ${title}`, body, [
            ...(record.step > 0 ? [button('上一步', () => { record.step--; save(); guide(); })] : []),
            button(record.step === steps.length - 1 ? '完成体验' : '下一步', () => {
                if (record.step === steps.length - 1) finish('completed');
                else { record.step++; save(); guide(); }
            }, true), ...(record.step === 5 ? [button('打开 Agent', () => document.getElementById('btn-prompt-agent')?.click())] : []),
            button('结束体验', () => finish('completed')), button('跳过', () => finish('skipped')), button('关闭', close)
        ]);
        resultNotice = document.createElement('p');
        resultNotice.setAttribute('role', 'status'); resultNotice.hidden = true; panel.append(resultNotice);
        function observeStep() {
            if (workflow.getActiveWorkflowId() !== record.workflowId) { close(); return; }
            const target = document.querySelector(stepTargets[record.step]);
            if (target !== highlighted) {
                highlighted?.classList.remove('interactive-starter-highlight');
                highlighted = target;
                highlighted?.classList.add('interactive-starter-highlight');
            }
            const preview = state.nodes?.get('starter-preview');
            const hasResult = Boolean(preview?.data?.imageAssetKey || preview?.data?.mediaAssetKeys?.length || preview?.data?.imageList?.length);
            if (resultNotice && hasResult && record.step === 4) {
                resultNotice.hidden = false;
                resultNotice.textContent = '已获得实际预览结果。你可以继续体验 Agent，也可以完成体验。';
            }
        }
        observeStep();
        if (panel) guideTimer = setInterval(observeStep, 400);
    }
    async function open({ restart = false } = {}) {
        if (busy) return;
        busy = true;
        try {
            if (record.workflowId && !restart) {
                const name = await workflow.findWorkflowNameById(record.workflowId);
                if (workflow.getActiveWorkflowId() !== record.workflowId && (!name || !await workflow.openWorkflow(name, { expectedWorkflowId: record.workflowId }))) {
                    throw new Error('示例工作流已移动或删除。可选择重新体验以创建新副本。');
                }
                if (name) record.name = name;
                if (record.status !== 'in-progress') { record.status = 'in-progress'; record.step = 0; }
                save();
                guide(); return;
            }
            const config = selectStarterModel(state);
            if (!config) throw new Error('请先配置可用的生图模型和供应商。');
            const names = await workflow.fetchWorkflows({ fallback: null });
            if (!names) throw new Error('无法读取工作流列表。');
            let name = '新手示例', index = 2;
            while (names.includes(name) || names.includes(`${name}.json`) || state.workflowTabs?.some(tab => tab.name === name)) name = `新手示例 ${index++}`;
            const result = await workflow.createEmptyWorkflow({ name, initialGraph: buildStarterGraph(config, config.references ? drawReference(document) : '') });
            record = { status: 'in-progress', step: 0, ...result };
            save(); guide();
        } catch (error) { showToast(error.message, 'warning'); }
        finally { busy = false; }
    }
    function menu() {
        render('新手首次体验', record.workflowId ? '继续已有示例，或明确选择创建一个新副本。' : '使用独立示例工作流熟悉画布操作。', [
            button(record.workflowId ? '继续体验' : '开始体验', () => void open(), true),
            ...(record.workflowId ? [button('重新体验', () => void open({ restart: true }))] : []),
            button('跳过', () => finish('skipped')), button('关闭', close)
        ]);
    }
    function onConfigurationChanged() {
        if (eligible && state.nodes?.size) eligible = false;
        if (eligible && record.status === 'not-started' && !offered && selectStarterModel(state)) {
            offered = true;
            menu();
        }
    }
    async function initialize() {
        document.getElementById('btn-interactive-starter')?.addEventListener('click', menu);
        const names = await workflow.fetchWorkflows({ fallback: null });
        const existing = workflow.getActiveWorkflowSnapshot();
        const name = workflow.getActiveWorkflowName();
        eligible = names !== null && names.every(item => item === name || item === `${name}.json`) && !(existing?.nodes?.length || existing?.connections?.length);
        onConfigurationChanged();
    }
    return { initialize, onConfigurationChanged };
}
