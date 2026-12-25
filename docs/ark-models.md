# 在 CainFlow 中使用火山方舟模型

## 新建连接

在「设置 → 供应商与模型」填写服务地址和密钥。获取列表或手动添加模型，按用途选择与服务匹配的内置协议。若没有等价的协议，请保留原配置和已有任务，参见[升级与恢复](architecture/model-api/migration.md#旧配置启动导入)。目录中出现模型只表示站点返回了该记录。

## 旧版专用配置

以下说明用于核对旧版工作流中的方舟专用格式和参数。新版设置仅显示当前发布的协议。

1. 在供应商设置中填入 `https://ark.cn-beijing.volces.com/api/v3` 和方舟 API Key，开启「自动补全」。CainFlow 会按模型的兼容格式补全接口路径。[方舟鉴权与服务地址](https://docs.volcengine.com/docs/ark/base-url-and-authentication?lang=zh)
2. 从供应商获取模型时，CainFlow 会使用方舟返回的模型领域和输入模态填写用途与兼容格式。也可手动添加模型，选择用途和与方舟接口对应的兼容格式。[模型目录 API](https://docs.volcengine.com/docs/ark/models-api?lang=zh) · [方舟模型列表](https://docs.volcengine.com/docs/ark/model-list?lang=zh)
3. 在模型 ID 中填写控制台给出的 Model ID 或推理接入点 ID（例如 `ep-…`）。CainFlow 将 ID 发送给方舟。旧版本是否已下线、账号是否已开通服务以及具体参数能否使用，以方舟返回为准。[方舟产品简介](https://console.volcengine.com/ark/region:cn-beijing/docs/product-overview)

## 文本与多模态理解

模型用途选「对话」，兼容格式选「火山方舟 Chat Completions」或「火山方舟 Responses」。可在文本对话节点中使用。需要以方舟原生结构提交视频、音频或其他模型支持的内容时，通过「自定义参数」传入 Chat 的 `messages` 或 Responses 的 `input`。媒体类型及字段取决于所选接口和模型。[方舟文本生成](https://docs.volcengine.com/docs/ark/text-generation?lang=zh) · [Responses 入门](https://docs.volcengine.com/docs/ark/quick-start?lang=zh)

## 图片生成与编辑

模型用途选「生图」，兼容格式选「火山方舟 Seedream」。例如 `doubao-seedream-5-0-260128` 可直接填入模型 ID。未知版本和接入点可先使用通用参数，如果知道实际底层版本，也可手动选择「Seedream 参数预设」来启用相应控件。[图片参数与用例](seedream-image.md) · [方舟图片生成 API](https://console.volcengine.com/ark/region:cn-beijing/docs/image-generation-api)

## 视频生成

直连方舟时，模型用途选「视频」，兼容格式选「火山方舟 · 视频生成」。在视频生成节点中可提供提示词、首尾帧、参考图，以及逐行填写参考视频或音频的公网 URL 或 `asset://` 素材 ID。时长、分辨率及生成音频等选项可以留空，由方舟应用默认值。通过「自定义参数」可追加原生 `content` 项和其他接口字段，例如样片任务和视频编辑所需字段。[创建视频任务](https://console.volcengine.com/ark/region:cn-beijing/docs/create-video-generation-task-api) · [查询视频任务](https://console.volcengine.com/ark/region:cn-beijing/docs/get-video-generation-task-api)

官方方舟地址下已有的「豆包视频」配置会走方舟原生接口。使用提供 `/volc/v1/contents/generations/tasks` 的中转供应商时，继续使用「豆包视频」兼容格式。

## 方舟推理节点

模型用途选「方舟推理」，按任务选择兼容格式，然后在画布添加「方舟推理」节点。可以输入或连接文本，也可填写「请求参数（JSON）」。连接「自定义参数」时，连接的对象优先于节点内填写的 JSON。节点返回完整 JSON，并可作为文本传给下游节点。

音频与 3D 生成在画布中使用「视频与方舟生成超时」设置，默认 30 分钟。视频翻配或复杂 3D 任务可能需要数分钟。[Seed-Audio 教程](https://docs.volcengine.com/docs/ark/seed-audio-1-5?lang=zh) · [3D 生成教程](https://docs.volcengine.com/docs/ark/3d-generation?lang=zh)

| 兼容格式 | 输入与结果 |
| --- | --- |
| 火山方舟 · 音频生成 | 输入提示词，或用 `content` 传入素材和对应的 `role`。音频分轨、视频翻配也使用对应的 `content` 数据结构。 [音频生成 API](https://console.volcengine.com/ark/region:cn-beijing/docs/generate-audio-api) |
| 火山方舟 · 文本向量化 | 输入文本，或通过 `input` 传入文本列表。 [文本向量化 API](https://api.volcengine.com/api-docs/view?action=Embeddings&serviceCode=ark&version=2024-01-01) |
| 火山方舟 · 多模态向量化 | 通过 `input` 传入所选模型支持的文本、图片或视频。 [多模态向量化 API](https://docs.volcengine.com/docs/ark/multimodal-vectorization-api?lang=zh) |
| 火山方舟 · 分词 | 输入文本，或通过 `text` 传入文本列表。结果包含 Token ID 与偏移量。 [分词 API](https://docs.volcengine.com/docs/ark/tokenization-api?lang=zh) |
| 火山方舟 · 3D 生成 | 使用支持文生 3D 的模型时可直接输入提示词。图片及模型专用选项通过请求参数传入。节点轮询任务，完成后可从 `content.file_url` 取得临时下载链接。 [创建 3D 任务](https://console.volcengine.com/ark/region:cn-beijing/docs/create-3d-generation-task-api) · [查询 3D 任务](https://docs.volcengine.com/docs/ark/get-3d-generation-task-api?lang=zh) |

这些配置使用方舟标准数据面 API 和 API Key 鉴权。模型开通、推理接入点及 API Key 管理在方舟控制台完成。[数据面及管控面接口](https://docs.volcengine.com/docs/ark/base-url-and-authentication?lang=zh)
