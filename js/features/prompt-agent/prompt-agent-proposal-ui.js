import { formatWorkflowCost } from '../execution/workflow-cost-estimate.js';

export function renderProposalGroup(document, group, { onSelect, onPreview, onRetry, readApplication = () => null }) {
    const root = document.createElement('section');
    root.className = 'prompt-agent-proposal-group prompt-agent-canvas-plan';
    root.setAttribute('aria-label', '多方向提案');
    const title = document.createElement('h3');
    title.textContent = '多方向提案'; root.append(title);
    const selected = new Set(group.selectedIds || []);
    const total = document.createElement('p');
    const preview = document.createElement('button'); preview.type = 'button'; preview.textContent = '预览选中方案';
    const refresh = () => {
        const totals = {}, rows = [];
        let calls = 0, unknownCalls = 0, unknownCosts = 0;
        for (const candidate of group.candidates.filter(item => selected.has(item.id))) {
            const value = candidate.estimate;
            if (!value) continue;
            calls += value.calls || 0; unknownCalls += value.unknownCalls || 0; unknownCosts += value.unknownCosts || 0;
            rows.push(...(value.rows || []));
            for (const [currency, amount] of Object.entries(value.totals || {})) totals[currency] = (totals[currency] || 0) + amount;
        }
        total.textContent = `选中 ${selected.size} 项 · ${formatWorkflowCost({ calls, unknownCalls, unknownCosts, totals, rows })}`;
        preview.disabled = selected.size === 0;
    };
    for (const candidate of group.candidates) {
        const card = document.createElement('article'); card.className = 'prompt-agent-proposal-card';
        const label = document.createElement('label');
        const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = selected.has(candidate.id); checkbox.disabled = Boolean(candidate.error || !candidate.plan);
        label.append(checkbox, candidate.title); card.append(label);
        const body = document.createElement('p'); body.textContent = candidate.error ? `方案无效：${candidate.error}` : candidate.rationale; card.append(body);
        for (const application of group.applications || []) {
            if (!application.branches?.[candidate.id]) continue;
            const state = readApplication(application, candidate.id);
            const status = document.createElement('p');
            status.textContent = state ? `已应用 · ${state.nodeIds.length} 个节点${state.runs ? ` · ${state.runs} 次运行` : ''}` : '已创建确认方案';
            card.append(status);
        }
        if (candidate.plan) {
            const detail = document.createElement('details');
            const summary = document.createElement('summary'); summary.textContent = '节点与参数'; detail.append(summary);
            for (const step of candidate.plan.steps) {
                const line = document.createElement('p'); line.textContent = `${step.title || step.type} · ${Object.entries(step.parameters || {}).map(([key, value]) => `${key}: ${String(value)}`).join('；')}`; detail.append(line);
            }
            card.append(detail);
            const cost = document.createElement('p'); cost.textContent = candidate.estimate ? formatWorkflowCost(candidate.estimate) : '费用未知'; card.append(cost);
        }
        const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重新提案';
        retry.addEventListener('click', () => onRetry?.(candidate)); card.append(retry);
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) selected.add(candidate.id); else selected.delete(candidate.id);
            group.selectedIds = [...selected]; onSelect?.(group); refresh();
        });
        root.append(card);
    }
    preview.addEventListener('click', () => onPreview?.([...selected]));
    root.append(total, preview); refresh();
    return root;
}
