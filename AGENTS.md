## Agent skills

### 问题反馈板

用户输入 `/bugs`、`$bug-board`、要求打开问题反馈板或粘贴该板导出的修复清单时，使用 [.agents/skills/bug-board/SKILL.md](.agents/skills/bug-board/SKILL.md)。`/bugs` 是本项目的对话口令。反馈板用于收集和复审，代码修复仍遵循本项目的票据、测试与提交规范。只提交能力框架，问题、导出清单和运行缓存保留在本地。

### Issue tracker

Issues and specs use the local tracker under `.scratch/`. See `docs/agents/issue-tracker.md` before creating, reading, updating, or closing an issue.

### Triage labels

Use the five default canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

This repository uses the single-context domain documentation layout. See `docs/agents/domain.md`.

### Agent 与 MCP 画布能力

新增或修改画布读取、编辑与运行能力时，同步检查内置 Agent 和 Canvas MCP 的入口、公共字段投影、参数校验和定向测试。两端共用画布方案与执行逻辑。权限和交互以 [画布能力规范](docs/adr/0025-scoped-canvas-automation.md) 为准。

### 模型 API

改动模型调用前阅读[四层架构规范](docs/architecture/model-api/README.md)和[切换范围](docs/architecture/model-api/migration.md)。分阶段迁移，新核心的调用方只依赖公共接口。不得把供应商分支、原始响应解析和已保存凭据引入业务层。协议或配置变更按[接入验收规范](docs/architecture/model-api/testing.md)补齐离线样本与对应入口测试。迁移期间保护现有数据和媒体执行能力。

### Git commits

提交信息使用中文，并保留关联的本地 Issue ID。

### UI 一致性

调整布局、控件或交互状态时，按[同类界面同步变更](DESIGN.md#同类界面同步变更)查全使用入口，共享实现并跨入口验收。节点参数须覆盖注册表中的浮层、停靠和内嵌布局。

### Test selection

测试按 [docs/testing.md](docs/testing.md) 选范围。小改动只跑相关测试，缺覆盖就补用例并登记。全量回归显式运行，聚焦发布和主要工作流。此规则优先于技能的默认测试范围。

每次实际全量回归都通过统一入口采集各阶段、文件和用例耗时，成功和失败均交付本地 HTML 链接。独立测试与所有发布版本合计只保留最近一次全量耗时明细。发布时从复盘页核对对应轮次的耗时入口。遵循 [全量计时与回收](docs/testing.md#全量计时与回收)，不另外累积逐项日志，不提交或上传明细。

### Release notes

发布或修改 GitHub Release 时，先阅读 [发布规范](docs/releasing.md)，每个标签都要提交对应的更新说明文件。新版本发布全过程按版本保留本机检查、失败、修复和复测记录。发布收尾执行 `node scripts/release-report.mjs <tag> sync`，核对本机记录与远端结果后交付本地 HTML 链接。发布中止时保留并交付当前复盘，说明未完成项。复盘、原始日志和票据保留在 `.scratch/`，不得提交或上传。
