# 内置协议

OpenAI 兼容定义在 openai，Google 兼容定义在 google。来源目录只用于维护。将完整 JSON 对象复制到对应目录的 copies.json 数组中，分配独立 id 和显示名。只在首次添加时使用 recommendations.json 中唯一匹配的前缀，不能把识图支持当成生图。

对话协议在 encodes 中声明可编码的思考能力，用 `parameters["reasoning.effort"]` 提供可选档位。未选档位时，适配器沿用供应商默认值。生图定义的 edit 指定编辑路径，parameters 中的 quality、moderation 和 background 数组决定可选值。固定时长选项的视频用 parameters.seconds 声明秒数。模型相关的时长和分辨率由 video-template.js 统一校验。poll 和 download 用 {taskId} 表示任务标识。返回临时结果链接的协议只声明 poll 和 output.video_url，下载时不携带供应商凭据。路径和字段映射必须通过本地校验。发布前同时检查双站点请求和拒绝样本。

每份定义选择已实现的 adapter。对话编码器负责附件、工具、事件、错误和终止判断。request 把编码后的顶层字段重命名，output 把指定路径的响应值映射到适配器的顶层字段。空映射沿用适配器格式。位置只支持以点分隔的字段名。认证方式由网关执行。path 只能是相对路径，模板中的模型 ID 只作数据。更新已发布定义必须递增 version。新增交互和媒体格式需要先扩展对应适配器。

例如[中转站离线样本](../../../../tests/fixtures/model-api/relay-copies.json)复用 openai-chat，将路径改为 `/tenant/blue/dialogue:generate`，请求的 model 映射为 engine，响应从 result.answers 取 choices。对照 [OpenAI 副本](openai/copies.json) 或 [Google 副本](google/copies.json) 添加完整条目。保留任务类型、编码列表和完成条件，检查前后两个副本都可独立使用。样本仅用虚构凭据，补齐合法和拒绝响应。无需修改调用入口、维护逐模型规格表或执行用户目录中的脚本。

在仓库根目录运行以下离线用例，验证映射、无效文件、双站选择和重启。

```sh
node --test tests/model-runtime.test.mjs tests/model-provider-onboarding.test.mjs tests/provider-protocol-cutover.test.mjs
```
