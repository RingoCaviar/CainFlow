# 火山方舟 Seedream 单图生成字段对照

画布的生图节点、内置 Agent 和已保存工作流的 Canvas MCP 运行共用图片请求计划。下表记录 2026-12-01 规格所选的北京区模型。方舟配置使用供应商基址及 API Key，接入点另选底层版本。[图片生成 API](https://console.volcengine.com/ark/region%3Acn-beijing/docs/image-generation-api) · [图像创作教程](https://console.volcengine.com/ark/region%3Acn-beijing/docs/image-generation-tutorial)

| 模型 ID | 参考图上限 | 尺寸档位 | 自定义总像素上限 | 输出文件 | 提示词优化 |
| --- | ---: | --- | ---: | --- | --- |
| `doubao-seedream-4-0-260415`、`doubao-seedream-4-0-20260415` | 14 | 1K、2K、4K | 16,777,216 | JPEG | standard、fast |
| `doubao-seedream-5-0-pro-260628` | 10 | 1K、1.5K、2K | 4,624,220 | JPEG（默认）、PNG | standard、fast |
| `doubao-seedream-5-0-flash-260915` | 10 | 1K、1.5K、2K | 4,624,220 | JPEG（默认）、PNG | standard |
| `doubao-seedream-5-5-261028` | 10 | 1K、1.5K、2K | 8,294,400 | PNG（默认）、JPEG | standard |

| 控件或来源 | 请求预览及出站 JSON | 使用方与定向验证 |
| --- | --- | --- |
| 供应商地址、密钥 | `POST /api/v3/images/generations`，执行时添加 Bearer 请求头 | 浏览器测试的本地 HTTP 服务断言方法、路径、鉴权。打开画布时收到零个请求 |
| 模型设置、接入点底层版本 | `model` 保留所选 ID；绑定版本决定节点和 Agent 显示的选项 | 请求测试覆盖两个 4.0 ID、三款 5.x 和专属接入点；迁移预检核对已有节点尺寸与连线 |
| 提示词、参考图连线顺序 | `prompt`；无图省略 `image`，单图为字符串，多图为有序数组 | 请求测试覆盖 URL、带 MIME 的 Base64、损坏数据和数量边界；浏览器中第一张产物进入下一个生图节点 |
| 分辨率、自定义宽高 | `size` 为档位或 `宽x高`；自定义至少 921,600 像素，宽高比及其倒数均不超过 16 | 请求测试逐模型核对档位、宽画幅、5.5 的 3840×2160 及超限拒绝 |
| 返回格式、图片格式 | `response_format` 选择 url 或 b64_json；5.x 的 `output_format` 选择 png 或 jpeg | 保存工作流测试下载 URL 产物供下游预览，浏览器测试将 Base64 存为本地媒体再重开 |
| 水印、提示词优化 | `watermark` 为布尔值；`optimize_prompt_options.mode` 取决于版本。空选项省略字段 | 请求测试核对缺省、显式 false 和未获支持的 fast |
| 5.x 终端用户标识 | `safety_identifier` 由节点参数提供，最长 64 个字符 | 与普通请求参数共用预览和编码路径 |
| 方舟响应及响应头 | `data[0].url` 或 `data[0].b64_json` 进入媒体库；实际返回的 model、created、size、output_format、background、usage、safety_identifier 和请求标识按产物保存 | 浏览器和 Canvas MCP 测试核对重开后的媒体与诊断信息，失败复跑保留前次产物 |

相关用例在 [请求与模型边界](../tests/openai-reference-image-request.test.mjs)、[画布到模拟方舟的端到端测试](../tests/seedream-app-browser.test.mjs) 和 [Canvas MCP 保存工作流测试](../tests/saved-canvas-execution.test.mjs)。组图与流式、标记编辑与透明图、拆层与 OCR 和四模型实网验收由各自的后续任务跟踪。
