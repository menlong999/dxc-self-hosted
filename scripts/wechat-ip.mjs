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

export function publicAddress(value) {
  return isIPv4(value) && !special.check(value);
}

// Validate the actual address handed to the socket, without resolving it twice.
export function publicLookup(host, _options, callback, resolve = lookup) {
  resolve(host, { family: 4 }, (error, address) => {
    if (error) return callback(error);
    if (!publicAddress(address))
      return callback(
        Object.assign(new Error("IP service resolved to a non-public address"), {
          code:
            isIPv4(address) && /^198\.(?:18|19)\./u.test(address)
              ? "VIRTUAL_DNS"
              : "NON_PUBLIC_DNS",
        }),
      );
    callback(null, address, 4);
  });
}

async function readHttps(url, lookupAddress, max, request) {
  const response = await new Promise((resolve, reject) => {
    request(
      url,
      {
        family: 4,
        lookup: lookupAddress,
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
    if (text.length > max) throw new Error("Oversized IP service response");
  }
  return text.trim();
}
const service = "https://myip.ipip.net/";
const lookupUrl = "https://dns.alidns.com/resolve?name=myip.ipip.net&type=A";

// Only output the address, never the region, ISP or arbitrary response text.
export function mainlandIPv4(value) {
  const match = /^当前 IP：([0-9.]+)[ \t]+来自于：([^<>\r\n]+)$/u.exec(value);
  if (!match || !publicAddress(match[1]))
    throw Object.assign(new Error("Unexpected IPIP IPv4 response"), {
      code: "INVALID_IP_RESPONSE",
    });
  const region = match[2].trim();
  if (
    !/^中国[ \t]+(?:北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙古|广西|西藏|宁夏|新疆)/u.test(
      region,
    ) ||
    /香港|澳门|台湾/u.test(region)
  )
    throw Object.assign(new Error("Mainland China egress not confirmed"), {
      code: "MAINLAND_UNCONFIRMED",
    });
  return match[1];
}

export async function queryIPv4(request = get) {
  return mainlandIPv4(await readHttps(service, publicLookup, 512, request));
}

// Never connect to a virtual address. Keep the same domestic target and verify its TLS name.
export async function installerIPv4(request = get, report = () => {}) {
  try {
    return { ipv4: await queryIPv4(request), virtualDns: false };
  } catch (error) {
    if (error.code !== "VIRTUAL_DNS") throw error;
    report({
      event: "self_host.egress_lookup.virtual_dns",
      operation: "ipip",
      type: error.name,
      code: error.code,
      message: error.message,
    });
  }
  const pinned = (address) => (_host, _options, done) => done(null, address, 4);
  let operation = "alidns";
  try {
    const dns = JSON.parse(await readHttps(lookupUrl, pinned("223.5.5.5"), 4096, request));
    const ip =
      dns.Status === 0 &&
      Array.isArray(dns.Answer) &&
      dns.Answer.find((a) => a?.type === 1 && publicAddress(a.data))?.data;
    if (!ip) throw new Error("DNS service returned no public IPv4");
    operation = "ipip";
    const ipv4 = mainlandIPv4(await readHttps(service, pinned(ip), 512, request));
    return { ipv4, virtualDns: true };
  } catch (error) {
    if (error instanceof SyntaxError)
      throw Object.assign(new SyntaxError("Invalid DNS service response"), { operation });
    throw Object.assign(error, { operation });
  }
}
export async function main(args, out, err, query) {
  const installer = args.length === 1 && args[0] === "--installer";
  if (args.length && !installer) {
    err.write(
      "查询 Worker 国内出口，仅访问国内 IPIP，遇虚拟 DNS 时由阿里公共 DNS 解析该域名。查询方能看到出口 IP。请勿传入 AppID 或密钥。\n",
    );
    return args.length === 1 && args[0] === "--help" ? 0 : 2;
  }
  try {
    const result = query
      ? { ipv4: await query(), virtualDns: false }
      : await installerIPv4(get, (data) => err.write(JSON.stringify(data) + "\n"));
    if (installer) out.write(JSON.stringify(result) + "\n");
    else {
      out.write(result.ipv4 + "\n");
      err.write(
        (result.virtualDns ? "检测到虚拟 DNS，已使用阿里公共 DNS 解析。" : "") +
          "这是 Worker 访问国内 IPIP 时的候选出口，若使用 VPN、代理或分流，请先核对微信实际看到的出口。\n微信开发者平台 https://developers.weixin.qq.com/platform/ → 我的业务 → 目标公众号 → 开发密钥 → IP 白名单。保留已有地址，新增确认过的 IP 并保存。\n",
      );
    }
    return 0;
  } catch (error) {
    err.write(
      JSON.stringify({
        event: "self_host.egress_lookup.failed",
        operation: error.operation ?? "ipip",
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
      "未确认中国大陆出口 IPv4。请检查 Docker 的代理、网络和 DNS，或向网络管理员核对微信出口。暂时不要改白名单。\n",
    );
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = await main(process.argv.slice(2), process.stdout, process.stderr);
