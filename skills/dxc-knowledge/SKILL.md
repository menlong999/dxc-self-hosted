---
name: dxc-knowledge
description: DxC 文章知识库。管理自动收录的 DxC 完成稿和用户显式导入的历史文章；支持查看、检索、采用和删除，不扫描任意目录，也不上传历史全文。
---

# DxC 历史文章知识库

{{DXC_CLI_INVOCATION}}

DxC 项目在质量审校通过且正文哈希仍匹配时，由工作流内核自动幂等记入本地 Knowledge；不需要用户额外触发本 Skill，也不等待微信公众号草稿。项目创建时自动召回的片段只作参考，不代表当前事实或逐字采用许可。

导入外部历史文章前向用户说明：内容只在本机建立检索索引，返回给宿主的少量片段可能被宿主处理，历史全文不会上传。

- 导入：用户明确选择一个文件或目录后，执行一次 `dxc-self-hosted knowledge import --source <用户选择的位置> --json`。
- 检索：执行一次 `dxc-self-hosted knowledge search <用户的写作目标> --source history --json`，展示匹配结果供用户选择。
- 采用：用户明确选中一篇结果和当前文章后，执行一次 `dxc-self-hosted knowledge adopt --project <用户选定文章> --item <用户选定结果> --json`。
- 查看状态：执行一次 `dxc-self-hosted knowledge status --json`。
- 修复索引：自动收录回执为 `semantic: pending` 时，向用户说明正文和关键词索引已经保留；用户允许准备本地模型后，对已登记项目执行一次 `dxc-self-hosted knowledge reindex --project <项目总览返回的 projectId> --prepare-model --json`。不得从标题重建项目 ID。
- 删除：用户明确选中一篇检索结果后，执行一次 `dxc-self-hosted knowledge remove <用户选定结果> --json`。

不要把“自动收录 DxC 完成稿”扩大成扫描其他位置。不要拼多条导入命令、自动选择结果、替换检索方式或编排模型安装。第一次建立语义检索能力时，若 CLI 给出需要用户决定的选项，只展示选项并等待用户选择。检索结果过期或当前不能继续时，要求用户重新检索并重新选择。

导入或检索遇到本地语义模型不可用、CLI 返回需要用户选择的选项时，进入本受控分支。
只展示返回的选项；用户选定后，把该 `choiceId` 原样附在刚才的同一操作上，执行一次
`dxc-self-hosted knowledge import --source <原位置> --choice <所选 choiceId> --json` 或
`dxc-self-hosted knowledge search <原写作目标> --source history --choice <所选 choiceId> --json`。
保持原位置、目标及其他参数，不自行选关键词模式、不解析选项引用。再次需要选择就等待用户，
其他失败按公共停止规则处理；用户未选择时不得续接。
