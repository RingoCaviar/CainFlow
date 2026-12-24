import { registerProtocol } from './index.js';
import { seedreamModels, seedreamParameters } from '../seedream.js';

registerProtocol({
    id: 'openlux-seedream', label: 'OpenLux Seedream', schemaVersion: 1, taskTypes: ['image'],
    helpText: '调用 OpenLux /v1/images/generations。请求体使用 Seedream 字段（model、prompt、size、image、watermark、output_format），不发送 quality 和 n。火山方舟原生路径仍用「火山方舟 Seedream」。',
    urlTemplate: '{{endpoint}}/v1/images/generations',
    authentication: { location: 'header', field: 'Authorization', template: 'Bearer {apikey}' },
    requestEncoding: 'json',
    parameters: {
        prompt: { id: 'prompt', label: '提示词', required: true, exposed: true, inputPort: true, portType: 'text', dataType: 'string', uiControl: 'textarea' },
        ...seedreamParameters()
    },
    variants: Object.fromEntries(Object.entries(seedreamModels).map(([modelId, profile]) =>
        [modelId, { parameters: seedreamParameters(profile) }]))
});
