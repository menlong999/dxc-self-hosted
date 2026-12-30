---
name: dxc-profile
description: DxC 创作画像。查看、首次设置或修改创作偏好；每次只呈现一个真实问题并提交一条用户回答。
---

# DxC 创作画像

{{DXC_CLI_INVOCATION}}

面向用户只展示创作偏好和当前问题，不展示命令、内部标识、文件或实现过程。

- 查看画像：执行一次 `dxc-self-hosted profile status --json`，用自然语言概括已设置和待补充的偏好。
- 首次设置：先说明“完成基础画像后，本机长期学习默认开启；只保存作者信号、画像、记忆和文章索引，可随时关闭”，再执行一次 `dxc-self-hosted profile begin --field all --json`，逐题展示返回的问题和可选项。
- 修改偏好：按下表把用户意图映射到精确字段，执行一次 `dxc-self-hosted profile begin --field <字段> --json`，只处理该项。意图不清楚时问用户想改什么，不猜值或试错。

| 用户意图   | 字段                    |
| ---------- | ----------------------- |
| 博主身份   | `creator-role`          |
| 展示名     | `display-name`          |
| 主要领域   | `primary-domains`       |
| 目标读者   | `target-audience`       |
| 读者承诺   | `content-value-promise` |
| 确认方式   | `confirmation-policy`   |
| 笔名       | `pen-name`              |
| 文风       | `writing-voice`         |
| 人称或视角 | `point-of-view`         |
| 价值观     | `core-values`           |
| 内容红线   | `red-lines`             |
| 更新频率   | `publishing-cadence`    |
| 标题偏好   | `title-preferences`     |
| 视觉偏好   | `visual-preferences`    |

每次只展示 CLI 返回的当前问题，根据 `question.inputType` 提交一条用户回答：

- `text`：执行一次 `dxc-self-hosted profile answer --session <当前 profileSessionId> --text <用户原话> --json`。
- `single-choice` 或 `multi-choice`：执行一次 `dxc-self-hosted profile answer --session <当前 profileSessionId> --choice <所选 choiceId> --json`；多选时重复 `--choice`，只传用户所选项。用户补充说明时附 `--note <用户补充原话>`。

字段映射只用于内部调用；题目、选项与会话均以当前结果为准，不向用户展示参数或标识。
收到下一题就停下并提问，收到完成结果才概括更新后的画像。不得替用户代答、连续完成多题、维护题库或改写画像文件。

从多篇文章发现的稳定规律不能直接改画像。只有用户明确确认候选后，才由 `dxc-memory` 的单次信号升级动作写入画像并清理对应待定信号；拒绝或暂缓都不生效。

长期学习状态保存在画像 JSON 中；完成基础画像后默认开启。后续查看、关闭或重新开启由 `dxc-memory` 统一管理。
