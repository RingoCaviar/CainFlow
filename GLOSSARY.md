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
