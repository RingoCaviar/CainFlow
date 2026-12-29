# 复用现有测试

从仓库根目录运行命令。[接入验收规范](../../../../docs/architecture/model-api/testing.md)说明要验证哪些行为，[测试规范](../../../../docs/testing.md)说明如何选测。先查相关文件里的现成用例，按本次差异扩展，别从空白项目搭测试环境。

| 改动 | Local | Web |
| --- | --- | --- |
| 添加供应商、选协议和保存授权 | [供应商设置](../../../../tests/model-provider-onboarding-app-browser.test.mjs) | [供应商设置](../../../../tests/web-provider-browser.test.mjs) |
| 对话 | [节点和 Agent](../../../../tests/model-runtime-app-browser.test.mjs) | [对话与流式传输](../../../../tests/web-chat-browser.test.mjs) |
| 生图 | [图片组](../../../../tests/provider-image-groups-app-browser.test.mjs) | [图片生成](../../../../tests/web-image-browser.test.mjs) |
| 视频 | [本机服务与重启](../../../../tests/provider-video-app-browser.test.mjs) | [静态站点与刷新](../../../../tests/web-video-browser.test.mjs) |

## 视频样本

从[共享样本](../../../../tests/fixtures/model-api/openlux-video.mjs)的 `videoCases` 选最相近的操作。纯文生视频可参考 `openlux-kling-text`，多素材输入可参考 `seedanceCase`。沿着一条请求核对下面几处。

1. **输入和预期**　为同类协议在 `videoCases` 加一条样本，填写 `protocolId`、完整 `modelId`、创建路径 `path`、适用时的图片输入端口 `photoPort`、界面值 `params` 和预期请求 `expected`。从接口文档独立写预期，不调用产品编码器生成答案。比如 Seedance 控件的字符串 `'false'` 和 `'0'` 要分别发成布尔值 `false` 和数字 `0`，不能漏发。
2. **设置和连线**　`addVideoModel` 在空设置中添加本机模拟供应商和模型，`chooseVideoModel` 在视频节点选中它。两端用 `setVideoParameters` 操作控件。支持参考图时用 `connectVideoFixtures` 准备连线、`attachVideoReference` 导入图片。检查端口、素材顺序和 `expectedWithPhoto` 的编码。现有连线由样本提供，若改了拖线交互要另测实际拖线。
3. **预览和提交**　`checkVideoPreview` 对照脱敏请求，预览后断言模拟服务收到了零次调用。再执行画布，比较收到的路径、方法、参数值和类型。切勿把密钥、完整素材或签名链接写入日志。
4. **模拟响应**　Local 的 `site` 和 Web 的 `startSite` 分别处理创建、查询、下载。核对任务 ID、成功和失败状态、结果字段。Muse 走内容下载接口，Seedance 返回临时地址。若新协议不同，补对应的模拟响应和路径断言，也要检查[已保存画布用例](../../../../tests/model-media-bridges.test.mjs)。现有三处都读取 `videoCases`，不要默认新增一行就够了。
5. **异常和恢复**　参考 `checkDurationRejection` 模拟供应商拒绝，检查错误可读且已脱敏。用 `verifyPlayback` 检查当前节点和下游节点，Local 重启、Web 刷新后再查一次。核对创建次数，未知回执不能触发重复提交。
6. **需要托管时**　参照 `localReferences` 和 `exerciseReferences` 用本地音视频与模拟存储，核对预览不上传、运行时按需上传、重新打开后复用。不能把 Seedance 的音频编码或限制直接套给别的模型。

测试只连接本机模拟服务。供应商与存储监听 `127.0.0.1` 的临时端口，使用虚构凭据、临时工作区和隔离浏览器。外部链接样本只能作为数据或被模拟传输拦截。禁止用真实地址做连通性试验。

## 运行和记录

先预览日常计划，把两端入口、失败和恢复、受影响的 Agent、MCP 及模拟存储逐项对上。缺覆盖就补用例和登记，查不清的依赖先保留。范围异常扩大时先查触发路径，按[确认规则](../SKILL.md#什么时候再问)处理。

```sh
node scripts/run-tests.mjs --mode daily --no-dashboard --dry-run
```

计划覆盖所需用例时，直接运行日常检查。同一版代码已通过的用例不用提前自选再跑一遍。只有定位失败或补测计划外的入口时才定向运行。以下为视频复测示例，按需替换文件。

```sh
node scripts/run-tests.mjs --mode custom --no-dashboard --changed tests/provider-video-app-browser.test.mjs --changed tests/web-video-browser.test.mjs --changed tests/model-media-bridges.test.mjs
```

提交前仍须按最终改动完成日常检查。代码、测试或依赖有变化时重新预览，补跑受影响项。不能用自选结果替代仓库要求的检查。

```sh
node scripts/run-tests.mjs --mode daily --no-dashboard
```

新增、移动或删除测试文件时同步更新[测试清单](../../../../scripts/test-groups.json)，按测试规范检查日常、全量预览和自选。按平台记录执行结果、未覆盖场景和原因。模拟通过只能说明请求符合样本，不能证明用户账号有权限或真实线路可用。
