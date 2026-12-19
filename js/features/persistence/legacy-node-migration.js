/**
 * 收口旧节点类型兼容迁移，确保运行态只处理当前节点体系。
 */
import { migrateReferenceImageConnections } from '../../nodes/reference-image-ports.js';

export function migrateLegacyNodeData(node) {
    if (!node || typeof node !== 'object') return node;

    if (node.type === 'BatchSweep') {
        // Keep completed images viewable without executing a retired generator.
        const keys = node.mediaAssetKeys ?? node.data?.mediaAssetKeys;
        const mediaAssetKeys = Array.isArray(keys) ? keys.filter(key => typeof key === 'string' && key.startsWith('media:')) : [];
        if (!mediaAssetKeys.length) return null;
        return {
            id: node.id, type: 'ImagePreview', x: node.x, y: node.y,
            customTitle: node.customTitle || '历史成图',
            mediaAssetKeys, imageAssetKey: mediaAssetKeys[0], imageCount: mediaAssetKeys.length,
            executionMode: 'freeze', isSucceeded: true
        };
    }

    if (node.type !== 'TextInput' && node.type !== 'TextDisplay') {
        return node;
    }

    const migrated = {
        ...node,
        type: 'Text'
    };

    if (node.type === 'TextDisplay') {
        const nextData = migrated.data && typeof migrated.data === 'object'
            ? { ...migrated.data }
            : {};
        const text = typeof migrated.text === 'string'
            ? migrated.text
            : (typeof nextData.text === 'string' ? nextData.text : '');
        migrated.data = nextData;
        migrated.text = text;
        nextData.text = text;
    }

    return migrated;
}

export function migrateLegacyNodes(nodes = []) {
    if (!Array.isArray(nodes)) return [];
    return nodes.map((node) => migrateLegacyNodeData(node)).filter(Boolean);
}

export function migrateLegacyWorkflowData(workflowData) {
    if (!workflowData || typeof workflowData !== 'object') return workflowData;
    const nodes = migrateLegacyNodes(workflowData.nodes);
    // Legacy inputs no longer apply. Never publish unconfirmed images downstream.
    const retired = new Set((Array.isArray(workflowData.nodes) ? workflowData.nodes : [])
        .filter(node => node?.type === 'BatchSweep').map(node => node.id));
    const connections = retired.size && Array.isArray(workflowData.connections)
        ? workflowData.connections.filter(edge => !retired.has(edge?.from?.nodeId) && !retired.has(edge?.to?.nodeId))
        : workflowData.connections;
    const migrated = {
        ...workflowData, nodes,
        connections: migrateReferenceImageConnections(nodes, connections)
    };
    if (retired.size && Array.isArray(workflowData.groups)) {
        const kept = new Set(nodes.map(node => node.id));
        migrated.groups = workflowData.groups.map(group => Array.isArray(group.nodeIds)
            ? { ...group, nodeIds: group.nodeIds.filter(id => !retired.has(id) || kept.has(id)) } : group);
    }
    return migrated;
}
