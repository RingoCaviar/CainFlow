# CainFlow

CainFlow is a visual workspace for composing and running media-generation workflows. This glossary defines the shared language for canvas interaction, the Prompt Agent and its workflow-bound creative context.

## Language

### Canvas

**节点参数浮层**:
选中图片节点后显示、用于编辑该节点参数的浮层；普通模式与放大模式属于同一组件。
_Avoid_: 参数面板, 节点参数面板, 参数浮窗, 下方参数

**文件导入节点**:
工作流中关联一份本地原文件的画布节点。节点按文件类型呈现内容，并可向兼容的下游节点提供输入。

**原文件引用**:
文件导入节点与用户选定的原文件位置之间的关联。该位置提供文件的当前内容，文件缺失时仍保留关联。

**节点停用（Disabled）**:
节点的互斥执行控制状态之一。停用节点在运行时跳过执行、保留连线，且不向下游输出数据。
_Avoid_: 禁用直通, 静默忽略

**节点跳过（Bypass）**:
节点的互斥执行控制状态之一。跳过节点在运行时不执行自身处理或保存，而是将首个已连接的同类型上游输入直接透传给下游；仅支持存在同类型主通道映射的节点。
_Avoid_: 忽略节点, 临时停用

**结果锁定（Freeze）**:
节点的互斥执行控制状态之一。锁定节点在已有成功结果的前提下复用上次结果向下游输出，运行时不重新执行自身也不触发仅服务于它的上游分支重跑。
_Avoid_: 冻结缓存, 固定回复, 结果缓存锁

**节点分组**:
画布上用于组织一组相关节点的命名视觉容器。每个节点最多归属一个节点分组，支持整体移动、折叠收纳与仅运行组内节点，不改变工作流的执行拓扑。
_Avoid_: 分组框, 画框, Frame, 子图

**注释便签**:
放置在画布上或节点分组内的轻量文本批注，用于记录创作意图、参数说明或协作备注。默认仅面向创作者阅读，可按需显式开放给 Prompt Agent 作为当前工作流的创作参考。
_Avoid_: 备注, 笔记节点, 便利贴, 图片备注

**工作流片段**:
从一组节点或一个节点分组保存、跨工作流复用的本地结构模板。保存节点参数、内部连线、相对布局及可选的分组与便签，剥离生成结果与本地原文件绝对路径；插入画布时以独立副本展开。
_Avoid_: 子图, 活引用模块, 整份工作流备份

**工作流快照**:
归属于单个工作流的命名时间点里程碑，保存某一时刻的完整画布结构与结果引用，并通过独立的共享媒体引用保护防止历史结果被清理；支持查看差异、原地恢复与另存为新工作流副本，不包含关联的 Agent 对话与 Workflow Memory。
_Avoid_: 工作流备份, 历史版本副本, 自动保存点, 撤销点

**素材夹**:
跨工作流共享的本地原子素材集合，用于收纳和复用常用参考图、参考文件与画布精选成图；支持单层分组、搜索与置顶，拖入画布时生成独立的文件导入节点引用，与提示词库及工作流片段职责分离。
_Avoid_: 素材库, 图库, 参考板, 资源管理器

### 模型调用

**媒体任务**:
一次图片或视频生成及其结果获取过程。任务可包含多次网络请求和多个独立结果，停止本地等待后远程生成仍可能继续。
_Avoid_: 单次网络请求, 远程任务 ID

**组图成员**:
一组生成结果中具有独立身份和原始位置的单项结果。其他成员失败或中断时，已获得的成员仍可保留。
_Avoid_: 到达顺序, 整批结果

**媒体输入**:
一次模型调用中指定的图片、视频、音频或文件。同一资产可以在不同位置承担不同角色，例如视频首帧和尾帧。
_Avoid_: 上传文件 ID, 媒体资产本身

**尺寸意图**:
用户要求的输出尺寸，可以是精确像素、分辨率预设与可选比例、仅指定比例或自动选择。
_Avoid_: 实际成图尺寸, 固定像素映射

**供应商**:
用户为访问一组模型而设置的服务连接。供应商有自己的地址和认证信息，名下不同用途的模型可以使用不同协议。
_Avoid_: 协议族, 供应商模板

