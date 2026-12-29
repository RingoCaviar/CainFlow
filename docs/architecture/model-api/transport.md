# 统一传输

[总览](README.md) · [执行策略](execution.md) · [媒体准备](media-tasks.md)

## 网页跨域访问

模型目录、对话、生成、任务查询和下载分别按各自的目标地址校验。供应商需要允许网页的源（协议、主机、端口）、对应的 GET 或 POST，以及预检中列出的认证头和 Content-Type。模型列表连接失败时，弹窗显示需要核对的网页源。临时结果由其他域名托管时，文件站也需要允许该源读取结果。请求不携带浏览器 Cookie 或 Referer，临时下载不转发供应商认证头。

浏览器报告连接失败时，网络中断、重定向和跨域限制可能表现相同。先检查地址、网络和跨域设置。创建请求状态不明时先核实是否已计费。图片下载中断可在原页重新下载，视频查询或下载中断应恢复原任务。只有用户明确重试时才继续相应阶段。

Local 桌面和 Python 浏览器模式通过本机服务读取协议返回的公网 HTTPS 视频临时地址。服务逐跳校验公网地址和 TLS，不附带供应商凭据，不记录临时地址。回环地址仍由浏览器读取。纯静态 Web 仍需文件站允许跨域读取。两端按文件头识别视频类型，下载中断时沿用原任务查询。需要授权的固定下载端点继续走模型网关或网页授权。

部分 TUN 代理会为域名分配 `198.18.0.0/15` 虚拟地址。仅视频临时下载在 HTTPS 默认端口对域名启用兼容检查。目标解析结果须全部位于该地址段，且随机的 `.invalid.` 域名必须独立解析到该段的不同地址。连接固定解析结果，按原域名校验证书。直接传入保留 IP、混合私网结果和未确认的虚拟地址仍会被拒绝。

用 `node --test --test-concurrency=1 tests/web-provider-browser.test.mjs tests/web-chat-browser.test.mjs tests/web-image-browser.test.mjs tests/web-video-browser.test.mjs` 通过隔离的跨源服务检查拒绝、恢复、保存及授权边界。

## 网页直连图片

静态站点使用已选协议的媒体计划，页面授权只允许计划绑定的创建、查询和下载目标。经现有网关传输的本机请求无法在静态站点运行，因此复用传输分帧和限额，在浏览器按授权的地址与方法发送 JSON 或 multipart。浏览器不能可靠判断跨域失败时请求是否已送达，创建操作不自动重发。临时图片链接通过不带供应商密钥或站点凭据的跨域请求读取，禁止重定向和代理回退。

生成前复验站点原件目录可写性。仅当原件核验和工作流媒体写入完成后才发布成功。当前页的失败成员可以「重新下载」或「重新保存」，只恢复中断阶段。刷新后不再持有临时下载链接或未保存的字节，需核对供应商与目录历史。运行 `node --test tests/web-image-browser.test.mjs` 验证隔离图生图、下游复用、拒绝与恢复。

## 网页直连对话

网页没有本机网关。默认在当前浏览器的站点专用 IndexedDB 中记住授权，使用 AES-GCM 和不可导出的 CryptoKey 保存密钥和目标，绑定供应商 ID、服务地址和授权版本。密钥不进入工作流、会话文档或配置导出。密文和 CryptoKey 同处一个源，同源脚本和使用同一浏览器配置的人仍能使用授权。共用设备可取消勾选，此时移除已存授权，仅保留本页使用权。更换服务地址须重新填写密钥。恢复授权不触发上游请求，手动获取模型列表需供应商允许跨域请求。

文本工作流使用页面内授权，一次尝试只向已核对的供应商、部署、端点、协议及授权版本发送一次请求。仅支持 HTTPS 和本机回环 HTTP。拒绝 URL 密钥和重定向，不随请求附带浏览器 Cookie。浏览器可能无法区分预检拒绝和响应丢失，提示核对上游，禁止自动重发。等待首个正文增量最多 30 秒，心跳不重置时钟。总时间受计划和剩余预算约束。停止会取消本次读取，无法保证上游停止计费。

## Local 的一次尝试

浏览器与内置 Agent 使用 HTTP Bridge，已保存画布的 Node Worker 使用 RPC Bridge。桥接只传数据和取消信号，共用传输客户端与 Python 网关。模型请求统一由网关对外发送。普通 UI 或本地文件读取无需走此入口。

1. Resolver 和适配器离线生成不可变 Request Plan，冻结输入及版本、部署、端点、协议、操作、方法、参数、编码、准备步骤、预期格式和超时策略。预览不联网、不上传。输入或相关配置变化使独立预览失效。
2. 执行只填预先声明的动态位置，如已授权上传的文件 ID、临时资源地址及凭据引用。校验资产版本。禁止借绑定更改业务输入、参数、协议、部署或外发范围。运行中使用原快照，版本无法核实则明确失败。
3. 专用传输请求传递执行、请求和尝试 ID、计划版本、部署及端点引用、方法、编码正文、响应模式和剩余预算。网关根据受信配置解析目标，验证授权、网络限制和允许的头，再插入凭据。客户端不能把任意 URL 与已存凭据组合。重定向不得扩大授权范围。
4. 网关通过现有代理策略连接上游，转发状态、允许的响应头和原始字节。客户端按背压读取有界数据，输出完整响应或异步帧。Transport 每次只执行一次。
5. 取消从 AbortSignal 传至桥接，网关按 attemptId 尽力关闭上游。发送前取消不外发，等待和读取中取消清理资源，迟到帧不再投递。连接关闭不保证停止远程计费。

