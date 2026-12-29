import { createWebMediaTransport } from './transport/web-media.js';
import { videoRejection, videoRejectionDetails } from './responses/video-rejection.js';
import { protocolCatalog } from './protocols/catalog.js';

function publicVideoRejection(text) {
    const failure = videoRejection(text);
    const report = videoRejectionDetails(failure);
    if (!report) return;
    const { providerCode, parameter, requestId } = report;
    return { error: { message: failure.message, code: providerCode, param: parameter, request_id: requestId } };
}

export const webMediaTransport = createWebMediaTransport(plan => {
    if (['create', 'poll'].includes(plan.body.operation) && protocolCatalog.get(plan.protocolId)?.task === 'video') {
        return publicVideoRejection;
    }
});
