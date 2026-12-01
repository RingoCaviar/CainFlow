import { registerProtocol } from './index.js';
import { seedreamModels, seedreamParameters } from '../seedream.js';

registerProtocol({
    id: 'seedream', label: '火山方舟 Seedream', schemaVersion: 1, taskTypes: ['image'],
    helpText: '文生图与参考图生成共用方舟图片生成接口；专属接入点需要绑定底层模型版本。',
    urlTemplate: '{{endpoint}}/api/v3/images/generations',
    authentication: { location: 'header', field: 'Authorization', template: 'Bearer {apikey}' },
    parameters: { prompt: { id: 'prompt', label: '提示词', required: true, exposed: true, inputPort: true, portType: 'text', dataType: 'string', uiControl: 'textarea' } },
    variants: Object.fromEntries(Object.entries(seedreamModels).map(([modelId, profile]) =>
        [modelId, { requestEncoding: 'json', parameters: seedreamParameters(profile) }]))
});
