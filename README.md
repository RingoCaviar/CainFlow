# CainFlow

CainFlow 是一款受 ComfyUI 启发的 AI 创作工具。把画布上的节点连起来，就能用一张照片生成插画，再把插画做成视频。

[下载桌面版](https://github.com/RingoCaviar/CainFlow/releases/latest) · [快速开始](#快速开始) · [配置模型](#首次配置模型) · [生成视频](#视频生成与参考素材) · [配置 OSS](#配置对象存储-oss) · [备份与恢复](#数据与备份) · [源码运行](#源码运行与静态部署)

![海湾暮色工作流，提示词和海岸插画连到图片生成节点，生成的日落图再连到视频生成节点](.github/show.png)

*「海湾暮色」工作流，图中使用演示素材。*

## 快速开始

从 [GitHub Releases](https://github.com/RingoCaviar/CainFlow/releases/latest) 下载对应的 ZIP，完整解压到可写目录。

- **Windows** 双击 `CainFlow.exe`。缺少 WebView2 时，可以按提示改用浏览器，或安装 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。
- **macOS（Apple 芯片）** 打开 `CainFlow`。

用浏览器也能打开 CainFlow。[本机 Python 服务](#本机-python-服务)和同目录的桌面版共用数据。[静态网页版](#静态-web-预览与构建)无需 Python，数据存在当前浏览器里。

## 首次配置模型

你需要自己的模型账号和 API 密钥。普通对话和生图不用配置对象存储（OSS）。

1. 打开 **设置 → 供应商与模型 → 添加供应商**，填入名称、服务地址和 API 密钥。点击输入框外的空白处即可保存。换地址后要重新填密钥。
2. 点 **获取模型列表**，勾选要用的模型并确认。列表里找不到时，点 **手动添加**，输入完整的模型 ID，按回车。
3. 展开模型，勾选要用的功能（对话、生图或视频），按供应商的 API 文档选择协议。「可选用」只表示配置已填齐。

### 生成第一张图

在画布空白处右键，添加「图片生成」节点。选好供应商和模型，输入「海边的红白灯塔，傍晚，复古旅行海报」，点 **生成**。供应商可能按次或按用量收费。

用自己的照片做参考时，添加「导入」节点，选一张图。从节点右侧的圆点拖一条线到「图片生成」左侧的输入口，再写下想改的地方。双击连线就能断开。

也可以点工具栏里的 **Agent**，告诉它想怎么改画布。看过修改方案后，再决定是否应用或运行。

## 视频生成与参考素材

以 [OpenLux](https://doc.openlux.ai/) 为例，供应商地址填 `https://api.openlux.ai`，末尾不用加 `/v1`。按下表配好模型后，在画布上添加「视频生成」节点，选中模型并填写提示词。

| 视频协议 | 示例模型 ID | 支持的输入 |
| --- | --- | --- |
| OpenLux · Muse Video / 2.0 | `muse-video-2.0` | 提示词、参考图、参考视频。旧版 `muse-video` 不支持参考视频 |
| OpenLux · Seedance 2.0 / 2.5 / 2.6 | `doubao-seedance-2-0-260128` | 提示词、首尾帧、参考图、参考视频、参考音频 |
| OpenLux · 可灵 Kling 文生视频 | `kling-video-v4.5-preview` | 提示词、画面比例 |
| OpenLux · 可灵 Kling 图生视频 | `kling-v3` | 提示词、首帧、可选尾帧 |
| OpenLux · 可灵 Kling Omni 全能参考 | `kling-v3-omni` | 提示词、参考图、首尾帧、参考视频或视频编辑 |
| OpenLux · 可灵 Kling 动作控制 | `kling-v2-6` | 人物图片、动作视频、可选提示词 |

- **用图片开场**　把图片连到 Seedance 的「首帧」。要指定结尾，再接「尾帧」。首尾帧和参考素材不能混用。
- **使用可灵**　手动添加完整模型 ID，按用途选择视频协议。如果要同时使用同一型号的文生和图生，可建两个不同名称的 OpenLux 供应商，分别绑定协议。切换前先处理完在途任务。
- **参考视频**　在「导入」节点选择 **导入媒体副本**，打开本地视频，把「视频输出」连到「参考视频」。上一个视频生成节点的输出也能直接连过来。如果已有模型能访问的链接，在「更多」里粘贴即可。
- **参考声音**　把 MP3 或 WAV 连到 Seedance 的「参考音频」，开启「生成音频」。音频直接发给模型，每个文件最多 15 MB。Seedance 2.0 还要接一张参考图或一段参考视频。

右键视频节点，选 **更多 → 查看请求体**，可以在生成前核对参数。预览会隐藏素材和链接，不上传文件，也不提交任务。各版本的时长、分辨率和素材数量限制见 [OpenLux 视频请求规范](docs/architecture/model-api/openlux-video.md)。

## 配置对象存储 OSS

有些模型只接受视频链接。配置 OSS 后，CainFlow 就能把本地视频上传到你的私有存储空间，再把临时链接发给模型。单个文件最多 200 MB，模型可能另有限制。

如果参考视频来自同一供应商，CainFlow 会先用原链接。链接失效时，先向供应商查询新链接，拿不到才尝试上传本地副本。手动粘贴的链接过期后要自己换。

下面以七牛云 Kodo 为例。其他平台请对照 [S3 兼容服务参数表](#其他-s3-兼容服务)。

### 第一步　在七牛云准备空间和密钥

1. 打开 **对象存储 → 空间管理**，[新建空间](https://developer.qiniu.com/products/kodo/kodo-console-guide/bucket-management/0-the-new-space)或选一个已有的**私有空间**。
2. 在 **空间概览** 记下存储区域和 [S3 空间名](https://developer.qiniu.com/products/kodo/development-guidelines/aws-s3-compatible/0-s3-access-domainname)。它可能和列表里的空间名称不同。
3. 到[密钥管理](https://portal.qiniu.com/user/key)获取 Access Key 和 Secret Key。建议用[子用户](https://developer.qiniu.com/products/kodo/data-security-best-practices/1-reduce-because-of-the-account-password-reveal-that-brings-the-risk-of-unauthorized-access)，只允许读写 `cainflow/` 目录。

**链接过期不会删除文件。** 建议设置自动清理规则，避免长期付费。保留时间要够模型排队和处理。

### 第二步　设置跨域访问

桌面版和网页版都会直接读写存储空间。打开七牛云的 **空间设置 → [跨域设置](https://developer.qiniu.com/products/kodo/kodo-console-guide/bucket-management/space-settings/5-set-the-cross-domain-resource-sharing)**，补齐下表中的权限，保留其他应用需要的规则。

| 跨域规则（CORS） | 填什么 |
| --- | --- |
| 允许来源 Origin | 填打开 CainFlow 的地址，只保留协议、域名和端口，见下方示例 |
| 允许方法 Methods | `GET` 和 `PUT`。服务还要能响应浏览器的 `OPTIONS` 预检 |
| 允许请求头 Headers | `Range` 和 `Content-Type`，在七牛云分两行填 |

- **本机浏览器**　按本文命令启动时，Python 服务填 `http://127.0.0.1:8767`，静态 Web 预览填 `http://127.0.0.1:8768`。注意 `localhost` 和 `127.0.0.1` 是不同来源。
- **已部署的网页**　例如打开的是 `https://flow.example.com/app/`，只填 `https://flow.example.com`。
- **桌面窗口**　每次启动的端口可能不同。存储服务支持端口通配时可填 `http://127.0.0.1:*`，否则建议用[固定端口的本机服务](#本机-python-服务)。

### 第三步　在 CainFlow 填写对象存储

打开 **设置 → 供应商与模型**，选中要用的模型供应商，在「连接设置」里展开 **对象存储**。换供应商或站点后要单独配置。

![Web 版对象存储设置，七牛云华东浙江示例](.github/oss-qiniu.png)

1. **服务预设**选空间所在地区。以「七牛云 · 华东 · 浙江」为例，系统会自动填入服务地址 `https://s3.cn-east-1.qiniucs.com`、签名区域 `cn-east-1`，并选中「路径式」。
2. **S3 空间名**填第一步记下的值，图中的 `my-video-refs` 只是示例。目录前缀默认是 `cainflow`，要和读写权限、清理规则一致。
3. **Access Key ID** 填七牛云的 Access Key，**Secret Access Key** 填 Secret Key。使用临时凭据时，还要填同一组的「临时安全令牌」。模型 API 密钥只填在上方的供应商连接里。
4. 点 **保存并启用**。桌面版和本机服务会记住密钥，重启后不用再填。Web 版默认勾选「在此浏览器记住密钥」，共用电脑上请先取消勾选再保存。

链接默认有效 60 分钟，可设为 5 到 10080 分钟。排队时间长时可以调大，但临时凭据可能更早失效。只要文件还在云端，再次使用时通常只需生成新链接。

### 第四步　在画布验证

「已启用」表示配置已保存。要验证上传，选一段不含隐私的本地短视频，连到「参考视频」，再点 **生成**。这会实际上传文件，模型调用可能收费。CainFlow 会先检查链接，能读取视频才提交任务。

| 遇到的问题 | 先检查什么 |
| --- | --- |
| 找不到「对象存储」 | 保存供应商连接，退出编辑。如果仍然没有，核对[发布版本](https://github.com/RingoCaviar/CainFlow/releases) |
| 没有「参考视频」输入口 | 核对模型 ID 和协议。Muse 要用 2.0 |
| 跨域报错 | 对照第二步检查地址、端口、方法和请求头。Web 版还要确认模型接口和结果下载地址都允许跨域 |
| 上传或读取返回 403 | 检查区域、S3 空间名、访问方式、读写权限、系统时间和临时令牌 |
| 上传成功，模型读不到 | 检查链接是否过期、是否限制外部访问，以及模型是否支持该文件格式 |
| 提交后断线 | 先查供应商的任务记录，尝试恢复原任务，避免重复付费 |

### 修改密钥和上传附件

- 只改目录或有效期时，密钥和令牌都留空即可沿用原值。换存储地址、换密钥或临时令牌过期时，重新填完整的一组。旧版只保存了空间设置的用户，需要补填一次密钥。
- **清除密钥**会保留空间设置。**停用并清除配置**会连设置一起删掉。两者都不会删除云端文件，已发出的链接仍可用到过期。
- 要让对话或生图模型读取原文件，勾选 **同时上传支持链接的对话和生图文件附件**，把「导入」的「原件输出」连到「文件附件」。仅限支持文件链接的 Responses 和 Google 接口，详见[对象存储说明](docs/architecture/model-api/object-storage.md)。

### 其他 S3 兼容服务

服务需支持 S3 Signature V4 预签名 GET 和 PUT。在「服务预设」选 **自定义 S3 兼容服务**，按实际区域和账号替换下表示例。服务地址不带桶名和文件路径。

| 服务 | 服务地址 | 签名区域 | 访问方式 |
| --- | --- | --- | --- |
| [阿里云 OSS](https://help.aliyun.com/zh/oss/developer-reference/use-aws-sdks-to-access-oss) | `https://s3.oss-cn-hangzhou.aliyuncs.com` | `cn-hangzhou` | 虚拟主机式 |
| [腾讯云 COS](https://cloud.tencent.com/document/product/436/41284) | `https://cos.ap-guangzhou.myqcloud.com` | `ap-guangzhou` | 虚拟主机式，桶名含 APPID |
| [Cloudflare R2](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) | `https://<账户ID>.r2.cloudflarestorage.com` | `auto` | 路径式 |
| [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html) | `https://s3.us-east-1.amazonaws.com` | `us-east-1` | 虚拟主机式 |

## 数据与备份

### 桌面版与本机服务

升级前先退出 CainFlow，备份下面的目录。另存的原文件也要单独备份。换电脑后可能需要重新填密钥。

- **Windows 发布版**　程序旁的 `data/` 和 `workflows/`。
- **macOS 发布版**　`~/Library/Application Support/CainFlow/`。
- **源码运行**　默认在项目目录下。

升级后找不到模型时，检查供应商地址、密钥和模型协议。启动失败时，检查磁盘空间和目录写入权限，再点 **重新加载**。详见[故障恢复与回退](docs/architecture/model-api/migration.md#故障恢复与回退)。

### 静态网页版

**换浏览器、换网址或清理浏览器数据前，先备份。** 恢复出厂设置会删除本站数据，包括历史原件。

- **备份**　点 **设置 → 导出配置 → 完整站点备份**，下载 `.cainflow` 文件。它包含个人数据和历史原件，不含模型 API 密钥、OSS 凭据、外部原文件或访问授权。
- **恢复**　关闭本站的其他标签页，点 **设置 → 导入配置 → 恢复站点备份**，选择可信的备份文件。恢复会替换当前工作流和设置，保留已有历史原件。完成后检查密钥和文件授权。
- **另存结果**　在 **设置 → 常规设置 → 生成与运行** 选一个电脑上的文件夹并授权。也可以从历史记录下载。用提示词命名时，文件名会透露提示词内容。
- **修复素材**　打开 **清理缓存 → 迁移与修复**，按提示选择内容匹配的原文件。

### 隐私与访问权限

工作流和历史记录默认保存在本机或浏览器。运行模型会把提示词和所选素材发给供应商。启用 OSS 后，需要上传的文件会存到你指定的空间。**拿到临时链接的人在有效期内都能读取文件。**

导出的工作流不含模型 API 密钥和 OSS 凭据。共用电脑上，其他人可能通过已打开的设置页查看或复制模型密钥。检查更新、下载和检测代理也会访问网络。

## 源码运行与静态部署

在项目根目录执行以下命令。

### 本机 Python 服务

安装 Python 3。第一次运行先装[依赖](requirements.txt)，再启动桌面窗口。

```sh
python -m pip install -r requirements.txt
python server.py
```

Windows 也可以双击 [start_cainflow.bat](start_cainflow.bat)，按 **D** 或等 3 秒。

浏览器模式二选一。只在自己电脑上用，运行第一条命令，再打开 [http://127.0.0.1:8767](http://127.0.0.1:8767/)。

```sh
# 只允许本机访问
python server.py --headless --port 8767

# 自动打开浏览器，默认监听所有网络接口
python server.py --browser --port 8767
```

### 静态 Web 预览与构建

安装 Node.js 24。Windows 双击启动脚本后在 3 秒内按 **W**，或运行 `.\start_cainflow.bat --web`。其他平台也可以用下面的命令。

```sh
node --experimental-vm-modules scripts/preview-web.mjs
```

打开 [http://127.0.0.1:8768](http://127.0.0.1:8768/)。按回车停止预览，修改源码后需重启。

要部署到自己的站点，在[脚本菜单](scripts/script-menu.bat)选 **B. 构建静态 Web 发布包**，或指定一个尚不存在的输出目录。

```sh
node scripts/build-web.mjs dist/web
```

把输出目录里的 `index.html` 和 `releases/` 一起部署到 HTTPS 站点，保留目录结构。不要公开整个源码目录。更新前先备份，尽量沿用原网址。

## 画布 MCP

要让外部 MCP 客户端读取、编辑或运行**已保存的工作流**，在本机版打开 **设置 → 常规设置 → 外观与画布 → 画布 MCP**，启用后复制[客户端配置](docs/canvas-mcp.md)。后台运行时无法使用浏览器里的 OSS 授权。

## 开发与测试

- 在脚本菜单选 **8. 测试**，或运行 `node scripts/run-tests.mjs --choose` 打开[测试控制台](docs/testing.md)。
- 接入模型请看[模型 API 架构](docs/architecture/model-api/README.md)和[协议接入说明](js/features/model-api/protocols/README.md)。应用不会执行用户目录里的协议脚本。
- 修改界面请看 [UI 设计手册](docs/ui-handbook.md)和[节点样式规范](docs/node-style-spec.md)。

## 🙏 致谢

感谢 [LinuxDo](https://linux.do/) 社区，让我用上了这么多 Token。

## 开源许可

CainFlow 主项目使用 [GNU GPL v3.0](LICENSE)。

随附的 Three.js 使用 MIT 许可。其他第三方许可见 [NOTICE](NOTICE)。

## Star History

<a href="https://www.star-history.com/?repos=RingoCaviar%2FCainFlow&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&theme=dark&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=RingoCaviar/CainFlow&type=date&legend=top-left&sealed_token=ErPREOiLPf_MgRHRjFBFOm6yZ_2VgGZ6llwmO7R2ajhyoPMmiICEqY5HjvTWvzCoPHfNPQWqJElimP95_jQv7g2iWaTfy5vGm_kTV-hc1udk3dtfeWJFbIcuvafqcqAQVIK3GjfzKozPwJ95gWJtAeEwd11U5L8ZSuH90OXHsylHvas5rjC4cAd7G3JH" />
 </picture>
</a>
