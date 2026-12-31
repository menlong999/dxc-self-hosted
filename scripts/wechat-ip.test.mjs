import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { main, publicLookup, queryIPv4 } from "./wechat-ip.mjs";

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
    const request = response(["1.1.", "1.1\n"]);
    const result = await run(() => queryIPv4(request));
    expect(result).toMatchObject({ code: 0, stdout: "1.1.1.1\n" });
    expect(result.stderr).toContain("IP 白名单");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "https://api.ipify.org/",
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
    publicLookup("api.ipify.org", {}, done, (_host, _options, cb) => cb(null, value));
    expect(done).toHaveBeenCalledWith(expect.any(Error));
    const result = await run(() => queryIPv4(response([value])));
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).not.toContain(value);
  });
  it("uses the verified address and preserves DNS errors", () => {
    const done = vi.fn();
    publicLookup("api.ipify.org", {}, done, (_host, _options, cb) => cb(null, "1.1.1.1"));
    expect(done).toHaveBeenCalledWith(null, "1.1.1.1", 4);
    const failure = new Error("DNS failed");
    publicLookup("api.ipify.org", {}, done, (_host, _options, cb) => cb(failure));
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
