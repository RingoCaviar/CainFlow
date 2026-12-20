import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatRequestPlanError, createChatRequestPlan, executeChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';

const provider = { id: 'provider-a', name: 'Provider A', apikey: 'secret-token', baseUrl: 'https://api.example.test/v1' };
const openAiModel = { id: 'model-a', modelId: 'chat-a', name: 'Chat A', protocol: 'openai' };

function modelPlan(modelId, customParams, options = {}) {
    return createChatRequestPlan({
        provider: { ...provider, endpoint: 'https://api.openai.com/v1' },
        model: { ...openAiModel, modelId },
        protocol: 'openai',
        messages: [{ role: 'user', content: 'Hello' }],
        customParams,
        ...options
    });
}

test('web search follows the selected Chat endpoint and preserves configured options', () => {
    const search = endpoint => ({ provider: { ...provider, endpoint }, searchEnabled: true });
    const relay = search('https://relay.test/');
    const plan = modelPlan('chat', {}, relay);
    assert.equal(plan.url, 'https://relay.test/v1/chat/completions');
    assert.deepEqual(plan.preview.requestBody.web_search_options, {});
    const options = { search_context_size: 'low' };
    assert.deepEqual(modelPlan('chat', { web_search_options: options }, relay).requestBody.web_search_options, options);
    const qwen = modelPlan('qwen-plus', {}, search('https://dashscope.aliyuncs.com/compatible-mode/v1'));
    assert.equal(qwen.requestBody.enable_search, true);
    assert.equal(qwen.requestBody.web_search_options, undefined);
    assert.deepEqual(modelPlan('ep-test', {}, { ...search('https://ark.cn-beijing.volces.com/api/v3'), protocol: 'ark-chat' }).requestBody.web_search_options, {});
    assert.deepEqual(modelPlan('gpt-5-search-api', {}, { searchEnabled: true }).requestBody.web_search_options, {});
});

test('GPT relays require hosted search and distinguish actual tool results from plain replies', async () => {
    for (const model of ['gpt-5.6-sol', 'gpt-6.2-sol']) {
        const provider = { endpoint: 'https://relay.test/', autoComplete: true };
        const plan = modelPlan(model, {}, { provider, searchEnabled: true });
        assert.equal(plan.url, 'https://relay.test/v1/responses');
        assert.deepEqual(plan.preview.requestBody.tools, [{ type: 'web_search' }]);
        assert.equal(plan.requestBody.tool_choice, 'required');
        assert.match(plan.requestBody.instructions, /调用 web_search/);
        const instructed = modelPlan(model, {}, { provider, searchEnabled: true, systemPrompt: '回答要简短' });
        assert.match(instructed.requestBody.instructions, /^回答要简短\n\n请调用 web_search/);
        assert.deepEqual(plan.requestBody.include, ['web_search_call.action.sources']);
        assert.equal(modelPlan(model, {}, { provider }).url, 'https://relay.test/v1/chat/completions');
        const reply = output => requestChatCompletion(plan, { fetchRef: async () => Response.json({ output, output_text: '杭州天气' }) });
        const unconfirmed = await reply([]);
        assert.equal(unconfirmed.text, '杭州天气');
        assert.match(unconfirmed.searchNotice, /无法确认/);
        assert.match((await reply([{ type: 'web_search_call', status: 'failed' }])).searchNotice, /搜索失败/);
        assert.equal((await reply([{ type: 'web_search_call', status: 'completed' }])).searchNotice, undefined);
        const relay = payload => requestChatCompletion(plan, { fetchRef: async () => Response.json(payload) });
        const weather = await relay({ status: 'completed', output: [
            { type: 'web_search_call', status: 'completed', action: { sources: [{ type: 'oai-weather' }] } },
            { type: 'message', status: 'completed', content: [{ type: 'output_text', annotations: [], text: '杭州天气' }] }
        ] });
        assert.equal(weather.text, '杭州天气');
        assert.equal(weather.searchNotice, undefined);
        const chat = await relay({ choices: [{ message: { content: '中转回复' } }] });
        assert.equal(chat.text, '中转回复');
        assert.match(chat.searchNotice, /无法确认/);
        await assert.rejects(relay({ status: 'failed', error: { code: 'tool_error' } }), { code: 'provider_request_failed' });
        await assert.rejects(relay({ output: [] }), { code: 'empty_response' });
        assert.equal((await reply([{ type: 'web_search_call', status: 'completed' }])).text, '杭州天气');
        const manual = { endpoint: 'https://relay.test/chat', autoComplete: false, responsesEndpoint: 'https://relay.test/custom' };
        assert.equal(modelPlan(model, {}, { provider: manual, searchEnabled: true }).url, manual.responsesEndpoint);
        const custom = modelPlan(model, { web_search_options: { search_context_size: 'low' }, include: ['message.input_image.image_url'] },
            { provider, searchEnabled: true }).requestBody;
        assert.equal(custom.tools[0].search_context_size, 'low');
        assert.equal(custom.web_search_options, undefined);
        assert.deepEqual(custom.include, ['message.input_image.image_url', 'web_search_call.action.sources']);
        assert.equal((await reply([{ type: 'message', content: [{ type: 'output_text', text: '已查询',
            annotations: [{ type: 'url_citation', url: 'https://weather.test/' }] }] }])).text, '已查询');
    }
});

