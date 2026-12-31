# DxC 个人自托管版

用 Codex、WorkBuddy 等宿主写公众号文章，也可以把已有的 Markdown、DOCX 或 TXT 稿件存进微信草稿箱。
选号、查看最终排版、明确确认之后，实例才向微信写入，并回读核对内容。支持新建、覆盖和单独确认删除，
不群发、不正式发布。

一个实例服务一位管理员和一个公众号。创作电脑运行 `dxc-self-hosted` CLI 和 14 个 Skill。
Docker Compose 运行 Server、Worker 和 MongoDB。无需注册 DxC 账号、购买订阅或接入微信第三方平台。

## 在自己电脑上用，先查 IP、填微信白名单

家里没有独立公网 IP 也可以试用。只在本机使用时，无需向公网开放端口。
微信核对的是 **Docker 里的 Worker 请求微信时使用的公网出口 IP**。

1. **查出口**。还没安装时，可在这台电脑上[点开查看浏览器的 IPv4](https://api.ipify.org/)。
   Docker 启动后，从部署目录执行下方命令复核。两种方式都会访问 ipify，查询服务会看到出口 IP。
2. **填白名单**。登录[微信开发者平台](https://developers.weixin.qq.com/platform/)，进入「我的业务」→ 目标公众号 →
   「基础信息」→「开发密钥」→「IP 白名单」。保留已有条目，新增确认过的 IP，保存并按提示完成管理员确认。
3. **验证**。设备配对后，首次明确确认存草稿时检查微信回读结果。换网络或出现 40164 时重新核对出口。

```sh
docker compose exec -T worker node wechat-ip.mjs
```

只复制单独一行的 IPv4。不要填 `127.0.0.1`、Wi-Fi 内网地址或端口。使用 VPN、代理或分流时，先核对微信实际看到的出口。
**[查看逐步操作、填写位置和常见问题](docs/wechat-ip.md)**

## 出口经常变，怎么省去反复改白名单？

**推荐用一台有固定公网 IPv4 出口的 VPS，1 核、2 GB 内存、20 GB SSD 起步。**
在电脑上构建镜像，VPS 只运行服务。家里可以使用动态 IP、共享宽带或手机热点。
这是个人轻量使用的选购建议，真实占用随文章和图片规模变化。

**[按图文草稿流程配置 VPS、微信白名单、HTTPS 和设备配对](docs/vps.md)**

| 在哪里 | 需要做什么 |
| --- | --- |
| 创作电脑 | 安装 CLI 和 Skill，构建镜像，用 HTTPS 访问自己的 VPS |
| VPS | 运行 Server、Worker、MongoDB，保管公众号 AppSecret 和素材 |
| 公众号后台 | 核对开发接口权限，把 Worker 访问微信时用的固定公网出口 IP 加入 IP 白名单 |

下面是同一台电脑运行所有服务，或在有充足编译资源的服务器上从源码构建的方式。
小 VPS 请使用上面的镜像导入步骤。

## 部署前先确认

- 在公众号后台核对本账号的开发接口权限。需要能获取 access token、上传正文图片和永久封面素材、
  创建及读取草稿。覆盖和删除还需要相应权限。个人主体资格不能代替具体账号的接口权限核验。
- 把 **Worker 访问微信时的公网出口 IP** 加入公众号 IP 白名单。可用有固定出口的云服务器，
  也可用固定出口下的电脑或 NAS。只在本机使用时无需公网入站或微信回调。
- 准备 Docker Compose v2。远程使用时另备自己的 HTTPS 域名和反向代理。
  在创作电脑准备 Node.js 24（含 SQLite FTS5）和 pnpm 11.17.0。服务器和电脑使用同一份源码。

## 1. 在创作电脑安装

使用 Git 下载源码并生成本地 npm 安装包。CLI 与托管版的命令分开。已有源码时直接进入仓库目录。

```sh
git clone https://github.com/menlong999/dxc-self-hosted.git
cd dxc-self-hosted
pnpm install --frozen-lockfile --registry=https://registry.npmjs.org/
pnpm run package:cli
npm install --global --registry=https://registry.npmjs.org/ ./.artifacts/deployxai-dxc-self-hosted-*.tgz
dxc-self-hosted version --json
dxc-self-hosted skills install --target codex --json
dxc-self-hosted doctor --target codex --json
```

安装命令示例使用 POSIX shell，并假定仅有一个安装包。存在多个版本时选刚生成的文件路径。
使用 WorkBuddy 时将两处 `codex` 改为 `workbuddy`。两个版本的 Skill 名称相同，给同一宿主只装一套。
已有同名 Skill 时，先保留自己的修改，也可为个人版指定独立目录，用 `--directory` 替换 `--target`。
重新载入宿主。doctor 核对安装状态，图片生成、独立审校和浏览器能力需在宿主内确认。

## 2. 在本机或服务器启动 Docker，核对出口

在源码根目录执行一次初始化，妥善保管配置和密钥目录。

```sh
cp -n .env.example .env
mkdir -p secrets
chmod 0700 secrets
```

编辑 `.env`，把示例 AppID 和名称替换为自己的公众号 AppID 和原名。请勿把 AppSecret 写进
`.env`、对话、命令行参数或镜像。

| 使用场景 | DXC_PUBLIC_BASE_URL | 服务器配置 |
| --- | --- | --- |
| 本机 | `http://127.0.0.1:8787` | 保留默认值。换端口时同时调整 `DXC_HOST_PORT` 和访问地址 |
| 远程 | 例如 `https://dxc.example.org` | 从独立域名根路径反向代理到 `127.0.0.1:8787`，保留 Origin 和 Host，关闭请求路径、查询参数及请求体日志 |

地址中不带路径、账号、查询参数或片段。保持数据库和素材卷私有。使用本机受保护的编辑器，
把本公众号的 AppSecret 单独保存为 `secrets/wechat-app-secret`，仅一行。下面的文件权限适用于
Docker 以非 root 用户读取挂载文件，父目录必须保持仅管理员可进入。

```sh
chmod 0444 secrets/wechat-app-secret
docker compose build server
```

构建完成后生成一次性配对码并启动。server 和 worker 使用同一镜像。

```sh
(umask 077 && openssl rand -hex 32 > secrets/pairing-code.new && chmod 0444 secrets/pairing-code.new && mv -f secrets/pairing-code.new secrets/pairing-code)
docker compose up -d --no-build --wait
docker compose ps
```

看到三个服务都显示 healthy 后，可以先完成配对，再按配对成功页的指引[核对出口 IP 并设置微信白名单](docs/wechat-ip.md)。
如果先查 IP 再配对，注意配对码的 10 分钟有效期。

## 3. 配对和存草稿

在创作电脑上执行，远程使用时将地址换成上面配置的完整 HTTPS 地址。

```sh
dxc-self-hosted setup --server http://127.0.0.1:8787 --json
dxc-self-hosted auth status --json
```

确认浏览器访问的是自己的实例，再从受保护的文件中取出配对码，直接输入页面。
配对码从文件生成起 10 分钟内有效，仅供一台设备使用。过期或添加设备时，重新执行生成配对码的
那一行，再执行 `docker compose up -d --no-build --force-recreate --wait server`，然后重新运行 setup。
退出当前设备用 `dxc-self-hosted auth logout --json`。

配对成功说明设备连上了实例。首次验证微信时，可在宿主里选择一篇无敏感内容的测试稿，提出
“保留原文，准备公众号草稿”。准备预览时，正文和所需素材会上传到自己的实例。
对照账号、操作和最终排版后明确确认，才会上传微信素材并写草稿。以草稿回读核验结果为准。
遇到待核验、超时或内容不符时保留原任务，先查原操作和微信草稿箱，避免重复创建。

## 维护和许可

- [升级、备份和故障排查](docs/README.md) · [工作流和架构](docs/architecture.md)
- [开发、测试和贡献](CONTRIBUTING.md) · [安全说明](SECURITY.md)
- 本项目自有代码采用 [AGPL-3.0-only](LICENSE)。第三方材料各自适用[原有许可](THIRD_PARTY_NOTICES.md)。
  配对页和在线预览页提供源码下载，也可直接访问实例的 `/source`。通过网络提供修改版服务时，
  请保留明显且免费的对应源码入口，重新构建镜像并核对下载内容。
