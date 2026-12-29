## Agent skills

### 问题反馈板

用户输入 `/bugs`、`$bug-board`、要求打开问题反馈板或粘贴该板导出的修复清单时，使用 [.agents/skills/bug-board/SKILL.md](.agents/skills/bug-board/SKILL.md)。`/bugs` 是本项目的对话口令。反馈板用于收集和复审，代码修复仍遵循本项目的票据、测试与提交规范。只提交能力框架，问题、导出清单和运行缓存保留在本地。

### 模型接入

用户说“帮我适配这个平台的新模型”、要求接入供应商或扩展模型协议，或点名 `$model-api-onboarding` 时，使用 [.agents/skills/model-api-onboarding/SKILL.md](.agents/skills/model-api-onboarding/SKILL.md)。先检查能否直接使用已有协议。只问“选哪个协议”或“能不能用”时，仅给出选择依据和缺口，不开始开发。

### Issue tracker

Issues and specs use the local tracker under `.scratch/`. See `docs/agents/issue-tracker.md` before creating, reading, updating, or closing an issue.

### Triage labels

Use the five default canonical triage labels. See `docs/agents/triage-labels.md`.

### Domain docs

This repository uses the single-context domain documentation layout. See `docs/agents/domain.md`.

### 双端同步开发

- 新增功能、修改功能和修复 Bug 时，默认同时检查 Local（桌面窗口和 Python 浏览器模式）与 Web（纯静态站点）的使用入口和行为。即使问题只在一端报告，也要检查另一端是否存在同类问题。
- 能共用的代码只写一份。两端复用界面、业务规则和执行逻辑，文件访问、存储、网络和窗口等平台差异通过适配层处理。
- 每次功能变更或修复都要按 [测试规范](docs/testing.md) 分别运行 Local 和 Web 的相关测试。共享功能在两端验证相同的用户操作和预期结果，修复 Bug 时覆盖原复现场景。平台专属功能也要在另一端验证入口、限制提示或降级行为，确认既有功能不受影响。
- 缺少覆盖时补齐并登记用例。交付时分别说明两端的测试结果，未能执行的项目须注明原因，不得将单端通过视为双端验收通过。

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

新增、移动、删除测试或修改执行器时遵守[测试控制台接入规范](docs/testing.md#测试控制台接入规范)。统一使用 `scripts/test-groups.json` 登记和 `scripts/run-tests.mjs` 选测，核对日常、全量、自选三种范围。保留暂停、停止、计时、可定位且脱敏的失败摘要以及无界面运行能力。

每次实际全量回归都通过统一入口采集各阶段、文件和用例耗时，成功和失败均交付本地 HTML 链接。独立测试与所有发布版本合计只保留最近一次全量耗时明细。发布时从复盘页核对对应轮次的耗时入口。遵循 [全量计时与回收](docs/testing.md#全量计时与回收)，不另外累积逐项日志，不提交或上传明细。

### Release notes

发布或修改 GitHub Release 时，先阅读 [发布规范](docs/releasing.md)，每个标签都要提交对应的更新说明文件。新版本发布全过程按版本保留本机检查、失败、修复和复测记录。发布收尾执行 `node scripts/release-report.mjs <tag> sync`，核对本机记录与远端结果后交付本地 HTML 链接。发布中止时保留并交付当前复盘，说明未完成项。复盘、原始日志和票据保留在 `.scratch/`，不得提交或上传。