test('Responses and Google search merge tools without mutating the original settings', () => {
    const tools = [{ type: 'file_search', vector_store_ids: ['vs_test'] }];
    const plan = modelPlan('gpt-5', { tools }, { searchEnabled: true });
    assert.equal(plan.url, 'https://api.openai.com/v1/responses');
    assert.equal(tools.length, 1);
    assert.deepEqual(plan.requestBody.tools, [...tools, { type: 'web_search' }]);
    assert.equal(plan.requestBody.web_search_options, undefined);
    const explicit = modelPlan('chat', { tools: [{ type: 'web_search_preview' }] }, {
        provider: { endpoint: 'https://relay.test/v1/responses', autoComplete: false }, searchEnabled: true
    });
    assert.deepEqual(explicit.requestBody.tools, [{ type: 'web_search_preview' }]);
    assert.equal(explicit.requestBody.tool_choice, 'required');
    const google = modelPlan('gemini', { tools: [{ codeExecution: {} }] }, { protocol: 'google', searchEnabled: true });
    assert.deepEqual(google.requestBody.tools, [{ codeExecution: {} }, { googleSearch: {} }]);
});

test('Chat Completions sends a PDF as the original attachment alongside the question', () => {
    const plan = modelPlan('gpt-4.1-mini', {}, {
        attachments: [{ name: 'brief.pdf', mimeType: 'application/pdf', data: 'JVBERgD/' }]
    });
    assert.deepEqual(plan.requestBody.messages[0].content, [
        { type: 'text', text: 'Hello' },
        { type: 'file', file: { filename: 'brief.pdf', file_data: 'data:application/pdf;base64,JVBERgD/' } }
    ]);
    assert.doesNotMatch(JSON.stringify(plan.preview), /JVBERgD\//);
});

test('official OpenAI sends TXT bytes to Responses and reads the returned text', async () => {
    const plan = modelPlan('gpt-4.1-mini', { max_completion_tokens: 200 }, {
        systemPrompt: 'Read source documents',
        attachments: [{ name: 'notes.txt', mimeType: 'text/plain', data: 'SGVsbG8K' }]
    });
    assert.equal(plan.url, 'https://api.openai.com/v1/responses');
    assert.deepEqual(plan.requestBody, {
        model: 'gpt-4.1-mini', store: false, instructions: 'Read source documents', max_output_tokens: 200,
        input: [{ role: 'user', content: [
            { type: 'input_text', text: 'Hello' },
            { type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;base64,SGVsbG8K' }
        ] }]
    });
    assert.doesNotMatch(JSON.stringify(plan.preview), /SGVsbG8K/);
    const result = await requestChatCompletion(plan, { fetchRef: async (_path, request) => {
        assert.deepEqual(JSON.parse(request.body), plan.requestBody);
        return Response.json({ output: [
            { type: 'reasoning', summary: [] },
            { type: 'message', content: [{ type: 'output_text', text: 'Read the TXT' }] }
        ] });
    } });
    assert.equal(result.text, 'Read the TXT');
});

test('official OpenAI routes CSV to Responses while a compatible relay keeps its configured API', () => {
    const attachments = [{ name: 'sheet.csv', mimeType: 'text/csv', data: 'YSxiCg==' }];
    assert.equal(modelPlan('gpt-4.1-mini', {}, { attachments }).protocol, 'responses');
    const plan = modelPlan('relay', {}, { provider: { ...provider, endpoint: 'https://relay.example.test/v1' }, attachments });
    assert.equal(plan.requestBody.messages[0].content[1].file.file_data, 'data:text/csv;base64,YSxiCg==');
});

test('normalizes old token limits and filters sampling against the official model default or selected effort', () => {
    const custom = { max_tokens: 1024, temperature: 0, top_p: 0.8, logprobs: true, top_logprobs: 2, verbosity: 'low' };
    const old = modelPlan('gpt-5-mini-2025-08-07', custom, { systemPrompt: 'Keep it brief' });
    assert.deepEqual(old.requestBody, {
        model: 'gpt-5-mini-2025-08-07',
        messages: [{ role: 'developer', content: 'Keep it brief' }, { role: 'user', content: 'Hello' }],
        max_completion_tokens: 1024,
        verbosity: 'low'
    });
    assert.deepEqual(old.preview.requestBody, old.requestBody);
    assert.equal(modelPlan('gpt-5.4-mini', custom).requestBody.temperature, 0);
    assert.equal(modelPlan('gpt-5.5', custom).requestBody.temperature, undefined);
    const newest = modelPlan('gpt-5.6-terra', { ...custom, model: 'gpt-6-astra', max_completion_tokens: 512, reasoning_effort: 'none' });
    assert.equal(newest.requestBody.model, 'gpt-5.6-terra');
    assert.equal(newest.requestBody.max_completion_tokens, 512);
    assert.equal(newest.requestBody.temperature, 0);
    assert.equal(modelPlan('gpt-5.4', custom, { thinking: { mode: 'level', value: 'high' } }).requestBody.top_p, undefined);
});

test('retains legacy chat sampling and excludes fields specific to reasoning models', () => {
    const legacy = modelPlan('gpt-4.1-mini', { temperature: 0, reasoning_effort: 'high', verbosity: 'high' });
    assert.equal(legacy.requestBody.temperature, 0);
    assert.equal(legacy.requestBody.reasoning_effort, undefined);
    assert.equal(legacy.requestBody.verbosity, undefined);
    assert.equal(modelPlan('o3', { stop: ['END'] }).requestBody.stop, undefined);
    assert.throws(() => modelPlan('o3-mini', {}, { media: [{ type: 'image', url: 'data:image/png;base64,AAA' }] }), /不支持图片输入/);
});

test('checks incompatible Chat Completions models, tools and explicitly requested reasoning', () => {
    const tools = [{ type: 'function', function: { name: 'example' } }];
    assert.throws(() => modelPlan('gpt-5.4-pro'), /仅支持 Responses API/);
    assert.throws(() => modelPlan('gpt-6.1-terra', { tools, reasoning_effort: 'none' }), /工具调用.*Responses API/);
    assert.throws(() => modelPlan('gpt-5.6-sol', { tools }), /工具调用.*none/);
    assert.deepEqual(modelPlan('gpt-5.6-sol', { tools, reasoning_effort: 'none' }).requestBody.tools, tools);
    assert.throws(() => modelPlan('gpt-6.1-sol', { reasoning_effort: 'none' }), /reasoning_effort/);
    const conflict = { thinking: { mode: 'level', value: 'high' } };
    assert.throws(() => modelPlan('gpt-5.4', { reasoning: { effort: 'low' } }, conflict), /冲突/);
});

test('leaves provider-specific parameters intact on an OpenAI-compatible relay', () => {
    const custom = { max_tokens: 1024, temperature: 0, reasoning_effort: 'none' };
    const { requestBody } = modelPlan('gpt-6.1-sol', custom, { provider: { ...provider, endpoint: 'https://api.openai.com.relay.test/v1' } });
    for (const [key, value] of Object.entries(custom)) assert.equal(requestBody[key], value);
});

test('builds one OpenAI request plan for text and ordered images', () => {
    const plan = createChatRequestPlan({
        provider,
        model: openAiModel,
        protocol: 'openai',
        systemPrompt: 'Be concise',
        messages: [{ role: 'user', content: 'Compare these' }],
        media: [
            { type: 'image', url: 'data:image/png;base64,AAA' },
            { type: 'image', url: 'https://cdn.example.test/b.png' }
        ]
    });

    assert.deepEqual(plan.requestBody.messages, [
        { role: 'system', content: 'Be concise' },
        { role: 'user', content: [
            { type: 'text', text: 'Compare these' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
            { type: 'image_url', image_url: { url: 'https://cdn.example.test/b.png' } }
        ] }
    ]);
    assert.deepEqual(plan.preview.requestBody, plan.requestBody);
    assert.equal(JSON.stringify(plan.preview).includes('secret-token'), false);
});

test('shared completion transport parses OpenAI and Google text without exposing credentials', async () => {
    const openAiPlan = createChatRequestPlan({ provider, model: openAiModel, protocol: 'openai', messages: [{ role: 'user', content: 'hello' }] });
    const openAi = await requestChatCompletion(openAiPlan, {
        fetchRef: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'OpenAI reply' } }] }))
    });
    const googlePlan = createChatRequestPlan({ provider, model: openAiModel, protocol: 'google', messages: [{ role: 'user', content: 'hello' }] });
    const google = await requestChatCompletion(googlePlan, {
        fetchRef: async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Google reply' }] } }] }))
    });

    assert.equal(openAi.text, 'OpenAI reply');
    assert.equal(google.text, 'Google reply');
});

