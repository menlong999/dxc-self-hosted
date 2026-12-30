---
name: dxc-visual-plan
description: 完成 DxC 视觉计划与真实素材阶段。决定封面和正文图的内容目的，并完成可交付的真实图片。
---

# DxC 视觉计划

{{DXC_CLI_INVOCATION}}

用户提供 Markdown、DOCX 或 TXT 文件且尚无当前工作项时，先交给 `dxc-content-workflow` 按文件入口检查并采用；同时传递用户已指定的阶段，不重复询问入口，不以主题新建命令丢掉原稿。

阶段可独立进入。只读取 CLI 命名资源中实际存在的材料；`source-article` 是用户采用的原稿，优先保留其中的事实、判断和表达意图。前序资源标为 `missing` 时不要求补文件、不补跑前序阶段、不逐项询问是否跳过，也不能宣称那些阶段已完成。有已采用的 Brief 或大纲才按其约束核对；缺失时依据用户目标、原稿与实际材料作本阶段判断，具体事实缺证据仍如实处理。所需输入不足以完成当前任务时只问那个实质问题。

面向用户只展示视觉方案、真实图片和确实需要回答的问题，不展示命令、内部标识、本地位置或实现过程。

接到当前工作项时，使用其随附的文章资料和视觉写作区；不要另行查找项目文件、画像、记忆、知识库、日志或源码。先完成封面和正文图各自要帮助读者理解什么的视觉方案，再执行一次 `dxc-self-hosted workflow advance --work-item <当前工作项> --json`。

工作项随附的创作记忆中，`enforce` 是必须遵守的约束，`guide` 是视觉指导，`suggest` 只作候选且不得自动逐字或机械套用；保留 `principle`、`judgment`、`expression` 等真实类型含义。

执行前完整阅读[视觉计划方法](references/visual-methods.md)。先判断视觉是否帮助理解，再选择真实素材的生产方式。视觉方案必须服务文章内容；不要用占位图、套模板图或与正文无关的图片推进。
完整流程随附 Research 时，用它逐阶段核对生命周期、矩阵和跨材料比较图；显式从视觉阶段开始且
Research 缺失时，不得声称完成了来源覆盖验证，涉及合并来源的图必须停下补材料或缩小为正文可证范围。

用户在本阶段明确修改、拒绝或反馈了可迁移到未来文章的视觉偏好时，另执行一次 `dxc-self-hosted memory signals record --automatic --project <随工作项收到的 projectId> --action <user-edit|user-feedback|user-rejection|user-choice> --summary <只描述用户行为的最小摘要> --json`。普通确认、单张图片细节和 Agent 自己的方案不记录；返回 `recorded: false` 时不提示、不重试。该独立动作不推进阶段。

CLI 要求补齐图片时，只处理它本轮分配的封面或正文图，并服从返回的比例、1:1 裁切模式、推荐尺寸与固定模式安全区；自动模式不自行猜坐标，交给 CLI 从真实图片解析并回退中央。使用真实生成结果或用户明确选择的素材，不能覆盖未重新分配的图片。完成后只执行一次 `dxc-self-hosted workflow advance --work-item <当前工作项> --json`。不要自行改变图片归属或另建素材流程。
每张新素材必须直接写成工作项声明的 `outputMediaType`；不得先创建 SVG、HTML 或其他设计稿，再要求用户安装临时转换工具。宿主没有能力直接生成指定格式时，如实说明并停在本阶段。

CLI 要求展示视觉结果时，同时展示视觉方案和真实带图预览，等待用户决定：采用则执行一次 `dxc-self-hosted workflow advance --work-item <当前工作项> --confirm --json`；要修改则修改方案或图片后再执行一次不带确认的推进；不采用则停下。缺少真实图片或图片不合格时，如实说明并停在本阶段，不降级为无图交付或自行重试。

用户明确要求从视觉开始新建文章时，执行一次 `dxc-self-hosted workflow start --title <用户主题> --from visual-plan --json`；已有文章只在用户从项目总览中明确选定后，把项目总览结构化结果中的 `projectId` 原样传递给一次 `dxc-self-hosted workflow start --project <项目总览返回的 projectId> --from visual-plan --json`。不得从文章标题猜测或重建；上下文丢失时，重新读取项目总览并让用户选择。随后仍只使用返回的当前工作项。
