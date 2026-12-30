import { describe, expect, it, vi } from "vitest";

import { WechatApiClient } from "../src/index.js";

describe("公众号直连响应", () => {
  it("保留上游权限错误和 HTTP 状态并脱敏凭据", async () => {
    const secret = "test-secret-never-use-for-production";
    const onFailure = vi.fn();
    const client = new WechatApiClient({
      directAppId: "wx0000000000000000",
      fetch: () =>
        Promise.resolve(
          Response.json(
            {
              errcode: 48001,
              errmsg: `api unauthorized, secret=${secret}`,
            },
            { status: 403, headers: { "request-id": "fixture-request" } },
          ),
        ),
      onFailure,
    });

    await expect(client.getStableAccessToken(secret)).rejects.toMatchObject({
      code: "WECHAT_API_REJECTED",
      httpStatus: 403,
      wechatErrorCode: 48001,
    });
    expect(onFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        httpStatus: 403,
        operation: "/cgi-bin/stable_token",
        provider: { errcode: 48001, errmsg: "api unauthorized, secret=[REDACTED]" },
        requestId: "fixture-request",
      }),
    );
    expect(JSON.stringify(onFailure.mock.calls)).not.toContain(secret);
  });

  it("直连写入丢失响应时标记结果未知并仅请求一次", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("simulated timeout"));
    const client = new WechatApiClient({
      directAppId: "wx0000000000000000",
      fetch: fetcher,
    });
    await expect(
      client.addDraft({
        articles: [
          {
            commentsEnabled: false,
            content: "<p>测试</p>",
            onlyFansCanComment: false,
            showCoverPicture: false,
            thumbMediaId: "fixture-cover",
            title: "草稿样例",
          },
        ],
        authorizerAccessToken: "fixture-access-token",
        authorizerAppId: "wx0000000000000000",
      }),
    ).rejects.toMatchObject({
      code: "WECHAT_NETWORK_ERROR",
      outcomeUnknown: true,
      retryable: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

it("logs only redacted protocol diagnostics on transport failures and refuses redirects", async () => {
  const onFailure = vi.fn();
  const secret = "test-sensitive-key";
  const client = new WechatApiClient({
    directAppId: "wx0000000000000000",
    fetch: vi.fn<typeof fetch>().mockImplementation((_input, init) => {
      expect(init?.redirect).toBe("error");
      return Promise.reject(
        new TypeError("failed " + secret, {
          cause: Object.assign(new Error("network offline"), { code: "ENOTFOUND" }),
        }),
      );
    }),
    onFailure,
  });
  await expect(client.getStableAccessToken(secret)).rejects.toMatchObject({
    code: "WECHAT_NETWORK_ERROR",
  });
  expect(onFailure.mock.calls).toMatchObject([
    [
      {
        operation: "/cgi-bin/stable_token",
        requestFailure: {
          phase: "request",
          errors: [
            { type: "TypeError", message: "failed [REDACTED]" },
            { type: "Error", code: "ENOTFOUND", message: "network offline" },
          ],
        },
      },
    ],
  ]);
  expect(JSON.stringify(onFailure.mock.calls)).not.toContain(secret);
});
