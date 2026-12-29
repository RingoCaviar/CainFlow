# 模型 API 验收规范

[实施计划](implementation.md) · [项目测试规则](../../testing.md)

## 修改请求库时如何验证

1. 按 [测试选择规则](../../testing.md) 预览本次修改会触发哪些用例。新增协议要给出独立样本，不能直接用生产编码器生成期望值。修复问题时先用原输入复现，保留回归用例。
2. [画布收发](../../../tests/canvas-api-wire-browser.test.mjs)在 Local 和静态 Web 各走 12 个场景。先比预览并确认未提交，再核对接收端的地址、鉴权、字段类型和原图字节，最后检查对话文字、下游图片像素或视频播放。另用下表中的视频样本核对各站点参数。模拟站点通过不代表账号权限、线上跨域或计费已验证。
3. [依赖检查](../../../tests/fixtures/model-api/check-boundaries.mjs)约束请求库和主要业务入口。命中旧平台调用时先核对用途，新增模型请求应走公共接口。不要为了让测试通过而扩大例外范围。
4. 接入同协议的新站点时先尝试现有配置。只有站点路径或字段名变化时，用下表的独立副本演练。保留原协议，验证新旧站点不会串用，撤销授权后不能发出请求。记录实际改动的配置数和业务文件数。

## 供应商切换集成验收

