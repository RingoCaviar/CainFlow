# 统一业务契约

[总览](README.md) · [协议映射](protocol-adapters.md) · [媒体输入与任务](media-tasks.md)

## 请求

`kind` 区分 chat、image、video。`deploymentId` 指向确定的部署，`extensions` 只接受已声明的命名空间参数。业务层不传供应商对象、原始请求体、原始响应或凭据。取消信号、工作流身份、日志用途和预算属于执行上下文。

对话至少有一条含有效内容的消息。系统指令放在 instructions。角色为 user、assistant 或 tool。每条消息内的 content 依次包含文字、媒体引用、工具调用或关联调用 ID 的结果。允许纯附件，不能自动补写提示词。控件、历史裁剪、画布上下文、压缩批次由调用方组织。推理、联网、工具和结构化输出均以意图声明。

```js
const request = {
  kind: "chat",
  deploymentId: "deployment_a",
  instructions: "根据给定材料回答",
  messages: [{ role: "user", content: [{ type: "text", text: "概括主题" }] }],
  generation: { temperature: 0, maxOutputTokens: 512 },
  delivery: "auto"
}
```

| 场景 | 业务输入 | 消费方式 |
|---|---|---|
| 文本节点 | 单轮用户消息，可含附件、指令、生成参数和 reasoning.effort | 默认 auto，按需实时展示 |
| Agent | 有序历史、授权上下文、tools、search、output | 默认 auto，只预览允许的字段 |
| 视觉评审 | 目标和快照，目标图在前、参考图在后，声明评审 Schema | complete，验收结构化结果 |
| 压缩 | 摘要指令、上一批摘要、批号、批数、记录 | complete，校验引用与摘要 |
| Canvas MCP | 与画布相同的业务输入，独立执行授权 | 默认 complete |

auto 在支持时优先流式。stream 明确要求增量，仅收到普通成功 JSON 时报告未满足。complete 只交付最终结果，内部可聚合流。用户可关闭实时展示，界面按帧或短间隔合批刷新。

## 阶段 1 的离线接口

统一从 [model-api/index.js](../../../js/features/model-api/index.js) 导入。以下示例只处理内存数据。

```js
const chat = createChatRequest(request)
const preview = previewChatRequest(chat)
const ids = { executionId: "run1", requestId: "req1", attemptId: "try1" }
const response = createResponseAggregator({ ...ids, tools: chat.tools, output: chat.output })
const emit = (sequence, type, fields = {}) => response.apply({
  ...ids, sequence, type, candidateIndex: 0, timestamp: Date.now(), ...fields
})
emit(1, "response.started")
emit(2, "text.delta", { blockId: "body", delta: "你好" })
emit(3, "response.completed", { finishReason: "stop" })
const result = response.finish()
```

- 请求与结果都是冻结的快照。预览保留业务文本，隐藏附件内容、外部地址、工具载荷和扩展值。扩展命名空间的声明校验和协议请求预览由阶段 2 的 Resolver 完成。
- 每次尝试独立创建聚合器。按序送入适配器归一后的事件。首个候选索引为 0，时间戳为数值。仅在上游可保证单个事件唯一时提供 `sourceEventId`。累计片段使用 `mode: "snapshot"`，文本块可带 `index`。工具开始提供 `callId` 和 `name`，参数片段以 `callId` 关联 `delta`。
- `usage.updated` 的 `usage` 是已知字段的累计快照，按 `source` 分为 reported 和 estimated。增量计量由适配器先归一。结构化结果可在完成事件传入 `structuredOutput`，缺省时解析完整正文。
- `response.result` 在终态前为 `undefined`。消费结束调用 `finish()`，缺终态时返回 interrupted。迟到事件只记入 `diagnostics`。失败或中断可读部分正文，调用方只在 completed 且满足业务结束条件后采用结果。聚合器不执行工具。
- 首版离线 Schema 校验支持单个 `type`、`properties`、`required`、布尔 `additionalProperties`、单个 `items` Schema 和标量 `enum`，允许 `title` 与 `description` 注解。其他关键字在创建聚合器时报告 `unsupported_schema`。接入具体业务前需核对其 Schema。

## 事件到结果

每个事件含 type、executionId、requestId、attemptId、sequence、candidateIndex、timestamp。sequence 在每次尝试内单调递增，时间只用于诊断。首版只请求一个候选，意外多候选取首个并警告，不混合候选。并行提案仍是独立执行。

| 事件 | 归一规则 |
|---|---|
| response.started | 开始接收。等待期失败或取消可直接进入相应终态 |
| text.delta、reasoning.delta、refusal.delta | 正文、供应商公开推理摘要、拒绝信息分开，按块 ID 聚合 |
| tool.started、tool.arguments.delta、tool.completed | 按调用 ID 独立缓冲，完成后解析 JSON 并校验，缺失或损坏不猜补 |
| citation.added、search.* | 关联来源及位置，见[证据规则](execution.md) |
| usage.updated、metadata.updated、response.warning | 更新标准元数据，可在正文停止后到达 |
| response.completed、response.failed、response.cancelled、response.interrupted | 每次尝试至多一个终态，按事件顺序处理竞争，终态后冻结，重复终态仅诊断 |

内容块按协议索引或首次出现排序。仅以保证唯一的上游事件 ID 或可靠分片序号去重，同 ID 异内容报告异常。两个“哈”增量保留为“哈哈”。累计快照必须以前次为前缀，只追加差量。未声明的历史重写报错，支持修订须显式扩展。内部序号不能证明上游重复。

同一模拟回复可产生下列序列。省略事件公共字段。

```text
JSON  started → text.delta("你好")                 → usage.updated(2) → completed(stop)
SSE   started → text.delta("你") → text.delta("好") → usage.updated(2) → completed(stop)
```

两条路径由同一聚合器生成 ChatResult。仅需文本时调用 `await client.complete(request)`，检查状态、结束原因和所需正文后读取 result.text。流式调用通过 `for await` 消费 client.stream(request)，不另发完整请求。

- ChatResult 保存 id、status、content、派生 text、reasoning、structuredOutput、toolCalls、citations、search、usage、finishReason、warnings、error、metadata。上游原始对象只在适配器及受限诊断中出现。
- status 为 completed、failed、cancelled 或 interrupted。finishReason 为 stop、length、tool_call、content_filter、refusal 或 unknown。正文结束后收尾，再由适配器确认结束、聚合器验收。length 可正常结束但业务可拒绝截断结果。
- 有效正文、合法工具调用、有效结构化输出或明确拒绝均有业务含义。只有摘要、用量或空白默认报告空响应。调用方按任务决定是否要求正文。
- usage 分别保存输入、输出、总计、推理、缓存读写 Token。保留供应商口径及来源，估算与实报分开，未知不填零，累计值与包含项不得重复相加。
- 结构化输出优先原生 Schema，可明确配置纯文本 JSON。只允许清除完整包裹的 Markdown 围栏。完整解析后校验 Schema，失败不猜修、不自动重发。
- Agent 增量解析只预览允许的 message 等字段，正确处理转义和跨块 Unicode。计划、意图、工具参数暂存。完整响应校验通过且操作获授权后才能执行。失败保留可读部分供复制或手动采用，禁止把未校验命令当作操作。临时回复不触发下游。
