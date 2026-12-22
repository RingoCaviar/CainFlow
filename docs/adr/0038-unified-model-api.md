# 统一模型请求、响应和执行边界

2026-12-21 采纳，按[实施计划](../architecture/model-api/implementation.md)分阶段切换。

同一模型经官方和中转站访问时，端点能力、模型别名和认证方式可能不同。过去，调用方根据域名、模型名称和原始字段选择分支，接入新部署会同时影响画布、Agent 和已保存工作流。CainFlow 采用[分类业务契约、模型能力配置、双向协议适配器和统一传输](../architecture/model-api/README.md)，先固定部署，再从其授权端点选择能表达用户要求的路径。

## 取舍

- 每供应商一个适配器会重复实现兼容格式。按协议族与操作注册，普通模型差异留在可校验配置中。配置不能承载脚本，超出表达能力时明确扩展实现。
- 将对话、组图和视频压入一个响应结构会丢失成员索引与远程任务身份。三者共用执行身份和取消语义，分别验收结果。
- 接受一次性迁移和后端凭据管理的成本。旧数据保留读取与修复能力，旧执行路径通过验收后删除。部署失效时明确报错，避免把内容发往其他供应商。

## 对既有决策的影响

2026-12-21 阶段 5 引入[部署绑定](../architecture/model-api/migration.md)和 Agent 搜索证据规则，阶段 6 提供显式授权与迁移。阶段 7 移除文本旧执行链。未迁移会话保留历史读取、迁移及原媒体操作。设置与媒体迁移后按端点操作授权，画布权限仍由各入口校验。

仅在相应入口切换后生效。保留[变体](0005-protocol-variants-within-declarative-configurations.md)的编码职责和[配置版本](0006-version-declarative-protocol-configurations.md)的用户数据保护。能力选择改为部署绑定，变体不得以猜测改写上游身份。[视频控件](0007-render-variable-video-controls-from-protocols.md)的角色与连线保持稳定，部署可限制可用性。[原生搜索](0018-native-search-for-prompt-agent.md)保留开关偏好与禁止探测规则，改为使用有效能力校验。沿用[画布授权](0025-scoped-canvas-automation.md)、[已保存画布执行范围](0026-saved-workflow-canvas-mcp.md)与[费用保护](0034-execution-cost-estimate-and-guardrails.md)。
