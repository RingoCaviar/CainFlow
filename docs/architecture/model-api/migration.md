# 入口切换与数据迁移

[实施依赖](implementation.md) · [配置冲突](model-profiles.md) · [退出检查](testing.md)

允许变更内部接口和数据格式。迁移边界负责读取旧格式，新执行核心只读新格式。开发期间可选择单一执行路径，不得失败回退、双发付费请求或长期保留切换开关。

## 文本执行绑定

阶段 7 起，文本节点、Agent、辅助文本和已保存画布只使用[部署请求计划](../../../js/features/execution/model-runtime.js)。缺少 `modelApi` 的旧会话仍可打开、编辑和查看历史，文本执行前需完成下方迁移。无效绑定、过期授权或不支持的参数按解析规则处理，禁止另选供应商或回退重发。

- `model.modelApi.catalog` 是能力目录。`bindings[providerId]` 位于同一层，包含 deploymentId 和 authorization，可指定 endpointId、defaults 和 delivery。authorization 绑定 deploymentId、providerId 和 targets，每个目标记录端点 id、protocolId、url 与授权 version。参见[隔离样本](../../../tests/fixtures/model-api/runtime.mjs)。
- 节点按 `modelDrafts[deploymentId]` 保存参数草稿。预览和执行共用解析规则。运行期间增量正文仅用于显示，终态通过校验后才能提交。Agent 仅预览结构化回复中的 message，搜索限于当前对话部署并要求原生证据。保存过的自动搜索偏好继续生效，未设置时默认关闭。旧搜索模型 ID 不参与选路，恢复记录不恢复画布操作权限。
- 设置和媒体独立使用 `provider.modelAccess.targets`，详见[操作授权](transport.md)。已绑定异步任务保存 mediaTaskBinding，继续查询时沿用原模型、供应商、协议和任务 ID。

## 供应商和本机连接

「设置 → API 相关」左栏选择供应商，右栏填写地址和密钥。完整输入失焦后保存，主动获取目录才会联系上游。手动输入模型 ID 时保留大小写和标点。同一供应商的同一 ID 只显示一项，可分别配置对话、生图和视频。切换站点必须重新填写密钥。桌面可按当前目录版本查看、复制密钥，Worker 无此能力。

[供应商设置](../../../js/features/settings/provider-workspace.js)使用[预检和保存](../../../js/features/settings/model-cutover.js)核对同源目标。后端通过当前目录的授权版本重用有效密钥。准备阶段只写受保护的暂存行。会话写入时比对原版本，把新授权和会话一起提交。删除供应商会撤销本机授权，外部站点的密钥仍由供应商管理。

## 旧配置启动导入

[启动导入](../../../js/features/settings/provider-import.js)按明确的站点和上游 ID 拆分绑定，保留导入版本、映射和无密钥预检快照。冲突项留待修复，失效凭据需重新填写。已迁移的会话不会再次导入。只有本机凭据服务参与准备，不向上游发送探测请求。Windows 使用当前用户的 DPAPI，macOS 使用钥匙串保存的 Fernet 密钥。

已有独立部署、专用媒体变体、旧视频或未完成媒体任务的会话可能继续走兼容路径，避免改变已提交任务的执行归属。请保留完整应用数据备份。预检快照仅记录可转换部分，不能代替备份。
4. 「从备份重新预检」可找回首次迁移时有效的文本模型 ID、绑定顺序、别名与参数覆盖，使用当前供应商地址重新计算目标。备份缺损时停止，无法替代完整工作流或应用数据备份。更改预检后的配置会使确认失效。
5. 工作流打开和已保存画布执行时按部署读取旧参数，保留 0、false 和已有草稿。失效的显式供应商 ID 保留在节点上，手动重绑后才可继续。启动时不重写工作流、快照、蓝图或历史。普通配置导入不会继承其他安装的授权。

## 转换表

阶段 2 提供 [preflightModelMigration](../../../js/features/model-api/index.js)，仅在内存处理[旧格式隔离样本](../../../tests/fixtures/model-api/legacy.json)同形的对象或 JSON 字符串。输入包含 providers、models，可附 workflows、snapshots、blueprints、history、archives。旧格式版本为 0 或省略，目标版本为 1。

