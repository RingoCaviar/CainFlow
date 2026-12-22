# 首阶段退出验收 · 2026-12-21

[实施计划](implementation.md) · [验收规范](testing.md) · [迁移步骤](migration.md)

## 调用边界

文本节点、Agent 和辅助入口只建立部署请求计划。预览和执行共用公共模型客户端，所有重试由执行策略记录。无部署、已撤销授权或旧显式绑定失效时停止，修复后由用户重新执行。历史读取、设置迁移和图片、视频仍会读取原有协议元数据。保留这些读取器不会启用旧文本请求。

| 验收项 | 可复验的离线证据 |
|---|---|
| Chat、Responses、Google、方舟与中转站 | [Chat 闭环](../../../tests/model-api-chat-loop.test.mjs)对照别名、自定义路径、整包与逐字节流。[协议族](../../../tests/model-api-families.test.mjs)覆盖工具、搜索、用量、拒绝和结束条件 |
| L0 至 L3 | 中转站仅改数据，模型差异仅改 Profile。[扩展测试](../../../tests/model-api-extension.test.mjs)覆盖受控字段映射和测试专用协议。[边界测试](../../../tests/model-api-boundaries.test.mjs)检查导入、网络、密钥、原始响应和供应商分支 |
| 实际文本入口 | [文本节点、套图、精修与风格](../../../tests/model-runtime.test.mjs)对照预览、图片顺序、参数和取消。[Agent](../../../tests/model-runtime-agent.test.mjs)校验证据和操作授权。视觉评审、压缩与搜索共享请求计划，业务端不从原始响应中提取正文、用量或引用 |
| 画布与认证 | [已保存画布](../../../tests/model-runtime-canvas.test.mjs)、[双桥接](../../../tests/test_model_bridges.py)覆盖真实 Worker、本机 HTTP、撤销和取消。[操作授权](../../../tests/model-runtime-access.test.mjs)校验模型列表、测试、创建、查询和下载 |
| 数据保护与媒体 | [迁移及重入](../../../tests/model-cutover.test.mjs)、[本机落盘](../../../tests/model-library-app-browser.test.mjs)校验备份与修复。[画布服务](../../../tests/test_canvas_mcp_bridge.py)检查原图、历史和中止。图片、视频继续使用原有任务与资产索引，后续工作包 19 至 21 另行实施 |

## 性能与资源

运行 `node --expose-gc scripts/benchmark-model-api.mjs`。Windows、Intel Core i9-14900KF、Node v24.13.0，并发 1。以 P95 毫秒记录两轮结果。测量包含本地解析、编码或聚合，不含真实网络、推理或渲染。

| 样本 | 预热 / 重复 | 基线 | 复测 | 参考目标 |
|---|---:|---:|---:|---:|
| 普通请求计划 | 50 / 500 | 0.3828 | 0.2848 | 10 |
| 已缓存能力 | 50 / 500 | 0.0003 | 0.0003 | 2 |
| 1000 份 Profile | 3 / 20 | 2.5482 | 2.2633 | 500 |
| 10000 个文本事件 | 3 / 20 | 23.3923 | 14.5425 | 200 |

1000 个模拟流事件的首轮耗时 28.94 ms，刷新 2 次。复测 17.98 ms，刷新 2 次。中间更新间隔至少 1/30 秒，首段和结束时立即交付。每轮分 6 批各 500 次取消并重建模拟传输。逐次断言活跃请求和取消监听器归零。首轮回收后堆从 7.89 MB 至 7.74 MB，复测从 7.89 MB 至 7.75 MB。真实回环连接的释放另由网关和桥接测试验证。

保留上表目标用于相同条件下的回归调查。单机两轮样本不足以设定跨硬件的 CI 耗时门槛。残留请求或监听器、越界后继续接收、取消后交付结果均阻断验收。

- [请求计划](../../../js/features/model-api/resolution/plan.js)默认单次 60 秒。[执行策略](../../../js/features/model-api/execution/execution.js)默认总预算 300 秒，重试配置限制在 0 至 5 次。文本调用默认零次，按入口传入策略。
- [网关](../../../backend/services/model_gateway.py)连接、首字节、空闲上限分别为 15、60、45 秒，单次总时限最高 1800 秒，各阶段受剩余预算限制。请求体上限 16 MiB。
- [桥接客户端](../../../js/features/model-api/transport/client.js)单次等待不超过 95 秒且不超过请求时限加 1 秒。每块最多 32 KiB，单个 SSE 事件最多 1 MiB，普通响应与二进制响应上限分别为 16 MiB 和 256 MiB。

## 回归记录

本机记录位于 `.scratch/model-api-implementation/`，报告文件共用 `stage7` 前缀。通过 `node scripts/run-tests.mjs --mode daily --dry-run --python .venv/Scripts/python.exe` 核对登记，未覆盖清单为空。

1. 以阶段 6 的 `stage6.json` 为前序基线。清理后先运行文本与 Agent 定向用例。`-base.log` 记录 173 项失败，涉及旧样本直接传密钥、断言旧请求和供应商响应等失败。改为显式绑定的模拟网关，另留无授权、缺失终止信号和禁止静默重发的反例。
2. 显式执行 `node scripts/run-tests.mjs --mode full --browser-concurrency 3 --python .venv/Scripts/python.exe --report .scratch/model-api-implementation/stage7.json`。**首次退出码 1**。工作区尾部空行检查及 fast 的三个分批失败，integration 的 14 个文件通过。188 个浏览器文件中 16 个失败，共 965 项通过、20 项失败、1 项取消、2 项跳过。Python 429 项中 5 项失败、4 项跳过。全量过程中部分浏览器诊断与其重叠，仅用于定位。未用复测覆盖原报告。
3. 全量结束后以 `node --test --test-concurrency=1 --test-name-pattern=…` 对全部失败与取消场景和相关迁移、恢复场景串行复测，`-serial.log` 中 25 项通过。修正旧样本的部署、搜索开关初始值、撤销与过期绑定预期。套图保留 30 秒限时，独立复测 26.7 秒。资产库等时序问题在独立运行中未复现，无法据此判定并发稳定性。
4. 默认跳过的两项对话探针单独限定本机临时服务，清除外部 URL 覆盖，使用虚构凭据。`-smoke.log`、`-smoke2.log` 保留迁移步骤位置及菜单打开失败。修正后 `-smoke3.log` 两项通过，包括未配置提示和本机供应商延迟响应。
5. MCP 图片测试暴露出凭据解析取用了默认存储，现改用本次画布会话，和代理设置共用同一份快照。补充模型列表跨站拒绝用例。对初次报告中的全部 31 个 Python 文件运行 `.venv/Scripts/python.exe -m unittest -q …`，`-python.log` 记录 430 项，426 项通过、4 项跳过。
6. 重跑初次报告中的 245 个 fast 文件（`node --test --test-concurrency=5`，每批最多 80 个文件）及 14 个 integration 文件（并发 2）。`-fast3.log` 中 1877 项通过，`-integration.log` 中 43 项通过。`git diff --check` 通过。两轮性能原始数据见 `-bench1.json` 与 `-bench2.json`。
7. 最后以 `node --test --test-concurrency=1` 串行执行模型运行、能力库、设置、Agent 搜索和供应商菜单、对话选项、思考与压缩共 9 个浏览器文件，`-last-ui.log` 中 21 项通过。修复后按影响复测，未再次执行完整并发回归。

验证状态为 **contract-verified**，仅覆盖离线样本和本机回环。未调用真实供应商，未授予任何部署 **provider-verified** 状态。
