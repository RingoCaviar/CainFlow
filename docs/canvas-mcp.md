# 通过 MCP 操作已保存的工作流

CainFlow 提供本机 stdio MCP 接入。本地服务运行时，外部客户端可以按工作流 ID 读取、编辑和运行已保存的工作流，并读取运行结果。关闭编辑器窗口后，仍可连接正在运行的本地服务。每批成功的编辑都会保存，可用 `undo_canvas` 一次撤销。

## 在 CainFlow 里启用

1. 在运行 CainFlow 服务的机器上安装 Node.js 22 或更高版本，再启动 CainFlow。如果服务进程的 `PATH` 中找不到 Node，可在启动前将 `CAINFLOW_NODE_PATH` 设为 Node 可执行文件的绝对路径。在桌面版或 `http://127.0.0.1:8767/` 进入 **设置 → 常规设置 → 外观与画布 → 画布 MCP**，打开开关。
2. 点击 **复制客户端配置**。首次连接时，使用 Python 3.11 或更新版本，在终端运行设置里提供的依赖安装命令。
3. 将复制的配置贴到支持本机 stdio 的 MCP 客户端，然后重载客户端。在客户端发「调用 get_server_info 检查 CainFlow 连接」验证连接，再指定想操作的工作流。

关闭开关会停止接收外部调用。CainFlow 会记住开关状态。再次启用可继续使用原令牌。旧配置含 `--port` 时，重新复制配置并重载客户端一次。新版配置用 `--instance` 绑定数据目录，在同一用户的主目录下读取私有启动记录。后续换端口无需改配置。多个进程共用同一数据目录时，请退出多余进程后重试。移动数据目录后请从目标实例重新复制配置。

连接器只访问本机回环地址。每次调用先在同一连接上通过随机质询核对启动记录和连接两端，再发送令牌及工具参数。发现记录不包含令牌。无法验证或连接中断时，先核对服务、配置及操作结果，客户端不会自动重放写入。若用户主目录不可写，复制的配置会退回固定端口。

桌面版启动已开启的服务或打开开关时，会检查并更新受管的适配器脚本和依赖清单。更新后请重载正在运行的 MCP 客户端，刷新工具列表。如果设置提示依赖变化，请先在客户端使用的 Python 环境中重新运行安装命令。CainFlow 不会自动执行 pip。更新失败时请检查磁盘空间和数据目录写入权限，再点击 **复制客户端配置** 重试。自管安装请手动更新脚本与依赖并重载客户端。

MCP 接口仅接受本机回环连接。持有配置令牌的客户端可以读取、编辑和运行已保存的工作流，也可以清理本地缓存。请只把配置粘贴到信任的本机客户端。

## 检查连接

可分享 `get_server_info` 的结果或错误提示。不要发送客户端配置或令牌。若 `reloadRequired` 为真，当前进程和随应用提供的脚本版本不同，请更新脚本并重载客户端。若 `runtimeAvailable` 为假，检查 Node.js 版本与服务进程能访问的路径，再重启 CainFlow。

| 提示 | 恢复步骤 |
| --- | --- |
| `not_running` | 启动所选 CainFlow，固定端口用户同时核对端口。 |
| `disabled` | 在 CainFlow 设置中启用画布 MCP。 |
| `stale`、`identity`、`ambiguous` | 关闭同一数据目录的多余进程，重启目标实例并重新复制配置。 |
| `authentication` | 从目标实例重新复制完整配置并重载客户端。 |
| `protocol` | 更新 CainFlow 和适配器，重载客户端。 |

## 无窗口运行本地服务

桌面版退出会停止随窗口启动的服务。要在关闭所有窗口后使用 MCP，请启动无窗口模式。它在本机回环地址监听，并沿用同一套已保存的工作流与 MCP 开关。若显式指定客户端 `--port`，该端口优先且须与服务一致。

```powershell
# Windows 发布包
.\CainFlow.exe --headless --port 8767
```

```sh
# macOS 发布包
./CainFlow --headless --port 8767

# 源码目录
python server.py --headless --port 8767
```

