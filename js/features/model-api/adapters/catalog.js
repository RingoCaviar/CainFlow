import { chat } from './chat.js';
import { responses } from './responses.js';
import { google } from './google.js';

export const builtinAdapters = Object.freeze({
    'openai-chat': chat,
    'openai-responses': responses,
    'google-generate-content': google
});
