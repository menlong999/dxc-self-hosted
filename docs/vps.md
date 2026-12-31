# 一台小 VPS 怎么接入自己的公众号

家里没有独立公网 IP，或宽带 IP 会变化时，把 Docker 服务放在有固定公网出口的 VPS 上。
电脑可以在家里、公司或手机热点下写稿。电脑换网不需要改微信 IP 白名单。

```text
创作电脑                             你的 VPS                                  微信
Codex / WorkBuddy
  └─ 14 个 Skill + CLI ── HTTPS ──→ 反向代理 → Server ──→ MongoDB、素材卷
                                                 Worker ── 固定公网出口 ──→ 公众号接口
```

## 1. 选购服务器

单人、单公众号，偶尔处理一篇图文，建议从下面的最小规格起步。**镜像在创作电脑构建，VPS 只负责运行。**

| 项目 | 起步建议 | 选购时核对 |
| --- | --- | --- |
| CPU | 1 vCPU | 优先选支持 AVX 的 x86_64。ARM 需要 ARMv8.2-A 或更高，见 [MongoDB CPU 要求](https://www.mongodb.com/docs/manual/administration/production-notes/) |
| 内存 | 2 GB | 给系统、Docker、反向代理和数据库留余量。1 GB 整机未验证 |
| 磁盘 | 20 GB SSD | 系统盘也存镜像、数据库和素材，经常用大图建议 40 GB 起。另做异机备份 |
| 网络 | 固定公网 IPv4 出口 | 优先选独享且进出站同 IP 的 VPS。向供应商确认重启后地址是否保留，有无共享 NAT 或多个出口 |
| 系统 | Ubuntu 24.04 LTS 64 位 | 使用 [Docker Engine 和 Compose 插件](https://docs.docker.com/engine/install/ubuntu/)，服务器无需安装 Node.js 或 AI 模型 |

以上是选购建议。用 ARM64 本机 Docker 测试时，三个容器共限制 1 核、864 MiB 内存，
单个图文样例通过了启动、配对和带图预览。数据库容器峰值触及 448 MiB 上限。
测试未含宿主系统、代理、真实微信请求和长期运行负载。若要在 VPS 上编译，建议留更多内存或改用下面的电脑构建方案。

## 2. 先分清三个地址

| 你要配置的位置 | 应该填什么 |
| --- | --- |
| 域名的 A 记录 | VPS 对外提供 HTTPS 服务的公网入口 IPv4 |
| 微信的 API IP 白名单 | **Worker 访问微信时实际使用的固定公网出口 IP**，只填 IP |
| `.env` 和电脑端 setup | 同一个 HTTPS 地址，例如 `https://dxc.example.org` |

入口和出口可能不同。不要把家里的地址、Docker 内网地址、域名、代理/CDN 的入口 IP 或端口填进白名单。
只在本机部署且已经有稳定出口的用户可按[本机安装说明](../README.md)操作。

## 3. 准备 VPS 和 HTTPS

以下是新部署示例。把 `dxc.example.org` 换成自己的域名，`deploy@vps.example.org` 换成自己的 SSH 登录目标。
命令假定使用 Bash 或 zsh，并有权限操作 Docker。

**在 VPS 上**检查 CPU 架构、内存和磁盘。x86_64 机器还需确认虚拟 CPU 向系统暴露 AVX。

```sh
uname -m
lscpu
free -h
df -h /
docker version
docker compose version
```

将域名解析到 VPS。对外提供 HTTPS，限制 SSH 管理来源。默认应用只监听宿主机的
`127.0.0.1:8787`，保持 8787 和 MongoDB 的 27017 不对公网开放。

已有 HTTPS 反向代理时，使用独立域名根路径，转发到 `127.0.0.1:8787`，保留 Host 和 Origin，
允许上传素材并转发 `/source`。不要记录含配对或预览凭据的路径、查询参数、请求头和请求体。

新机器可在 **VPS 宿主机** [安装 Caddy](https://caddyserver.com/docs/install)。
按 [Caddy 自动 HTTPS 说明](https://caddyserver.com/docs/automatic-https) 确保域名解析正确，80、443 端口可用。
将下面的站点段加入 `/etc/caddy/Caddyfile`，保留其他站点，不启用请求访问日志。

```caddyfile
dxc.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

应用未启动时出现 502 可以先继续安装。Caddy 若也运行在容器里，容器内的 127.0.0.1 指向 Caddy 自己，
不能直接照用此示例。

## 4. 在创作电脑安装并构建

安装 Node.js 24、pnpm 11.17.0、Git 和支持 Buildx 的 Docker。macOS 可以使用 OrbStack。
下面从同一份源码生成 CLI 和服务端镜像，不需要 npm 上已发布个人版包。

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

WorkBuddy 用户把两处 `codex` 改为 `workbuddy`。只为同一宿主安装一套 DxC Skill，保护已有修改，
安装后重新载入宿主。以上命令用于干净目录，只匹配一个新生成的包。

**根据 VPS 的架构选择构建目标**。即使用 Apple 芯片的 Mac，VPS 为 `x86_64` 时仍用
`linux/amd64`。VPS 为 `aarch64` 时改用 `linux/arm64`。跨架构需要 [Buildx 多平台支持](https://docs.docker.com/build/building/multi-platform/)。

```sh
docker buildx build --platform linux/amd64 --load -t dxc-self-hosted:personal -f deploy/self-host/Dockerfile .
docker image inspect dxc-self-hosted:personal --format '{{.Architecture}}'
docker image save dxc-self-hosted:personal | gzip -1 > ../dxc-image.tar.gz
git archive --format=tar.gz --output=../dxc-config.tar.gz HEAD compose.yaml .env.example
scp ../dxc-image.tar.gz ../dxc-config.tar.gz deploy@vps.example.org:
```

配置压缩包只含 Compose 文件和示例配置。AppSecret 在 VPS 上单独配置。

## 5. 在 VPS 配置公众号

**登录 VPS 后执行**。以下步骤假设是首次安装，已有实例请先看[升级与备份](README.md)。

```sh
mkdir -m 700 ~/dxc-self-hosted
cd ~/dxc-self-hosted
tar -xzf ~/dxc-config.tar.gz
docker image load -i ~/dxc-image.tar.gz
docker pull mongo:8.0
cp -n .env.example .env
mkdir -m 700 secrets
nano .env
```

登录[微信开发者平台](https://developers.weixin.qq.com/platform/)，从“我的业务”进入目标公众号，
在基础信息或开发密钥页核对 AppID、AppSecret 和 IP 白名单。不同账号的菜单文字可能略有区别。
如同一公众号已接入其他服务，先确认其密钥和 IP 配置，避免重置密钥或覆盖已有白名单。

在 `.env` 中填写这四项，替换前面三项示例值。最后一项必须和导入的镜像名一致。

```dotenv
DXC_WECHAT_APP_ID=wx0000000000000000
DXC_WECHAT_ACCOUNT_NAME=我的公众号
DXC_PUBLIC_BASE_URL=https://dxc.example.org
DXC_IMAGE=dxc-self-hosted:personal
```

用服务器上的编辑器将 AppSecret 原文单独保存为一行，不加引号、变量名或空格，不粘贴到聊天或命令行。
配对码只挂载给 Server，公众号密钥只挂载给 Worker。密钥文件允许容器内非 root 用户读取，
父目录保持 0700，不能共享给其他用户。

```sh
chmod 0700 secrets
nano secrets/wechat-app-secret
chmod 0444 secrets/wechat-app-secret
(umask 077 && openssl rand -hex 32 > secrets/pairing-code.new && chmod 0444 secrets/pairing-code.new && mv -f secrets/pairing-code.new secrets/pairing-code)
docker compose config --quiet
docker compose up -d --no-build --wait
docker compose ps
curl -fsS http://127.0.0.1:8787/health/ready
```

三项服务应显示 healthy。这里仅需导入的镜像和 Compose 文件，始终加 `--no-build`。
服务器上只有配置包时不能运行源码构建命令。健康检查只说明服务启动。

## 6. 在微信后台添加出口 IP

优先从云服务商控制台核实固定出口。若允许访问第三方查 IP 服务，可在 VPS 的部署目录执行下面的命令，
从 Worker 容器向 [ipify](https://www.ipify.org/) 查询公网 IPv4。该服务会看到出口 IP，命令不发送公众号凭据。

```sh
docker compose exec -T worker node -e "fetch('https://api.ipify.org',{signal:AbortSignal.timeout(8000)}).then(r=>{if(!r.ok)throw Error(String(r.status));return r.text()}).then(console.log)"
```

在目标公众号的“开发密钥”区域找到“IP 白名单”，保留其他服务的有效条目，添加实际固定出口 IP，保存并按页面要求确认。
有 NAT、分流代理、多出口或双栈时，查询结果仅供交叉核对。请确认去往 `api.weixin.qq.com` 的实际路由固定。
如遇微信错误 40164，核对微信返回的调用 IP 与已保存白名单。不要尝试放开所有来源。

## 7. 在创作电脑连接和验证

```sh
curl -fsS https://dxc.example.org/health/ready
dxc-self-hosted setup --server https://dxc.example.org --json
dxc-self-hosted auth status --json
```

看到健康接口返回 `ready` 后，再检查浏览器地址，直接在自己的 HTTPS 配对页输入 VPS 上
`secrets/pairing-code` 中的内容。码从生成起 10 分钟内有效，仅供一台设备使用。
如果配置白名单花了较长时间，在 VPS 部署目录重新生成，然后在电脑上重跑 setup。

```sh
(umask 077 && openssl rand -hex 32 > secrets/pairing-code.new && chmod 0444 secrets/pairing-code.new && mv -f secrets/pairing-code.new secrets/pairing-code)
docker compose up -d --no-build --force-recreate --wait server
```

设备连接成功后，用一篇无敏感内容、带封面和正文图片的文章做首次验证。在宿主里提出“保留原文，准备公众号草稿”。
核对实际公众号和最终预览后，再明确确认新建。此时会向微信写入素材和草稿。回读通过后再到公众号草稿箱查看。
若账号缺少素材、草稿写入或回读权限，白名单生效也不能补齐权限。出现待核验时保留原任务，不要重复发送。
本项目不执行正式发布或群发。

可在 VPS 上用 `docker stats --no-stream` 和 `df -h /` 观察资源。正常运行后，妥善保留可恢复的镜像版本，
定期备份数据库和素材。遇到 502 先查本机健康接口与代理目标，遇到 413 检查代理上传大小限制。
