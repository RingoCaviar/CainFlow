# 协议适配与路由

[总览](README.md) · [参数解析](model-profiles.md) · [响应契约](unified-ir.md)

## 选路

供应商下的模型按所选用途绑定一份[内置协议](../../../js/features/model-api/protocols/README.md)。绑定失效或参数无法表示时提示用户修复。以下多端点规则仅适用于原有独立部署。

逻辑模型有序绑定一个或多个部署。每个部署属于一个供应商，保存原样发送的 upstreamModelId、profileId、允许的端点顺序和默认端点。供应商列表顺序不改变已有模型绑定优先级。端点对应明确协议和地址。基础地址按模板展开，关闭补全时用完整地址。保存后禁止根据域名、路径、模型前缀猜测协议或改写 URL。

1. 校验选定部署及授权。用户锁定端点时只评估该项。绑定失效阻止相关操作，不能替换供应商。
2. 对各候选独立解析能力与参数。必须在同一端点同时满足全部显式要求。协议无法编码或任一必要能力明确不支持则排除。可省略默认值不驱动切换。
3. 未锁定时按确认支持的默认端点、确认支持的其他端点、能力未知的默认端点、能力未知的其他端点选择。同档按配置顺序。部分必需能力未知且其余可用时归为未知。未知允许真实用户请求，不额外探测。
4. 记录选择理由、必要能力及候选排除原因。没有候选返回可操作诊断。确定后不因速度、历史错误或当次失败重排。失败策略见[执行规则](execution.md)。

## 注册与职责

### 阶段 2 的离线接入

通过 [公共模块](../../../js/features/model-api/index.js) 调用 `createModelResolver(registry, encoders)`。encoders 按协议 ID 注册受信的同步离线函数。函数接收内容请求、解析后的 parameters、原样 model、stream、endpointId 和 required。成功返回 body、可选的 method、responseMode、uploads，不能表达时返回 `{ unsupported: ["字段名"] }`。当前支持 POST 和 json、events 两种响应模式。阶段 2 仅以[测试编码器](../../../tests/model-api-resolver.test.mjs)验证接口，生产适配器在阶段 4 接入。

- `resolve(request, context)` 给出 intent、candidates、selected、diagnostics 和成功时的 plan。每个候选独立检查授权和编码。按支持程度、默认端点、配置顺序排序。validate 取诊断，preview 返回脱敏请求及候选信息。原始计划可能含业务私有数据，不应写入日志。
- context.authorization 包含 version、deploymentId、providerId 和 targets，逐个核对目标 id、url、protocolId。endpointId 可选锁定。connected、defaults 使用扁平参数名，drafts 按部署 ID 索引。`{ omit: true }` 表示不发送，`{ reset: true }` 继承下层值。
- `isCurrent(plan, request, context)` 用最新输入重新解析并比较独立预览。执行已选计划时使用 `bind(plan, context, files)`，重新检查当前授权、目标、安全限制和资产版本。context.assets 保存资产版本，files 按资产 ID 提供 version 和 fileId。只填编码器通过 uploads 声明的空位置，每项含 assetId 和路径数组 path。凭据由后续网关绑定。

### 阶段 4 公共链路

[createModelClient](../../../js/features/model-api/client.js) 将协议注册、解析、执行策略、单次传输和事件验收串在一起。调用方只从[公共入口](../../../js/features/model-api/index.js)导入。以下为离线示例，registry 和 context 取自[隔离目录](../../../tests/fixtures/model-api/harness.mjs)。

```js
const transport = createMockTransport(() => ({
    chunks: [new TextEncoder().encode(JSON.stringify({
        choices: [{ message: { content: "你好" }, finish_reason: "stop" }]
    }))]
}))
const client = createModelClient({ registry, transport })
const request = { deploymentId: "d", messages: [{ role: "user", content: "你好" }] }
const preview = client.preview(request, context)
const result = await client.complete(request, context)
```