- ready 表示离线转换成功。catalog 可以交给能力注册表。credentialsRequired 仅列需要处理凭据的供应商 ID。实际授权和密钥保存仍由网关处理。
- partial 保留有效部署并列出 repairs。documents 只投影对话节点的绑定与已知参数，不能覆盖原工作流。无法表达的协议、变体和参数保留在原数据中供修复。历史和归档只读，来源地址去掉查询和片段。
- paused 表示全局损坏或版本无法处理，不返回可执行目录。使用 `preflightModelMigration(source, { previous: report.snapshot })` 校验恢复目录与绑定映射，并以本次源数据重新预检。部署 ID 由逻辑模型和供应商 ID 确定。snapshot 保存转换后的目录与映射，不包含完整工作流或历史。实际备份、落盘、凭据清理和恢复事务见上方正式切换流程。

| 原数据 | 目标与失败处理 |
|---|---|
| 供应商、endpoint、autoComplete、responsesEndpoint | 拆分供应商与已声明端点。可确定的模板或完整地址离线解析，歧义待确认 |
| 模型 id、providerIds、providerId、modelId | 保留逻辑 ID 和绑定顺序，为各绑定生成稳定部署 ID，保留上游别名。重复迁移不得重复创建 |
| 节点 apiConfigId 与 providerId | 工作流、快照和片段按原供应商、用途与导入映射恢复。原来没选供应商时，只有原配置仅绑定一家才能自动恢复。失效或歧义时保留原引用、原因和重绑入口，不按显示名或剩余站点顺序匹配 |
| protocol、变体、能力与覆盖 | 已知路径绑定协议族与 Profile，保留编码规则和用户覆盖。无法表达的自定义规则保留为不可执行草稿 |
| temperature、max_tokens、reasoning_effort 等 | 仅语义明确时转换。扩展须声明，未知字段保留待处理，覆盖消息、模型、认证时报告冲突。动态输入每次校验 |
| Agent 搜索与思考历史 | 保留开关和可确定的档位。旧专用搜索模型不参与选路，历史能力字段不放宽授权 |
| 历史回复、归档、用量、搜索证据 | 独立只读投影，保留原归属与内容，缺失记未知，禁止按现模型反推或联网补齐。新记录只写新格式 |

## 升级事务

1. 离线盘点源与目标版本、依赖、敏感字段和受影响的工作流。保留有限的非敏感迁移前快照，含覆盖、绑定和映射记录。凭据单独保护，不进入常规恢复数据。
2. 首次初始化集中转换供应商和模型。用户覆盖可在初始化或初次读取时转换。工作流打开、执行、导入时在内存转换，正常保存才落盘。快照读取或恢复、蓝图实例化或编辑时转换，禁止启动时批量改写。
3. 后端建立凭据记录，核实本地保存成功和授权目标，不联网验证。模型拉取、协议测试、浏览器、Worker 和仍在使用的媒体入口全部改用后端认证后，才从旧位置清除已验证迁移的明文。失败保留原凭据以修复，不发回客户端，不写入日志。目标变化须重新授权。
4. 原子提交成功项与待修复记录。中断可重复执行。单个错误仅阻止受影响部署、节点或协议，仍可打开、编辑和导出工作流。存储全局损坏则暂停迁移，从保护数据恢复并重新预检。恢复不承诺旧应用可读新数据。

## 代码退出清单

| 现有入口（仓库相对路径） | 切换验收 |
|---|---|
| `js/features/execution/chat-request-plan.js`、`execution-core.js`、`provider-request-utils.js` | 用公共入口构造和消费文本请求，删除文本专属 URL 推断、直接调用和错误文本重试。保留尚未切换的非文本依赖 |
| `thinking-config.js`、`openai-chat-capabilities.js` | 档位进 Profile，限制进 Resolver，编码进适配器。先核实图片依赖再删除 |
| `js/features/prompt-agent/` | 对话、搜索、评审、压缩、工具共享事件和结构化校验，去掉供应商用量、搜索和错误分支 |
| `js/features/canvas-mcp/` 与 `js/app/bootstrap-impl.js` | 当前与已保存画布共用核心，保留桥接和授权差异，Worker 不读明文密钥 |
| `ecommerce-image-set`、`product-retouch`、`visual-style` | 保留场景编排和验收，移除自建请求与原始响应依赖 |
| `js/features/settings/`、`backend/routes/settings_routes.py`、`backend/routes/protocol_routes.py` | 模型拉取和测试走授权入口。保留显式用户测试，不在保存时联网 |
| `async-media-execution.js` 与媒体协议 | 认证先切换，业务分期迁移。保留已生成资产、结果索引和原任务身份 |

每个范围先用旧样本解释预期行为差异，核实无运行引用、迁移或修复入口可用、对应定向测试通过再删旧代码。保留独立历史读取器。切换涉及[变体、搜索和授权规则](../../adr/0038-unified-model-api.md)的部分按实际入口启用时间记录。
