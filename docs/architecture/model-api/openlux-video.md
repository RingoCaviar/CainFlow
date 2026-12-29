# OpenLux 视频请求规范

在「设置 → 供应商与模型」配置 OpenLux 站点 `https://api.openlux.ai`，密钥只填在供应商连接中。添加视频模型时手动选择下表中的协议，填入完整模型 ID。旧画布继续使用原绑定。下面的路径相对站点根域名，不要再拼一层 `/v1`。

| 选择的协议 | 模型 ID | 时长（秒） | 分辨率 |
| --- | --- | --- | --- |
| OpenLux · Muse Video / 2.0 | `muse-video`、`muse-video-2.0` | 4–30 | 720p |
| OpenLux · Seedance 2.0 / 2.5 / 2.6 | `doubao-seedance-2-0-260128` | 4–15 | 480p、720p、1080p、4k |
| 同上 | `doubao-seedance-2-0-fast-260128`、`doubao-seedance-2-0-mini-260615` | 4–15 | 480p、720p |
| 同上 | `doubao-seedance-2-5-260628` | 4–30 或 -1 | 480p、720p、1080p、4k |
| 同上 | `doubao-seedance-2-5-flash-261115` | 4–30 或 -1 | 480p、720p |
| 同上 | `doubao-seedance-2-6-261215` | 4–30 或 -1 | 720p、1080p、4k |
| 同上 | `doubao-seedance-2-6-flash-261215` | 4–30 或 -1 | 480p、720p、1080p |

## [Muse Video](https://doc.openlux.ai/reference/v1/videos)

向 `POST /v1/videos` 提交 JSON。节点默认 4 秒、1280×720。时长去掉单位后写成字符串。可用 `input_reference` 传一张 HTTP(S) 图片或 PNG、JPEG、WebP 的 Base64 数据 URL。仅 2.0 支持参考视频，建议一条。竖屏示例如下。

```json
{
  "model": "muse-video-2.0",
  "prompt": "镜头沿湖面缓缓推向白帆",
  "seconds": "12",
  "size": "720x1280",
  "reference_videos": ["https://example.org/boat.mp4"]
}
```

轮询 `GET /v1/videos/{id}`，完成后通过该站点的 `GET /v1/videos/{id}/content` 下载。

## [Seedance](https://doc.openlux.ai/reference/seedance/post/api/v3/contents/generations/tasks)

向 `POST /api/v3/contents/generations/tasks` 提交 JSON。时长、种子和过期时间用整数，开关用布尔值。按[方舟创建任务规范](https://api.volcengine.com/api-docs/view?action=CreateContentsGenerationsTasks&serviceCode=ark&version=2024-01-01)，种子范围为 -1 到 4294967295。留空使用模型默认值。下例会保留零值和关闭音频的选择。

```json
{
  "model": "doubao-seedance-2-6-261215",
  "content": [{"type": "text", "text": "镜头沿湖面缓缓推向白帆"}],
  "ratio": "9:16",
  "resolution": "1080p",
  "duration": 25,
  "seed": 0,
  "generate_audio": false
}
```

- 首帧和尾帧分别用 `first_frame`、`last_frame`。尾帧需要首帧。建议比例选 `adaptive`，部分线路会拒绝固定比例。
- 参考模式使用 `reference_image`、`reference_video`、`reference_audio`，与首尾帧互斥。视频与音频每行一个可访问的 URL。按图、视频、音频顺序，2.0 上限为 9、3、3，2.5 和 2.6 标准版为 30、10、10，Flash 为 10、5、5。参考音频要求开启生成音频，2.0 还需要图片或视频。远程素材时长、编码和可访问性由上游校验。
- 2.5 和 2.6 的 `omni_reference_task_type` 可选 auto、reference、edit、extend。编辑和延长需参考视频并跟随输入比例。编辑的时长固定为 -1，由模型决定。
- 2.5 可选 MP4 或 MOV，标准版可开启 480p 样片。2.0、2.5 可启用联网搜索，编码为 `tools` 数组。水印与返回尾帧可独立选择。返回尾帧只控制请求，节点仍交付视频。
- `execution_expires_after` 设置远端任务有效期，范围为 3600–259200 秒。本地轮询有独立超时。当前模板使用轮询，未开放回调地址或任意宽高、帧率透传。

轮询 `GET /api/v3/contents/generations/tasks/{id}`，成功后匿名读取 `content.video_url`。浏览器需要结果站允许跨域读取，且不能重定向。已保存画布的 MCP 后台只允许同源结果，外部 CDN 链接会被拒绝。

## 调试与验收

视频请求被拒绝时，点击节点错误标记可查看服务端返回的错误说明。技术详情和「复制错误」会保留可用的 HTTP 状态、错误码、参数名和请求 ID。「文件导入」仅表示输入来源。若提交结果未知，请先核实站点记录，避免重复计费。

画布只提取错误说明和相关字段，隐藏凭据、文件地址和媒体数据。错误说明最多显示 2000 个字符。Web 仅为视频创建和进度查询读取最多 32 KiB 的错误响应，超过上限或无法安全读取时只显示可确认的信息。

先将「文本」连到提示词，或直接在视频节点中填写提示词。用「导入」节点连接图片端口。可在「更多」中填写参考 URL，也可以从「导入」连接本地视频或音频。Muse 2.0 和 Seedance 支持上游视频生成结果直接连入参考视频。没有可复用链接时，需先配置[对象存储](object-storage.md)。Seedance 可直接内联 MP3 或 WAV。右键节点选择「更多 → 查看请求体」，预览会按端口角色读取原图，隐藏媒体内容和资源地址。自定义参数只允许模板已支持的字段，不能覆盖模型、内容或与面板冲突。提交后按原站点和任务 ID 查询。任务失败、取消或过期时停止轮询。下载失败时优先恢复原任务，提交状态不明时先核对站点记录，避免重复计费。

测试采用模拟站点，覆盖参数编码、预览脱敏、任务查询、视频播放和重载。现有工作流中的旧版「保存」节点可接收视频，新建菜单已移除该节点。实站授权、线路、计费及 CDN 配置需在实际部署环境核对。其他协议如 [Kling 图生视频](https://doc.openlux.ai/reference/v1/kling/v1/videos/image2video) 和 [Grok](https://doc.openlux.ai/reference/grok/v1/videos) 不套用以上模板。
