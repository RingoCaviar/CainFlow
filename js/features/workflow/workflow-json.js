import { isOriginalFileImport, projectFileImportForShare } from './file-import.js';

// Keep the existing graph format. Session settings and provider authorizations
// never belong to a portable document, including inside extension records.
const privateFields = new Set([
    'sessionkey', 'cookie', 'headers', 'providers', 'modelaccess',
    'privateurl', 'downloadurl', 'signedurl', 'objecturl', 'bloburl', 'localpath', 'absolutepath',
    'filepath', 'directoryhandle', 'filehandle', 'mediataskbinding', 'proxy', 'requestheaders',
    'imagetaskurl', 'videourl', 'mediaresult', 'interruptedmediaresult', 'lastresponse', 'executionfailure', 'isfailed',
    'apikeymap', 'apikeys', 'sessionid', 'sessionauth', 'privatekey', 'auth', 'bearer'
]);

function portableValue(value, fieldName = '') {
    if (Array.isArray(value)) return value.map(item => portableValue(item, fieldName));
    if (typeof value === 'string') {
        // Slash commands in authored text are not filesystem references.
        const content = value.trim();
        if (/(?:prompt|prompts|text|texts)$/.test(fieldName)
            && /^\/[\p{L}][\p{L}\p{N}_-]*\s+[^/\\]+$/u.test(content)) return value;
        if (value !== '/' && /^(?:blob:|file:|data:(?:image|video|audio)\/|[a-z]:[\\/]|\\\\|\/)/i.test(content)) return '';
        if (/^https?:\/\//i.test(content)) {
            try {
                const url = new URL(value);
                if (url.username || url.password || /\/api\/storage\//.test(url.pathname)
                    || [...url.searchParams.keys()].some(key => /token|signature|credential|api[-_]?key|auth|^(?:key|sig)$/i.test(key))) return '';
            } catch { return ''; }
        }
        return value;
    }
    if (!value || typeof value !== 'object') return value;
    const clean = {};
    for (const [key, field] of Object.entries(value)) {
        const fieldName = key.toLowerCase().replace(/[-_]/g, '');
        if (key === '__proto__' || privateFields.has(fieldName)
            || /(?:apikey|token|password|secret|authorization|credentials?)$/.test(fieldName)) continue;
        clean[key] = portableValue(field, fieldName);
    }
    return clean;
}

function portableNode(node) {
    if (!isOriginalFileImport(node)) return node;
    const { id, type, x, y, width, height, userResized, customTitle, enabled, executionMode, fileImport } =
        projectFileImportForShare(node);
    return { id, type, x, y, width, height, userResized, customTitle, enabled, executionMode, importMode: 'original', fileImport };
}

export function shareWorkflowJson({ canvas, nodes, connections = [], groups = [], notes = [], version }) {
    return portableValue({ canvas, nodes: nodes.map(portableNode), connections, groups, notes, version });
}

const identifier = value => typeof value === 'string' && /^[\p{L}\p{N}_:.-]+$/u.test(value);
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function readWorkflowJson(text) {
    const graph = JSON.parse(text);
    function invalid() { throw new Error('无效的 CainFlow 项目文件格式'); }
    if (!record(graph) || !Array.isArray(graph.nodes)) invalid();
    if (graph.version !== undefined && !/^(?:0|1)(?:\.\d+){0,2}$/.test(graph.version)) invalid();
    const { nodes, connections = [], groups = [], notes = [], canvas } = graph;
    if (canvas !== undefined && (!record(canvas) || ['x', 'y', 'zoom'].some(key =>
        canvas[key] !== undefined && !Number.isFinite(canvas[key])) || canvas.zoom <= 0)) invalid();
    const ids = new Set();
    for (const node of nodes) {
        if (!record(node) || !identifier(node.id) || ids.has(node.id) || !identifier(node.type)
            || Object.hasOwn(Object.prototype, node.type)
            || [node.x, node.y].some(n => n !== undefined && !Number.isFinite(n))) invalid();
        ids.add(node.id);
    }
    for (const rows of [connections, groups, notes]) {
        if (!Array.isArray(rows) || rows.some(item => !record(item))) invalid();
    }
    const allIds = new Set(ids);
    for (const item of [...groups, ...notes]) {
        if (!identifier(item.id) || allIds.has(item.id)) invalid();
        allIds.add(item.id);
    }
    for (const group of groups) {
        if (group.nodeIds !== undefined && (!Array.isArray(group.nodeIds) || group.nodeIds.some(id => !ids.has(id)))) invalid();
    }
    for (const edge of connections) {
        for (const endpoint of [edge.from, edge.to]) {
            if (!ids.has(endpoint?.nodeId) || !identifier(endpoint.port)) invalid();
        }
    }
    const clean = shareWorkflowJson(graph);
    // Old projects sometimes carry a model catalogue. Only use its display
    // labels for the missing-model warning, never its connection settings.
    if (Array.isArray(graph.models)) {
        clean.models = graph.models.filter(record).map(({ id, modelId, name }) => ({ id, modelId, name }));
    }
    return clean;
}
