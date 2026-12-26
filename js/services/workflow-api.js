/**
 * 封装工作流文件相关的前后端通信。
 */
import { createLargeJsonBody } from './large-json-body.js';

async function requestWorkflow(url, options, errorMessage) {
    try {
        const res = await fetch(url, options);
        if (!res.ok) {
            const payload = await res.json().catch(() => ({}));
            return {
                ok: false,
                status: res.status,
                message: payload?.error || errorMessage,
                detail: payload?.detail || ''
            };
        }
        return res;
    } catch (error) {
        return { ok: false, message: error.message };
    }
}

export async function fetchWorkflows() {
    const result = await requestWorkflow('/api/workflows', undefined, '读取工作流列表失败');
    if (result?.ok === false) {
        console.error(result.message);
        return null;
    }
    const payload = await result.json();
    return Array.isArray(payload) ? payload : (Array.isArray(payload?.workflows) ? payload.workflows : []);
}

export async function fetchWorkflowEntries() {
    const result = await requestWorkflow('/api/workflows', undefined, '读取工作流列表失败');
    if (result?.ok === false) {
        console.error(result.message);
        return null;
    }
    const payload = await result.json();
    return Array.isArray(payload)
        ? { workflows: payload, folders: [] }
        : {
            workflows: Array.isArray(payload?.workflows) ? payload.workflows : [],
            folders: Array.isArray(payload?.folders) ? payload.folders : []
        };
}

export async function saveWorkflowToFile(name, data, {
    expectedMediaOwnershipRevision, expectedStorageEpoch, createOnly = false, strictRevision = false
} = {}) {
    const json = JSON.stringify(data);
    const result = await requestWorkflow(
        `/api/workflows/${encodeURIComponent(name)}`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(createOnly ? { 'X-CainFlow-Create-Workflow': 'true' } : {}),
                ...(strictRevision ? { 'X-CainFlow-Strict-Workflow-Revision': 'true' } : {}),
                ...(expectedMediaOwnershipRevision === undefined ? {} : {
                    'X-CainFlow-Expected-Media-Ownership-Revision': String(expectedMediaOwnershipRevision)
                }),
                ...(expectedStorageEpoch ? {
                    'X-CainFlow-Expected-Storage-Epoch': String(expectedStorageEpoch)
                } : {})
            },
            body: json.length > 60 * 1024 ? await createLargeJsonBody(json) : json
        },
        '保存工作流失败'
    );
    return result?.ok === false ? result : true;
}

export async function loadWorkflowFromFile(name, { fresh = false } = {}) {
    const result = await requestWorkflow(
        `/api/workflows/${encodeURIComponent(name)}`,
        fresh ? { cache: 'no-store' } : undefined,
        '读取工作流文件失败'
    );
    return result?.ok === false ? result : result.json();
}

export async function readWorkflowProtection(name) {
    const result = await requestWorkflow(
        `/api/workflows/${encodeURIComponent(name)}?protection=1`,
        { cache: 'no-store' },
        '无法核实原工作流的媒体保护'
    );
    return result?.ok === false ? null : result.json();
}

function workflowDeleteOptions(expectedWorkflowIds) {
    if (!expectedWorkflowIds) return { method: 'DELETE' };
    return {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedWorkflowIds })
    };
}

export async function deleteWorkflowFile(name, workflowId) {
    const result = await requestWorkflow(
        `/api/workflows/${encodeURIComponent(name)}`,
        workflowDeleteOptions(workflowId ? { [name]: workflowId } : null),
        '删除工作流失败'
    );
    return result?.ok === false ? result : true;
}

export async function renameWorkflowFile(oldName, newName) {
    const result = await requestWorkflow(
        `/api/workflows/${encodeURIComponent(oldName)}`,
        {
            method: 'POST',
            headers: { 'x-rename-to': encodeURIComponent(newName) }
        },
        '重命名工作流失败'
    );
    return result?.ok === false ? result : true;
}

export async function createWorkflowFolder(name) {
    const result = await requestWorkflow(
        `/api/workflow-folders/${encodeURIComponent(name)}`,
        { method: 'POST' },
        '新建工作流文件夹失败'
    );
    return result?.ok === false ? result : true;
}

export async function renameWorkflowFolder(oldName, newName) {
    const result = await requestWorkflow(
        `/api/workflow-folders/${encodeURIComponent(oldName)}`,
        {
            method: 'POST',
            headers: { 'x-rename-to': encodeURIComponent(newName) }
        },
        '重命名工作流文件夹失败'
    );
    return result?.ok === false ? result : result.json();
}

export async function deleteWorkflowFolder(name, { deleteContents = false, expectedWorkflowIds } = {}) {
    const result = await requestWorkflow(
        `/api/workflow-folders/${encodeURIComponent(name)}?delete_contents=${deleteContents ? '1' : '0'}`,
        workflowDeleteOptions(expectedWorkflowIds),
        '删除工作流文件夹失败'
    );
    return result?.ok === false ? result : result.json();
}

export async function clearWorkflowFiles() {
    const result = await requestWorkflow(
        '/api/workflows',
        { method: 'DELETE' },
        '清空工作流文件夹失败'
    );
    return result?.ok === false ? result : true;
}