test('shared completion transport joins OpenAI structured content parts', async () => {
    const plan = createChatRequestPlan({ provider, model: openAiModel, protocol: 'openai', messages: [{ role: 'user', content: 'hello' }] });
    const result = await requestChatCompletion(plan, {
        fetchRef: async () => new Response(JSON.stringify({ choices: [{ message: {
            content: [{ type: 'text', text: '{"prompt":"生成一张海报"}' }]
        } }] }))
    });
    assert.equal(result.text, '{"prompt":"生成一张海报"}');
});

test('builds Google history and inline image parts without changing media order', () => {
    const plan = createChatRequestPlan({
        provider,
        model: { ...openAiModel, protocol: 'google' },
        protocol: 'google',
        messages: [
            { role: 'user', content: 'first' },
            { role: 'assistant', content: 'reply' },
            { role: 'user', content: 'next' }
        ],
        media: [{ type: 'image', url: 'data:image/jpeg;base64,BBB' }]
    });

    assert.equal(plan.requestBody.contents.length, 3);
    assert.deepEqual(plan.requestBody.contents[2].parts, [
        { text: 'next' },
        { inlineData: { mimeType: 'image/jpeg', data: 'BBB' } }
    ]);
});

test('rejects unsupported media before transport with a structured error', () => {
    assert.throws(() => createChatRequestPlan({
        provider,
        model: openAiModel,
        protocol: 'openai',
        capabilities: { imageInput: false },
        messages: [{ role: 'user', content: 'inspect' }],
        media: [{ type: 'image', url: 'data:image/png;base64,AAA' }]
    }), (error) => {
        assert.ok(error instanceof ChatRequestPlanError);
        assert.equal(error.code, 'unsupported_media');
        assert.equal(error.details.mediaType, 'image');
        return true;
    });
});

