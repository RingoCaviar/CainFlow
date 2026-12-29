# 对象存储与临时参考链接

在「设置 → 供应商与模型」中选中已连接的模型供应商，展开「对象存储」。Local 和 Web 都可以直接使用支持 S3 Signature V4 查询签名的存储服务。使用自定义服务时，先核对服务商是否支持预签名 PUT 和 GET、跨域访问及单次上传。

## 七牛云 Kodo

1. 在七牛云控制台「空间管理 → 空间概览」查看空间所在区域和 **S3 空间名**。空间名称不唯一时，请使用系统生成的 S3 空间名。
2. 在「服务预设」选择对应的七牛云区域。以华东浙江为例，服务地址为 `https://s3.cn-east-1.qiniucs.com`，签名区域为 `cn-east-1`。默认使用路径式访问。请勿填写 CDN 地址、CNAME 专用地址或带空间名的完整文件 URL。
3. 填写 S3 空间名和对象存储凭据，设置目录与链接有效期。在空间中为当前 CainFlow 来源设置跨域规则，再点击「保存并启用」。

区域和访问方式见[七牛云服务域名](https://developer.qiniu.com/products/kodo/development-guidelines/aws-s3-compatible/0-s3-access-domainname)，签名支持见[签名认证](https://developer.qiniu.com/kodo/4093/s3-authentication)。

## 其他服务

选「自定义 S3 兼容服务」，按实际存储区域填写。服务地址不含桶名、路径或查询参数。

| 服务 | 服务地址示例 | 签名区域 | 访问方式 |
| --- | --- | --- | --- |
| [阿里云 OSS](https://help.aliyun.com/zh/oss/developer-reference/use-aws-sdks-to-access-oss) | `https://s3.oss-cn-hangzhou.aliyuncs.com` | `cn-hangzhou` | 虚拟主机式，需支持 S3 V4 |
| [腾讯云 COS](https://cloud.tencent.com/document/product/436/41284) | `https://cos.ap-guangzhou.myqcloud.com` | `ap-guangzhou` | 虚拟主机式，桶名含 APPID |
| [Cloudflare R2](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) | `https://<账户 ID>.r2.cloudflarestorage.com` | `auto` | 路径式 |
| [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html) | `https://s3.us-east-1.amazonaws.com` | `us-east-1` | 虚拟主机式 |

## 权限与文件保留

- 建议使用私有桶、独立目录和仅能读写该目录的短期凭据。填写对象存储的 Access Key ID 和 Secret Access Key。临时凭据还需要对应的安全令牌。避免使用主账号密钥。
- 在桶的 CORS 规则中允许当前应用的来源（协议、域名和端口），允许 GET、PUT 以及 Range、Content-Type 请求头，确保预检和错误响应也带跨域许可。链接须可供模型服务器直接读取，避免依赖登录、重定向或特定来源头。
- 对象存储按模型供应商及其站点地址单独授权。Local 使用本机系统保护的凭据库，重启或更换本机端口后可恢复。Web 默认勾选「在此浏览器记住密钥」，在当前站点的浏览器凭据库中加密保存。共用设备请取消勾选后保存，密钥和安全令牌将仅在当前页面有效。工作流导出不包含这些凭据。已保存画布的后台执行不能使用此授权。
- 只修改目录、链接有效期等选项时，凭据全部留空即可保留。更换对象存储服务地址或更新密钥时需填写完整的一组凭据。临时令牌随密钥保存，服务报告令牌过期或无效时需重新填写。签名链接到期本身不会清除凭据。
- 「清除密钥」保留桶名等设置，「停用并清除配置」删除该模型供应商当前站点的对象存储设置和凭据。旧版本只保存过非敏感配置，升级后首次使用仍需填写一次密钥。
- 持有签名链接的人可在有效期内读取该对象。默认 60 分钟，可设置 5 至 10080 分钟。临时凭据可能更早到期。请留出模型排队和下载时间。过期不会删除文件，建议为指定目录配置生命周期。停用后不会删除已上传对象或撤销已签发的链接。

## 运行与恢复

- 预览请求体不上传。导入视频后连接「参考视频」，或将上游视频生成节点的输出接入该端口。首次运行需要托管时，按文件内容生成对象名，单个文件最多 200 MB。上传完成后先验证可读性，失败会停止本次提交。
- 对同一供应商，优先检查可复用的视频链接。失效后尝试从原生成任务查询新地址，再从本地副本恢复。每次使用对象存储时都会重新签名，已有文件直接复用。对象缺失或返回 403 时尝试写入并复查。原件和本地副本均不可用时需重新定位或导入。手填的外部 URL 由用户维护。
- Seedance 支持 MP3 和 WAV 参考音频，单个最多 15 MB，使用内联数据。具体格式、时长、分辨率和数量受模型限制。
- 勾选「同时上传支持链接的对话和生图文件附件」后，将原件的「原件输出」连入「文件附件」。Responses 对普通文件使用 `input_file.file_url`，图片使用 `input_image.image_url`。Google 对话和生图使用 `fileData.fileUri`。已声明专用上传服务的生图模型优先使用该服务。实际文件类型与远程 URL 支持取决于模型供应商。其他协议沿用原传输方式。
- 上传前返回 403 时检查区域、桶名、客户端时间和凭据权限。遇到跨域错误时核对当前应用的实际来源。模拟测试不覆盖实际云账号、跨区域网络、CORS 配置或服务商计费。
