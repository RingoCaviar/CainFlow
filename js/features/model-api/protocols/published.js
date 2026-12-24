import p0 from './openai/chat.json' with { type: 'json' };
import p1 from './openai/responses.json' with { type: 'json' };
import p2 from './google/content.json' with { type: 'json' };
import p3 from './openai/images.json' with { type: 'json' };
import p4 from './google/images.json' with { type: 'json' };
import p5 from './openai/video.json' with { type: 'json' };

import openaiCopies from './openai/copies.json' with { type: 'json' };
import googleCopies from './google/copies.json' with { type: 'json' };

export const published = [p0, p1, p2, p3, p4, p5, ...openaiCopies, ...googleCopies];