## 凭据和诊断

后端保存、替换和清除凭据。设置中默认打码，用户主动查看或复制时才按当前供应商、目录目标和版本读取。能操作已打开桌面应用的人也能主动查看密钥。Worker 无此权限。支持 Bearer、自定义 Header Key、Query Key、静态附加头和无认证，复杂签名用受控实现。限制认证头覆盖。密钥不得进入 URL 诊断、错误详情、快照、导出包、Worker 或预览。

默认仅记录关联标识、模型、供应商、端点选择理由、HTTP 状态、耗时、字节数、已知用量与错误分类。详细诊断按需启用，样本脱敏、截断并遵守容量限制。业务对话与资产历史单独保存。

## 传输接入与操作授权

浏览器使用 `createModelTransport(createHttpBridge())`，Worker 在已保存画布执行范围内使用 `createModelTransport(createRpcBridge(rpc))`。两个工厂由[公共入口](../../../js/features/model-api/index.js)导出。

1. 本机 HTTP POST `/api/model/bridge` 遵守桌面会话策略并检查本机同源 Origin。消息为 `{ action, data }`。仅桌面通道接受 stageMigration、revealProviderKey、prepare、status、revoke。保存连接和启动导入用 stageMigration 暂存受保护凭据，随会话一起提交。查看或复制使用 revealProviderKey。独立部署的 prepare 提交 grant 和预期旧版本 expected，首次为 0。grant 包含 deploymentId、providerId、endpointId、protocolId、url，可含 auth、headers 和幂等开关 idempotency。状态只返回 authorized 与 version。变更目标必须显式提交新授权。
2. 目标版本写入 `authorization.targets[].version`。网关不接受客户端指定出站 URL 或认证头。凭据只允许发往 HTTPS 或回环 HTTP。Windows 使用当前用户 DPAPI 保护 SQLite 中的授权内容。其他系统缺少保护实现时拒绝保存。prepare 验证本地写入，不清除旧数据。
3. HTTP 和 RPC 的 modelBridge 共用 open、read、cancel。调用 `await transport.open(plan, attempt)` 后先检查 status 或调用 requireSuccess，再按 mode 消费 json()、events() 或 bytes()，只读一次。在 finally 调用 close()。每次 read 最多取 32 KiB。结束标记由适配器判定。
4. 默认文本响应上限为 16 MiB，bytes 模式为 256 MiB，显式 maxBytes 对两者均生效。SSE 单事件限 1 Mi 个 UTF-16 代码单元。连接、响应头和空闲上限分别为 15、60、45 秒，单次总时长取剩余预算与 30 分钟的较小值。测试通过 `createMockTransport(reply)` 注入原始字节块。

[设置和媒体入口](../../../js/features/execution/provider-access.js)通过 `provider.modelAccess.targets[]` 引用授权。各项包含 deploymentId、endpointId、protocolId、url、version 和 operation。相同操作与地址必须唯一匹配。后端按授权核对操作和方法，省略 operation 仅允许 chat。Worker 禁止管理授权、读取密钥和拉取模型。所有通道均拒绝旧的协议探测操作。

未迁移的本机会话由[后端](../../../backend/services/legacy_model_access.py)将旧密钥替换为进程内引用。引用绑定供应商、地址和旧密钥。保存时在事务内核对原记录，失效引用不能覆盖新值。旧媒体只能在原协议、主机和端口解析该引用，禁止携带凭据重定向。更换地址需重新提供凭据。启动导入时后端核对目标并将凭据转入受保护存储。引用不可跨进程使用，也不能用作模型列表或文本部署授权。模型列表统一走下表的 models 操作，旧目录桥接和协议测试操作已移除。

| operation | 方法 | 允许的输入 |
|---|---|---|
| models | GET | 已授权地址，可附 pageToken |
| create | POST | JSON 或保留原顺序和重复字段的 Multipart，含边界的 Multipart 编码前最多 12 MiB |
| upload | POST | 独立授权的固定地址。当前图片附件中转编码使用 JSON，返回 fileUri 和可选的 expiresAt |
| poll、download | GET | 固定地址，或路径中独占一段的 `{taskId}` 模板 |

动态下载地址未匹配授权时停止。禁止将创建任务的凭据自动转发到其他下载域名。

实现与验证见[凭据存储](../../../backend/services/model_credentials.py)、[网关](../../../backend/services/model_gateway.py)、[桥接](../../../backend/routes/model_routes.py)和[传输测试](../../../tests/model-api-transport.test.mjs)。

## 请求诊断与导出

