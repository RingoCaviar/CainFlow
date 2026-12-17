# 节点执行控制：停用、跳过（Bypass）与结果锁定（Freeze）

本地 Issue 为 `canvas-evolution#003`。本决策统一画布节点的执行控制语义，并补充 [ADR-0025](0025-scoped-canvas-automation.md) 中内置 Agent 与 Canvas MCP 对节点执行状态的读写与校验契约。

## 四态互斥模型

节点执行控制统一为四态互斥的 `executionMode`：`active`（正常）、`disabled`（停用：跳过执行并阻断下游输出）、`bypass`（跳过：同类型上游直通下游）与 `freeze`（锁定：复用已有成功结果并剪枝上游）。

不采用三态替换或独立布尔叠加，以避免破坏既有停用节点契约并杜绝“既停用又跳过又锁定”的状态组合歧义。原有智能对话节点专属的「复用上次回复（`fixed`）」平滑迁移并收敛为通用 `freeze`。持久化层读取旧工作流时自动兼容 `enabled === false -> 'disabled'` 与 `TextChat.fixed === true -> 'freeze'`，保存时同步维护 `enabled = (executionMode !== 'disabled')`。

## 节点跳过（Bypass）

由节点注册表/能力层统一声明是否支持 Bypass 及同类型直通端口对，供 UI、执行计划器、内置 Agent 与 Canvas MCP 共用单一真源：

- 单输入同类型处理节点（`ColorReset`、`ImageResize`、`ImagePreview`、`ImageSave`、`ProductRetouch`、`Text`）直通上游同类型输出；`ImageSave` 跳过时同时跳过落盘与自动保存。
- 存在同类型主通道的多输入/生成节点（如 `ImageGenerate`、`TextChat`、`ImageCompare`、`ImageMerge`、`TextMerge`、`ECommerceImageSet`、`ArkInference`）直通第一条已连接的同类型上游；无连接时输出为空；支持多个 Bypass 节点链式透传。
- 无同类型主通道映射或 1 进 N 出扇出拆分的节点（`ImageImport`、`CustomParams`、`VisualStyle`、`CameraControl`、`VideoGenerate`、`TextSplit`）不支持 Bypass，需阻断输出时改用 `disabled`。

## 结果锁定（Freeze）

除纯静态输入源节点（`ImageImport`、`CustomParams`）外，其余可产出执行结果的节点均支持 Freeze：

- 仅当节点已有有效成功结果时允许开启 Freeze；开启后允许继续查看与编辑参数且不自动解除锁定。
- 整图运行或运行下游时，复用现有上游剪枝机制，不重新执行 Freeze 节点，也不触发仅服务于它的上游分支重跑；用户显式单独运行 Freeze 节点时拦截并提示先解除锁定，防止误覆盖已锁定结果。
- 被锁定的图片/视频资产在运行期中间缓存释放与媒体清理中强制受保护；若本地资产或原文件缺失，运行到该节点或其下游时显式报错阻断，绝不静默跳过或重新调用模型替代。
- 复制 `bypass` 节点保留跳过状态；复制 `freeze` 节点时新副本重置为 `active`。切换 Bypass / Freeze 随工作流自动保存持久化，并作为单次记录纳入会话 Undo/Redo。

## 内置 Agent 与 Canvas MCP 契约

- 公共节点投影统一暴露 `executionMode`（保持 `enabled` 兼容字段）及 Freeze 节点是否持有可复用结果。
- 写操作复用现有 `step.patch`（与 `title`、`x`、`y`、`enabled` 同级），共用预览、校验、保存与单次撤销，不新增独立 MCP 工具。
- 公共校验拒绝以下方案：对不支持 Bypass 的节点设置 `bypass`；对无有效结果的节点设置 `freeze`；对仍处于 `freeze` 或 `disabled` 状态的节点直接发起 `execute: true`；从 Bypass 节点建立新连线但直通链最终无有效来源或指向已停用节点。