按[默认入口与停止条件](migration.md#默认入口与停止条件)核对每个入口。以下均使用隔离数据与虚构凭据，站点请求数不含本机配置、工作流保存和桥接通信。各样本独立统计。

| 场景 | 样本及判据 |
|---|---|
| A 从空配置到交付 | [设置与节点](../../../tests/model-provider-onboarding-app-browser.test.mjs)手填模型，配置对话、保留待补充的生图，搜索、重载，节点与助手各交付一次。换站后未填新密钥时零请求，补填后仅新站收到一次目录请求。[目录时序](../../../tests/provider-model-list-url.test.mjs)验证旧站迟到的响应不能覆盖当前列表 |
| A 三种布局和帮助 | [视频参数](../../../tests/provider-video-app-browser.test.mjs)核对节点摘要、浮层、停靠的模型、时长和焦点。OpenLux 用同一组[样本](../../../tests/fixtures/model-api/openlux-video.mjs)检查 Local 请求预览和提交、[Web 提交和播放](../../../tests/web-video-browser.test.mjs)及[已保存画布](../../../tests/model-media-bridges.test.mjs)的结果下载。[设置帮助](../../../tests/ux-ui-improvements-app-browser.test.mjs)在 320 像素宽检查无横向溢出 |
| B 两站协议差异 | [独立副本](../../../tests/provider-protocol-cutover.test.mjs)在测试进程将[虚构站点配置](../../../tests/fixtures/model-api/relay-copies.json)追加到已发布清单。重启后两站各一次，同名模型分别发送 model 和 engine，读取 choices 和 result.answers。缺失协议时零新增请求 |
| B 单次执行和任务恢复 | [专项工具](../../../tests/provider-creative-tools-app-browser.test.mjs)对照各阶段的预览、真实请求和保留成果。[精修故障](../../../tests/product-retouch-execution.test.mjs)开启自动重试，本地保存失败时分析、编辑和保存各一次。[组图](../../../tests/provider-image-groups-app-browser.test.mjs)和[视频](../../../tests/provider-video-app-browser.test.mjs)同时重启页面与服务，保留原索引、任务和资产 |
| B 入口与诊断 | [双站对照](../../../tests/model-provider-onboarding.test.mjs)从每个入口分别执行预设请求，核对桌面、Agent 和 Worker 的编码、用量和权限。[请求诊断](../../../tests/provider-request-diagnostics.test.mjs)用 5 次调用覆盖成功、限流、流中断、敏感回显和重定向，读取报告不增加请求 |
| C 中断与回退 | [读取失败](../../../tests/storage-documents.test.mjs)阻止把无效会话当成新安装。[混合旧库](../../../tests/provider-import-recovery.test.mjs)核对中断重入、局部损坏、工作流和后台标签的在途任务。[批量删除](../../../tests/model-provider-onboarding-app-browser.test.mjs)在真实删除后模拟协议升级，阻断首次写入后用启动恢复入口重载，核对删除记录与剩余站点，整个过程零上游请求 |

## OpenLux 可灵视频

按[入口和型号](openlux-video.md#可灵-kling)选择四个独立协议。普通图生与动作控制的内联图片前缀不同，Omni 需按角色编码数组。顶层字段映射无法直接处理数组中的结果地址，适配器统一解析原生状态、视频链接和顶层失败。

- [请求与错误](../../../tests/model-media-plan.test.mjs)覆盖型号、时长、声音、HDR、首尾帧、视频用途、动作素材、字段冲突和敏感内容。[任务恢复](../../../tests/model-media-tasks.test.mjs)检查同一型号切换协议后不会串到另一路径。
- [端口](../../../tests/generation-input-projection.test.mjs)和[画布操作](../../../tests/canvas-mcp-actions.test.mjs)核对可用输入、提示词、比例及不可编辑项。[已保存画布](../../../tests/model-media-bridges.test.mjs)核对同源结果和下载权限。
- [Local](../../../tests/provider-video-app-browser.test.mjs) 和 [Web](../../../tests/web-video-browser.test.mjs) 用 4.0 Flash 图生、原文件首帧、20 秒和 720p 复测。提示词留空或清空时应明确提示补填，不暴露文件名、不提交请求。填写后只创建一次任务并播放结果。[预检](../../../tests/video-prompt-preflight.test.mjs)另查清空输入框不会复用旧草稿。
- [共享样本](../../../tests/fixtures/model-api/openlux-video.mjs)分别使用 4.5 Preview 文生、3.0 图生、4.0 Flash Omni 和 2.6 动作控制。Local 与 Web 从空配置手动选择协议，比较脱敏预览与本机模拟站点收到的 JSON，检查匿名下载、节点和下游播放以及重启或刷新后不重复创建。模拟结果不证明账号权限或真实线路可用。

## OpenLux Seedream 5.0 Pro 协议核对

2026-12-28 核对 [OpenLux 中文契约](https://doc.openlux.ai/reference/volc/api/v3/images/generations)和[英文契约](https://doc.openlux.ai/en/reference/volc/api/v3/images/generations)，仅适用于 `doubao-seedream-5-0-pro-260628` 的指定接口。下表对照[人工样本](../../../tests/fixtures/model-api/openlux-seedream.mjs)和选择 [OpenAI Images v1](../../../js/features/model-api/protocols/openai/images.json) 时的实际出站请求。不能据此断言用户原请求遭拒的具体原因。

| 核对项 | OpenLux 文档 | CainFlow 已发布的 OpenAI Images v1 |
|---|---|---|
| 文生图 | POST `/api/v3/images/generations`，JSON，无图像字段 | POST `/v1/images/generations`，JSON，无图像字段 |
| 单图、多图 | 同文生图路径和编码，`image` 为单个 URL 或 URL 数组。也可改用 `images` | POST `/v1/images/edits`，multipart 文件，分别用 `image` 和 `image[]` |
| 数量、尺寸 | `n` 为整数，通常 1，支持 2048x2048 | 两种请求均发 1 和 2048x2048，表单中数字转为字符串 |
| 质量、返回形态 | 未列出 `quality`。`response_format` 可选 `url` 或 `b64_json`，分别要求链接或 Base64 内容 | 设置 `quality=high` 时两种请求都保留质量、移除显式返回格式。文生图设为 `standard` 时保留 `b64_json` |

结论是新增独立可选协议，保持已有选择不变。仅改路径无法使参考图按契约编码。使用明确授权的 URL 输入，省略未列出的质量字段，独立选择响应交付方式。文档没有说明 Base64 参考图、精确张数上限、未指定格式的默认响应、响应完整结构或未列字段的拒绝行为，这些均未实测。不能把本机图片自动上传到公共站点来获取 URL。

在「供应商与模型」填写站点根地址，为该模型的生图用途选择「OpenLux Seedream 5.0 Pro · URL 参考图」。[协议定义](../../../js/features/model-api/protocols/openai/copies.json)使用 `url-json`，文生图与参考图共用一个地址。客户端按文档约十张的说明最多发送 10 张 HTTP(S) 参考图，保留顺序。仅使用表内尺寸，建议选择 1K 或 2K 正方形。未选尺寸时上游可能按较高档位计费。遮罩、本机图片与内联参考图在发送前停止。输出可选 `url` 或 `b64_json`，不更改已有协议的交付方式。

2026-12-28 离线验收范围为 [双站点及 MCP](../../../tests/model-provider-onboarding.test.mjs)和[画布及内置 Agent](../../../tests/prompt-agent-canvas-app-browser.test.mjs)。在 Agent 中需明确选择场景里的 URL 参考图，应用和运行时都会[复核原链接](../../../tests/prompt-agent-reference-inputs.test.mjs)。响应仅用合成的 `data[0].url` 与 `data[0].b64_json` 验证现有解析兼容性。没有调用真实上游，未确认线上响应封装。

在 Windows 执行 `node --test --test-name-pattern=OpenLux tests/model-provider-onboarding.test.mjs`。该用例从供应商配置经生图计划和本机网关发送四次请求，回环服务记录路径、格式和内容。凭据、读取的图片和服务响应均为测试数据，未向 OpenLux 发起生成请求。

## 供应商引导验收

[协议目录](../../../js/features/model-api/protocols/README.md)内的副本可改变相对路径、认证方式、请求字段名和结果路径。使用 [模型运行时样本](../../../tests/model-runtime.test.mjs)验证独立副本、无效定义和错误脱敏。使用 [媒体计划样本](../../../tests/model-media-plan.test.mjs)核对不再支持的显式质量和原默认值。两台本地服务在重启前均不接收生成请求。重启后甲站拒绝 10 秒，改成 5 秒再提交，乙站接受 10 秒，两站各轮询一次并各生成一张模拟图片，共七次请求。浏览器另行在开启自动重试时核对一次拒绝只提交一次。模拟服务仅验证路由、参数和状态，不代表真实上游的可用性或计费行为。

[隔离浏览器用例](../../../tests/model-provider-onboarding-app-browser.test.mjs)从空配置开始，使用本机模拟列表和虚构密钥。保存和取消不访问上游，跨搜索选择多项，确认后重启核对部署、密钥脱敏和更换。另测手填模型的供应商来源、批量删除影响及取消。[网关用例](../../../tests/test_model_gateway.py)核对目录授权的版本、供应商、同源限制和撤销。

在[配置导入用例](../../../tests/model-cutover.test.mjs)中保留未完成任务，再以已交付状态重启。核对只补导延后的供应商、已完成站点授权版本不变、重复导入不写入。用同一地址的两个生图协议核对认证和响应字段相互独立。删除媒体授权后，设置应指出缺项，节点、Agent 和已保存画布均不再提供该选择。

在[浏览器用例](../../../tests/model-provider-onboarding-app-browser.test.mjs)中逐次等待对话协议保存，切回原协议后重启核对。批量删除先取消，再模拟会话写入失败并重试，核对另一个同名模型与原节点归属。在[任务恢复用例](../../../tests/model-media-tasks.test.mjs)中让两个协议复用轮询地址，验证只锁定原协议的授权版本。

## L0 同协议供应商接入验收

两台[本机模拟服务](../../../tests/fixtures/model-api/relay.mjs)使用不同端口、路径和虚构凭据。新建模型在各自供应商下独立保存，上游 ID 可以相同。兼容用例同时保留旧多站绑定样本。

1. 在「设置 → 供应商与模型」添加两家供应商。分别添加相同原始 ID 的模型，启用对话并选择协议。检查显示名、站点、所选能力和原始 ID。
2. [浏览器用例](../../../tests/model-provider-onboarding-app-browser.test.mjs)从空配置开始，验证失焦保存、手填、目录选择、重启和单次调用。验证查看密钥的桌面权限和临时显示，不在日志中输出密钥。
3. [跨入口用例](../../../tests/model-provider-onboarding.test.mjs)重启隔离后端，分别用完整 JSON 与 SSE 执行文本、Agent 和已保存画布。每种模式各 3 次请求。文本和 MCP 请求体与预览一致，正文及用量相同。Agent 返回经过解析的相同消息。MCP 从桌面已保存的文本节点读取绑定，`edit_canvas` 的显式模型选择仅适用于生图步骤。
4. 预览后撤销新供应商的授权，三个入口都应失败，两台上游均无新增请求。手动选择原供应商仍能成功。[旧异步图片任务](../../../tests/image-async-resume-app-browser.test.mjs)另行验证协议下架后，切换供应商仍保留原任务和图片，既不查询也不重新提交。

使用下列命令单独复验新增用例。需要 Windows 本机凭据保护、项目 Python 环境和 Chromium。测试不读取个人会话，不调用真实供应商。

```text
node scripts/run-tests.mjs --mode daily --python .venv/Scripts/python.exe --changed tests/model-provider-onboarding.test.mjs --changed tests/model-provider-onboarding-app-browser.test.mjs
```

## 阶段 8 的媒体验收

2026-12-21 在 Windows 工作区按 #019 至 #021 的影响范围定向验证。使用隔离工作流、虚构凭据、模拟传输和本机回环服务。未运行全量发布回归，未调用付费接口。

| 入口 | 离线证据 |
|---|---|
| 输入、尺寸和上传 | [媒体计划](../../../tests/model-media-plan.test.mjs)验证角色、限额、版本和转换许可。[桥接](../../../tests/model-media-bridges.test.mjs)比对画布与已保存工作流的上传内容。[供应商切换](../../../tests/model-media-app-browser.test.mjs)检查端口、连线和草稿 |
| 结果交付 | [交付恢复](../../../tests/model-media-results.test.mjs)覆盖缺失索引、最低成功数、保存和发布失败。[组图重开](../../../tests/seedream-group-app-browser.test.mjs)验证中断后仍可查看正式结果和历史 |
| 任务恢复 | [任务与预算](../../../tests/model-media-tasks.test.mjs)覆盖失效授权、排队取消、429、过期地址和交付重试。[旧异步图片任务](../../../tests/image-async-resume-app-browser.test.mjs)验证协议下架后无法继续轮询，任务记录和已保存的原图仍可读取。[后台执行](../../../tests/test_canvas_mcp_bridge.py)在第一次轮询时检查已落盘的任务，并核对交付后的资产 |

定向合并复测使用 `node --test` 运行 35 个 fast 和 integration 文件，通过 299 项，耗时 3.80 秒。浏览器以 `node --test --test-concurrency=1` 运行 model-media、seedream-group、image-async-resume 和 agent-typed-media-plans 四个 app-browser 文件，通过 6 项，耗时 62.69 秒。Python 使用 `-m unittest -q` 运行 tests.test_model_gateway、tests.test_model_bridges、tests.test_canvas_mcp_app_data 和 tests.test_canvas_mcp_bridge，通过 51 项，耗时 26.72 秒。测试清单 dry-run 无未登记文件。

初测发现纯文本视频预览输入缺省、供应商限制在归一化时丢失、组图进度与异步任务绑定未投影到可见画布。另修正了业务层依赖和后台视频保存失败用例，分别检查任务检查点与正式交付。复测通过。真实中转上传、上游限流和远程取消仍需供应商单独验证。

## 阶段 7 的退出验收

[入口与证据、性能基线和复测记录](stage7.md)覆盖首阶段清单。真实供应商验证独立记录。

## 阶段 6 的隔离验证

- [能力库](../../../tests/model-library.test.mjs)覆盖同 ID 内容比较、另存引用、三方合并、独立展平、依赖损坏和只读格式。[设置集成](../../../tests/model-library-integration.test.mjs)验证失败回滚与撤销。
- [迁移集成](../../../tests/model-cutover.test.mjs)覆盖提交中断、备份恢复、过期预检、问题隔离和工作流按需读取。[本机网关](../../../tests/test_model_gateway.py)覆盖加密存储、重复暂存、事务中断与授权撤销。
- [浏览器](../../../tests/model-library-app-browser.test.mjs)验证高级字段、表单、保存和撤销。实际 DPAPI 和会话落盘用例在 Windows 的临时目录中运行，使用虚构凭据。

## 阶段 5 的隔离验证

- [文本与辅助入口](../../../tests/model-runtime.test.mjs)和[浏览器](../../../tests/model-runtime-app-browser.test.mjs)核对档位、部署草稿、请求体、临时输出和授权变更。
- [Agent](../../../tests/model-runtime-agent.test.mjs)验证搜索证据和操作权限。[画布](../../../tests/model-runtime-canvas.test.mjs)与[真实 Worker 桥接](../../../tests/test_model_bridges.py)验证已保存工作流和凭据边界。
- [操作授权](../../../tests/model-runtime-access.test.mjs)和[网关](../../../tests/test_model_gateway.py)验证拉取、显式测试、Multipart、原任务轮询和下载。所有上游均使用模拟响应或回环服务。

## 通过什么证明扩展成本

按 [ADR 0039](../../adr/0039-provider-first-api.md) 验证新配置。旧独立部署继续使用下文阶段 4 的契约用例。退出旧路径后同时验证[设置及升级](../../../tests/model-provider-onboarding-app-browser.test.mjs)、[协议缺失](../../../tests/fetched-model-protocol.test.mjs)、[覆盖文件只读](../../../tests/test_protocol_routes.py)、[旧目录桥接停用](../../../tests/test_model_bridges.py)和[原任务恢复](../../../tests/provider-video-app-browser.test.mjs)。每次清理后重新运行本文 A、B、C 三类，单独记录未实测范围。

| 级别 | 允许改动 | 离线反例及断言 |
|---|---|---|
| L0 同协议供应商 | 仅供应商、授权端点和部署数据 | 新中转站使用非标准路径与不含 GPT 的别名。文本、Agent、MCP 不新增枚举或应用代码，完整及流式结果一致 |
| L1 新模型或同名部署 | 在各供应商下添加原始模型 ID 并按用途选协议 | 两个站点可有同名模型。协议决定控件、参数和预览。失效、删除和重启均不换站 |
| L2 已有适配器可表达的差异 | 仅[协议文件和样本](../../../js/features/model-api/protocols/README.md) | 改相对路径、认证方式或请求与响应字段映射。核对双站点实发内容和重复字段拒绝，无逐模型判断 |
| L3 新协议族 | 适配器、注册、配置、测试样本及说明 | 仅测试注册虚构协议，以 engine、turns、speaker、segments 和 fragment、finished 替代现有字段。不得改业务、聚合器或通用传输 |
| L4 新语义或传输 | 先提交无法表达的具体案例和必要的核心变化 | 例如真正的双向实时交互。不得借口“供应商特殊”跳过分类 |

同名部署复用基础配置。官方与两个中转站的图片能力分别支持、支持、不支持，搜索分别支持、不支持、未知，思考档位数 3、2、3，输出上限 32768、8192、16384。切换后验证来源解释、草稿恢复、覆盖隔离和失效不改道。

## 阶段 4 的实际扩展改动

| 级别 | 本次实际改动 | 可复验的结果 |
|---|---|---|
| L0 | [闭环样本](../../../tests/model-api-chat-loop.test.mjs)增加第二个 providerId、非标准路径、授权目标和部署别名 | 复用相同协议 ID，捕获请求与预览一致，单字节拆包与 JSON 结果一致 |
| L1 | [扩展用例](../../../tests/model-api-extension.test.mjs)增加 Profile、部署绑定及三组能力覆盖 | 验证图片可用性、思考档位、16384 上限、温度禁用、连线冲突与草稿隔离。控件布局留在阶段 5 验收 |
| L2 | [Chat 适配器](../../../js/features/model-api/adapters/chat.js)支持受控 tokenField 选择，[方舟映射](../../../js/features/model-api/adapters/ark.js)处理媒体与思考差异，配置通过端点 encoding 传递 | 更换 tokenField 只改变一个字段。禁止映射到模型、消息、流开关或温度。方舟文件 ID 只能填入声明位置 |
| L3 | 增加[测试协议兼开发模板](../../../tests/fixtures/model-api/fiction.mjs)，通过测试中的 adapters 参数注入，并增加共享样本、依赖测试和本文说明 | 使用 engine、turns、speaker、segments 及 fragment、finished 跑通。移除注入即报告 missing_adapter。[生产注册表](../../../js/features/model-api/adapters/catalog.js)不含测试协议 |

### 开发模板使用方法

1. 从测试模板复制 encode 和 decode 到新协议文件。先列出可表达的语义，通过 unsupported 返回无法编码的字段。不要把未知参数直接展开进正文。
2. 在隔离目录配置协议 ID、可编码能力、端点和部署，在测试中传入同 ID 的适配器。先验证预览、完整响应和单字节分帧，然后增加协议自己的错误、截断、工具、搜索及用量样本。
3. decode 逐项产出标准事件，身份和顺序由公共入口补齐。协议结束条件未满足时直接结束迭代，客户端标记中断。不得依赖 EOF 猜测成功。
4. 正式接入才修改内置注册表。用 `node --test tests/model-api-*.test.mjs` 复验。[边界检查](../../../tests/fixtures/model-api/check-boundaries.mjs)通过 Node 模块解析器读取静态依赖，不执行待检模块。对字面量动态导入、裸网络调用、认证拼装、原始响应和供应商分支另做词法检查，覆盖常见写法，不提供任意动态代码的安全保证。

## 测试面与样本

在 `tests/fixtures/model-api/` 按协议族存放人工或明确脱敏的统一输入、预期编码、JSON、SSE、错误、标准事件与最终结果。仅在测试注册虚构协议，禁止自动捕获真实对话。Mock Transport 支持随机拆包、延迟、限流和取消，可复现样本注明种子。任何契约测试都不得暗中访问付费接口。

- 每个适配器验证指令、多轮角色、附件顺序、等价输出、工具分片、引用与用量、结构化校验、异常和拒绝。不支持的能力验证明确拒绝。
- 真实公共入口对照浏览器和 MCP Worker。相同业务输入及固定响应下比较部署、端点、能力、参数、编码、聚合值、分类和用量。单列指令、上下文、交付要求、时间、ID、展示与授权差异。
- 文本节点检查输入、实时展示和下游提交。Agent 分别验证普通对话、联网、操作授权、视觉评审图片顺序和压缩引用。电商套图、商品精修、视觉风格验证各自方案、预览和多模态输入。
- 比较预览与捕获请求的模型、端点、方法、消息顺序、参数与工具。仅放行声明过的凭据、上传和动态值差异。对照 UTF-8 跨块、重复事件、尾部用量、无终止信号、首字前超时、部分输出取消和 429。检查实际尝试次数和恢复不重发。
- 结构检查覆盖业务导入具体适配器、原始响应访问、供应商名分支、认证拼装、裸网络调用、适配器依赖 UI、传输依赖模型、配置脚本和缺失测试登记。使用依赖或结构规则，避免仅凭字符串判错。

日常按 `scripts/test-groups.json` 登记 fast 契约、integration 双桥接、browser 控件和 python 网关测试。配置改动验继承、覆盖和模板，协议改动验契约，公共 IR 改动验所有受影响入口，迁移验重入、故障和恢复。发布和主要工作流按项目规定显式回归。

## 性能目标与校准方法

固定设备、运行时、样本规模、预热、并发和重复次数，留存基线、P95 与异常记录。网络及上游推理单列。普通请求解析编码 P95 ≤ 10 ms，缓存能力解析 P95 ≤ 2 ms，加载 1000 份配置 ≤ 500 ms，聚合 10000 个文本事件 ≤ 200 ms，流式刷新每秒最多约 30 次。连续取消与重建不得持续积累内存、监听器和连接。实测后记录超时、缓冲、单事件限制与阻断阈值，示例数值不直接作为合入门槛。

有限缓存展开配置、已验证 Schema、端点基础能力、静态参数与注册信息。按版本和依赖失效，禁用缓存结果必须一致。默认不缓存请求、密钥、原始响应、动态画布、附件或权限相关计划。

## 首阶段交付检查

- [x] Chat、Responses、Google、方舟兼容路径和中转站完成适配，虚构协议通过扩展边界检查。Anthropic 留待独立接入。
- [x] 所有文本入口经公共接口执行，跨入口、取消、搜索、工具、结构化输出和迁移恢复均有证据。
- [x] L0、L1 零应用代码变更，L3 不改通用核心。适配器模板、开发说明、架构文档和领域术语同步。
- [x] 旧文本执行路径和临时开关移除。历史成果可读，密钥不下发，图片与视频认证及存量功能无回归。
- [x] 记录已选测试、基线、原始失败、复测结果和校准性能。离线通过才标 contract-verified。只有明确授权并实际验证才标 provider-verified，注明时间、供应商、部署、端点和覆盖范围。
