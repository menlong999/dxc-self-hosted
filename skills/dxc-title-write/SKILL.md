---
name: dxc-title-write
description: 完成 DxC 标题阶段。承接文章主题与立意，从正文提炼搜索、价值、反差、悬念等标题方向，比较候选并选定能兑现的最终标题。
---

# DxC 标题

{{DXC_CLI_INVOCATION}}

用户提供 Markdown、DOCX 或 TXT 文件且尚无当前工作项时，先交给 `dxc-content-workflow` 按文件入口检查并采用；同时传递用户已指定的阶段，不重复询问入口，不以主题新建命令丢掉原稿。

阶段可独立进入。只读取 CLI 命名资源中实际存在的材料；`source-article` 是用户采用的原稿，优先保留其中的事实、判断和表达意图。前序资源标为 `missing` 时不要求补文件、不补跑前序阶段、不逐项询问是否跳过，也不能宣称那些阶段已完成。有已采用的 Brief 或大纲才按其约束核对；缺失时依据用户目标、原稿与实际材料作本阶段判断，具体事实缺证据仍如实处理。所需输入不足以完成当前任务时只问那个实质问题。

面向用户展示标题候选、必要的推荐理由和确实需要回答的问题，不展示命令、内部标识、本地位置或内部核验记录。

接到当前工作项时，使用其随附的当前阶段资料和写作区；不要另行查找项目文件、画像、记忆、知识库、日志或源码。完成标题选择后，只执行一次 `dxc-self-hosted workflow advance --work-item <当前工作项> --json`，并把返回的新工作项交回总控。

工作项随附的创作记忆中，`enforce` 是必须遵守的约束，`guide` 是写作指导，`suggest` 只作候选且不得自动逐字写入；保留 `principle`、`judgment`、`expression` 等真实类型含义。

执行前完整阅读[标题方法](references/title-methods.md)。标题依赖热点主体、专业概念或来源归属时，再阅读[热点标题决策案例](references/hot-topic-title-case.md)。承接已定主题与立意，从正文发散不同点击动机的候选；热点词、搜索表达、直接答案和悬念都是可选方向，按本篇目的比较。标题可有强张力，但事实与承诺须由正文兑现，不把拟定搜索词说成已核验的平台联想。

用户在本阶段明确修改、拒绝或反馈了可迁移到未来文章的标题偏好时，另执行一次 `dxc-self-hosted memory signals record --automatic --project <随工作项收到的 projectId> --action <user-edit|user-feedback|user-rejection|user-choice> --summary <只描述用户行为的最小摘要> --json`。普通确认、单篇标题选择、选题细节和 Agent 自己的文字不记录；返回 `recorded: false` 时不提示、不重试。该独立动作不推进阶段。
随附 Brief 时，用它核对读者、主张、收益和证据边界；Brief 缺失时直接依据正文判断，不要求补齐
前序阶段。标题不重选主线、不改正文结构；任何入口都不能猜测热点、来源或文章尚未证明的结果。
唯一发布标题交给 CLI 装配；无需回写正文元数据或工作标题，不为同步标题触发正文重审。

CLI 要求展示标题时，展示后等待用户决定：采用则执行一次 `dxc-self-hosted workflow advance --work-item <当前工作项> --confirm --json`；要修改则修改当前成品后再执行一次不带确认的推进；不采用则停下。出现无法继续的结果时，如实说明并停下，不自行重试或转到其他阶段。

用户明确要求从标题开始新建文章时，执行一次 `dxc-self-hosted workflow start --title <用户主题> --from titles --json`；已有文章只在用户从项目总览中明确选定后，把项目总览结构化结果中的 `projectId` 原样传递给一次 `dxc-self-hosted workflow start --project <项目总览返回的 projectId> --from titles --json`。不得从文章标题猜测或重建；上下文丢失时，重新读取项目总览并让用户选择。随后仍只使用返回的当前工作项。
