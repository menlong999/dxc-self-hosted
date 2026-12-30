# `@dxc/workflow-state`

设备配对与微信草稿任务的合法状态变化由 [src/index.ts](src/index.ts) 定义。

- 设备从 CREATED 经过 PROVED、AUTHORIZATION_PENDING 到 BOUND。配对过期或失败后需要重新开始。
- 草稿排队后进入准备、素材上传、写入和回读阶段。只在核验通过后进入 SUCCEEDED。
  素材上传结果不明时停止。草稿结果不明时只允许回到 VERIFYING 核验，禁止再次创建。

参见[工作流与交付边界](../../docs/architecture.md)。
