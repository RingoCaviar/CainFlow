import { webStream } from './web-stream.js';
import { sendAuthorizedChat } from './web-authorization.js';

export const webChatTransport = Object.freeze({ direct: true, open: webStream(sendAuthorizedChat, true) });
