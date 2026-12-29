# CainFlow 模型请求库

应用内仍从 `js/features/model-api/index.js` 导入。独立项目从导出目录的 `core.js` 导入。两者共用协议、请求编码、授权目标匹配、响应解析和任务状态判断。纯静态 Web 和 Local 无需额外服务，也无需先导出。

## 导出与离线试跑

在 CainFlow 仓库根目录运行 `node scripts/export-model-api.mjs .scratch/model-api-demo`。目标目录必须全新。脚本按实际依赖复制 JavaScript、协议 JSON 和说明文件，保留许可证，不读取画布、密钥和保存目录。输出是私有 ES 模块包，使用原生 JSON 模块、Web Streams、FormData、AbortSignal 和 Web Crypto。已使用 Node 24 验证。

把下面的内容保存到导出目录的 `example.mjs`，运行 `node example.mjs`。示例只使用内存传输。预期收到任务号 `demo-1` 和状态 `submitted`。

```js
import { createMediaClient, createMockTransport, protocolCatalog } from './core.js';

const def = protocolCatalog.get('openlux-kling-image');
const provider = { id: 'demo', endpoint: 'https://example.invalid' };
const model = {
    id: 'video', providerId: provider.id, providerModelId: 'demo-row', modelId: 'kling-v3',
    taskType: 'video', protocol: def.adapter, protocolId: def.id, protocolVersion: def.version
};
provider.modelAccess = { targets: [{
    operation: 'create', protocolId: def.id, version: 1, deploymentId: 'local-test', endpointId: 'create',
    url: protocolCatalog.mediaUrl(model, provider, 'video', 'create')
}] };
const transport = createMockTransport(packet => {
    if (packet.body.json.image !== 'AA==') throw Error('首帧编码错误');
    const data = { task_id: 'demo-1', task_status: 'submitted' };
    return { chunks: [new TextEncoder().encode(JSON.stringify({ code: 0, data }))] };
});
const client = createMediaClient({ transport });
const plan = client.planVideo({
    model, provider, prompt: '湖面泛起涟漪', inputs: { image_1: 'data:image/png;base64,AA==' },
    settings: { protocolParams: { duration: '5' } }
});
console.log(await client.submit(plan));
```

示例里的图片字节和授权均为测试数据。真实接入应由宿主提供合法的目标授权和传输实现。自填版本号不能获得真实访问权限。

## 如何调用

| 需求 | 入口与约束 |
|---|---|
| 文本或流式对话 | `createModelClient({ registry, transport })` 提供 `preview`、`complete`、`stream`。已有部署可用 `planBoundChat` 和 `executeBoundChat`。 |
| 单次图片生成 | `planImage` 读取提示词、参数、参考图和准备好的附件。编辑任务通过注入的 `readImage(value, signal)` 取得 Blob。普通生图返回 `dataUrl` 或 `url`。组图、连续批次和历史交付继续由宿主调用共享编码器及结果聚合接口。 |
| 单次视频生成 | `planVideo` 接受 `image_1`、`image_2` 和 `referenceImages`。已连线的音视频应提供对应的 `mediaBindings`。预览占位符不可用于发送。 |
| 提交与恢复 | `submit(plan, { signal })` 只接受本实例创建的不可变计划，每个计划最多提交一次。保存原供应商、模型、协议版本和任务号后，用 `query({ model, provider }, id)` 查询。回执不明确时先核实原任务，不重新创建。 |
| 下载 | 只有声明并授权下载路径的协议能调用 `download({ model, provider }, id)`，返回 Response。临时结果链接由宿主匿名读取，不能附带供应商凭据。 |

库内不读取节点、磁盘和浏览器凭据。Local 用 HTTP 桥，保存画布的 Worker 用 RPC，Web 使用页面授权与直连传输。宿主负责连线、提示词引用、附件读取、上传许可、批次、任务持久化、取消交互和结果保存。执行前后均沿用原来的会话及工作流格式。

## 新增或升级供应商

1. 协议一致时，通过设置填写供应商地址和模型原名，为每个用途选择已有协议。验证授权和实际回包即可。
2. 只是路径或字段有差异时，复制对应协议到 `protocols/openai/copies.json` 或 `protocols/google/copies.json`，使用独立的协议 ID 与版本。在仓库中修改源文件，重新导出。供应商的新路径需要重新确认授权。旧任务继续使用原协议和站点。
3. 新的签名方式、流式事件、素材角色或任务语义超出现有协议时，补充适配器和离线样本。涉及新控件时还应验证参数面板、连线和保存恢复。

仓库中的 `tests/fixtures/model-api/relay-copies.json` 包含虚构的 Aurora 图片和视频协议。验证使用新旧版本并存的临时目录、本机供应商、Python 网关和 Web 直连。虚构协议不会出现在应用的供应商列表里。

在仓库中运行以下命令可重做独立库和接入演练。

```sh
node scripts/run-tests.mjs --mode custom --no-dashboard --changed tests/model-library-standalone.test.mjs --changed tests/model-api-boundaries.test.mjs --changed tests/provider-protocol-cutover.test.mjs --changed tests/model-provider-onboarding.test.mjs
```

应用双端验收还应覆盖 `provider-video-app-browser`、`web-video-browser`、`web-image-browser`、`model-media-app-browser` 和旧画布恢复场景。回退时整组恢复请求库、应用适配文件和测试，保留用户文件、配置和已提交任务。