在「设置 → 常规设置 → 高级 → 导出模型请求诊断」下载 JSON。后端按开始顺序在内存保留最近 100 次已进入网关的尝试，包含桌面 HTTP 和已保存画布 Worker RPC。重启后端或清空全部诊断记录会清除缓存。旧媒体代理、请求进入网关前的校验错误和历史请求没有这份记录。

排查时先按 `executionId` 找到同一次执行，再按 `requestId` 区分逻辑请求，按 `attemptId` 区分尝试。同批同步生图可有多个逻辑请求。关联标识是进程内稳定的代号，重启后不可比对。上游返回符合格式且通过凭据检查的 `x-request-id` 或 `x-tt-logid` 时，`upstreamId` 可用于向供应商查单。

`attemptNumber` 从 1 开始，按同一执行和逻辑请求在缓存中的尝试依次递增。如果之前的记录已全部清除或淘汰，计数从 1 重新开始。轮询与下载带有远程任务 ID 时，`taskId` 是按供应商、部署和协议隔离的代号。创建时尚未取得远程 ID，通过 `executionId` 查找同一批的后续请求。

| 字段 | 如何解读 |
|---|---|
| `phase`、`durationsMs` | 网关最后阶段与各段耗时。connect 含本地授权检查和连接建立，send 为发送，headers 为等待完整响应头，receive 从取得响应头到结束，包含读取方等待。单位为毫秒。 |
| `limitsMs`、`receivedBytes` | 本次连接、响应头、空闲和总预算，以及网关收到的响应体字节数。总预算仍可提前结束某段等待。 |
| `delivery`、`billingRisk` | not_sent 尚未发送，possibly_sent 已开始发送，response_received 已收到响应头。chat 和 create 一旦开始发送就标为 possible，实际计费以供应商记录为准。 |
| `transport`、`status`、`reason`、`osError` | 传输结果、HTTP 状态、已知异常类别和系统错误号。收到流结束事件后主动关闭读端可显示 reader_closed。 |
| `parse`、`save`、`result` | 客户端观测到的解析与保存耗时、结果及综合分类。文本解析扣除读取和事件发布等待，图片可多次保存并累计耗时。流式处理可能与接收重叠。null 表示未观测，ok 仅覆盖已观测步骤。 |
| `errorSource`、`parse.code` | 已确认的失败来源包括 upstream、gateway、transport、parse 和 save。无失败或无法确定时为 null。解析失败可附已知错误码，如 missing_terminal 表示没有收到协议要求的终止信号。 |

例如 `phase=headers`、`result=disconnected`、`delivery=possibly_sent` 表示在读到响应头前断连。此时无法确认供应商是否接单，先核对上游记录，避免盲目重复提交。若是 `result=save_failed`，先检查本地存储和已保留的产物。

仅桌面同源通道可通过 `modelReport` 获取报告。客户端通过 `diagnosticStage` 回传当前通道所持句柄对应的阶段、耗时和结果，失败不影响模型调用。缓存不接收正文、附件、URL、任意请求头或原始异常消息。诊断不参与重试、计费或路由决策。

## 编解码与完成条件

| 输入 | 客户端 | 协议适配器 |
|---|---|---|
| JSON | 按预期格式读取，有限识别明确的格式偏差 | 提取结果和错误，包括 HTTP 200 错误对象 |
| SSE | 增量解码 UTF-8，处理跨块字符、换行与多行 data，过滤心跳注释，保留 event、id 和 data 字符串 | 解读 JSON、事件、结束标记和供应商错误。只有协议明确允许时正常 EOF 才算完成 |
| Multipart | 保持重复字段、文件及顺序，负责传输封装 | 决定字段名、角色映射和预上传要求 |
| Binary | 有界读取，大文件优先写入资产存储 | 指明结果类型与可接受格式 |

遇到未知格式、超限事件或损坏的重要内容须明确失败。不得猜修。缺必需结束标记按中断处理。NDJSON、WebSocket 和双向实时流留待新需求评估。

网关管理连接、首字节、空闲和单次总超时，数据到达只刷新空闲时钟。客户端识别桥接失联，执行层管理整体截止时间，逐层传递剩余预算。按文本、媒体实测缓冲区和事件上限。传输错误区分 DNS、连接、四种超时、HTTP、无效响应、断连和取消，同时提供送达状态、是否已有响应头或部分数据及重试提示。

网关默认连接上限 15 秒，首字节 60 秒，读取空闲 45 秒。同步生图可能等到图片生成后才返回响应头，因此[图片请求计划](../../../js/features/execution/image-request-plan.js)为同步生成、参考图编辑和同步组图指定 180 秒的首字节预算。仅允许 `bytes` 模式的 `create` 在桥接包顶层携带正整数 `firstByteTimeoutMs`，最大 180000 毫秒，不写入上游请求体。单次总预算和显式更短的网关上限仍然有效。

HTTP 与 RPC 只在 `open` 阶段为上述请求预留连接和桥接时间，默认上限 210 秒。普通打开和逐块读取仍为 95 秒。桥接受显式上限和单次预算加 1 秒回传时间约束。文本、异步任务创建、上传、轮询和下载均沿用原策略。超时或断连后若请求可能已送达，不自动重新生成。
