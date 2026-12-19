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
