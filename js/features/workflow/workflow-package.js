import { collectWorkflowMediaOwnerLists } from '../media/workflow-media-ownership-commit.js';
import { readWorkflowJson, shareWorkflowJson } from './workflow-json.js';

// Single graph, no archive extraction. A fixed header precedes a UTF-8
// manifest and a sequence of uncompressed, content-addressed byte ranges.
const magic = 'CAINFLOW';
const headerSize = 8 + 4 + 32;
const maxManifest = 16 * 1024 * 1024;
const maxPackage = 512 * 1024 * 1024;
const maxAssets = 4096;
const validMime = /^(?:image\/(?:jpeg|jpg|png|webp|gif|bmp|avif|tiff)|video\/(?:mp4|webm|quicktime|x-matroska|ogg|x-msvideo))$/;
const digest = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const keyFor = async blob => 'media:' + Array.from(await digest(await blob.arrayBuffer()),
    byte => byte.toString(16).padStart(2, '0')).join('');

function check(valid, message = '项目包损坏或资源清单无效') {
    if (!valid) throw new Error(message);
}

function cleanGraph(workflow) {
    // Do not transport remote delivery handles or capability URLs. The
    // project uses managed copies, even when a provider URL is still live.
    const portable = JSON.stringify(shareWorkflowJson(workflow), (key, value) => {
        if (/^(?:taskId|remoteTaskId|videoId|workflowId|promptAgent|agentReferenceSource|history|historyId|historyVersion|request|response|endpoint|apiBase|apiUrl)$/i.test(key)
            || /^media(?:Ownership|Operation|TemporaryOwner)/i.test(key)) return undefined;
        if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())
            && !/^(?:text|prompt)$/i.test(key)) return '';
        return value;
    });
    return readWorkflowJson(portable);
}

function references(graph) {
    const keys = new Set(collectWorkflowMediaOwnerLists(graph).flatMap(owner => owner.assetKeys));
    check(keys.size <= maxAssets, '项目包最多支持 4096 个不同的媒体文件');
    for (const key of keys) check(/^media:[0-9a-f]{64}$/.test(key));
    // In particular, never resolve a second alias from the receiving
    // computer's legacy asset store when it was absent from the manifest.
    JSON.stringify(graph.nodes, (name, value) => {
        if (/assetkey$/i.test(name) && value) check(keys.has(value), '存在未受管或缺失的素材，请重新导入后打包');
        if (/assetkeys$/i.test(name) && value) check(Array.isArray(value) && value.every(key => !key || keys.has(key)));
        return value;
    });
    return [...keys];
}

export async function buildWorkflowPackage(workflow, getBlob) {
    const graph = cleanGraph(workflow);
    const resources = [];
    const parts = [];
    let total = headerSize;
    for (const key of references(graph)) {
        const blob = await getBlob(key);
        check(blob?.size, '受管媒体缺失，无法导出项目包');
        const type = blob.type.split(';')[0];
        check(validMime.test(type), '项目包中存在不支持的媒体类型');
        total += blob.size;
        check(total <= maxPackage, '项目包超过 512 MiB');
        check(await keyFor(blob) === key, '受管媒体校验失败，无法导出项目包');
        resources.push({ key, path: 'media/' + key.slice(6), type, size: blob.size });
        parts.push(blob);
    }
    const manifest = new TextEncoder().encode(JSON.stringify({ version: 1, graph, resources }));
    check(manifest.length <= maxManifest && total + manifest.length <= maxPackage, '项目包或清单过大');
    const header = new Uint8Array(headerSize);
    header.set(new TextEncoder().encode(magic));
    new DataView(header.buffer).setUint32(8, manifest.length);
    header.set(await digest(manifest), 12);
    return new Blob([header, manifest, ...parts], { type: 'application/octet-stream' });
}

export async function readWorkflowPackage(file) {
    check(file.size >= headerSize && file.size <= maxPackage, '项目包大小无效，最大支持 512 MiB');
    const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer());
    const decoder = new TextDecoder('utf-8', { fatal: true });
    check(decoder.decode(header.subarray(0, 8)) === magic, '请选择 CainFlow 项目包');
    const length = new DataView(header.buffer).getUint32(8);
    let offset = headerSize + length;
    check(length > 0 && length <= maxManifest && offset <= file.size);
    const bytes = await file.slice(headerSize, offset).arrayBuffer();
    check((await digest(bytes)).every((n, i) => header[12 + i] === n));
    const manifest = JSON.parse(decoder.decode(bytes));
    check(manifest?.version === 1, '不支持此项目包版本');
    check(Array.isArray(manifest.graph?.nodes));
    const graph = cleanGraph(manifest.graph);
    const keys = references(graph);
    const { resources } = manifest;
    check(Array.isArray(resources) && resources.length === keys.length);
    const assets = new Map();
    for (const [i, key] of keys.entries()) {
        const item = resources[i];
        check(item?.key === key && item.path === 'media/' + key.slice(6)
            && typeof item.type === 'string' && validMime.test(item.type)
            && Number.isSafeInteger(item.size) && item.size > 0 && offset + item.size <= file.size);
        assets.set(key, file.slice(offset, offset + item.size, item.type));
        offset += item.size;
    }
    check(offset === file.size);
    for (const [key, blob] of assets) check(await keyFor(blob) === key, '项目包媒体校验失败');
    return { graph, assets };
}

export async function stageProjectMedia({ assets, graph }, { putMediaAsset, removeMediaReference }, commit) {
    const owners = new Map();
    for (const row of collectWorkflowMediaOwnerLists(graph)) {
        for (const key of row.assetKeys) owners.set(key, 'migration:' + graph.workflowId + ':' + row.ownerId);
    }
    let retain = false;
    const temporary = [];
    try {
        for (const [key, blob] of assets) {
            const owner = owners.get(key);
            check(owner);
            temporary.push(key);
            const result = await putMediaAsset(blob, 'workflow-migration', owner);
            // Both stores use the same content IDs. Reject any substitution
            // before the new graph can refer to an unrelated local object.
            check(result?.asset_key === key, '项目包素材保存失败，请检查存储空间并重试');
        }
        const outcome = await commit();
        retain = outcome.publicationUnknown || (outcome.documentPersisted && !outcome.ok);
        return outcome;
    } finally {
        // Remove only this attempt's staging references. Persistent owners
        // belong to the workflow save and must survive cancellation/retry.
        if (!retain) await Promise.allSettled(temporary.map(key => removeMediaReference('workflow-migration', owners.get(key), key)));
    }
}
