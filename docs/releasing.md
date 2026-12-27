# 发布版本

## 固定版本号规则：逢十进一

版本格式固定为 `v主版本.次版本.修订号`。每次发布修订号加 1；修订号达到 10 时归零并将次版本加 1；次版本达到 10 时归零并将主版本加 1。次版本、修订号只能为 `0` 至 `9`，主版本不限制位数，各段不得有多余前导零。不得改用 `v3.6.11` 等连续累加修订号的方式。

- `v3.7.8` → `v3.7.9` → `v3.8.0`。
- `v3.9.9` → `v4.0.0`；`v9.9.9` → `v10.0.0`。
- 已发布的历史标签不改名。当前 `v3.6.10` 是历史例外，**下一版固定为 `v3.7.0`**，此后按上述规则递增。

发布说明验证会调用 `scripts/validate-release-version.ps1` 强制检查；仅兼容已发布的 `v3.5.10`、`v3.5.11`、`v3.5.12` 和 `v3.6.10`，不得新增例外。更新仓库规则不会自动修改当前已发布版本号或触发发布。

每次创建或更新 GitHub Release，先在仓库中提交 `docs/releases/<tag>.md`。例如 `v3.5.7` 使用 `docs/releases/v3.5.7.md`。说明文件与版本号修改一起进入发布标签所指的提交；发布工作流直接读取该文件作为 Release 正文。

## 更新说明格式

参照 [v3.5.6](releases/v3.5.6.md) 编写，按以下顺序填写：

1. `## 🚀 <版本号> 更新内容`：用主题小节和具体条目说明用户能观察到的新增、修复或行为变化。
2. `## 💡 升级说明`：写明是否需要迁移、备份或额外操作；无需操作时明确说明。
3. `## 📦 下载`：列出本次实际发布的包名与平台。
4. `## 🔗 完整变更`：链接到上一正式版本与本版之间的 GitHub compare 页面。

内容应对应本次标签包含的实际改动。发布前运行 `scripts/validate-release-notes.ps1 -TagName <tag>`，确认文件和结构有效。占位内容不能用于发布。

## 发布进度页面

每次发布运行 `scripts/validate-release-readiness.ps1 -TagName <tag> -NoPause` 时，脚本会自动在本机启动发布进度服务并打开浏览器页面。服务只监听本机 `127.0.0.1` 上由系统临时分配的空闲端口，不使用固定端口，因此不会占用本机其他应用（例如 designlog）的端口。页面随检查实时更新，展示“检查版本和说明 → 跑全部自动测试 → 检查素材和发布文件 → 确认能否发布”这条主线。检查期间保持命令运行；命令结束或被中断时进度服务会自动关闭，不需要手动启动或清理后台服务。页面与脚本文件位于 `release-progress/index.html`、`scripts/release-progress.mjs` 和 `scripts/release-progress.ps1`。

## 发布步骤

日常修改按 [测试分层](testing.md) 执行 `scripts/check-daily.ps1`。发布前使用 `scripts/validate-release-readiness.ps1 -TagName <tag> -NoPause`。涉及更新器时，在保留上一个发布标签的检出中运行 `tests.test_update_restart`。Windows 将 `CAINFLOW_TEST_UPGRADE_ZIP` 指向本次构建的 ZIP 后，该测试会运行 v4.3.4 替换助手并等待新版桌面就绪。用上个版本的更新器读取本次实际 ZIP，在独立安装目录完成退出替换和重启，核对旧工作流、数据库和导出原图。上个版本无法自动更新的安装位置，应在该标签的升级说明中给出手动替换步骤。该入口复用 `scripts/check-full.ps1` 执行清单中的发布回归，并检查更新说明、回归工作流与 Media asset 安全门禁。涉及专项场景的发布补跑相关专项测试。

1. 完成代码复核与发布门禁，更新 `js/core/constants.js` 中的版本号，并编写对应版本说明。
2. 按 `AGENTS.md` 的要求使用中文提交信息并附本地 Issue ID。在发布提交上创建版本标签，用 `git push origin refs/tags/<tag>` 推送该标签。标签推送触发 `.github/workflows/release.yml`，由 GitHub Actions 编译、打包并发布 GitHub Release。
3. 等待该标签的发布工作流完成，核对构建提交和 Release 的实际附件。按本次实际交付内容定稿中文 Release 说明，用 🚀 更新内容、💡 升级说明、📦 下载、🔗 完整变更组织正文，并在下载区列出已上传的平台包。
4. 发布后补写或修订正文时，同步更新 `docs/releases/<tag>.md`，运行说明校验，再用 `gh release edit <tag> --notes-file docs/releases/<tag>.md` 更新线上正文。重新读取 Release，确认正文、下载文件名和比较链接正确。
