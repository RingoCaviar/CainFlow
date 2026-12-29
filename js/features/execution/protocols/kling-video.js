import { protocolCatalog, videoTemplate } from '../../model-api/index.js';
import { registerProtocol } from './index.js';

// The card and execution preflight resolve the model-specific controls from the same template.
for (const { adapter, name } of protocolCatalog.list('video')) {
    const template = videoTemplate(adapter);
    if (!template?.kling) continue;
    registerProtocol({ id: adapter, label: name, taskTypes: ['video'],
        videoMeta: { supportsImage: template.supportsImage, requiresPolling: true },
        parameters: template.parameters });
}