- resolve、validate 和 preview 走同一套候选评估。解析被阻止时 complete 和 stream 抛出契约错误。执行前仍校验授权与资产版本。上传结果通过 options.files 绑定。
- 只选一种消费方式。complete 返回最终结果。stream 返回异步迭代器，按需读取事件，最终事件附带 result。显式要求增量时设置 delivery 为 stream。auto 可以接受普通 JSON。调用方可以通过 options.execution 传入共享预算和保存策略，通过 options.signal 取消分支。
- Chat 流要求结束原因和 `[DONE]`，用量可在二者之间到达。Responses 按 response.completed 或可解释的 response.incomplete 验收，完整快照只追加增量中未交付的后缀。Google 按候选 finishReason 并在流结束前收集尾帧。三族各自归一用量，保留供应商总计。
- searchEvidence 根据[执行证据](execution.md)区分状态。只有引用或自述不能确认为已执行。required 未满足时保留正文并附 required_search_unmet，业务接入时须检查。Google 的位置无法根据原文核对时降为块级。
- 端点地址须在绑定前明确。Google 模型和操作由授权地址指定，适配器不拼接地址。方舟兼容端点使用 Chat 或 Responses 的 protocolId，加上 `encoding: { variant: "ark" }`，保持原接入点别名。历史配置转换保留该标记。Chat 可设置 `encoding.tokenField` 为 max_tokens 或 max_completion_tokens。其他目标字段会在解析时被拒绝。

阶段 4 仅通过人工样本和 Mock Transport 验证。没有验证真实供应商的可用性、计费行为或全部协议变体。新的生产业务入口在阶段 5 分批接入。

### 协议注册

| 注册项 | 适配要求 |
|---|---|
| `openai-chat` | Chat 消息、内容块、工具和增量回复 |
| `openai-responses` | 独立处理输入项、输出项、工具与搜索事件，不能从 Chat 地址临时推导 |
| `google-generate-content` | 指令与多模态内容、候选、grounding、用量 |
| 方舟兼容路径 | 分别绑定 Chat 或 Responses 适配器，用受控扩展编码文件、媒体和思考差异，保留接入点 ID |
| 图像、视频 | 按操作注册生成、编辑、创建、查询、取消等实际支持的接口，不强制实现无关操作 |

适配器从已解析的意图构造方法、受控路径参数、正文、上传字段及预期响应格式。在响应方向处理完整 JSON、连续事件帧和错误体，输出统一事件与错误。适配器不读取 UI、凭据、画布对象或自行发请求。声明式协议和变体可复用字段映射、提取路径、状态表及注册转换器。复杂交互使用代码适配器。

## 新增协议的最小步骤

对于现有适配器可表达的差异，复制[内置协议文件](../../../js/features/model-api/protocols/README.md)中的完整条目，调整稳定 ID、路径、参数和映射，再用两家本地模拟站点核对请求、响应与失败样本。业务入口、逐模型配置和执行分支均无需改动。只有新增编码或交付方式时才执行以下步骤。

1. 在适配器目录定义操作、可编码能力与完成条件，注册一个稳定协议 ID。只为已有语义建立映射。若必须更改核心契约，走[接入等级审查](testing.md)。
2. 用已解析请求生成计划。对话指令、角色、输入次序、多工具身份及必需字段不可丢失。不能表示时返回具体字段错误。
3. 实现完整响应、流式帧和错误转换。区分累计与增量文本、结束标记与用量尾帧，明确不支持的功能。按需映射搜索证据。
4. 增加脱敏样本和共享契约测试，登记影响范围。通过公共入口验证，不能仅在适配器内部断言。简单协议可以在一个文件实现。

**例**　同一个中转站的 Chat 支持普通对话，Responses 确认支持搜索。用户开启搜索且 Chat 明确不支持时，未锁定可在发送前选 Responses。锁定 Chat 则报错。若未配置 Responses，不能拼出新地址。只有当前协议能编码而能力未知时才允许原请求。
