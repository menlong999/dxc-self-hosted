# 参与开发

使用 Node.js 24、pnpm 11.17.0 和本仓锁文件。构建无需其他代码仓库。遵循 [协作约定](AGENTS.md)、
[架构](docs/architecture.md)和[个人版决策](docs/decisions/0047-personal-self-hosted.md)。

```sh
pnpm install --frozen-lockfile --registry=https://registry.npmjs.org/
pnpm run check:source
pnpm run check
pnpm run package:cli
pnpm run verify:cli
pnpm run source
```

默认测试在未指定测试 MongoDB 时跳过数据库集成。单独启动无业务数据、仅回环可达的临时 MongoDB 8.0
后，使用实际端口运行下面的测试。测试自建随机数据库，模拟微信响应，不需要公众号密钥。

```sh
DXC_SELF_HOST_TEST_MONGODB_URI=mongodb://127.0.0.1:27017 pnpm run test:integration:mongodb
```

## 同步和提交

- 共用协议、渲染、文章工作流和回读规则按模块同步。先固定待同步版本，比较对应的接口与测试，
  再逐项移植涉及变更。个人版独立维护设备配对、单账号策略、直连令牌、文件存储和容器部署。
  不合并其他版本的 Git 历史，不导入托管账号、付费、生产运维配置或第三方平台代理凭据。
- 新增、重命名和删除文件时，审核后同步修改 `.dockerignore` 的逐文件清单并暂存对应文件。
  首行固定为 `**`，后续每行使用 `!` 和一个仓库相对路径。检查会比对 Git 跟踪路径。
  所有列入清单的文件均可被网络用户下载。运行检查不能替代人工审核。
- 保持 CLI 和 14 个 Skill 同一版本，升级依赖时核查打包引用并更新第三方声明。打包拒绝覆盖已有同名产物，
  可在新的干净目录重新构建。验包会从 npmjs 安装运行时依赖到隔离目录，不写入当前宿主。
- 提交前核对 `git diff --check` 和新建、覆盖、删除的授权及回读行为。区分模拟微信、真实账号、
  主机和宿主实测结果。请仅提交有权按本项目许可分发的更改。
