---
name: model-api-onboarding
description: 为 CainFlow 接入新供应商、适配对话、生图或视频模型、扩展已有协议，并用本机模拟服务验收 Local 和 Web。用户只询问协议选择或兼容性时仅做只读核对。
---

# CainFlow 模型接入

先核对现有协议。用户只想知道选哪项时，给出「设置 → 供应商与模型」里的协议名称和限制。没有匹配项就说明差异。如果用户只要方案或要求先确认，不改文件。

## 判断能否直接使用

1. 确认供应商、完整模型 ID、用途和目标操作。同一模型在不同站点可能走不同接口。以该站点的文档、用户提供的脱敏样本为准。不要拿用户的密钥试接口。
2. 从[已发布清单](../../../js/features/model-api/protocols/published.js)和[协议目录](../../../js/features/model-api/protocols/catalog.js)查该用途的可选项。设置页用 `protocolCatalog.list(task)`。旧协议文件、模型名匹配、列表里的「可选用」都不能证明请求兼容。
3. 对比一条成功请求和一条失败响应。先查认证、路径和请求格式，再查必填字段、类型、默认值和互斥项。对话核对流式结束和工具调用，图片核对生成与编辑，视频核对[创建、查询和下载](references/verification.md#视频样本)。标明哪些结论来自文档、哪些已用模拟测试验证。
4. 缺少会改变实现的关键信息时，指出具体疑点，请用户确认或提供文档、脱敏样本。比如只看到创建接口，无法确定如何查询和下载结果。不要猜地址、换线路试错或重复提交。

在仓库根目录离线列出视频协议及其创建、查询和下载路径。查对话或生图时把 `video` 换成 `chat` 或 `image`。没有单独的下载路径时，检查结果是否通过临时链接交付。

```sh
node --input-type=module -e "import { protocolCatalog } from './js/features/model-api/index.js'; for (const p of protocolCatalog.list('video')) console.log(p.name, p.id, p.path, p.poll, p.download)"
```

## 按最小改动处理

- **完全兼容**　给出服务地址的填法、模型 ID、用途和协议显示名，说明限制。到此即可，不为新站点复制同一份协议。
- **只有路径或字段不同**　按[内置协议说明](../../../js/features/model-api/protocols/README.md)核对配置能否表达差异。可复用时在对应 `copies.json` 加独立定义，保留旧选择。`request` 只重命名编码后的顶层字段，`output` 只按点分字段取值。用[双站副本用例](../../../tests/provider-protocol-cutover.test.mjs)核对同名模型不会串站。
- **交互或编码不同**　写清现有定义表达不了的差异，只补对应的适配逻辑和样本。先找相近实现，视频从[参数和编码](../../../js/features/model-api/protocols/video-template.js)、[素材准备](../../../js/features/execution/video-references.js)和[任务执行](../../../js/features/execution/media-task-runtime.js)追踪。沿用已有授权、OSS、错误展示和任务恢复。确需跨模块重构时，先说明原因和影响，请用户确认。

改调用前读[四层架构](../../../docs/architecture/model-api/README.md)和[迁移边界](../../../docs/architecture/model-api/migration.md)。协议规则留在模型 API 层，业务入口使用公共接口。保留供应商绑定、旧工作流和在途任务，不按名称静默替换协议。

## 离线验收

实现前按[复用现有测试](references/verification.md)选择样本和两个平台的入口。只使用虚构凭据、隔离数据和本机模拟服务。禁止调用真实模型或上传到真实 OSS。遇到测试准备失败时修复模拟环境，不能用真实服务代替。

交付时给出用户在设置里要选的项，分别说明 Local 和 Web 验证了什么、哪些尚未验证。提交沿用仓库的票据和测试规范。
