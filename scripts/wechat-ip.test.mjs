import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { installerIPv4, main, publicLookup, queryIPv4 } from "./wechat-ip.mjs";

function response(parts, statusCode = 200) {
  return vi.fn((_url, _options, receive) => {
    receive(Object.assign(Readable.from(parts), { statusCode }));
    return new EventEmitter();
  });
}

async function run(query, args = []) {
  let stdout = "",
    stderr = "";
  const code = await main(
    args,
    {
      write: (data) => {
        stdout += data;
      },
    },
    {
      write: (data) => {
        stderr += data;
      },
    },
    query,
  );
  return { code, stdout, stderr };
}

describe("Worker IP guidance", () => {
  it("sends only a single bounded HTTPS GET and prints one copyable address", async () => {
    const request = response(["当前 IP：1.1.", "1.1  来自于：中国 广东 深圳\n"]);
    const result = await run(() => queryIPv4(request));
    expect(result).toMatchObject({ code: 0, stdout: "1.1.1.1\n" });
    expect(result.stderr).toContain("IP 白名单");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "https://myip.ipip.net/",
      { family: 4, lookup: publicLookup, agent: false, signal: expect.anything() },
      expect.any(Function),
    );
  });
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "192.168.1.2",
    "172.31.1.2",
    "100.64.0.1",
    "169.254.169.254",
    "192.0.2.1",
    "198.18.0.1",
    "0.0.0.0",
    "255.255.255.255",
    "224.1.1.1",
    "::1",
    "8.8.8.8:80",
    "8.8.8.8\n1.1.1.1",
    "<script>unsafe</script>",
    "1".repeat(33),
  ])("rejects unsafe DNS and response value %s", async (value) => {
    const done = vi.fn();
    publicLookup("myip.ipip.net", {}, done, (_host, _options, cb) => cb(null, value));
    expect(done).toHaveBeenCalledWith(expect.any(Error));
    const result = await run(() =>
      queryIPv4(response(["当前 IP：" + value + "  来自于：中国 广东"])),
    );
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).not.toContain(value);
  });
  it("uses the verified address and preserves DNS errors", () => {
    const done = vi.fn();
    publicLookup("myip.ipip.net", {}, done, (_host, _options, cb) => cb(null, "1.1.1.1"));
    expect(done).toHaveBeenCalledWith(null, "1.1.1.1", 4);
    const failure = new Error("DNS failed");
    publicLookup("myip.ipip.net", {}, done, (_host, _options, cb) => cb(failure));
    expect(done).toHaveBeenLastCalledWith(failure);
  });
  it("never follows a redirect or prints the error body", async () => {
    const request = response(["sensitive"], 302);
    const result = await run(() => queryIPv4(request));
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(JSON.parse(result.stderr.split("\n")[0])).toMatchObject({ httpStatus: 302 });
    expect(result.stderr).not.toContain("sensitive");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("reports network failures without printing an IP", async () => {
    const result = await run(() =>
      queryIPv4(() => {
        const req = new EventEmitter();
        void Promise.resolve().then(() =>
          req.emit(
            "error",
            Object.assign(new Error("connect ETIMEDOUT 1.1.1.1:443"), { code: "ETIMEDOUT" }),
          ),
        );
        return req;
      }),
    );
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(JSON.parse(result.stderr.split("\n")[0])).toMatchObject({
      type: "Error",
      code: "ETIMEDOUT",
      message: "connect ETIMEDOUT [IP]:443",
    });
  });
  it("makes no request for help or supplied arguments", async () => {
    const query = vi.fn();
    expect((await run(query, ["--help"])).code).toBe(0);
    const result = await run(query, ["not-a-real-secret"]);
    expect(result.code).toBe(2);
    expect(result.stderr).not.toContain("not-a-real-secret");
    expect(query).not.toHaveBeenCalled();
  });
});

describe("domestic-only egress", () => {
  it.each(["美国 加利福尼亚", "中国 广东 香港", "中国 台湾", "香港", "中国", "未知", "中国 澳门"])(
    "does not recommend %s",
    async (region) => {
      const req = response(["当前 IP：1.1.1.1  来自于：" + region]);
      const result = await run(() => installerIPv4(req));
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("1.1.1.1");
      expect(result.stderr).toContain("MAINLAND_UNCONFIRMED");
      expect(req).toHaveBeenCalledTimes(1);
    },
  );
  it("does not output the raw response or follow an injected link", async () => {
    const req = response(["当前 IP：1.1.1.1  来自于：中国 广东\nfake"]);
    await expect(installerIPv4(req)).rejects.toMatchObject({ code: "INVALID_IP_RESPONSE" });
    expect(req).toHaveBeenCalledTimes(1);
  });
  function virtual(data, code = "VIRTUAL_DNS") {
    return vi
      .fn()
      .mockImplementationOnce(() => {
        const emitter = new EventEmitter();
        void Promise.resolve().then(() =>
          emitter.emit("error", Object.assign(new Error("blocked"), { code })),
        );
        return emitter;
      })
      .mockImplementationOnce(response([data]))
      .mockImplementationOnce(response(["当前 IP：1.1.1.1  来自于：中国 广东 深圳"]));
  }
  it("only uses AliDNS on virtual DNS, retaining IPIP TLS and pinning both addresses", async () => {
    const req = virtual(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "2.2.2.2" }] }));
    const log = vi.fn();
    expect(await installerIPv4(req, log)).toEqual({ ipv4: "1.1.1.1", virtualDns: true });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ code: "VIRTUAL_DNS" }));
    expect(req.mock.calls.map((args) => args[0])).toEqual([
      "https://myip.ipip.net/",
      "https://dns.alidns.com/resolve?name=myip.ipip.net&type=A",
      "https://myip.ipip.net/",
    ]);
    for (const [index, ip] of [
      [1, "223.5.5.5"],
      [2, "2.2.2.2"],
    ]) {
      const done = vi.fn();
      req.mock.calls[index][1].lookup("", {}, done);
      expect(done).toHaveBeenCalledWith(null, ip, 4);
    }
  });
  it.each(["169.254.169.254", "127.0.0.1", "198.18.0.1", "10.2.1.1"])(
    "refuses unsafe AliDNS target %s",
    async (ip) => {
      const req = virtual(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: ip }] }));
      await expect(installerIPv4(req)).rejects.toMatchObject({ operation: "alidns" });
      expect(req).toHaveBeenCalledTimes(2);
    },
  );
  it("refuses nonpublic DNS addresses without calling another service", async () => {
    const req = virtual("", "NON_PUBLIC_DNS");
    await expect(installerIPv4(req)).rejects.toMatchObject({ code: "NON_PUBLIC_DNS" });
    expect(req).toHaveBeenCalledTimes(1);
  });
});
