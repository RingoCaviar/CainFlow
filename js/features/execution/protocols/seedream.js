import { registerProtocol } from './index.js';
import { seedreamModels, seedreamParameters } from '../seedream.js';

registerProtocol({
    id: 'seedream', label: '火山方舟 Seedream', schemaVersion: 1, taskTypes: ['image'],
    helpText: '使用方舟图片生成接口，Model ID 或 Endpoint ID 可直接调用，已知版本提供专属参数。',
    urlTemplate: '{{endpoint}}/api/v3/images/generations',
    authentication: { location: 'header', field: 'Authorization', template: 'Bearer {apikey}' },
    requestEncoding: 'json',
    parameters: {
        prompt: { id: 'prompt', label: '提示词', required: true, exposed: true, inputPort: true, portType: 'text', dataType: 'string', uiControl: 'textarea' },
        ...seedreamParameters()
    },
    variants: Object.fromEntries(Object.entries(seedreamModels).map(([modelId, profile]) =>
        [modelId, { parameters: seedreamParameters(profile) }]))
});
