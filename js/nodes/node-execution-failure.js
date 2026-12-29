import { sanitizeLogText } from '../services/api-client.js';
import { queryImageNodeRunControl, renderImageNodeRunState } from './image-node-run-state.js';

// Persist the user-facing reason only. Request bodies, headers and full logs stay out of the graph.
export function savedNodeFailure(node) {
    const failure = node?.executionFailure;
    // Legacy isFailed flags can also represent missing assets, not a failed run.
    if (node?.isFailed !== true || node.isSucceeded || typeof failure?.message !== 'string') return null;
    // Providers can echo credentials outside JSON fields or URL query strings.
    const message = sanitizeLogText(failure.message)
        .replace(/(?:https?:\/\/|file:\/\/|blob:)[^\s"'<>]+/gi, '[已隐藏]')
        .replace(/(?:prompt|input_text|messages|提示词)["']?\s*[:=：].*/is, '[已隐藏]')
        .replace(/(?:\bsk-|(?:api[_-]?key|token|secret|signature|password|credential|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s,"';]+/gi, '[已隐藏]')
        .trim().slice(0, 4096) || '上次执行失败，未保存详细原因。';
    const inputPort = typeof failure?.inputPort === 'string' && /^[\w-]{1,100}$/.test(failure.inputPort)
        ? failure.inputPort : '';
    return { message, inputPort };
}

export function clearNodeExecutionFailure(node) {
    if (!node) return;
    node.isFailed = false;
    delete node.executionFailure;
    node.el?.classList.remove('error');
    node.el?.querySelectorAll?.('.node-port.execution-error').forEach((port) => {
        port.classList.remove('execution-error');
        port.removeAttribute?.('aria-invalid');
        port.removeAttribute?.('title');
    });
    const indicator = node.el?.querySelector?.('.node-failure-indicator');
    indicator?.classList.add('hidden');
    const summary = queryImageNodeRunControl(node, '.node-failure-summary');
    summary?.classList.add('hidden');
    if (summary) summary.textContent = '';
    const errorBody = node.parameterRoot?.querySelector?.('.node-error-msg') || node.el?.querySelector?.('.node-error-msg');
    if (errorBody) {
        errorBody.textContent = '';
        errorBody.style.display = 'none';
    }
    renderImageNodeRunState(node);
}

export function showNodeExecutionFailure(node, error, message = error?.message || '未知错误') {
    if (!node) return;
    const inputPort = typeof error?.inputPort === 'string' ? error.inputPort : '';
    node.isFailed = true;
    node.isSucceeded = false;
    node.el?.classList.remove('completed');
    const category = inputPort ? 'input' : error?.failureCategory || error?.userFacing?.category;
    node.executionFailure = { message, inputPort, ...(typeof category === 'string' && { category }) };
    node.el?.classList.add('error');
    const indicator = node.el?.querySelector?.('.node-failure-indicator');
    indicator?.classList.remove('hidden');
    const summary = queryImageNodeRunControl(node, '.node-failure-summary');
    summary?.classList.remove('hidden');
    if (summary) summary.textContent = message;
    if (inputPort) {
        const port = node.el?.querySelector?.(`.node-port.input[data-port="${inputPort}"]`);
        port?.classList.add('execution-error');
        port?.setAttribute?.('aria-invalid', 'true');
        if (port) port.title = message;
    }
    renderImageNodeRunState(node);
}