在 Windows 源码目录运行下面这条命令，可以启动独立的本地服务进程，再关闭启动它的 PowerShell 窗口。

```powershell
Start-Process -FilePath python -ArgumentList 'server.py','--headless','--port','8767' -WindowStyle Hidden
```

## 客户端配置示例

下面是使用 `mcpServers` 格式的示例。如果客户端有单独的命令、参数和环境变量输入框，分别填入复制配置中的 `command`、`args` 和 `env`。客户端找不到 Python 时，在 `command` 填 Python 的绝对路径。

```json
{
  "mcpServers": {
    "cainflow-canvas": {
      "command": "C:/path/to/python.exe",
      "args": ["D:/path/to/CainFlow/canvas_mcp.py", "--port", "8767"],
      "env": { "CAINFLOW_MCP_TOKEN": "<设置复制的令牌>" }
    }
  }
}
```

源码启动仍支持用 `CAINFLOW_MCP_TOKEN` 首次启用。通过开关保存设置后，以保存的状态为准。

## 工具

| 工具 | 用途 |
| --- | --- |
| `get_server_info` | 只读诊断。认证后返回实例短标识、服务版本、当前与随附适配器的版本指纹、协议版本、支持的工具和 Node.js 运行时可用性。 |
| `list_workflows` | 分页列出已保存的工作流名称、`workflowId`、`revision` 和 `editorStatus`。用返回的 `nextOffset` 继续读取。 |
| `get_canvas_capabilities` | 查询节点注册表，支持按 `nodeTypes` 筛选。返回默认端口、可编辑字段、执行模式，以及后台执行器支持的类型。空画布也可查询。 |
| `read_canvas` | 按 `workflowId` 分页读取已保存的节点、参数、连线和端口。返回 `workflowId`、`revision` 和 `editorStatus`。 |
| `list_models` | 默认列出已授权的生图模型、供应商 ID 及参数选项。用 `taskType: "video"` 或 `"chat"` 查询视频或对话模型，对照已有节点的绑定。 |
| `create_workflow` | 保存一个空白工作流并返回名称和 ID。可传 `name`，省略时自动命名。 |
| `get_request_result` | 用原操作名和请求 ID 查询进度或创建结果，详见[超时恢复](#创建请求超时后找回结果)。 |
| `list_history` | 分页读取当前保存目录的历史图片信息，包括 `id`、`fileVersion` 和备注。 |
| `annotate_history` | 使用历史图片的 `id` 和 `fileVersion` 保存备注。空备注清除现有备注。 |
| `import_history` | 按历史图片的 `id` 和 `fileVersion`，把原图导入指定工作流。 |
| `select_local_images` | 在桌面版选择 1 至 20 张本机原图并确认目标和顺序，取得一次性 `selectionId`。 |
| `import_local_images` | 凭同一工作流、版本和选择标识创建原文件引用，返回 `imported[].referenceId`、`nodeId` 和新版本。 |
| `list_prompts` | 分页读取提示词库，可按名称查询。 |
| `save_prompt` | 保存提示词。同名条目更新内容，保存结果由 CainFlow 持久化。 |
| `apply_prompt` | 将库中预设套用到指定节点的普通提示词或系统提示词。 |
| `list_blueprints` | 按 `query` 和 `tag` 筛选工作流片段摘要，支持 `offset` 和 `limit`。 |
| `get_blueprint` | 按 `blueprintId` 查看节点类型、执行状态、内部连线和分组结构。 |
| `save_blueprint` | 从已保存工作流的 `nodeIds` 或 `groupId` 新建片段。 |
| `insert_blueprint` | 按 `blueprintId` 插入独立副本并返回新节点 ID 和资源提示。 |
| `list_asset_kit` | 按名称、标签或分组查询素材夹条目及可用状态，返回条目 ID。 |
| `insert_asset_kit` | 按 `assetId` 插入独立文件导入节点，可指定兼容的空闲 `targetNodeId`，支持撤销。 |
| `list_snapshots` | 查看已保存工作流的快照摘要和差异。支持分页及按 `snapshotId` 查询。 |
| `create_snapshot` | 创建命名检查点，保留当前保存版本及媒体引用。 |
| `derive_snapshot` | 从快照创建独立工作流，保留结果及冻结状态。 |
| `edit_canvas` | 用 `workflowId`、`revision` 应用 v1 方案。支持新增、就地编辑、删除和连线。返回新的画布版本和步骤对应的实际节点 ID。 |
| `generate_image_batch` | 使用同一条提示词逐张处理 `sourceNodeIds` 指定的来源。一次建图，可同时启动新批次。 |
| `preview_workflow_run` | 按已保存版本预览运行范围，返回依赖顺序、锁定和跳过的节点，以及需要在编辑器里执行的节点。 |
| `run_workflow` | 默认运行整个工作流。`nodeIds` 只运行指定节点，`groupId` 只运行分组成员。`targetNodeId` 或 `targetNodeIds` 运行到一个或多个终点，共享上游只执行一次。每次可指定一种范围，返回 `runId`。 |
| `stop_workflow` | 停止指定工作流的 MCP 运行。也可传 `nodeIds`，停止这些节点的运行分支。 |
| `get_cache_usage` | 查看全部本地素材用了多少空间，返回字节数和 MB。传入 `workflowId` 可查看当前保存版本、能用的 MCP 撤销和重做记录数。`outdatedRecords` 单独统计已经失效的记录。 |
| `clear_unused_assets` | 扫描整个应用，删除已无任何记录使用的素材副本和遗留文件。工作流被删除或被其他窗口保存后，也会释放已经失效的 MCP 撤销记录。 |
| `clear_temporary_files` | 清理 CainFlow 服务的临时文件目录。打开窗口后也可以在“更多 → 清理缓存”清理浏览器缓存。 |
| `clear_canvas_undo` | 用 `workflowId` 和 `revision` 清空指定工作流的 MCP 撤销与重做记录，释放只为它们保留的图片。返回清空的记录数、删除的素材数和待清理数。编辑器中的撤销记录单独管理。 |
| `undo_canvas` / `redo_canvas` | 撤销或重做指定工作流的一步 MCP 画布操作。 |
| `get_workflow_run` | 使用 `workflowId`、`runId` 分页获取运行状态、节点结果、可用文本和图片信息。 |
| `get_run_image` | 读取指定运行节点的一张图片，`index` 从零开始。 |
| `read_visual_review` / `get_visual_review_image` | 读取画布或历史图片的评审摘要和对应原图。 |
| `preview_visual_refinement` / `apply_visual_refinement` | 预览或应用指定图片的调整方案，使用同一组目标与版本。 |

例如，选中了两个终点时，把同一组 `workflowId`、`revision` 和 `targetNodeIds` 传给 `preview_workflow_run` 和 `run_workflow`。预览的 `nodeIds` 按依赖顺序排列，包含两个终点共同需要的上游。若只希望运行选中的节点，改传 `nodeIds`。预览只读取已保存的图，供应商请求、资源读取及结果归档发生在实际运行时。

单独启动 `run_workflow` 前请先保存所有窗口中的修改。没有未保存修改的标签可保持打开。建图并运行会改写画布，需要先关闭相关标签。运行期间会拒绝重复启动、保存、删除和修改同一工作流，仍可预览、查询与停止。关闭编辑器不会停止后台运行。遇到 `workflow_running` 时请等待完成或停止运行，再重新读取最新版本。

`frozenNodeIds` 列出会复用锁定结果的节点，`bypassedNodeIds` 列出会沿主输入传递上游输出的节点。`prunedNodeIds` 列出规划器从候选范围中剪去的上游。`unsupportedNodeIds` 列出后台执行器无法运行的活动节点。有这类节点时，启动请求会在执行前返回 `unsupported_node`。版本过期时重新读取画布并预览。

当前的模型目录发布了对话、生图和视频协议。旧工作流中的方舟推理节点仍可读取、编辑参数和复用已锁定的文本结果。主动执行这类节点时，预览会标出它的节点 ID。

## 编辑节点与连线

`read_canvas` 的 `creatableTypes` 是可创建的节点类型，`editableFields` 是可写参数，`nodePatchFields` 是通用节点属性。没有可写参数清单的类型可按默认设置创建，步骤需填 `execute: false`。新建空节点时也使用 `execute: false`。

- 步骤 `id` 在方案内必须唯一。与已有节点同名时，连线、断线和分组中的节点引用优先指向步骤，返回的 `bindings` 仍使用提交的步骤 ID。要分别引用两者，请给步骤另取一个 ID。
- 传 `nodeId` 编辑现有节点。使用 `patch` 的 `title`、`x`、`y` 改名、移动，使用 `executionMode` 设置启用、停用、跳过或锁定。各类型的可选值见 `get_canvas_capabilities`，锁定还要求该节点已有可复用的结果。`enabled` 继续支持启用与停用。其余受支持设置通过 `parameters` 修改。
- 连线目标用方案内的步骤 ID，来源可用步骤 ID 或现有节点 ID。断开某条线时，在 `disconnects` 项填写 `ref`、`port` 和读取到的 `connectionId`。省略 `connectionId` 表示清空这个输入。文本合并、文本拆分和图片合并按节点当前配置返回端口。缩减图片合并输入前，需明确断开会受影响的现有连线。
- 对话节点可编辑普通提示词、系统提示词及固定设置。视频生成可编辑提示词、比例和生成次数。调色节点可编辑白平衡、色温、色调、自然饱和度和饱和度。使用 `parameterOptions` 核对当前节点的枚举值或取值范围。
- 电商套图节点的 `parameters.productInfo` 支持按字段更新 `name`（商品名称）、`sellingPoints`（核心卖点，字符串数组）、`audience`（目标人群）、`useCases`（使用场景）和 `details`（商品资料）。`parameters.copyLanguage` 设置图中文字的语言，从 `parameterOptions.copyLanguage` 选择语言代码，例如 `auto`、`en` 或 `ja`。修改语言后在节点参数列重新生成方案。步骤使用 `execute: false`。
- 已规划的详情页通过 `commerceDetailPage` 返回 `sectionCount` 和 `readySectionCount`。在编辑器里进行整页规划、版式调整、文案编辑和套图运行。套图输出端口按阅读顺序发布模型成图。
- 需要生成的新生图节点填写 `parameters.prompt`。新生图步骤和批处理必须同时指定 `modelId` 与 `providerId`，分别传 `list_models` 返回的配置项 `id` 和该项下的供应商 `id`。已有节点可以沿用原选择。微调历史图片等没有原绑定的目标时，预览和确认应用均需传入相同的两项 ID。缺失或失效的绑定不会自动改用其他供应商。

例如，对客户端说“看看本地素材用了多少 MB”，再按需说“清掉没用到的素材”。两项文件清理工具作用于整个应用。返回 `complete: true` 表示该项清理已完成。若 `verificationPending` 为真，服务还在检查哪些文件在用，可以稍后重试。若 `repairRequired` 为真，先修复本地素材索引。若 `storageChanged` 为真，重新打开本地服务以使用新的素材目录。要丢弃指定工作流的 MCP 撤销和重做记录，可以说“清空这个工作流的 MCP 撤销记录”。如果返回的 `filesPending` 大于零，稍后可用同一保存版本重试。

编辑、运行、停止、撤销和重做都需要 `read_canvas` 返回的 `workflowId` 和 `revision`，以确认要操作的已保存版本。内置 Agent 可以直接处理「运行选中的节点」「运行节点『主图』」「运行到『主图』」「停止当前工作流」「撤销上一步」「重做上一步」。模型规划的已有节点编辑会先展示就地变更预览。

为同一次 `read_canvas` 读取节点、连线、长文本或素材的后续页时，沿用原来的过滤条件，并传回首页的 `workflowId` 和 `revision`。收到 `stale_revision` 时，从首页重新读取。首次读取只需指定 `workflowId`。

早期保存的文件如果还没有工作流 ID，在编辑器里打开并保存一次，即可用 `list_workflows` 找到。

`editorStatus` 汇总所有窗口的前台和后台标签。只要有未保存的修改就显示 `dirty`，已打开且没有修改时显示 `open`，所有标签关闭后显示 `closed`。读取只返回磁盘版本和占用状态，不包含草稿。收到 `workflow_dirty` 或 `workflow_open` 时，请保存并关闭所有窗口中该工作流的标签，重新读取版本后再编辑、导入或撤销。内置 Agent 仍可按用户授权操作当前画布。

编辑器启动时，如果 MCP 保存了同一工作流的较新版本，未改动的标签会加载该版本。未保存的草稿会保留，尝试保存过期草稿时会显示冲突提示。

## 把图片放进画布

- **画布已有图片**：直接从对应节点的图片输出连线。需要新建独立的图片导入节点时，从 `read_canvas` 的 `nodes[].assets` 读取已保存的素材键，填入新建 `ImageImport` 步骤的 `assetKey`。素材还有后续页时，用 `nextAssetOffset` 继续读。替换现有图片导入节点的图片时，将单张文件拖到该节点上。
- **CainFlow 历史图片**：客户端用 `list_history` 找到条目的 `id` 和 `fileVersion`，再用 `import_history` 直接导入。通过返回的 `imported[].nodeId` 对应每张历史图片。
- **本机原图**：保存并关闭目标工作流标签。客户端把 `read_canvas` 的 `workflowId` 和 `revision` 传给 `select_local_images`。在桌面版选择 1 至 20 张 PNG、JPEG、WebP 或 GIF 并确认目标和顺序。5 分钟内将返回的 `selectionId` 和相同的工作流 ID、版本传给 `import_local_images`。一次授权只可使用一次，不接受路径或 URL。单图上限 24 MiB、4000 万像素。

两种入口都按确认顺序为每张原图创建一个节点。返回的 `imported` 按同一顺序列出登记标识和节点 ID。整批只保存一次，一次撤销即可移除整批节点。某张图片无法读取、解码或在保存前发生变化时，按提示的序号检查文件并重新选择整批。失败不会保留部分节点。

导入后用 `read_canvas` 核对 `fileImport` 与输出端口，沿用最新版本编辑。节点引用原文件，同路径替换后使用新内容。缺失时可在编辑器重新定位。撤销只移除节点，不删除原件。内置 Agent 可直接输入「导入本机原图」，在桌面选择并确认当前工作流。无桌面窗口时可将图片拖到编辑器画布。

## 批量处理指定图片

可对客户端说「给工作流里的商品原图统一换成浅灰背景，比例 4:5，逐张出图并直接运行」。客户端先用 `read_canvas` 找到来源节点，再把 `workflowId`、`revision`、`sourceNodeIds`、`modelId`、`providerId` 和共用 `prompt` 传给 `generate_image_batch`。可通过 `parameters` 指定 `{"aspect":"4:5","resolution":"2K"}`，具体取值以所选协议为准。

传 `run: true` 时，在建图保存后只运行本批新建分支，用返回的 `run.runId` 查询进度。省略 `run` 时只建图。结果带 `runError` 时说明建图已保存，可以用返回的节点 ID 继续运行。分支运行失败时，可用节点 ID 在 CainFlow 画布查看详细错误。一次批处理最多 100 个画布操作，每张单图对应生图和预览两个节点，多图输出中的每张图额外建立一个原图引用节点。

使用 `read_canvas` 的 `parameterOptions` 查看当前生图节点的比例、分辨率档位及其他枚举值。用档位值填写 `resolution`，空字符串对应控件的默认项。模型支持时，可在 `protocolParams` 内填写 `systemPrompt`、`output_format` 等协议字段。

权限范围见 [画布能力规范](adr/0025-scoped-canvas-automation.md)。

## 空白工作流、历史备注与提示词库

`create_workflow` 保存一个空白工作流并返回 ID 和名称。按新 ID 调用 `read_canvas`，再编辑新画布。名称不能与现有工作流重名。历史和提示词库工具使用 CainFlow 服务当前配置的目录和提示词库。

`list_history` 返回当前保存目录中的图片信息。给某张图添加备注时，把该条目的 `id` 和 `fileVersion` 传给 `annotate_history`。原文件被替换或保存目录已切换时请重新列出。备注最长 80 个字符。

提示词库由 CainFlow 持久化，内置 Agent、MCP 和界面使用同一份库。可在内置 Agent 输入「新建空白工作流，命名为『商品评审』」「给最新一张历史图片加备注：正面样片」「保存提示词『白底规则』：保留包装文字，使用柔光」。也可以输入「查看历史图片」或「查看提示词库」。

此前只存在浏览器里的提示词库，可从原来的 CainFlow 地址打开 **设置 → 旧浏览器数据迁移**，迁入当前数据目录。

## 工作流片段

`list_blueprints` 默认每页 20 项，最多 50 项。下次查询沿用筛选条件，将 `nextOffset` 传给 `offset`。将条目的 `id` 作为 `blueprintId` 传给 `get_blueprint`。导入片段保留原生 ID 和 UUID，其他自定义 ID 在 Agent 和 MCP 中使用同一个公开标识。详情里的节点编号仅用于说明结构，提示词、便签正文、原文件信息和模型配置不会随详情返回。

`save_blueprint` 和 `insert_blueprint` 都要传入 `read_canvas` 返回的 `workflowId` 和 `revision`。

- 保存时提供 `name`，选择 1 至 100 个不同的节点 ID 或一个分组 ID，可附上 `description` 和 `tags`。每次保存都生成新片段，即使同名也保留旧条目。工作流版本保持不变。覆盖和删除只能在编辑器的片段库里操作。
- 插入后检查 `degradedNodes` 中需检查模型的节点，以及 `unboundFileNodeIds` 中需定位原文件的节点。将返回的新版本传给 `undo_canvas` 可一次撤销整次插入。

内置 Agent 可直接输入「把选中节点保存为工作流片段『精修』」「列出工作流片段」「查看工作流片段 ID bp_123」。把示例 ID 换成列表中的 ID。「预览插入工作流片段 ID bp_123」会展示确认卡片，「插入工作流片段 ID bp_123」会直接插入并保存。

## 工作流快照

使用 `list_snapshots(workflowId)` 查询快照，返回节点、连线、分组、便签、结果数和相对当前保存画布的差异。差异中的新增、删除与变更表示当前画布相对快照的变化。可传 `snapshotId` 查询特定快照，或传 `offset` 和 `limit` 分页。默认每页 20 项。

创建快照需提供 `workflowId`、`revision`、`name`，可附 `description`。派生副本需提供相同的版本范围、快照 ID 与新工作流名称。两种操作均保持源工作流版本不变。

内置 Agent 可接受「列出工作流快照」「创建工作流快照『检查点』」「基于工作流快照 ID <列表中的ID> 新建副本『名称』」。Agent 请求恢复时展示差异卡，用户确认后才原地恢复。删除由快照管理界面处理。MCP 仅开放查询、创建和派生。

## 导入历史图片与套用库提示词

`import_history` 与 `apply_prompt` 都需要 `read_canvas` 返回的 `workflowId` 和 `revision`。每次成功编辑后返回新的画布版本。一次导入或套用可撤销一次。

- `import_history` 的 `items` 接收 1 至 20 项 `{id, fileVersion}`，从 `list_history` 获取。文件变化或切换保存目录时，重新读取列表。导入使用原图并创建图片导入节点。内置 Agent 可接受「把历史图片 ID 42、53 导入当前画布」。
- `apply_prompt` 接收 `nodeId`、唯一的 `promptId` 或精确的 `name`，以及 `target`。普通提示词用 `prompt`，支持文本、对话和图片生成节点。对话或生图节点接入独享的可写文本时，编辑该文本节点。需要修改共享文本时，请直接指定文本节点。系统提示词用 `system`，可在 `read_canvas` 中通过 `supportsSystemPrompt` 识别支持的对话或生图节点。内置 Agent 可接受「把库里的『白底规则』套用到选中节点的系统提示词」，并在修改前展示预览。

收到画布版本过期或请求超时时，先重新读取并确认保存状态，再提交改动。运行记录按工作流 ID 和运行 ID 查询，在当前服务进程内保留。成功保存的节点结果会写入工作流。

`read_canvas.runnableTypes` 列出后台可运行的节点类型，包括文本、绑定已保存源图的图片导入、通用输出节点、智能对话、生图和视频生成。图片缩放、调色、旧版图片保存、产品精修和电商套图当前会返回 `node_unsupported_node`。生图和视频使用已配置且受后台支持的协议，异步原片从同源供应商地址下载。

后台运行会解析提示词中已保存的 `@图片` 引用。引用的画布图片缺失或历史原图版本变化时，节点会在请求供应商前报输入错误。请在编辑器重新选择原图并保存工作流。

每个生成节点先将本次可发布的全部图片或视频写入保存目录，再提交新的工作流版本并允许下游读取。归档失败时回滚该节点本批文件，保留旧输出，跳过依赖该结果的下游。独立节点继续运行，整次运行显示失败，已成功的节点结果仍可读取。运行中可用启动时的版本停止本轮运行；工作流被外部修改后需重新读取版本。

`get_workflow_run` 按 `nextOffset` 分页读取节点状态、文本摘要和素材键。`imageCount` 表示该节点的图片数量。新生成的图片和视频会归档到已配置的保存目录，`historySaved` 和 `historySaveFailures` 分别报告归档成功和失败的数量。`get_run_image` 读取已保存或暂存的 PNG、JPEG、WebP 或 GIF，单张上限约 4.5 MB。

画面风格节点 VisualStyle 以 description 为主要编辑字段（最多 20000 字符）；styleDetailLevel 可取 minimal、low、medium、high、ultra（默认 medium），仅控制下次提取的描述详略，不改变当前风格文本；preset、medium、palette、lighting、texture、background、composition、typography、avoid 保留旧配置兼容。通过节点能力清单读取 preset 枚举。style 输出可连接图片生成或电商套图的 style 输入，每个目标只接一个风格。参考图接 image 输入，提取操作在节点参数浮层显式执行；普通运行只输出配置。内置 Agent 与 MCP 共用字段校验和连线规则。详见 [画面风格](visual-style.md)。

## 创建或运行请求超时后找回结果

调用 `create_workflow`、`create_snapshot`、`derive_snapshot`、`import_history`、`import_local_images`、`run_workflow` 或 `generate_image_batch` 时可附带客户端生成的唯一 `requestId`，建议使用 UUID。允许 1 到 128 个英文字母、数字、下划线或短横线。省略时沿用原行为，自动命名工作流和快照可能因重发而重复创建。

导入时每批使用一个请求 ID。响应丢失后可查询原批次的节点、登记标识和提交版本，无需重新选图或更新原请求的 `revision`。即使一次性选择已被消费，也能取回已完成的结果。查询不会恢复授权或再次写入。若未传请求 ID，旧版本号能阻止原样重发，但无法找回原结果。请先读取当前画布核对节点。

运行请求的 `completed` 表示已记录启动结果。用 `runId`（批处理用 `run.runId`）调用 `get_workflow_run` 核对运行进度。服务重启后可能只保留启动记录，此时先核对画布和历史结果，不要自动重跑。批处理返回 `runError` 时，已建节点和版本仍然有效，核对后可用 `run_workflow` 单独运行这些节点。

响应丢失时，先调用 `get_request_result`，传入原工具名 `operation` 和原 `requestId`。请使用同一实例和授权。若 `requestStatus` 为 `pending`，稍后再查；为 `completed` 时，返回原操作结果和到期时间 `expiresAt`（Unix 秒）。从受理开始至少保留 24 小时。相同操作、相同请求 ID 和完全相同的参数会返回已有进度或结果，更改参数会得到 `request_conflict`。请求已过期或结果不明时，先核对工作流或快照列表，禁止自动重发。确认需要新建时使用新 ID。