test('executes the exact planned body through the shared proxy transport', async () => {
    const plan = createChatRequestPlan({
        provider,
        model: openAiModel,
        protocol: 'openai',
        messages: [{ role: 'user', content: 'hello' }]
    });
    let observed;
    const response = await executeChatRequestPlan(plan, {
        signal: { aborted: false },
        headers: { Authorization: 'Bearer secret-token' },
        fetchRef: async (url, options) => {
            observed = { url, options };
            return { ok: true };
        }
    });

    assert.equal(response.ok, true);
    assert.equal(observed.url, '/proxy');
    assert.deepEqual(JSON.parse(observed.options.body), plan.requestBody);
    assert.equal(observed.options.method, plan.method);
});

test('Ark Chat transports inline audio, video and PDF using each native content type', async () => {
    const arkProvider = { endpoint: 'ark.cn-beijing.volces.com/api/v3', apikey: 'ark-test-key' };
    const model = { modelId: 'ep-opaque-customer-endpoint', protocol: 'ark-chat' };
    const plan = createChatRequestPlan({
        provider: arkProvider, model, messages: [{ role: 'user', content: '解读附件' }],
        media: [
            { type: 'video', url: 'https://media.test/scene.mp4' },
            { type: 'audio', url: 'data:audio/mpeg;base64,MP3DATA' }
        ],
        attachments: [
            { name: 'sample.wav', mimeType: 'audio/wav', size: 4, data: 'WAVE' },
            { name: 'report.pdf', mimeType: 'application/pdf', size: 4, data: 'PDFDATA' }
        ],
        customParams: { stream: true, model: 'other-model' }
    });
    assert.equal(plan.url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    assert.equal(plan.requestBody.model, model.modelId);
    assert.equal(plan.requestBody.stream, false);
    assert.deepEqual(plan.requestBody.messages[0].content, [
        { type: 'text', text: '解读附件' },
        { type: 'video_url', video_url: { url: 'https://media.test/scene.mp4' } },
        { type: 'input_audio', input_audio: { data: 'MP3DATA', format: 'mp3' } },
        { type: 'input_audio', input_audio: { data: 'WAVE', format: 'wav' } },
        { type: 'file', file: { filename: 'report.pdf', file_data: 'data:application/pdf;base64,PDFDATA' } }
    ]);
    assert.doesNotMatch(JSON.stringify(plan.preview), /WAVE|PDFDATA/);
    const reply = await requestChatCompletion(plan, { fetchRef: async (_, options) => {
        assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ark-test-key');
        return Response.json({ choices: [{ message: { content: '回复' } }] });
    } });
    assert.equal(reply.text, '回复');
});

test('Ark Responses sends multi-modal attachments, an opaque model ID and reads output text', async () => {
    const arkProvider = { endpoint: 'https://ark.cn-shanghai.volces.com/api/v3/chat/completions', apikey: 'ark-test-key' };
    const model = { modelId: 'family-not-seen-by-client', protocol: 'ark-responses' };
    const plan = createChatRequestPlan({
        provider: arkProvider, model, messages: [{ role: 'user', content: '研究媒体' }],
        media: [{ type: 'audio', fileId: 'file-opaque' }, { type: 'video', url: 'https://media.test/scene.mp4' }],
        attachments: [{ name: 'sample.mp3', mimeType: 'audio/mpeg', data: 'MP3DATA' }],
        customParams: { reasoning: { effort: 'minimal' }, max_output_tokens: 200 }
    });
    assert.equal(plan.url, 'https://ark.cn-shanghai.volces.com/api/v3/responses');
    assert.equal(plan.requestBody.model, model.modelId);
    assert.deepEqual(plan.requestBody.reasoning, { effort: 'minimal' });
    assert.equal(plan.requestBody.max_output_tokens, 200);
    assert.deepEqual(plan.requestBody.input[0].content, [
        { type: 'input_text', text: '研究媒体' },
        { type: 'input_audio', file_id: 'file-opaque' },
        { type: 'input_video', video_url: 'https://media.test/scene.mp4' },
        { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,MP3DATA' }
    ]);
    const reply = await requestChatCompletion(plan, { fetchRef: async (_, options) => {
        assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ark-test-key');
        return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '回复' }] }] });
    } });
    assert.equal(reply.text, '回复');
    const transcript = await requestChatCompletion(plan, { fetchRef: async () => Response.json({ output: [
        { type: 'transcription', transcription: [{ type: 'transcription_text', text: '第一句。' }, { type: 'transcription_text', text: '第二句。' }] }
    ] }) });
    assert.equal(transcript.text, '第一句。\n第二句。');
});

