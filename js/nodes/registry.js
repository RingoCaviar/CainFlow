/**
 * 汇总并注册所有节点类型定义，提供统一的节点配置映射表。
 */
import { imageGenerateNode } from './types/image-generate.js';
import { batchSweepNode } from './types/batch-sweep.js';
import { visualStyleNode } from './types/visual-style.js';
import { commerceImageSetNode } from './types/commerce-image-set.js';
import { productRetouchNode } from './types/product-retouch.js';
import { videoGenerateNode } from './types/video-generate.js';
import { imageImportNode } from './types/image-import.js';
import { imageCompareNode } from './types/image-compare.js';
import { imageMergeNode } from './types/image-merge.js';
import { imageResizeNode } from './types/image-resize.js';
import { colorResetNode } from './types/color-reset.js';
import { imagePreviewNode } from './types/image-preview.js';
import { imageSaveNode } from './types/image-save.js';
import { textChatNode } from './types/text-chat.js';
import { arkInferenceNode } from './types/ark-inference.js';
import { textMergeNode } from './types/text-merge.js';
import { textNode } from './types/text.js';
import { normalizeImportNodeType } from '../features/workflow/file-import.js';
import { textSplitNode } from './types/text-split.js';
import { cameraControlNode } from './types/camera-control.js';
import { customParamsNode } from './types/custom-params.js';
import {
    definitionHasCapability,
    getImageResultPersistence,
    IMAGE_RESULT_PERSISTENCE,
    NODE_CAPABILITIES
} from './node-capabilities.js';

export { IMAGE_RESULT_PERSISTENCE, NODE_CAPABILITIES } from './node-capabilities.js';
export { NODE_SEARCH_ALIASES, getNodeSearchAliases, matchNodeSearchQuery } from './node-aliases.js';
export {
    NODE_EXECUTION_MODES,
    NODE_BYPASS_PASSTHROUGH_SPEC,
    FREEZE_UNSUPPORTED_NODE_TYPES,
    normalizeNodeExecutionMode,
    getNodeExecutionMode,
    supportsNodeBypass,
    getNodeBypassPassthrough,
    canEnableNodeBypass,
    supportsNodeFreeze,
    hasNodeReusableResult,
    canEnableNodeFreeze,
    resolveBypassUpstreamEdge,
    computeFreezePrunedNodeIds
} from './execution-mode.js';

const nodeDefinitions = [
    visualStyleNode,
    imageImportNode,
    imageCompareNode,
    imageMergeNode,
    imageResizeNode,
    colorResetNode,
    imageGenerateNode,
    batchSweepNode,
    commerceImageSetNode,
    productRetouchNode,
    videoGenerateNode,
    cameraControlNode,
    customParamsNode,
    textChatNode,
    arkInferenceNode,
    textNode,
    textMergeNode,
    textSplitNode,
    imagePreviewNode,
    imageSaveNode
];

export const NODE_CONFIGS = Object.freeze(
    nodeDefinitions.reduce((acc, definition) => {
        acc[definition.type] = definition;
        return acc;
    }, {})
);

export function listNodeDefinitions() {
    return nodeDefinitions.filter(definition => definition.type !== 'ImageSave');
}

export function getNodeDefinition(type) {
    return NODE_CONFIGS[normalizeImportNodeType(type)] || null;
}

export function hasNodeCapability(type, capability) {
    return definitionHasCapability(getNodeDefinition(type), capability);
}

export function getNodeImageResultPersistence(type) {
    return getImageResultPersistence(getNodeDefinition(type));
}

export function getNodeDefinitionPorts(type, direction) {
    const definition = typeof type === 'string' ? getNodeDefinition(type) : type;
    if (!definition) return [];
    if (direction === 'input') return Array.isArray(definition.inputs) ? definition.inputs : [];
    if (direction === 'output') return Array.isArray(definition.outputs) ? definition.outputs : [];
    return [];
}

export function getFirstCompatibleDefinitionPort(type, direction, dataType) {
    const ports = getNodeDefinitionPorts(type, direction);
    return ports.find((port) => port?.type === dataType) || null;
}
