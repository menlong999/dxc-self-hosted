// A short-lived local installer. This process is never a production HTTP route or a CLI input.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createProbe } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import process from "node:process";
import { URLSearchParams } from "node:url";
import { setTimeout, clearTimeout } from "node:timers";

function html(content) {
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DxC · 本机安装</title><style>body{background:#f3f6f5;color:#172d29;font:16px/1.65 system-ui;margin:0}main{margin:6vh auto;background:white;padding:clamp(22px,5vw,44px);border-radius:20px;max-width:480px}small{color:#42635a}h1{font-size:26px;margin:8px 0}input,button{display:block;font:inherit;padding:10px;border-radius:8px;width:100%;box-sizing:border-box}input{border:1px solid #abc5bc;margin:4px 0 14px}button{border:none;color:white;background:#08674e;cursor:pointer;margin:22px 0 12px}code{display:block;background:#ecf4f0;padding:14px;word-break:break-all;user-select:all}</style><main><small>DxC 个人版　/　本机安装</small>' +
    content +
    "</main></html>"
  );
}
const form = html(
  '<h1>连接你的公众号</h1><p>核对公众号后再保存。配置只写到这台电脑，之后实例将固定使用这个 AppID。</p><form method="post" autocomplete="off"><label>公众号名称<input required name="name" maxlength="100"></label><label>AppID<input required name="id" pattern="wx[A-Za-z0-9]{16}" maxlength="18" spellcheck="false"></label><label>AppSecret<input required name="secret" type="password" autocomplete="new-password" pattern="[A-Za-z0-9]{32}" maxlength="32"></label><button>保存到本机并启动</button></form><small>仅在自己发起的本机安装页填写。不要把密钥发到对话中。关闭页面可放弃填写，页面 10 分钟后过期。</small>',
);

function show(url) {
  const [app, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  return new Promise((resolve, reject) =>
    execFile(app, args, { timeout: 10000 }, (error) =>
      error
        ? reject(Object.assign(new Error("System browser could not open"), { code: error.code }))
        : resolve(),
    ),
  );
}
// Select a stable loopback address once, before writing a new instance's configuration.
async function choosePort(preferred, report) {
  const probe = createProbe();
  try {
    try {
      await once(probe.listen(preferred, "127.0.0.1"), "listening");
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      report({
        event: "self_host.provision.port_busy",
        stage: "listen",
        type: error.name,
        code: error.code,
        message: error.message,
      });
      await once(probe.listen(0, "127.0.0.1"), "listening");
    }
    return probe.address().port;
  } finally {
    if (probe.listening) probe.close();
  }
}
function save(dir, fields, image, port) {
  const id = fields.get("id"),
    name = fields.get("name")?.trim(),
    secret = fields.get("secret");
  if (
    !/^wx[A-Za-z0-9]{16}$/u.test(id) ||
    id === "wx0000000000000000" ||
    !name ||
    name.length > 100 ||
    /['\\\p{Cc}]/u.test(name) ||
    !/^[A-Za-z0-9]{32}$/u.test(secret)
  )
    return;
  const folder = join(dir, "secrets");
  const code = randomBytes(32).toString("hex");
  mkdirSync(folder, { mode: 0o700 });
  const opts = { flag: "wx", mode: 0o444 };
  writeFileSync(join(folder, "wechat-app-secret"), secret, opts);
  writeFileSync(join(folder, "pairing-code"), code, opts);
  writeFileSync(
    join(dir, ".env"),
    "DXC_WECHAT_APP_ID=" +
      id +
      "\nDXC_WECHAT_ACCOUNT_NAME='" +
      name +
      "'\nDXC_IMAGE=" +
      image +
      `\nDXC_HOST_PORT=${port}\nDXC_PUBLIC_BASE_URL=http://127.0.0.1:${port}\n`,
    { flag: "wx", mode: 0o600 },
  );
  return code;
}
export async function provision({
  dir,
  image,
  open = show,
  ttl = 600000,
  preferredPort = 8787,
  report = (data) => process.stderr.write(JSON.stringify(data) + "\n"),
}) {
  if (!/^dxc-self-hosted:local-[0-9a-f]{16}$/u.test(image)) throw new Error("Invalid image");
  const port = await choosePort(preferredPort, report);
  return new Promise((resolve, reject) => {
    const path = "/" + randomBytes(32).toString("hex");
    let origin,
      finished = false;
    const close = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      server.close();
      server.closeIdleConnections();
      if (error) reject(error);
      else resolve();
    };
    const server = createServer(
      { requestTimeout: 10000, headersTimeout: 5000 },
      async (req, res) => {
        const send = (status, page) => {
          res.writeHead(status, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
            connection: "close",
          });
          res.end(page);
        };
        const refuse = (status, reason) => {
          report({ event: "self_host.provision.denied", stage: "input", status, reason });
          send(status, html("<p>请检查填写内容和页面有效期，返回原页面重试。</p>"));
        };
        if (finished || req.url !== path || "http://" + req.headers.host !== origin)
          return refuse(404, "address");
        if (req.method === "GET") return send(200, form);
        if (
          req.method !== "POST" ||
          req.headers.origin !== origin ||
          !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/iu.test(
            req.headers["content-type"] ?? "",
          )
        )
          return refuse(403, "origin-or-method");
        let body = "";
        try {
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 2048) return refuse(413, "body-limit");
          }
          if (finished) return refuse(410, "expired");
          const code = save(dir, new URLSearchParams(body), image, port);
          if (!code) return refuse(400, "fields");
          send(
            200,
            html(
              "<h1>配置已保存，正在启动</h1><p>请保留此页。服务就绪后，回到助手查看结果。连接创作设备时，将以下一次性配对码粘贴到本机配对页。</p><code>" +
                code +
                "</code><p>配对码从现在起 10 分钟内有效。不要发送给 AI 或其他人。</p>",
            ),
          );
          close();
        } catch (error) {
          send(500, html("<p>无法完成初始化，请检查本机目录权限。</p>"));
          close(error);
        }
      },
    );
    const timeout = setTimeout(() => {
      close(new Error("Setup timed out"));
      server.closeAllConnections();
    }, ttl);
    server.on("error", close);
    server.listen(0, "127.0.0.1", () => {
      origin = "http://127.0.0.1:" + server.address().port;
      open(origin + path).catch(close);
    });
  });
}
if (import.meta.main) {
  try {
    await provision({ dir: process.cwd(), image: process.env.DXC_IMAGE });
  } catch (error) {
    process.stderr.write(
      JSON.stringify({
        event: "self_host.provision.failed",
        stage: "setup",
        type: error.name,
        code: error.code,
        message: error.message.replace(/'[^']*'/gu, "[path]"),
      }) + "\n",
    );
    process.exitCode = 1;
  }
}