test('Ark Chat and Responses accept media and native message payloads without a placeholder prompt', () => {
    const arkProvider = { endpoint: 'https://ark.cn-beijing.volces.com/api/v3', apikey: 'ark-test-key' };
    const media = [{ type: 'audio', url: 'https://media.test/voice.mp3' }];
    const chatModel = { modelId: 'custom-chat', protocol: 'ark-chat' };
    const responsesModel = { modelId: 'custom-responses', protocol: 'ark-responses' };
    const chat = createChatRequestPlan({ provider: arkProvider, model: chatModel, media });
    assert.deepEqual(chat.requestBody.messages, [{ role: 'user', content: [
        { type: 'input_audio', input_audio: { url: media[0].url } }
    ] }]);

    const input = [{ role: 'user', content: [{ type: 'input_audio', file_id: 'file-opaque' }] }];
    const responses = createChatRequestPlan({ provider: arkProvider, model: responsesModel, customParams: { input } });
    assert.deepEqual(responses.requestBody.input, input);

    assert.throws(() => createChatRequestPlan({ provider: arkProvider, model: responsesModel, customParams: { input: [] } }), { code: 'empty_messages' });
    assert.throws(() => createChatRequestPlan({ provider, model: openAiModel, customParams: { messages: input } }), { code: 'empty_messages' });
    assert.throws(() => createChatRequestPlan({ provider: arkProvider, model: responsesModel, customParams: { input },
        attachments: [{ name: 'report.pdf', mimeType: 'application/pdf', data: 'PDFDATA' }] }), { fileImportFailure: true });
});