**模型用途**:
当前入口需要模型完成的工作，例如对话、生图或视频生成。
_Avoid_: 协议名, 供应商品牌

**模型能力**:
模型可以完成的工作。一个模型可以同时具备多项能力，例如对话和生图。节点按当前用途筛选具备对应能力的模型。
_Avoid_: 单一模型类型, 协议名

**协议族**:
一组共享请求格式、响应含义和交互流程的模型接口。多个供应商可以提供同一协议族的服务。
_Avoid_: 供应商品牌, 模型系列

**端点**:
供应商为某种协议提供的具体访问入口。同一供应商可以提供多个端点。
_Avoid_: 供应商, 基础地址

**逻辑模型**:
部署绑定方式中可归集一个或多个供应商部署的模型。
_Avoid_: 上游模型 ID, 模型部署

**供应商模型**:
归一家供应商管理的模型，具有该供应商使用的模型 ID。每项能力分别从全局协议库选择协议，多项能力可以共用同一份协议。不同供应商的同名模型是独立的选择。
_Avoid_: 跨供应商共享模型, 仅凭名称匹配的模型

**模型部署**:
特定供应商提供的一个可选模型实例，可经一个或多个已绑定的端点访问。
_Avoid_: 模型名称, 端点

**对话请求**:
文本节点与 Agent 向所选模型表达的一次生成意图，包含消息及可选的指令和生成要求。
_Avoid_: 供应商请求体, 请求计划

**内容块**:
一条消息中具有独立含义的有序组成部分，例如一段文字、一张参考图或一次工具调用的结果。
_Avoid_: 附件列表, 消息本身

**能力注册表**:
统一定义模型能力名称、取值类型和含义的目录。
_Avoid_: 模型能力配置, 协议注册表

**模型配置包**:
可单独或组合分享模型能力配置、声明式协议和供应商模板及其依赖关系的文件，不含凭据和请求历史。
_Avoid_: 供应商备份, 工作流导出

**本机凭据引用**
后端为尚未迁移的供应商生成的临时标识。旧会话可用它保存原配置、访问原站点的媒体服务和模型列表，或经用户确认完成迁移。应用重启后重新生成，不随模型配置包分享。

**供应商模板**:
描述一家服务的可复用接入信息，可提供公开地址、认证方式和模型的协议推荐。模板不包含用户密钥，也不限定该供应商可选的协议。
_Avoid_: 已授权的供应商连接, 凭据备份

**协议模板**:
描述适用能力、请求格式、参数选项和结果读取方式的一组规则。复制产生的独立协议与原协议分别维护，选用协议不改变模型所属的供应商。
_Avoid_: 跟随上游更新的引用, 供应商密钥

**协议参数**:
协议为某项能力列出的可设置项及其取值范围。例如，视频协议的时长选项为 5 秒和 10 秒。供应商是否接受某次请求，由实际调用结果反映。
_Avoid_: 模型实测限制, 供应商支持承诺

**全局协议库**:
所有供应商的模型共用的协议集合。协议的来源与模型的归属相互独立，任何供应商的模型都可以选择适合其用途的协议。
_Avoid_: 供应商私有协议列表

**独立能力快照**:
将当前生效的模型能力和参数声明复制成的独立配置。它不再跟随原配置更新，使用时仍受目标端点和系统限制。
_Avoid_: 工作流快照, 配置恢复快照

**模型能力配置**:
对一类或一个模型所支持的功能、参数和限制的声明，可由多个模型部署共用。
_Avoid_: 协议变体, 供应商配置

**有效能力**:
特定部署在给定端点和当前限制下可用、不可用或尚未确认的功能及参数范围。
_Avoid_: 模型标称能力, 协议族能力

**参数草稿**:
节点保留的参数设置。通用设置在节点内共享，专属设置按部署保存，切换后暂时不适用的值仍可恢复。
_Avoid_: 本次生效参数, 连线输入

**参数来源**:
一次请求中某个参数值的出处，包括上游连线、本次显式设置、用户默认值、模型配置默认值或根据其他参数推导的值。
_Avoid_: 参数优先级, 参数类型

**模型扩展参数**:
由模型能力配置明确声明、用于表达通用生成选项之外的模型特有要求的参数。
_Avoid_: 任意透传参数, 原始请求体

