# 个人版运维指南

[单容器与 SQLite](decisions/0049-single-container.md) · [本机安装助手](decisions/0048-local-installation.md) · [本机查出口和配置微信白名单](wechat-ip.md) · [小型 VPS 首次部署](vps.md) · [本机安装](../README.md) · [工作流](architecture.md) · [个人自托管决策](decisions/0047-personal-self-hosted.md)

**如果原来运行 MongoDB、Server 和 Worker 三个容器，请先阅读[迁移说明](migration.md)，不要直接执行下列步骤。**

## SQLite 版升级和恢复

1. 暂停新操作，核对已提交的草稿。结果不明时先核验原操作，避免换账号、换幂等键或重新提交。
2. 记录当前镜像和源码版本。用 `docker compose stop` 停机，保留项目名和卷。
   完整离线备份 `instance` 卷（含 SQLite 文件、可能存在的日志和素材），单独加密保护配置和密钥。另行备份创作电脑上的
   `~/.dxc-self-hosted` 和自己的项目目录（包括项目内的 `.dxc`）。不要将备份保存在源码目录中。
3. 在干净目录构建新版本。使用原来的 Compose 项目名、实例地址、公众号、受保护配置和卷，
   重新执行安装文档中的镜像构建及启动步骤，并同步更新 CLI 和 Skill。首次升级旧版本时重新核对配对、
   文章目标和预览，保留原始数据。不要从托管版导入登录凭据或直接覆盖同名 Skill。
4. 用 `docker compose ps` 确认唯一服务 `dxc` 健康，确认 `/health/ready` 和 `/source` 可用。
   在创作设备验证版本、doctor 和 setup。恢复文章时从项目总览选择原项目。旧确认、快照或任务无法核实时，
   先对照公众号草稿，重新预览并独立确认。测试恢复时隔离微信出口，避免备份中的任务触发写入。
5. 回退时停机恢复配套的源码、客户端、配置和实例卷，先核对备份后发生的外部写入。
   请勿使用会删除数据卷的 `docker compose down -v`。更换 AppID 请另建独立项目和空卷。

## 常见问题

| 现象 | 排查方向 |
| --- | --- |
| 无法配对 | 检查实例时钟、配对码年龄和文件读取权限。浏览器地址与 DXC_PUBLIC_BASE_URL 同源。重新生成后要重建 `dxc` 容器以刷新文件挂载 |
| Worker 不健康 | 确认 Server 已就绪，AppID 与原实例一致，Worker 能读取 AppSecret，SQLite 和素材目录权限正常 |
| 微信返回 40164 | 在运行 Docker 的机器上[重新查出口并核对白名单](wechat-ip.md)，检查是否换网、重拨或启用了代理 |
| 微信拒绝访问 | 在公众号后台对照错误码、接口权限和实际出口白名单。更换同一账号的 AppSecret 后重建 `dxc` 容器 |
| 安装与宿主不一致 | 检查 PATH 中的 dxc-self-hosted、版本及所选宿主目录。不要让托管版和个人版 Skill 覆盖彼此 |
| 草稿写入结果未知 | 保留原项目和实例，按当前任务提示只读核验。不要通过重装、恢复旧备份或切换账号补发 |
