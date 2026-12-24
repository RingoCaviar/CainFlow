# 内置协议

OpenAI 兼容定义在 openai，Google 兼容定义在 google。来源目录只用于维护。将完整 JSON 对象复制到对应目录的 copies.json 数组中，分配独立 id 和显示名。只在首次添加时使用 recommendations.json 中唯一匹配的前缀，不能把识图支持当成生图。

生图定义的 edit 指定编辑路径，parameters 中的 quality、moderation 和 background 数组决定可选值。视频用 parameters.seconds 声明秒数，poll 和 download 用 {taskId} 表示任务标识。路径和字段映射必须通过本地校验。发布前同时检查双站点请求和拒绝样本。

每份定义选择已实现的 adapter。对话编码器负责附件、工具、事件、错误和终止判断。request 把编码后的顶层字段重命名，output 把指定路径的响应值映射到适配器的顶层字段。空映射沿用适配器格式。位置只支持以点分隔的字段名。认证方式由网关执行。path 只能是相对路径，模板中的模型 ID 只作数据。更新已发布定义必须递增 version。新增交互和媒体格式需要先扩展对应适配器。

[离线用例](../../../../tests/model-runtime.test.mjs)中的独立副本使用 /tenant/dialogue、engine 和 result.answers。运行 node --test tests/model-runtime.test.mjs tests/model-provider-onboarding.test.mjs 验证映射、无效文件、双站选择和重启。