**临时回复**:
生成过程中可供查看、尚未通过业务验收的内容。它不会覆盖上一次成功结果或触发下游执行。
_Avoid_: 正式输出, 已提交的画布操作

**搜索证据**:
一次搜索留下的执行记录、检索资料和来源信息。确认搜索发生并不保证回答正确。
_Avoid_: 模型的联网自述, 事实核验结论

**搜索来源**:
搜索结果中登记的网页或资料。同一来源可以被多次引用。
_Avoid_: 搜索执行记录

**搜索引用**:
正文中的文字范围、内容块或整条回复与已登记来源之间的关联。
_Avoid_: 搜索来源本身

**搜索意图**:
用户对本次模型调用使用联网搜索的要求，包括关闭、允许按需搜索或要求实际搜索，以及要查找的网页或图片。
_Avoid_: 搜索执行结果, 搜索能力声明

**网络重试**:
同一逻辑请求因传输故障或上游临时错误再次尝试发送，请求内容保持不变。
_Avoid_: 重新生成, 业务纠正

**业务纠正**:
在同一任务中，针对先前结果未满足的业务要求发起新的模型请求。
_Avoid_: 网络重试

**重新生成**:
用户主动发起一次新的执行，要求模型重新完成原任务。
_Avoid_: 网络重试, 继续生成

**继续生成**:
用户以已有的部分回复和原上下文发起新的续写请求。
_Avoid_: 恢复原连接, 重新生成

**临时检查点**:
执行期间保存的可恢复进度，包含已获得的可读内容和必要状态。恢复后仍需通过业务验收才能作为正式结果。
_Avoid_: 正式输出, 工作流命名快照

**执行预算**:
一次业务执行允许使用的请求次数、网络尝试次数、纠正次数、时间及可估算费用的上限。
_Avoid_: 单次请求超时

**响应状态**:
一次模型响应的执行结果，包括完成、失败、主动取消和意外中断。
_Avoid_: 模型结束原因

**模型结束原因**:
模型停止生成内容的原因。例如达到输出上限时，响应可以正常完成，但正文可能被截断。
_Avoid_: 响应状态

**交付方式**:
调用方对接收回复的要求，可以自动选择、要求增量输出或只接收最终结果。
_Avoid_: 传输协议, 流式开关

### Prompt Agent

**Prompt Agent**:
A lightweight assistant that turns a creator's natural-language image request into an image-generation prompt and can apply the result to the selected image-generation node.
_Avoid_: autonomous agent, workflow orchestrator

**Creative Context**:
The implicit, workflow-scoped understanding of the creator's current subject, style, constraints, and prior direction used to keep prompt revisions coherent.
_Avoid_: user profile, global memory

**Image-Generation Node**:
A canvas node that represents an image-generation or image-editing request and owns the prompt and generation parameters for that request.
_Avoid_: image task, prompt node

**Prompt Plan**:
The proposed prompt, negative prompt, and generation parameters produced by the Prompt Agent before they are applied to an image-generation node.
_Avoid_: agent answer, generation result

**Workflow Memory**:
The compressed creative context associated with one workflow and restored when that workflow is reopened; it is cleared when a new workflow is created.
_Avoid_: long-term memory, user memory, chat history

**Agent Work Summary**:
A concise, collapsible account of the Prompt Agent's observable work stages, such as reading the selected node and preparing a Prompt Plan; it is not a transcript of private model reasoning.
_Avoid_: chain of thought, hidden reasoning

**Agent Conversation**:
The Prompt Agent messages and results associated with the current workflow, including prompt plans, generation status, previews, and recovery actions.
_Avoid_: global chat history, agent log

**视觉审图**:
针对明确指定的一个或多个成图及发送时可用的创作意图、参考图和参数快照进行多模态诊断，说明判断依据。符合目标时直接通过，有明确偏差时提供可编辑的微调建议。

**微调方案**:
基于视觉审图提出的可预览、可确认的 Canvas action plan，支持重新生成或以成图为参考的定向编辑。

**微调分支**:
默认独立创建的画布节点及连线，保留原成果及可追溯的审图来源身份，并独立持有执行所需媒体引用。

**方向选择**:
当创作目标有多个互斥方向时，Agent 先给出简短选项。用户选择后，Agent 只展开选定方向的一份方案。
