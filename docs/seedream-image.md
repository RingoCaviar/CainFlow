# 火山方舟 Seedream 图片生成字段与验收

画布的生图节点、内置 Agent 和已保存工作流的 Canvas MCP 运行共用图片请求计划。方舟配置使用供应商基址及 API Key。模型代码直接填写 Model ID 或 Endpoint ID。已知版本采用下表的参数预设，其余 ID 可使用通用参数，或按实际底层版本选择预设。服务端决定该 ID 的可用状态和参数限制。[图片生成 API](https://console.volcengine.com/ark/region%3Acn-beijing/docs/image-generation-api) · [图像创作教程](https://console.volcengine.com/ark/region%3Acn-beijing/docs/image-generation-tutorial)

| 模型 ID | 参考图上限 | 尺寸档位 | 自定义总像素上限 | 输出文件 | 提示词优化 |
| --- | ---: | --- | ---: | --- | --- |
| `doubao-seedream-4-0-260415`、`doubao-seedream-4-0-20260415` | 14 | 1K、2K、4K | 16,777,216 | JPEG | standard、fast |
| `doubao-seedream-5-0-pro-260628` | 10 | 1K、1.5K、2K | 4,624,220 | JPEG（默认）、PNG | standard、fast |
| `doubao-seedream-5-0-flash-260915` | 10 | 1K、1.5K、2K | 4,624,220 | JPEG（默认）、PNG | standard |
| `doubao-seedream-5-5-261028` | 10 | 1K、1.5K、2K | 8,294,400 | PNG（默认）、JPEG | standard |

| 控件或来源 | 请求预览及出站 JSON | 使用方与定向验证 |
| --- | --- | --- |
| 供应商地址、密钥 | `POST /api/v3/images/generations`，执行时添加 Bearer 请求头 | 浏览器测试的本地 HTTP 服务断言方法、路径、鉴权。打开画布时收到零个请求 |
| 模型设置、可选参数预设 | `model` 保留填写的 ID。预设决定节点和 Agent 显示的专属选项 | 请求测试覆盖已知版本、旧模型 ID、自定义别名和未配置预设的接入点。迁移预检核对已有节点尺寸与连线 |
| 提示词、参考图连线顺序 | `prompt`；无图省略 `image`，单图为字符串，多图为有序数组 | 请求测试覆盖 URL、带 MIME 的 Base64、损坏数据和数量边界；浏览器中第一张产物进入下一个生图节点 |
| 分辨率、自定义宽高 | `size` 为档位或 `宽x高`。已知版本的自定义尺寸至少 921,600 像素，宽高比及其倒数均不超过 16。通用配置可省略 `size` 来使用服务端默认值 | 请求测试逐模型核对档位、宽画幅、5.5 的 3840×2160 及超限拒绝 |
| 返回格式、图片格式 | `response_format` 选择 url 或 b64_json；5.x 的 `output_format` 选择 png 或 jpeg | 保存工作流测试下载 URL 产物供下游预览，浏览器测试将 Base64 存为本地媒体再重开 |
| 水印、提示词优化 | `watermark` 为布尔值；`optimize_prompt_options.mode` 取决于版本。空选项省略字段 | 请求测试核对缺省、显式 false 和未获支持的 fast |
| 5.x 终端用户标识 | `safety_identifier` 由节点参数提供，最长 64 个字符 | 与普通请求参数共用预览和编码路径 |
| 方舟响应及响应头 | `data[0].url` 或 `data[0].b64_json` 进入媒体库；实际返回的 model、created、size、output_format、background、usage、safety_identifier 和请求标识按产物保存 | 浏览器和 Canvas MCP 测试核对重开后的媒体与诊断信息，失败复跑保留前次产物 |

基础用例见[请求与模型边界](../tests/openai-reference-image-request.test.mjs)、[画布到本地方舟服务](../tests/seedream-app-browser.test.mjs)及 [Canvas MCP 工作流执行](../tests/saved-canvas-execution.test.mjs)。

## 高级能力

| 模式 | 控件、请求与响应 | 验收入口 |
| --- | --- | --- |
| 5.x 标记编辑 | 在参考图上作坐标或图形标记，节点将编辑意图编码到提示词或带标记的图片。原图、编辑输入和产物可分开使用。 | [编辑与透明通道](../tests/seedream-editing.test.mjs) · [画布操作](../tests/seedream-editing-app-browser.test.mjs) |
| 5.x 透明图 | 5.5 支持 `background` 的 auto、opaque、transparent，可从文字或普通参考图生成透明图。Pro/Flash 支持 opaque、transparent，显式透明需要一张有 Alpha 的 PNG。透明输出使用 PNG。 | 同上，检查原图和输出中的半透明像素 |
| 4.0 同步组图 | 单次请求的 `sequential_image_generation` 为 auto 时才编码 `sequential_image_generation_options.max_images`，范围 1–15。返回数量按实际成员确定，输入和成功产物合计最多 15 张。CainFlow 运行次数独立控制提交次数。 | [组图响应与边界](../tests/seedream-group-generation.test.mjs) |
| 4.0 流式 | `stream` 控制单图或组图的 SSE。按 `image_index` 处理 partial_succeeded、partial_failed、completed 和 error，记录逐图错误、用量和是否收到终态。 | [延迟终态与工作流重开](../tests/seedream-group-app-browser.test.mjs) · [官方事件表](https://console.volcengine.com/ark/region%3Acn-beijing/docs/image-generation-streaming-responses) |
| 5.x 拆层 | `layer_decomposition` 需要一张 PNG/JPEG，可省略 prompt，支持 auto 尺寸。输出包含底图。Pro/Flash 最多 16 个图层；5.5 可设置含底图的 `layer_decomposition_options.max_images`，范围 2–100，默认 30。 | [参数与整体失败](../tests/seedream-layers.test.mjs) · [复合、选图与导出](../tests/seedream-layers-app-browser.test.mjs) |
| 5.5 富文本 OCR | 拆层时 `layer_decomposition_options.text_recognition` 开启识别。每层对应自己的 `z_index`、边界框、名称和描述。绝对坐标使用输出底图的像素坐标系，归一化坐标范围为 0–1000。规整文字层另有全文、逐行边界框和样式片段，保留布尔样式的 false。 | [OCR 复制、导出及恢复](../tests/seedream-layers-app-browser.test.mjs) · [5.5 官方教程](https://docs.volcengine.com/docs/ark/seedream-5-5?lang=zh) |
| 自动化入口 | 按已配置模型或接入点绑定版本公开字段。Agent 和 Canvas MCP 读取对应工作流的已选产物、图层和 OCR。 | [四版本字段、非法组合与工作流隔离](../tests/seedream-cross-entry.test.mjs) |

## 四款模型真实联调

2026-12-01 已对照北京区[模型清单](https://console.volcengine.com/ark/region%3Acn-beijing/docs/model-list)、[生命周期公告](https://docs.volcengine.com/docs/ark/model-deprecation-notice?lang=zh)、图片生成 API 和流式事件表。当前没有已开通的方舟 API 凭据。以下四项均待账号实测；本地模拟服务的结果单独登记在对应测试中。

| 版本 | 实网场景 | 要记录的成功证据 |
| --- | --- | --- |
| 4.0 | 开启组图与 stream，延迟终态期间查看首张图片 | 脱敏请求 ID、实际成员顺序、完成事件、用量和重开后的图片 |
| 5.0 Pro | 一张透明 PNG 做透明编辑；另一次对同一素材拆层 | 两次请求 ID、实际 RGBA 像素、底图与透明层坐标 |
| 5.0 Flash | 用该版本独立重复透明编辑与拆层 | 两次请求 ID、实际 RGBA 像素、底图与透明层坐标 |
| 5.5 | 从文字生成透明 PNG；对有规整文字的海报开启拆层和 OCR | 两次请求 ID、实际 Alpha、图层顺序、行坐标和样式值 |
