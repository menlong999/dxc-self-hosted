// An explicit operator command. Never run this from server startup or a web request.
import { lookup } from "node:dns";
import { get } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import process from "node:process";

const special = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
])
  special.addSubnet(address, bits);

function publicAddress(value) {
  return isIPv4(value) && !special.check(value);
}

// Validate the actual address handed to the socket, without resolving it twice.
export function publicLookup(host, _options, callback, resolve = lookup) {
  resolve(host, { family: 4 }, (error, address) => {
    if (error) return callback(error);
    if (!publicAddress(address))
      return callback(new Error("IP service resolved to a non-public address"));
    callback(null, address, 4);
  });
}

export async function queryIPv4(request = get) {
  const response = await new Promise((resolve, reject) => {
    request(
      "https://api.ipify.org/",
      {
        family: 4,
        lookup: publicLookup,
        agent: false,
        signal: globalThis.AbortSignal.timeout(8000),
      },
      resolve,
    ).on("error", reject);
  });
  // Do not follow redirects or copy untrusted text into the terminal or logs.
  if (response.statusCode !== 200) {
    response.destroy();
    throw Object.assign(new Error("IP service returned HTTP " + response.statusCode), {
      statusCode: response.statusCode,
    });
  }
  let text = "";
  for await (const chunk of response) {
    text += chunk.toString("utf8");
    if (text.length > 32) throw new Error("Oversized IP service response");
  }
  const value = text.trim();
  if (!publicAddress(value)) throw new Error("IP service did not return a public IPv4 address");
  return value;
}

export async function main(args, out, err, query = queryIPv4) {
  if (args.length) {
    err.write(
      "在部署目录执行 docker compose exec -T worker node wechat-ip.mjs 查询公网 IPv4。仅访问 api.ipify.org，对方会看到出口 IP。请勿传入 AppID 或密钥。\n",
    );
    return args.length === 1 && args[0] === "--help" ? 0 : 2;
  }
  try {
    const ip = await query();
    out.write(ip + "\n");
    err.write(
      "这是 Worker 访问 ipify 时的公网 IPv4。若使用 VPN、代理或分流，请先核对微信实际看到的出口。\n微信开发者平台 https://developers.weixin.qq.com/platform/ → 我的业务 → 目标公众号 → 开发密钥 → IP 白名单。保留已有地址，新增确认过的 IP 并保存。\n",
    );
    return 0;
  } catch (error) {
    err.write(
      JSON.stringify({
        event: "self_host.egress_lookup.failed",
        operation: "ipify",
        stage: "query-public-ipv4",
        type: error.name,
        code: error.code,
        httpStatus: error.statusCode,
        message: error.message
          .replace(/https?:\/\/\S+/giu, "[URL]")
          .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, "[IP]"),
      }) + "\n",
    );
    err.write(
      "未取得出口 IPv4。请检查 Docker 的网络和 DNS，或向网络管理员核对微信出口。暂时不要改白名单。\n",
    );
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = await main(process.argv.slice(2), process.stdout, process.stderr);
