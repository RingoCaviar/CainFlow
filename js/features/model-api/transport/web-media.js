import { webStream } from './web-stream.js';
import { readAuthorizedRejection, sendAuthorizedMedia } from './web-authorization.js';

export function createWebMediaTransport(rejectionFilterFor) {
    const readRejection = (plan, reader) =>
        readAuthorizedRejection(plan, reader, rejectionFilterFor(plan));
    return Object.freeze({ direct: true, open: webStream(sendAuthorizedMedia, false, readRejection) });
}
