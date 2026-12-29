# CainFlow 模型 API 架构规范

**状态**　2026-12-24 新配置在供应商下添加模型，分别为对话、生图和视频选择[内置协议](../../../js/features/model-api/protocols/README.md)。启动时按原供应商导入配置并清理无有效供应商的模型。对话、生图、视频仅运行已发布且已授权的用途协议。参见[迁移范围](migration.md)、[媒体任务](media-tasks.md)、[离线验收](testing.md)和 [ADR 0039](../../adr/0039-provider-first-api.md)。

**接入目标**　在供应商下添加原始模型 ID，为各用途选择协议。复用已有编码、认证和交付方式的站点差异只需[协议文件和离线样本](../../../js/features/model-api/protocols/README.md)。无需维护逐模型规格表。只有现有适配器无法表示的交互才扩展适配器，新增业务语义或传输方式须先说明现有契约的限制。

## 从任务进入

| 要做的事 | 先读 |
|---|---|
| 独立使用请求库、模拟供应商升级、核对双端边界 | [请求库使用与验收](standalone.md) |
| 接入文本节点、Agent、MCP，定义输入和结果 | [统一业务契约](unified-ir.md) |
| 接入供应商、端点或新协议 | [协议适配与路由](protocol-adapters.md) |
| 增加模型、修复连接 | [供应商和本机连接](migration.md#供应商和本机连接) |
| 处理参数冲突、维护已有独立部署及配置包 | [模型能力配置](model-profiles.md) |
| 实现鉴权、HTTP、RPC、上传或 SSE | [传输规范](transport.md) |
| 处理搜索、授权、重试、预算与故障恢复 | [执行规则](execution.md) |
| 处理组图、视频、媒体交付 | [媒体任务](media-tasks.md) |
| 切换旧入口与数据 | [迁移规范](migration.md) |
| 评估改动成本与完成条件 | [验收规范](testing.md) |
| 开始开发，查依赖与交付批次 | [分阶段实施计划](implementation.md) |

## 四层及调用顺序

| 层 | 拥有的规则 | 禁止承担 |
|---|---|---|
| Unified IR | 按任务表达意图、事件、结果及诊断 | 上游字段、URL、密钥 |
| Model Profile | 声明能力、限制、扩展参数和默认值 | 执行代码、发起请求 |
| Protocol Adapter | 按协议族和操作双向编码，解释事件、错误和结束信号 | 猜测部署、更换端点、重试和修改画布 |
| Transport | 认证、网络、字节传输、分帧与单次尝试事实 | 理解业务、拼接回复、决定是否重试 |

```mermaid
flowchart LR
  B[节点 / Agent / MCP] --> IR[分类请求]
  IR --> R[Resolver]
  P[能力配置] --> R
  R --> A[协议适配器]
  A --> Q[不可变计划]
  Q --> T[传输客户端]
  T --> G[Python 网关]
  G --> U[供应商]
  U -->|字节| G
  G -->|HTTP 或 RPC| T
  T -->|响应或帧| A
  A -->|标准事件| S[按任务聚合与验收]
  S --> B
```

Resolver、执行策略、聚合器、媒体准备、轮询与诊断是内部协作模块。纯文本无需启动媒体准备或轮询。应用只访问 `js/features/model-api/index.js`。浏览器与 Worker 共用同一接口，调用权限仍由各入口控制。

## 公开接口的行为

下列名称供实施时对齐，行为为验收依据。示例以 JavaScript 对象描述数据，未要求迁移语言。

| 操作 | 输入与可观察结果 |
|---|---|
| `getCapabilities` | 部署及可选端点锁，返回有效能力、限制与来源 |
| `resolve / validate / preview` | 同一个离线解析过程。分别取完整解析、校验诊断、脱敏预览。失败不产生可执行计划 |
| `complete / stream` | 同一对话执行链，分别消费最终结果或异步事件。显式交付要求不能被便捷方法静默放宽 |
| `submitTask / getTask` | 创建媒体任务或按本地身份读取状态。恢复远程查询须显式发起 |
| `cancel` | 指定执行、分支或尝试范围，按授权停止。远程取消另行确认 |

## 身份与不变量

| 身份 | 作用域 |
|---|---|
| `providerModelId`、用途 → `deploymentId` | 供应商内模型及用途确定唯一部署。同名模型不合并。历史部署绑定仅用于导入及核对 |
| `providerId`、`upstreamModelId` | 服务方及该部署发送给上游的模型名或接入点，别名保持原样 |
| `endpointId`、`protocolId`、`profileId` | 已授权入口、编解码协议族、绑定的能力配置 |
| `executionId` → `requestId` → `attemptId` | 业务执行、逻辑请求、单次网络尝试。重试只换尝试身份 |
| `taskId`、`remoteTaskId` | 本地媒体任务与供应商任务，远程 ID 仅在原部署范围使用 |
| `operationId`、`assetId` | 已确认业务操作与本地媒体资产，独立于上游工具调用或文件 ID |

任何入口不得静默更换供应商、探测能力、放宽用户显式要求或重复提交可能计费的操作。计划冻结后仍须执行最新权限、撤销与安全限制。文中“必须”和“禁止”为验收约束，示例值与待校准目标单独标明。

[OpenLux 视频模板与请求示例](openlux-video.md)
