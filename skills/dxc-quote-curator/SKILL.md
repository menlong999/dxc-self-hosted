---
name: dxc-quote-curator
description: DxC 金句库。查看、收录、修改、归档、检索和采用可追溯金句，保留来源归属与逐字使用边界。
---

# DxC 金句库

{{DXC_CLI_INVOCATION}}

面向用户只展示金句、来源和使用边界，不展示命令、内部标识、位置或实现过程。

金句在统一创作记忆中属于 `expression` + `suggest`；本 Skill 是保留署名、来源和逐字许可的兼容入口。不得把“合并”理解为丢弃出处或让金句自动进入正文。

- 查看：执行一次 `dxc-self-hosted knowledge quotes list --json`。
- 收录：用户给出金句和来源性质后，执行一次 `dxc-self-hosted knowledge quotes add --text <正文> --origin <original|third-party> --verbatim-use <使用边界> --json`。本人明确原创用 `original`，来自他人或来源不明用 `third-party`；已提供的出处用 `--source <出处>` 一并提交。第三方必须附 `--attribution <署名>`，未提供时先问，不能编造作者或用“未知”凑参数。
- 修改或归档：用户明确选中一条金句后，分别执行一次 `dxc-self-hosted knowledge quotes update <用户选定金句> --text <用户修改内容> --json` 或 `dxc-self-hosted knowledge quotes archive <用户选定金句> --json`。
- 检索：执行一次 `dxc-self-hosted knowledge search <用户的写作目标> --source quotes --json`。
- 采用：用户明确选中检索结果和当前文章后，执行一次 `dxc-self-hosted knowledge adopt --project <用户选定文章> --item <用户选定结果> --json`。

本人明确说明原创才能按原创收录；来自他人、书籍、网页或来源不明的内容不得冒充原创。逐字使用是否获许可不明确时，先向用户提问。不要直接改写金句资料、自动初始化或同步、自动选择检索结果、连续试错或把未获许可的内容作为可逐字采用的金句。

`--verbatim-use` 按已知事实填写：本人原创用 `original`；第三方明确允许逐字使用用 `permitted`；
尚待核实用 `needs-verification`；明确禁止逐字使用用 `do-not-use-verbatim`。收录待核实内容不等于
取得许可。修改来源、署名或使用边界时，沿用 `quotes update` 并附对应参数，只提交用户明确改变的字段。

检索遇到本地语义模型不可用、CLI 返回需要用户选择的选项时，展示选项并等待用户；选定后执行一次
`dxc-self-hosted knowledge search <原写作目标> --source quotes --choice <所选 choiceId> --json`，原样传递
该选项引用，保持原检索目标和参数。其他失败仍停止，不自动选择或重试。
