// Manually transcribed contract subset, checked 2026-12-28.
// https://doc.openlux.ai/reference/volc/api/v3/images/generations
// Synthetic requests only. No captured provider replies or production URLs for sending.
export const modelId = 'doubao-seedream-5-0-pro-260628';
export const path = '/api/v3/images/generations';
export const prompt = '一座雪山';
const common = { model: modelId, prompt, size: '2048x2048', n: 1 };
const first = 'https://assets.invalid/mountain.png';
const second = 'https://assets.invalid/cloud.png';
export const requests = [
    { ...common, response_format: 'url' },
    { ...common, image: first, response_format: 'b64_json' },
    { ...common, image: [first, second], response_format: 'url' }
];
