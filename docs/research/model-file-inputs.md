# 对话与生图模型的文件输入

2026-11-30 核对 OpenAI、Google 和相关中转的接口文档，并对照 CainFlow 请求代码。以下实现情况记录的是调研时的版本。后续画布原件直传规则见 [ADR-0027](../adr/0027-reference-original-files-on-canvas.md#模型的文件附件)。结论基于文档和源码，未实测供应商接口。

## 对话模型

| 接口 | 文档文件输入 | 图片输入 |
| --- | --- | --- |
| OpenAI Chat Completions | `file` 内容项支持 PDF，可发送 Base64 `file_data` 或已上传的 `file_id`。PDF 解析要求模型支持图像输入。 | 支持视觉的模型可通过 `image_url` 接收图片 URL 或 Base64 data URL。[文件](https://developers.openai.com/api/docs/guides/file-inputs) · [图片](https://developers.openai.com/api/docs/guides/images-vision) |
| OpenAI Responses | `input_file` 接受 PDF、Word、PPT、表格、纯文本和代码等，可传 `file_data`、`file_id` 或 `file_url`。 | 支持视觉的模型可通过 `input_image` 接收图片 URL、Base64 data URL 或已上传的图片 ID。[文件](https://developers.openai.com/api/docs/guides/file-inputs) · [图片](https://developers.openai.com/api/docs/guides/images-vision) |
| Gemini 原生 `generateContent` | 支持文档理解的模型可读 PDF、Office 和 OpenDocument。小文件用 `inline_data`，也可通过 Files API 上传后以 `file_data` 引用。 | 支持图像输入的模型也可接收内嵌图片或通过 Files API 引用的图片。[文档](https://aistudio.google.com/docs/document-processing?generate-content=true) · [图片](https://aistudio.google.com/docs/image-understanding?generate-content=true) |
| Gemini 的 OpenAI 兼容接口 | 官方兼容指南未列出文档附件的请求格式。 | 官方示例在 `/chat/completions` 的消息中使用 `image_url` 传图片。[兼容指南](https://aistudio.google.com/docs/openai#image-understanding) |

OpenAI Responses 对 PDF 提取文本和页面图片，对 Word 和 PPT 等文档提取文本，对表格单独处理每个工作表前 1,000 行。Google 的文档理解指南还说明了 Office 文档中的布局和图表读取能力。具体格式和限制按平台及模型规格核对。[OpenAI 文件处理](https://developers.openai.com/api/docs/guides/file-inputs#how-it-works) · [Gemini 文档处理](https://aistudio.google.com/docs/document-processing?generate-content=true#office-documents)

## 生图模型

- **OpenAI Images API** 的 `/images/generations` 接收文本提示词，`/images/edits` 接收提示词和参考图片。编辑可上传 multipart 图片文件，也可在 JSON 的 `images` 中传图片 URL、Base64 data URL 或图片文件 ID。PDF、Word 和 Excel 没有对应的文档输入字段。[生成接口](https://developers.openai.com/api/reference/resources/images/methods/generate) · [编辑接口](https://developers.openai.com/api/reference/resources/images/methods/edit)
- **OpenAI Responses 的生图工具** 由支持该工具的主模型调用。应用可以让主模型读取 `input_file` 并根据文件内容生成图片。文件属于主模型的会话输入，生图工具接收文本和可选参考图片。此用法是对两份接口文档的组合推断。[文件输入](https://developers.openai.com/api/docs/guides/file-inputs) · [生图工具](https://developers.openai.com/api/docs/guides/tools-image-generation)
- **Gemini Developer API 的 `generateContent`** 支持提示词加参考图。`gemini-nano-banana-2.1`、`gemini-3.1-flash-image` 和 `gemini-3.1-flash-lite-image` 的规格还列出 PDF 和视频输入。`gemini-3-pro-image` 和 `gemini-2.5-flash-image` 的 Developer API 规格仅列文字和图片。[生图指南](https://aistudio.google.com/docs/image-generation?generate-content=true#gemini-image-editing) · [Nano Banana 2.1](https://aistudio.google.com/docs/models/gemini-nano-banana-2.1#gemini-nano-banana-2-1) · [3.1 Flash Image](https://aistudio.google.com/docs/models/gemini-3.1-flash-image#gemini-31-flash-image) · [3.1 Flash Lite Image](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image#gemini-31-flash-lite-image) · [3 Pro Image](https://aistudio.google.com/docs/models/gemini-3-pro-image#gemini-3-pro-image) · [2.5 Flash Image](https://aistudio.google.com/docs/models/gemini-2.5-flash-image#gemini-25-flash-image)
- **Flash Lite 的 PDF 输入**出现在 Developer API 型号规格中，AI Studio 的产品对比只列文字、图片和视频。两处文档的列项有差异，实际行为未经 API 调用验证。[API 型号规格](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image#gemini-31-flash-lite-image) · [AI Studio 产品对比](https://aistudio.google.com/models/nano-banana)
- **Google Cloud 的同名 `gemini-3-pro-image`** 在 Gemini Enterprise Agent Platform 规格中列有 `application/pdf` 和 `text/plain`。该规格适用于 Google Cloud 端点。[Google Cloud 型号规格](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/3-pro-image#specifications)
- **兼容和中转接口** 以各自公开的端点为准。Google OpenAI 兼容的 `/images/generations` 列出提示词及输出参数。TTAPI 的 `/gemini/image/generate` 列出 `refer_images` 参考图 URL。New API 的 OpenAI 兼容编辑端点可接参考图，具体编辑字段由任务插件决定。[Google 兼容生图](https://aistudio.google.com/docs/openai#generate-image) · [TTAPI 生图](https://ttapi.io/models/gemini-3.1-flash-lite-image) · [New API 兼容图片接口](https://docs.newapi.ai/en/docs/plugins/usage#openai-image-compatible-interface)

## 调研时的 CainFlow 实现

- **对话**中，Prompt Agent 和独立对话的本地附件入口都限制为 `image/*`。对话请求计划也校验媒体类型为 `image`，分别用 `image_url` 和 `inlineData` 构建 OpenAI 兼容和 Google 原生请求。常规附件入口无法发送 PDF、Word 或 Excel。[Prompt Agent 文件选择](../../index.html#L378) · [独立对话文件选择](../../index.html#L524) · [文件类型校验](../../js/features/conversation/conversation-workbench-controller.js#L262) · [对话请求计划](../../js/features/execution/chat-request-plan.js#L28)
- **画布生图节点**支持通过图片端口连接参考图。OpenAI 兼容协议按是否有参考图选择 `/images/edits` 或 `/images/generations`，编辑可走图片 multipart。Google 生图从参考图构建 `inlineData`。模型规格中的 PDF 输入能力尚未接入参考图入口。[OpenAI 生图地址](../../js/features/execution/provider-request-utils.js#L432) · [OpenAI 图片编辑表单](../../js/features/execution/openai-image-edit-form.js#L41) · [Google 参考图转换](../../js/features/execution/provider-request-utils.js#L463) · [Google 生图请求](../../js/features/execution/provider-request-utils.js#L534)
- **独立对话的生图模式**发送文本提示词和所选模型，生图调用目前没有附件参数。[独立对话发送](../../js/features/conversation/conversation-workbench-controller.js#L411) · [对话生图服务](../../js/features/conversation/conversation-image-generation-service.js#L14)
