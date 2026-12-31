import { describe, it, expect } from "vitest";
import { loadSelfHostConfig } from "../src/index.js";
const sample = {
  DXC_WECHAT_APP_ID: "wx0000000000000000",
  DXC_ASSET_DIRECTORY: "/assets",
  DXC_PUBLIC_BASE_URL: "http://127.0.0.1:8787",
  DXC_SQLITE_FILE: "/data/instance.sqlite",
};
describe("instance configuration", () => {
  it.each([
    "http://example.com",
    "https://example.com/a",
    "https://user@example.com",
    "https://example.com/?x=1",
    "https://example.com/#x",
  ])("rejects non-origin or cleartext URLs %s", (url) => {
    expect(() => loadSelfHostConfig({ ...sample, DXC_PUBLIC_BASE_URL: url })).toThrow(
      "DXC_PUBLIC_BASE_URL",
    );
  });
  it("binds the instance to the AppID and uses a dedicated database", () => {
    const config = loadSelfHostConfig(sample);
    expect(loadSelfHostConfig({ ...sample, DXC_WECHAT_ACCOUNT_NAME: "rename" }).accountId).toBe(
      config.accountId,
    );
    expect(
      loadSelfHostConfig({ ...sample, DXC_WECHAT_APP_ID: "wx1111111111111111" }).tenantId,
    ).not.toBe(config.tenantId);
    expect(() =>
      loadSelfHostConfig({ ...sample, DXC_MONGODB_DATABASE: "another_application" }),
    ).toThrow("DXC_MONGODB_DATABASE");
  });
});
