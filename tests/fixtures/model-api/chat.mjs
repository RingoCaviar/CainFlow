import { event } from './harness.mjs';
const usage = { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12,
    completion_tokens_details: { reasoning_tokens: 1 }, prompt_tokens_details: { cached_tokens: 2 } };
const message = { content: '哈哈', reasoning_content: '摘要' };
export const json = { choices: [{ message, finish_reason: 'stop' }], usage };
export const chunk = (delta, finish_reason = null) => event({ choices: [{ index: 0, delta, finish_reason }] });
export const stream = chunk({ reasoning_content: '摘要' }) + chunk({ content: '哈' }) +
    chunk({ content: '哈' }) + chunk({}, 'stop') + event({ choices: [], usage }) + event('[DONE]');
