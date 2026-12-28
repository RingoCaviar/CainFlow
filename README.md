# CainFlow

**CainFlow** 是一款受 ComfyUI 启发的轻量级节点式 AI 编排工具。发布版使用 pywebview 提供独立桌面窗口，配合内置 Python 服务提供工作流、设置、媒体恢复、更新与下载等能力。

![CainFlow APP 界面](.github/show.png)

## 下载

- 发布版下载：<https://github.com/RingoCaviar/CainFlow/releases/latest>
- 推荐普通用户直接下载发布版 ZIP，解压后启动即可
- 推荐开发者克隆源码后本地运行，便于调试前端与后端逻辑

## 功能特点

- 节点式工作流编排，适合串联图片、文本、视频等多种处理流程
- 原生前端实现，启动轻量，易于按模块扩展
- 本地保存工作流与历史数据，默认不依赖云端托管
- 内置工作流管理、媒体恢复、下载、更新和日志能力
- 提供 Windows 发布版，并支持构建 macOS 发布包

## 当前版本

- 版本来源：[js/core/constants.js](D:/mygithub/CainFlow/js/core/constants.js) 中的 `APP_VERSION_NUMBER`
- 最新发布版请以 [GitHub Releases](https://github.com/RingoCaviar/CainFlow/releases/latest) 为准


## 运行方式

### 方式一：使用发布版

1. 前往 [Releases](https://github.com/RingoCaviar/CainFlow/releases/latest) 下载最新压缩包。
2. Windows 用户解压后运行 `CainFlow.exe`。
3. macOS 用户解压后运行 `CainFlow`，首次运行如被系统拦截，需要在系统安全设置中手动放行。

Windows 桌面版使用系统 WebView2 Runtime。Windows 11 已内置；少数缺失该组件的设备启动时可选择“使用浏览器模式”“打开 WebView2 官方安装页面”或“退出”。浏览器回退模式优先使用本地端口 8767；该端口不可用时会询问是否改用随机端口，并保留一个用于重新打开浏览器或停止 CainFlow 服务的状态窗口。也可以直接访问[微软 WebView2 官方下载页面](https://developer.microsoft.com/microsoft-edge/webview2/)进行安装。

### 方式二：源码运行

适合需要修改前端、后端或打包脚本的开发者。

1. 安装 Python 3，并运行 `python -m pip install -r requirements.txt`。
2. 克隆或下载本仓库源码。
3. 在项目根目录运行 [start_cainflow.bat](D:/mygithub/CainFlow/start_cainflow.bat)。
4. 默认打开独立桌面窗口。调试带 Python 后端的浏览器模式可运行 `python server.py --browser --port 8767`。

说明：

- 本地启动脚本依次查找 `.venv\Scripts\python.exe`、`python_runtime\python.exe`、系统 `python` 和 `py`
- 当前 Python 运行时依赖记录在根目录 [requirements.txt](D:/mygithub/CainFlow/requirements.txt)，如果你新增了 Python 依赖，记得同步补充
- 桌面模式使用随机回环端口并限制单实例运行，不受 `8767` 占用影响
- Windows 数据保存在程序旁；macOS 数据保存在 `~/Library/Application Support/CainFlow/`

### 本机预览静态 Web 版

安装 Node.js 24 后，双击 `start_cainflow.bat`，在 3 秒内按 **W**。按 **D** 或等待 3 秒启动桌面版。也可以在 `scripts\script-menu.bat` 选择 **W**，或直接运行 `.\start_cainflow.bat --web`。

预览使用与部署相同的构建逻辑，无需 Python。浏览器会自动打开 [本机预览](http://127.0.0.1:8768/)。保持启动窗口开启，按回车停止。修改源码后重启预览。草稿和媒体保存在当前浏览器中，请使用相同的浏览器配置和地址重开。

#### 网页版保存与恢复

- 在 **设置 → 常规设置 → 生成与运行** 选择电脑目录，生成结果会在浏览器保留原件，并向授权目录另存一份。浏览器不支持目录选择或权限过期时，可以从历史记录下载。打开提示词命名后，文件名可能包含提示词内容。
- 在 **设置 → 导出配置** 勾选通用设置和工作流，或选择 **完整站点备份** 下载 `.cainflow` 文件。完整备份包含个人数据和站点历史原件，不带供应商密钥、外部文件和访问授权。请另外保管外部原文件。
- 在 **设置 → 导入配置 → 恢复站点备份** 选择可信备份。先关闭同站点的其他标签页。恢复会替换当前工作流和设置，保留已有历史原件，恢复后需重新填写密钥和授权文件。
- 在 **清理缓存 → 迁移与修复** 检查素材副本。缺失或损坏时可选择原件，只有内容匹配才会修复。恢复出厂设置会删除此浏览器中的本站数据，包括历史原件，不会删除自行选择的电脑目录。
- 网页直接连接供应商和媒体地址。对方需要允许当前网页跨域访问。若提交后连接中断，请先核对上游任务，避免重复计费。

## 画布 MCP

本机 MCP 客户端可以通过 stdio 读取、编辑和运行当前画布，并读取运行结果。见 [画布 MCP 配置](docs/canvas-mcp.md)。

## 首次配置模型

1. 打开 **设置 → 供应商与模型 → 添加供应商**，填写服务地址和 API 密钥。离开输入框后自动保存，保存时不会试调模型。更换站点需要重新填写密钥。
2. 点 **获取模型列表**，勾选后确认添加。也可以点 **手动添加**，输入完整模型 ID 后回车。展开模型，为需要的对话、生图或视频能力分别选择协议。
3. 回到节点或助手，先选供应商，再选模型。**可选用** 表示本地配置齐全。实际交付后，设置里会按供应商、模型和用途显示调用成功时间。

升级前请备份完整应用数据。启动时会自动导入能确认的配置，其余项目按设置中的提示补齐。已有视频或组图任务优先恢复原任务，结果未知时先在原站点核实。遇到启动失败，请先检查磁盘空间和写入权限，恢复后点 **重新加载**。[数据保护和恢复步骤](docs/architecture/model-api/migration.md#故障恢复与回退)

旧站点或密钥失效时，请核对原地址并重新填写密钥。旧协议缺失时，展开对应模型，为受影响的能力重新选择协议。依赖自定义脚本的连接需要先按[协议接入说明](js/features/model-api/protocols/README.md)补齐定义。应用不再扫描或执行用户目录中的协议脚本，原文件可以保留。

## 隐私与数据

- 工作流与大部分配置默认保存在本地
- API Key 由本地应用保存与使用。能操作已打开应用的人可以在设置中查看和复制密钥
- 更新、下载、代理探测等能力会按你的配置访问外部网络

## 🙏 致谢
感谢真诚、友善、团结、专业的 Linuxdo 社区，让我用到那么多Token

[LinuxDo](https://linux.do/)

## 开源许可

CainFlow 主项目使用 [GNU GPL v3.0](LICENSE)。

仓库中包含随源码分发的第三方组件：

- `js/vendor/three.module.js`：Three.js，使用 MIT License

更多第三方版权与许可说明见 [NOTICE](D:/mygithub/CainFlow/NOTICE)。

## Star History

<a href="https://www.star-history.com/?repos=RingoCaviar%2FCainFlow&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&theme=dark&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
 </picture>
</a>

### UI 设计规范

界面控件样式与交互约定见 [UI 设计手册](docs/ui-handbook.md)。
