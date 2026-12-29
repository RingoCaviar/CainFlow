# CainFlow

CainFlow 是一款受 ComfyUI 启发的节点式 AI 创作工具。接入自己的模型供应商后，你可以把提示词、图片、音频和视频连成工作流，在画布上比较结果、调整参数，再把满意的结果交给下一个节点。

[下载桌面版](https://github.com/RingoCaviar/CainFlow/releases/latest) · [快速开始](#快速开始) · [配置模型](#首次配置模型) · [生成视频](#视频生成与参考素材) · [配置 OSS](#配置对象存储-oss) · [备份与恢复](#数据与备份) · [源码运行](#源码运行与静态部署)

![海湾暮色工作流，文字和海岸参考图接入图片生成节点，生成的夕阳图再接入视频生成节点](.github/show.png)

*「海湾暮色」示例工作流用提示词把白天的海湾变成日落场景，再用日落图生成视频。图中图片和视频均为演示素材。*

## 快速开始

| 我想做什么 | 从哪里开始 | 数据放在哪里 |
| --- | --- | --- |
| 直接在 Windows 或 macOS 上使用 | 下载桌面版，解压运行 | 本机应用数据目录 |
| 在浏览器里使用本机 Python 服务 | [启动本机服务](#本机-python-服务)，打开 `http://127.0.0.1:8767` | 与同目录启动的桌面版共用本机数据 |
| 使用纯静态网页，不运行 Python | [启动 Web 预览或构建静态站点](#源码运行与静态部署) | 当前浏览器的本站存储 |

**第一次使用只需配置模型。** 可以先用一个「智能对话」或「图片生成」节点试跑。需要让模型通过临时链接读取本地视频或文件时，再配置 [对象存储](#配置对象存储-oss)。

### 使用桌面发布版

从 [GitHub Releases](https://github.com/RingoCaviar/CainFlow/releases/latest) 下载对应平台的 ZIP，完整解压到有写入权限的目录。

- **Windows** 运行 `CainFlow.exe`。若缺少 WebView2，可按提示使用浏览器模式，或安装 [Microsoft WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。
- **macOS（Apple 芯片）** 解压后运行 `CainFlow`。

本文介绍当前仓库的功能。已下载的版本可能没有最新的视频协议或对象存储入口，请核对[发布记录](https://github.com/RingoCaviar/CainFlow/releases)。源码版本号见 [APP_VERSION_NUMBER](js/core/constants.js)。

## 首次配置模型

CainFlow 不附带模型账号或额度。使用前请准备好供应商提供的服务地址、模型 API 密钥和完整模型 ID。

1. 打开 **设置 → 供应商与模型 → 添加供应商**，填写名称、服务地址和 API 密钥。移开焦点后自动保存，保存时不会试调模型。更换站点地址需重新填写密钥。
2. 选择 **获取模型列表**，勾选模型并确认添加。也可以点 **手动添加**，输入模型 ID 后按回车。展开模型，分别为需要的对话、生图、视频能力选择匹配的协议。
3. 回到画布，新建节点，先选供应商，再选模型。**可选用** 表示本地配置齐全。实际调用成功后，设置页会按模型和用途记录成功时间。
4. 在节点中填写提示词，通过右键菜单查看请求体。确认模型和参数后运行节点，供应商可能按调用计费。

### 从一个节点到一条工作流

- **图片创作**　把「导入」的图片输出连到「图片生成」的参考图端口，填写提示词。生成后可将结果继续作为参考，或从历史记录中复用。
- **视频创作**　把生成的图片接到「视频生成」的首帧，或把一段视频接到另一个视频节点作为参考。节点会根据模型显示可用端口。
- **Agent 辅助**　用自然语言描述创作目标，先审阅 Agent 提出的画布修改，再决定应用或执行。需要让本机外部客户端操作已保存的工作流时，见[画布 MCP](#画布-mcp)。

## 视频生成与参考素材

以 [OpenLux](https://doc.openlux.ai/) 为例，供应商服务地址填 `https://api.openlux.ai`，无需在末尾追加 `/v1`。手动添加模型时，按账号实际可用的模型选择协议。

| CainFlow 视频协议 | 示例模型 ID | 可尝试的输入 |
| --- | --- | --- |
| OpenLux · Muse Video / 2.0 | `muse-video-2.0` | 提示词、参考图、参考视频。旧版 `muse-video` 不支持参考视频 |
| OpenLux · Seedance 2.0 / 2.5 / 2.6 | `doubao-seedance-2-0-260128` | 首尾帧模式，或参考图、参考视频、参考音频组合 |

**用本地视频做参考**　新建「导入」节点，选择视频文件，将「视频输出」连到「视频生成」的「参考视频」。也可以直接把上一个视频生成节点的输出连到这里。已有模型可访问的链接时，可在节点「更多」中填写 URL。

**加入声音**　使用 Seedance 时，将 MP3 或 WAV 接到「参考音频」，并开启「生成音频」。本地音频可直接内联，每个文件最多 15 MB。Seedance 2.0 还需要一张参考图或一段参考视频。首尾帧和参考素材不能混用。

**先检查再提交**　右键视频节点，打开 **更多 → 查看请求体**。预览会隐藏媒体内容和资源地址，不上传 OSS，也不提交生成任务。不同版本的时长、分辨率、素材数量及编辑与延长限制见 [OpenLux 视频请求规范](docs/architecture/model-api/openlux-video.md)。

## 配置对象存储 OSS

当模型只接受视频链接，而你手里只有本地文件时，CainFlow 可以将文件上传到你自己的私有存储桶，再把有时限的读取链接交给模型供应商。无需自建中转服务器，也不用开放本机端口。

| 素材来源 | CainFlow 如何处理 |
| --- | --- |
| 第一次使用本地参考视频 | 运行时检查桶中是否已有相同内容，缺失时上传并验证可读性 |
| 上一个视频节点的结果 | 优先复用同一供应商的可读链接，失效时尝试从原任务取得新链接，再尝试用本地副本和 OSS 恢复 |
| 已经上传的文件 | 重新签名，通常无需重复上传。若存储桶已清理文件，则需要可用的本地副本或原件 |
| 手动填写的外部 URL | 由你维护，链接失效后需要自行更换 |
| 对话或生图的原件附件 | 另行勾选附件上传选项，仅对支持链接的协议生效 |

### 第一步　准备私有存储桶

下面用 **七牛云 Kodo** 演示如何准备空间。其他服务的连接参数见[其他 S3 兼容服务](#其他-s3-兼容服务)。

1. 在七牛云控制台打开 **对象存储 → 空间管理**，[新建空间](https://developer.qiniu.com/products/kodo/kodo-console-guide/bucket-management/0-the-new-space)或选择已有空间，访问控制选私有。
2. 在 **空间概览** 记下存储区域和 **S3 空间名**。显示名称与 S3 空间名可能不同，请以 [S3 空间名](https://developer.qiniu.com/products/kodo/development-guidelines/aws-s3-compatible/0-s3-access-domainname) 为准。
3. 在七牛云控制台的[密钥管理](https://portal.qiniu.com/user/key)中确认 Access Key 和 Secret Key。建议为 CainFlow 使用[权限受限的子用户](https://developer.qiniu.com/products/kodo/data-security-best-practices/1-reduce-because-of-the-account-password-reveal-that-brings-the-risk-of-unauthorized-access)，仅允许读写目标目录的对象。使用临时凭据时，同时取得配套的安全令牌。
4. 建议给专用目录（例如 `cainflow/`）设置生命周期清理规则，保留时间要覆盖模型排队和处理的时间。**链接过期不会删除文件**，云服务商可能收取存储和流量费用。

### 第二步　允许 CainFlow 跨域读写

上传和读取验证由浏览器或桌面窗口直接发起。七牛云可在 **空间设置 → 跨域设置** 查看已有规则，其他平台通常称为 CORS。已有规则满足下表时无需重复添加。七牛云添加自定义规则后只允许匹配的请求，详情见[跨域设置说明](https://developer.qiniu.com/products/kodo/kodo-console-guide/bucket-management/space-settings/5-set-the-cross-domain-resource-sharing)。

| 配置项 | 建议填写 |
| --- | --- |
| 允许来源 Origin | 使用 CainFlow 的实际来源，包含协议、域名和端口，不带路径。下面列出了常见值 |
| 允许方法 Methods | `GET`、`PUT`，并确保服务能响应浏览器的 `OPTIONS` 预检 |
| 允许请求头 Headers | `Range`、`Content-Type`，在七牛云控制台分两行填写 |

- **静态 Web 预览**使用 `http://127.0.0.1:8768`。部署到 `https://flow.example.com/app/` 时用 `https://flow.example.com`。
- **Python 浏览器模式**按下方命令启动时使用 `http://127.0.0.1:8767`。`localhost` 和 `127.0.0.1` 是不同来源。
- **独立桌面窗口**每次启动时分配本机端口。若服务商支持端口通配，可用 `http://127.0.0.1:*`。若只接受精确来源，建议改用固定端口的 Python 浏览器模式。请保留桶的私有访问权限。

### 第三步　在 CainFlow 填写对象存储

打开 **设置 → 供应商与模型**，选中要接收素材的模型供应商，展开连接设置中的 **对象存储**。配置按模型供应商及其站点地址分别保存。**模型 API 密钥填在上方的供应商连接里，下面填写云存储的凭据。**

![Web 版对象存储设置，选择七牛云华东浙江预设，填写 S3 空间名并勾选在此浏览器记住密钥](.github/oss-qiniu.png)

图中是 Web 版保存前的设置。请将 `my-video-refs` 换成自己的 S3 空间名，并填写图中留空的 Access Key ID 和 Secret Access Key。

| 界面字段 | 七牛云华东浙江示例 | 填写说明 |
| --- | --- | --- |
| 服务预设 | 七牛云 · 华东 · 浙江 | 选实际区域，自动填入服务地址、签名区域和访问方式 |
| 服务地址（不含桶名） | `https://s3.cn-east-1.qiniucs.com` | 使用 S3 服务地址，去掉桶名和文件路径，不填 CDN 域名或模型 API 地址 |
| 签名区域 | `cn-east-1` | 必须与空间所属区域一致 |
| S3 空间名 | `my-video-refs` | 换成控制台显示的 S3 空间名 |
| 访问方式 | 路径式 | 路径式把桶名放在域名后，虚拟主机式把桶名放在域名前 |
| 目录前缀 | `cainflow` | 与授权和自动清理规则对应 |
| 链接有效期（分钟） | `60` | 可填 5 至 10080。排队时间长时适当延长，临时凭据可能更早失效 |
| Access Key ID | 存储服务的 Access Key | 填写与下方密钥配对的 ID |
| Secret Access Key | 存储服务的 Secret Key | 请勿把密钥写入提示词、工作流或截图 |
| 临时安全令牌（可选） | 使用长期密钥时留空 | 使用临时凭据时填写同一组凭据的 Session Token |

如需让对话或生图模型读取原文件，勾选 **同时上传支持链接的对话和生图文件附件**，把「导入」的「原件输出」连到「文件附件」。支持 Responses 和 Google 的相应文件链接格式，实际可读类型取决于模型。专用上传接口和其他传输方式见[对象存储说明](docs/architecture/model-api/object-storage.md)。

点击 **保存并启用**。如果旧版本只保存了桶名等设置，升级后需要补填一次密钥。

- **桌面版与本机服务**使用系统保护的本机凭据库，重启后自动恢复。
- **网页版**默认勾选 **在此浏览器记住密钥**，共用设备请取消勾选后保存。
- **修改配置**时，凭据全部留空即可保留原值。更换服务地址、轮换密钥或临时令牌失效时，重新填写完整凭据。
- **清除密钥**保留区域、桶名等设置，方便稍后重新授权。
- **停用并清除配置**移除该供应商当前站点的对象存储设置和凭据。两种清除方式都不会删除云端文件或撤销已签发的链接。

#### 其他 S3 兼容服务

选择 **自定义 S3 兼容服务**。服务需支持 S3 Signature V4 预签名 GET 和 PUT。下表仅列示例，请替换为实际区域和账号信息。

| 服务 | 服务地址 | 签名区域 | 访问方式 |
| --- | --- | --- | --- |
| [阿里云 OSS](https://help.aliyun.com/zh/oss/developer-reference/use-aws-sdks-to-access-oss) | `https://s3.oss-cn-hangzhou.aliyuncs.com` | `cn-hangzhou` | 虚拟主机式 |
| [腾讯云 COS](https://cloud.tencent.com/document/product/436/41284) | `https://cos.ap-guangzhou.myqcloud.com` | `ap-guangzhou` | 虚拟主机式，桶名含 APPID |
| [Cloudflare R2](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) | `https://<账户ID>.r2.cloudflarestorage.com` | `auto` | 路径式 |
| [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html) | `https://s3.us-east-1.amazonaws.com` | `us-east-1` | 虚拟主机式 |

### 第四步　在画布验证

1. 选支持参考视频的模型，通过「导入媒体副本」选择一段不含敏感内容的短视频，连到「参考视频」。可用提示词「保留原视频的镜头运动，把场景换成雨后的街道」。
2. 右键查看请求体，确认参考视频已接入。**预览只能检查参数**，设置页的「已启用」也只表示配置已保存。
3. 如果接受实际上传和模型调用费用，再运行节点。首次使用新文件时，CainFlow 会先上传、验证临时链接，再向模型提交任务。可到桶的指定目录核对文件。单个上传文件上限为 200 MB，模型还可能有更严格的限制。

| 遇到的问题 | 先检查什么 |
| --- | --- |
| 找不到对象存储入口 | 先保存模型供应商连接，退出连接编辑状态，确认使用的版本包含该功能 |
| 节点没有「参考视频」端口 | 核对完整模型 ID 和视频协议，例如 Muse 需要 2.0 版本 |
| 连接失败或跨域报错 | 检查来源、端口、GET、PUT 和请求头。Web 版还需模型供应商、结果下载地址分别允许跨域 |
| 上传或读取返回 403 | 核对区域、S3 空间名、访问方式、读写权限、系统时间及临时令牌 |
| 上传成功但模型读不到 | 确认模型服务器能直接访问签名地址，检查链接有效期、防盗链和文件格式 |
| 提交后断线或结果未知 | 先核对原供应商的任务记录，优先恢复原任务，避免重复计费 |

## 数据与备份

### 桌面版与本机服务

Windows 发布版默认在程序旁保存 `data/` 和 `workflows/`，macOS 发布版保存在 `~/Library/Application Support/CainFlow/`。源码运行默认使用项目目录。升级前退出程序，备份完整应用数据和另行保存的原件。系统保护的密钥换机后可能需要重新填写。

升级遇到配置缺失时，先核对供应商地址、密钥和各项能力的协议。启动失败时先检查磁盘空间与写入权限，再点 **重新加载**。详见[故障恢复与回退](docs/architecture/model-api/migration.md#故障恢复与回退)。

### 静态网页版

- **保存结果**　在 **设置 → 常规设置 → 生成与运行** 授权电脑目录，可在浏览器保存原件的同时另存一份。权限失效时可从历史记录下载。开启提示词命名后，文件名可能包含提示词内容。
- **迁移站点**　更换浏览器、站点地址或清理浏览器数据前，在 **设置 → 导出配置 → 完整站点备份** 下载 `.cainflow`。备份含个人数据和历史原件，不含供应商密钥、OSS 凭据、外部原文件及访问授权。
- **恢复备份**　关闭同一站点的其他标签页，在 **设置 → 导入配置 → 恢复站点备份** 选择可信文件。恢复会替换当前工作流和设置，保留已有历史原件。恢复后核对密钥和文件授权。
- **修复素材**　在 **清理缓存 → 迁移与修复** 检查缺失或损坏的副本。选择内容匹配的原件即可修复。恢复出厂设置会删除当前浏览器里的本站数据，包括历史原件。

### 隐私与访问权限

工作流和历史记录默认保存在本机或浏览器。运行模型时，提示词与所选素材会发送给对应供应商。启用 OSS 后，需托管的文件还会发送到指定存储桶。持有有效签名链接的人可以读取对应文件，请勿公开分享。

模型 API 密钥和 OSS 凭据均不随工作流导出。能操作已打开应用的人可能在设置中查看或复制模型 API 密钥。更新、下载和代理探测等功能也会按配置访问网络。

## 源码运行与静态部署

以下命令均在克隆或解压后的仓库根目录执行。

### 本机 Python 服务

安装 Python 3，使用同一个 Python 环境安装[运行依赖](requirements.txt)并启动桌面窗口。

```sh
python -m pip install -r requirements.txt
python server.py
```

Windows 也可以双击 [start_cainflow.bat](start_cainflow.bat)，按 **D** 或等待 3 秒。脚本依次查找 `.venv\Scripts\python.exe`、`python_runtime\python.exe`、系统 `python` 和 `py`。

需要固定端口时，任选以下一种方式。仅供本机使用时建议选第一种，启动后手动打开 [CainFlow 本机服务](http://127.0.0.1:8767/)。

```sh
# 只监听本机回环地址，不自动打开窗口
python server.py --headless --port 8767

# 自动打开浏览器，默认监听所有网络接口
python server.py --browser --port 8767
```

### 静态 Web 预览与构建

安装 Node.js 24。Windows 双击启动脚本后在 3 秒内按 **W**，或运行 `.\start_cainflow.bat --web`。也可直接使用以下命令。

```sh
node --experimental-vm-modules scripts/preview-web.mjs
```

打开 [本机 Web 预览](http://127.0.0.1:8768/)，保持终端开启，按回车停止。修改源码后重启预览。使用相同的浏览器配置和站点地址重新打开，才能继续访问原有数据。

在[脚本菜单](scripts/script-menu.bat)选 **B. 构建静态 Web 发布包** 即可生成站点。菜单会自动避开已有目录。直接运行下面的命令时，请指定尚不存在的输出目录。

```sh
node scripts/build-web.mjs dist/web
```

将生成目录内的 `index.html` 和 `releases/` 一起部署到 HTTPS 静态站点，保留目录结构。不要把整个源码目录发布到公网。更新站点前请先备份，尽量沿用原站点地址。

## 画布 MCP

本机服务支持通过 stdio 让 MCP 客户端按工作流 ID 读取、编辑和运行**已保存的工作流**。在 **设置 → 常规设置 → 外观与画布 → 画布 MCP** 启用后，复制客户端配置。依赖、权限及可用操作见[画布 MCP 配置](docs/canvas-mcp.md)。已保存画布的后台执行无法使用浏览器中的 OSS 授权。

## 开发与测试

- 在脚本菜单选 **8. 测试**，或运行 `node scripts/run-tests.mjs --choose` 打开测试控制台。可选择日常、全量或自选范围。详见[测试说明](docs/testing.md)。
- 接入模型前请阅读[模型 API 架构](docs/architecture/model-api/README.md)和[协议接入说明](js/features/model-api/protocols/README.md)。应用不再扫描或执行用户目录中的协议脚本。
- 画布及参数控件的交互约定见 [UI 设计手册](docs/ui-handbook.md)和[节点样式规范](docs/node-style-spec.md)。

## 🙏 致谢

感谢真诚、友善、团结、专业的 Linuxdo 社区，让我用到那么多Token

[LinuxDo](https://linux.do/)

## 开源许可

CainFlow 主项目使用 [GNU GPL v3.0](LICENSE)。

仓库随源码分发的 Three.js（`js/vendor/three.module.js`）使用 MIT License。

更多第三方版权与许可说明见 [NOTICE](NOTICE)。

## Star History

<a href="https://www.star-history.com/?repos=RingoCaviar%2FCainFlow&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&theme=dark&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
 </picture>
</a>
