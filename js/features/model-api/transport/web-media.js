import { webStream } from './web-stream.js';
import { sendAuthorizedMedia } from './web-authorization.js';

export const webMediaTransport = Object.freeze({ direct: true, open: webStream(sendAuthorizedMedia) });
