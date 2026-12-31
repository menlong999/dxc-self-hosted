import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";

import { loadSelfHostConfig, type EnvironmentSource } from "@dxc/config";
import {
  apiErrorResponseSchema,
  selfHostPairingStartResponseSchema,
  wechatAccountDetailSchema,
  wechatAccountSchema,
  wechatAccountsResponseSchema,
} from "@dxc/contracts";
import { createObjectStorage } from "@dxc/object-storage";
import { MongoClient, type Db } from "mongodb";
import { z } from "zod";

import { createHttpServer } from "./app.js";
import { logHttpFailure } from "./http-failure.js";
import { registerIdentityRoutes } from "./identity/routes.js";
import { IdentityError, IdentityService } from "./identity/service.js";
import { MongoPublishingStore } from "./publishing/mongo-store.js";
import { registerPublishingRoutes } from "./publishing/routes.js";
import { PublishingService } from "./publishing/service.js";
import { FixedWindowRateLimiter } from "./rate-limit.js";
import { MongoWechatBindingStore } from "./wechat/mongo-store.js";

const pairingLifetimeMs = 10 * 60_000;
const pairingPolicy =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

function devicePage(title: string, content: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · DxC 个人版</title>
<style>body{font:16px/1.65 system-ui;color:#193638;background:#f3f6f2;margin:0;padding:10vh 20px}
main{margin:auto;max-width:510px;background:white;padding:clamp(22px,5vw,44px);border-radius:18px;box-shadow:0 10px 50px #10372b0a}
header{font-weight:650;color:#126751}h1{font-size:26px;line-height:1.25;margin:1.2em 0 .4em}p{color:#536867}
form{margin:28px 0}label{font-weight:600}input,button{font:inherit;width:100%;box-sizing:border-box;border-radius:8px;padding:11px}
input{margin:8px 0 16px;border:1px solid #98aca7}button{border:none;color:white;background:#116b55;cursor:pointer}
small,footer{font-size:14px;color:#496760}footer{margin-top:24px}a{color:#116b55;text-underline-offset:3px}
ol{padding-left:1.4em}li+li{margin-top:20px}li::marker{color:#116b55;font-weight:700}
li p{margin:5px 0}code{display:block;font:14px/1.6 ui-monospace,monospace;overflow-wrap:anywhere;user-select:all;
background:#edf5f0;border-radius:8px;padding:12px;margin-top:10px}</style></head>
<body><main><header>DxC · 个人自托管版</header><h1>${title}</h1>
${content}
<footer><a href="/source" download>下载此版本源码 · AGPL-3.0-only</a></footer></main></body></html>`;
}

const pairingPage = devicePage(
  "连接创作设备",
  `
<p>只批准你刚刚在自己电脑上发起的连接。配对后，这台设备可以查看预览并管理公众号草稿。</p>
<form method="post"><label>一次性配对码<input name="code" type="password" autocomplete="off" required minlength="64" maxlength="64" pattern="[a-f0-9]{64}"></label>
<button type="submit">批准连接</button></form>
<small>配对码自生成起 10 分钟内有效，使用一次后失效。请勿在这里输入公众号 AppSecret。</small>
`,
);
const pairedPage = devicePage(
  "设备已连接",
  `
<p>首次存草稿前，请确认微信公众号的 IP 白名单。已配置且网络没变，可以直接回到 DxC。</p>
<ol><li><strong>查询 Docker 的出口 IP</strong>
<p>本机部署时，回到 WorkBuddy 或你的 AI 助手，使用本机安装助手说：</p>
<blockquote>请查这个实例的微信出口 IP。我同意用国内 IPIP 查询，遇虚拟 DNS 可用阿里公共 DNS 解析。</blockquote>
<p>查询服务会看到出口，结果也会显示在对话中。VPS 请在服务器侧核对。只复制确认过的公网 IPv4。若使用 VPN、代理或分流，先核对微信实际看到的出口。</p></li>
<li><strong>在微信后台新增 IP</strong>
<p><a href="https://developers.weixin.qq.com/platform/" target="_blank" rel="noopener noreferrer">打开微信开发者平台</a>，扫码进入“我的业务”，选择目标公众号。在“开发密钥”中找到“IP 白名单”，点击修改。</p>
<p>保留现有地址，另起一行只填刚确认的 IP，保存并按提示完成管理员确认。</p></li>
<li><strong>回到 DxC 验证</strong>
<p>配对成功只代表设备已连接。存第一篇草稿时先看预览，确认后核对回读结果。若微信返回 40164，请重新核对出口和白名单。</p></li></ol>
<a href="https://github.com/menlong999/dxc-self-hosted/blob/main/docs/wechat-ip.md" target="_blank" rel="noopener noreferrer">查不到 IP、换了网络或地址不一致怎么办？</a>`,
);

type Config = ReturnType<typeof loadSelfHostConfig>;
type Instance = { _id: string; appId: string };
type PairingReceipt = { _id: string; bindingId: string };
type IdentityDocument = { _id: string };

async function ensureOwner(database: Db, config: Config): Promise<void> {
  const instance = await database
    .collection<Instance>("self_host_instance")
    .findOneAndUpdate(
      { _id: "instance" },
      { $setOnInsert: { appId: config.appId } },
      { upsert: true, returnDocument: "after" },
    );
  if (instance?.appId !== config.appId) {
    throw new Error("DXC_SELF_HOST_ACCOUNT_MISMATCH");
  }
  const now = new Date();
  await database
    .collection<IdentityDocument>("tenants")
    .updateOne(
      { _id: config.tenantId },
      { $setOnInsert: { createdAt: now, name: "我的内容空间", status: "ACTIVE" } },
      { upsert: true },
    );
  await database
    .collection<IdentityDocument>("users")
    .updateOne(
      { _id: config.userId, tenantId: config.tenantId },
      { $setOnInsert: { createdAt: now, role: "OWNER", status: "ACTIVE" } },
      { upsert: true },
    );
}

function hash(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

async function readPairingCode(file: string): Promise<Buffer | undefined> {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    const age = Date.now() - info.mtimeMs;
    if (!info.isFile() || info.size > 80 || age < 0 || age > pairingLifetimeMs) return undefined;
    const code = (await handle.readFile("utf8")).trim();
    return /^[a-f0-9]{64}$/u.test(code) ? hash(code) : undefined;
  } finally {
    await handle.close();
  }
}

function registerPairing(
  server: ReturnType<typeof createHttpServer>,
  config: Config,
  identity: IdentityService,
  identityStore: MongoWechatBindingStore,
  database: Db,
  codeFile: string,
): void {
  const limiter = new FixedWindowRateLimiter({ limit: 10, windowMilliseconds: pairingLifetimeMs });
  const receipts = database.collection<PairingReceipt>("self_host_pairing_receipts");
  const bindingIdSchema = z.object({ id: z.uuid(), authorizationId: z.uuid() }).strict();

  server.post("/api/v1/self-host/pairing", async (request, reply) => {
    const authorization = request.headers.authorization;
    try {
      if (authorization === undefined || !authorization.startsWith("Bearer ")) {
        throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401);
      }
      const expiresAt = new Date(Date.now() + pairingLifetimeMs);
      const authorizationId = randomUUID();
      const principal = await identity.resolveAuthorizationPrincipal(
        authorization.slice(7),
        authorizationId,
        expiresAt,
      );
      if (principal.kind !== "device-binding") {
        throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401);
      }
      const binding = await identityStore.findDeviceBindingSessionById(principal.bindingSessionId);
      reply.header("Cache-Control", "no-store");
      return selfHostPairingStartResponseSchema.parse({
        authorizationUrl: new URL(
          `/self-host/pair/${principal.bindingSessionId}/${authorizationId}`,
          config.publicBaseUrl,
        ).href,
        expiresAt: (binding?.expiresAt ?? expiresAt).toISOString(),
      });
    } catch (error) {
      if (!(error instanceof IdentityError)) throw error;
      logHttpFailure(request, error.statusCode, error);
      return reply.code(error.statusCode).send(
        apiErrorResponseSchema.parse({
          error: {
            code: error.code,
            message: "设备证明已过期或无效。",
            recovery: "在当前设备重新运行 setup。",
            retryable: false,
          },
        }),
      );
    }
  });

  server.get("/self-host/pair/:id/:authorizationId", (request, reply) => {
    if (!bindingIdSchema.safeParse(request.params).success) return reply.code(404).send();
    return reply
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer")
      .header("Content-Security-Policy", pairingPolicy)
      .type("text/html; charset=utf-8")
      .send(pairingPage);
  });

  server.post(
    "/self-host/pair/:id/:authorizationId",
    { bodyLimit: 512 },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
      function rejected(status: number, reason: string, message: string) {
        logHttpFailure(request, status, new Error(reason), "self-host-pairing");
        return reply.code(status).send(message);
      }
      const parameters = bindingIdSchema.safeParse(request.params);
      if (!parameters.success || request.headers.origin !== config.publicBaseUrl) {
        return rejected(
          400,
          parameters.success ? "Origin mismatch" : "Invalid pairing reference",
          "配对请求无效。",
        );
      }
      if (!limiter.allow(parameters.data.id))
        return rejected(429, "Attempt limit reached", "尝试过多。请重新开始配对。");
      const binding = await identityStore.findDeviceBindingSessionById(parameters.data.id);
      if (
        binding?.status !== "AUTHORIZATION_PENDING" ||
        binding.expiresAt.getTime() <= Date.now() ||
        binding.authorizationSessionId !== parameters.data.authorizationId
      ) {
        return rejected(410, "Binding expired, consumed or superseded", "配对已完成或过期。");
      }
      const form = new URLSearchParams(typeof request.body === "string" ? request.body : "");
      const code = form.get("code") ?? "";
      if (form.getAll("code").length !== 1 || !/^[a-f0-9]{64}$/u.test(code)) {
        return rejected(400, "Malformed pairing code", "配对码格式无效。");
      }
      let expected: Buffer | undefined;
      try {
        expected = await readPairingCode(codeFile);
      } catch (error) {
        logHttpFailure(request, 403, error, "read-pairing-code");
        const ioCode = error instanceof Error && "code" in error ? error.code : undefined;
        server.log.warn(
          { event: "self_host.pairing_code.unavailable", ioCode },
          "无法读取配对码文件",
        );
      }
      if (expected === undefined || !timingSafeEqual(expected, hash(code))) {
        return rejected(403, "Pairing code rejected", "配对码错误或已过期。");
      }
      const receipt = await receipts.findOneAndUpdate(
        { _id: expected.toString("hex") },
        { $setOnInsert: { bindingId: binding.id } },
        { upsert: true, returnDocument: "after" },
      );
      if (receipt?.bindingId !== binding.id)
        return rejected(409, "Pairing receipt owned by another device", "配对码已使用。");
      try {
        await identity.bindAuthenticatedDevice({
          bindingSessionId: binding.id,
          tenantId: config.tenantId,
          userId: config.userId,
        });
        return reply
          .header("Content-Security-Policy", pairingPolicy)
          .type("text/html; charset=utf-8")
          .send(pairedPage);
      } catch (error) {
        if (!(error instanceof IdentityError)) throw error;
        logHttpFailure(request, error.statusCode, error);
        server.log.warn(
          { event: "self_host.pairing.rejected", code: error.code },
          "设备配对未完成",
        );
        return reply.code(error.statusCode).send("无法批准当前设备。");
      }
    },
  );
}

export async function createSelfHostServer(environment: EnvironmentSource = process.env) {
  const config = loadSelfHostConfig(environment);
  const client = new MongoClient(config.mongodb.uri, { serverSelectionTimeoutMS: 5_000 });
  let identityStore: MongoWechatBindingStore | undefined;
  let publishingStore: MongoPublishingStore | undefined;

  try {
    await client.connect();
    const database = client.db(config.mongodb.database);
    await ensureOwner(database, config);
    identityStore = await MongoWechatBindingStore.connect(
      config.mongodb.uri,
      config.mongodb.database,
    );
    publishingStore = await MongoPublishingStore.connect(
      config.mongodb.uri,
      config.mongodb.database,
    );
    const identity = new IdentityService({ store: identityStore });
    const objects = createObjectStorage(config.objectStorage);
    if (objects === undefined) throw new Error("DXC_OBJECT_STORAGE_REQUIRED");
    const account = wechatAccountSchema.parse({
      id: config.accountId,
      displayName: config.accountName,
      accountType: "公众号直连",
      status: "ACTIVE",
      draftCapability: "available",
      permissions: [11],
    });
    const accounts = {
      listAccounts(tenantId: string) {
        return Promise.resolve(
          tenantId === config.tenantId ? [{ ...account, bindingVersion: config.accountId }] : [],
        );
      },
    };
    const server = createHttpServer({ logLevel: config.logLevel });
    server.get("/source", (_request, reply) =>
      reply
        .type("application/gzip")
        .header("Content-Disposition", 'attachment; filename="dxc-self-hosted-source.tar.gz"')
        .header("X-Content-Type-Options", "nosniff")
        .send(createReadStream(new URL("../../../source.tar.gz", import.meta.url))),
    );
    registerIdentityRoutes(server, identity);
    registerPublishingRoutes(
      server,
      new PublishingService({
        accounts,
        identity,
        objects,
        publicBaseUrl: config.publicBaseUrl,
        store: publishingStore,
      }),
    );
    registerPairing(
      server,
      config,
      identity,
      identityStore,
      database,
      environment["DXC_PAIRING_CODE_FILE"] ?? "/run/secrets/dxc_pairing_code",
    );
    server.get<{ Params: { id?: string } }>(
      "/api/v1/wechat/accounts/:id?",
      async (request, reply) => {
        try {
          const authorization = request.headers.authorization;
          if (authorization === undefined || !authorization.startsWith("Bearer ")) {
            throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401);
          }
          const { tenantId } = await identity.resolveDeviceSession(authorization.slice(7));
          if (tenantId !== config.tenantId)
            throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401);
          if (request.params.id !== undefined) {
            if (request.params.id !== account.id)
              return reply.code(404).send(
                apiErrorResponseSchema.parse({
                  error: {
                    code: "PUBLISHING_ACCOUNT_UNAVAILABLE",
                    message: "此实例没有该公众号。",
                    retryable: false,
                  },
                }),
              );
            return wechatAccountDetailSchema.parse({ account, bindingVersion: config.accountId });
          }
          return wechatAccountsResponseSchema.parse({ accounts: [account] });
        } catch (error) {
          if (!(error instanceof IdentityError)) throw error;
          logHttpFailure(request, error.statusCode, error);
          return reply.code(error.statusCode).send(
            apiErrorResponseSchema.parse({
              error: {
                code: error.code,
                message: "当前设备未连接此实例。",
                recovery: "执行自托管版 setup 连接设备。",
                retryable: false,
              },
            }),
          );
        }
      },
    );
    server.addHook("onClose", async () => {
      await Promise.all([client.close(), identityStore?.close(), publishingStore?.close()]);
    });
    return { server, listen: config.server };
  } catch (error) {
    await Promise.all([client.close(), identityStore?.close(), publishingStore?.close()]);
    throw error;
  }
}
