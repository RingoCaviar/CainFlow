import { batchSweepCombinationUsage, batchSweepParameterAxes, buildBatchSweep, listBatchSweepModels, readBatchSweep } from './batch-sweep.js';
import { estimateReferenceCost, roundReferenceCost } from '../execution/reference-pricing.js';
import { projectBatchSweepSource, readBatchSweepInputs } from './batch-sweep-inputs.js';
import { openBatchContactSheet } from './contact-sheet.js';
import { isNodeDisabled, isNodeFrozen } from '../../nodes/execution-mode.js';

const fieldLabels = { aspectRatio: '宽高比', resolution: '分辨率', customWidth: '宽度', customHeight: '高度', count: '生成次数',
    quality: '质量', moderation: '内容审核', background: '背景', search: '联网搜索' };

export function bindBatchSweepNode(node, { state, pushHistory, scheduleSave, readResultAsset, createImageResultActions, onChange, runToNode }) {
    const root = node.el.querySelector('[data-batch-sweep-settings]');
    const summary = node.el.querySelector('[data-batch-sweep-summary]');
    const resultRoot = node.el.querySelector('[data-batch-sweep-results]');
    if (!root || !summary) return;
    const document = root.ownerDocument;
    let signature = '';
    let resultSignature = '';
    const create = (tag, text = '') => {
        const element = document.createElement(tag);
        element.textContent = text;
        return element;
    };
    const button = (text, click) => {
        const element = create('button', text);
        element.type = 'button';
        element.addEventListener('click', click);
        return element;
    };

    function update(changes) {
        if (state.isRunning || node.isClone) return;
        const next = readBatchSweep(changes);
        if (JSON.stringify(next) === JSON.stringify(node.data.batchSweep)) return;
        pushHistory();
        node.data.batchSweep = next;
        refresh();
        scheduleSave();
    }

    function axisEditor(axes, schema, change) {
        const section = create('div');
        section.className = 'node-field';
        for (const [key, rule] of Object.entries(schema)) {
            if (!rule?.enum && !['integer', 'number', 'boolean', 'string'].includes(rule?.type)) continue;
            const label = create('label', fieldLabels[key] || key);
            const input = create('input');
            input.type = 'text';
            input.placeholder = rule.enum ? rule.enum.join(' / ') : '多个值用逗号分隔';
            input.setAttribute('aria-label', fieldLabels[key] || key);
            input.value = (axes[key] || []).join(', ');
            input.title = rule.enum ? `可用值：${rule.enum.join('、')}` : '多个值用逗号分隔';
            input.addEventListener('change', () => {
                const values = input.value.split(',').map(value => value.trim()).filter(Boolean).map(value =>
                    rule.type === 'boolean' && ['true', 'false'].includes(value) ? value === 'true'
                        : ['integer', 'number'].includes(rule.type) && Number.isFinite(Number(value)) ? Number(value) : value);
                const next = { ...axes };
                if (values.length) next[key] = values;
                else delete next[key];
                change(next);
            });
            label.append(input);
            section.append(label);
        }
        for (const key of Object.keys(axes)) {
            if (!Object.hasOwn(schema, key)) section.append(button(`移除不受支持的参数 ${key}`, () => {
                const next = { ...axes }; delete next[key]; change(next);
            }));
        }
        return section;
    }

    function refresh() {
        const config = node.data.batchSweep;
        const { models, providers } = state;
        const inputs = readBatchSweepInputs(new Map([...state.nodes.values()].map(source => [source.id, projectBatchSweepSource(source)])), state.connections, node.id);
        const choices = listBatchSweepModels(models, providers);
        const round = node.data.batchSweepRound;
        const assets = node.data.mediaAssetKeys || [];
        const images = node.data.imageList || node.data.images || node.imageDataList || [];
        const currentResults = JSON.stringify([round, assets, images.map(image => typeof image === 'string' ? image.length : 0), Boolean(state.isRunning), node.executionMode]);
        if (resultRoot && currentResults !== resultSignature) {
            resultSignature = currentResults;
            resultRoot.replaceChildren();
            if (round) {
                const retry = combinationIds => runToNode?.(node.id, { batchSweepRetry: { roundId: round.id, combinationIds } });
                const completed = round.combinations.filter(item => item.status === 'completed').length;
                const failed = round.combinations.filter(item => item.status === 'failed').length;
                resultRoot.append(create('p', `${completed}/${round.combinations.length} 已完成 · ${failed} 失败`));
                const grid = create('div'); grid.className = 'batch-sweep-thumbnails';
                for (const item of round.combinations) for (const result of item.results) {
                    const image = images.length === assets.length ? images[assets.indexOf(result.assetKey)] : null;
                    if (!image || typeof image !== 'string') continue;
                    const thumbnail = create('img'); thumbnail.src = image; thumbnail.alt = item.prompt;
                    const trigger = button('', () => openBatchContactSheet(node, { pushHistory, scheduleSave, readResultAsset, createImageResultActions, onChange, opener: trigger, onRetry: retry }));
                    trigger.setAttribute('aria-label', `挑图：${item.prompt}`);
                    trigger.append(thumbnail); grid.append(trigger);
                }
                resultRoot.append(grid);
                const open = button('挑图灯箱', () => openBatchContactSheet(node, { pushHistory, scheduleSave, readResultAsset, createImageResultActions, onChange, opener: open, onRetry: retry }));
                open.dataset.batchContactOpen = '';
                resultRoot.append(open);
                const recoverable = round.combinations.filter(item => ['waiting', 'running', 'cancelled', 'failed'].includes(item.status));
                const canRecover = !state.isRunning && !node.isClone && !isNodeFrozen(node) && !isNodeDisabled(node);
                if (recoverable.length) {
                    const resume = button('继续未完成组合', () => retry(recoverable.map(item => item.id)));
                    resume.disabled = !canRecover; resultRoot.append(resume);
                }
                const details = create('details'); details.append(create('summary', '组合状态'));
                for (const item of round.combinations) {
                    const row = create('p', `${item.prompt} · ${item.status}${item.error ? ` · ${item.error}` : ''}`);
                    if (item.status === 'failed') {
                        const retryButton = button('重试组合', () => retry([item.id])); retryButton.disabled = !canRecover; row.append(retryButton);
                    }
                    details.append(row);
                }
                resultRoot.append(details);
            }
        }
        const currentSignature = JSON.stringify([config, inputs, choices, Boolean(state.isRunning || node.isClone)]);
        if (signature === currentSignature) return;
        signature = currentSignature;
        const preview = buildBatchSweep(config, { models, providers, ...inputs });
        let calls = 0, unknownCost = false;
        const totalCosts = {};
        for (const combination of preview.combinations.filter(item => !item.error)) {
            const usage = batchSweepCombinationUsage(combination.parameters);
            calls += usage.request;
            const model = models.find(item => item.id === combination.modelId);
            const cost = estimateReferenceCost(model?.referencePrices, combination.providerId, combination.parameters, usage);
            unknownCost ||= cost.unknown.length > 0;
            for (const [currency, amount] of Object.entries(cost.totals)) totalCosts[currency] = roundReferenceCost((totalCosts[currency] || 0) + amount);
        }
        const costText = [...Object.entries(totalCosts).map(([currency, amount]) => `${currency} ${amount}`), ...(unknownCost ? ['费用未知'] : [])].join(' · ');
        summary.textContent = `${preview.count} 个实验组合 · ${calls} 次调用 · ${inputs.references.length} 张共同参考图${costText ? ` · ${costText}` : ''}${inputs.pending ? ' · 等待上游结果' : ''}`;
        const openDetails = [...root.querySelectorAll('details')].map(item => item.open);
        const focused = document.activeElement;
        const focusIndex = [...root.querySelectorAll('input, textarea, button')].indexOf(focused);
        root.replaceChildren();
        const modelsSection = create('section');
        modelsSection.className = 'node-field';
        modelsSection.append(create('label', '模型与供应商'));
        for (const choice of choices) {
            const label = create('label');
            const checkbox = create('input'); checkbox.type = 'checkbox';
            const selected = row => row.modelId === choice.modelId && row.providerId === choice.providerId;
            checkbox.checked = config.models.some(selected);
            checkbox.addEventListener('change', () => update({ ...config, models: checkbox.checked
                ? [...config.models, { modelId: choice.modelId, providerId: choice.providerId, axes: {} }]
                : config.models.filter(row => !selected(row)) }));
            label.append(checkbox, document.createTextNode(`${choice.name} · ${choice.providerName}`));
            modelsSection.append(label);
        }
        if (!choices.length) modelsSection.append(create('p', '请先在模型设置中配置图片模型。'));
        root.append(modelsSection);
        const promptLabel = create('label', '提示词（每行一项）');
        const prompts = create('textarea'); prompts.rows = 3; prompts.value = config.prompts.join('\n');
        prompts.addEventListener('change', () => update({ ...config, prompts: prompts.value.split('\n') }));
        promptLabel.append(prompts); root.append(promptLabel);
        if (inputs.prompts.length) root.append(create('p', `已连接 ${inputs.prompts.length} 条提示词`));

        const selectedChoices = config.models.map(row => choices.find(choice => choice.modelId === row.modelId && choice.providerId === row.providerId));
        const sharedSchema = Object.assign({}, ...selectedChoices.filter(Boolean).map(choice => batchSweepParameterAxes(choice.capabilities.parameters)));
        const common = create('details'); common.append(create('summary', '公共参数轴'), axisEditor(config.axes, sharedSchema, axes => update({ ...config, axes })));
        root.append(common);
        config.models.forEach((row, index) => {
            const choice = selectedChoices[index];
            const specifics = create('details'); specifics.append(create('summary', `${choice?.name || row.modelId} · ${choice?.providerName || row.providerId} 专属参数`));
            if (!choice) specifics.append(button('移除不可用模型', () => update({ ...config, models: config.models.filter((_, position) => position !== index) })));
            specifics.append(axisEditor(row.axes, batchSweepParameterAxes(choice?.capabilities.parameters), axes => update({ ...config,
                models: config.models.map((item, position) => position === index ? { ...item, axes } : item) })));
            root.append(specifics);
        });
        const status = create('p', preview.errors.join('；')); status.setAttribute('role', 'status'); root.append(status);
        const combinations = create('details'); combinations.append(create('summary', `组合预览（${preview.count}）`));
        for (const item of preview.combinations) {
            const label = [item.modelId, item.providerId, item.prompt, Object.entries(item.parameters).map(([key, value]) => `${fieldLabels[key] || key} ${value}`).join(' / ')].filter(Boolean).join(' · ');
            const row = create('div'); row.className = 'node-field';
            row.append(create('span', `${label}${item.error ? `：${item.error}` : ''}`),
                button('排除', () => update({ ...config, excluded: [...config.excluded, item.id] })));
            combinations.append(row);
        }
        if (config.excluded.length) {
            combinations.append(button(`恢复全部 ${config.excluded.length} 个排除项`, () => update({ ...config, excluded: [] })));
        }
        root.append(combinations);
        [...root.querySelectorAll('details')].forEach((item, index) => { item.open = openDetails[index] === true; });
        const controls = [...root.querySelectorAll('input, textarea, button')];
        for (const control of controls) control.disabled = Boolean(state.isRunning || node.isClone);
        if (focusIndex >= 0) controls[focusIndex]?.focus({ preventScroll: true });
    }
    node.refreshBatchSweep = refresh;
    refresh();
}
