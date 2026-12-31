import { createHash } from "node:crypto";

import { z } from "zod";

import { ConfigValidationError, type EnvironmentSource } from "./index.js";

const selfHostEnvironment = z.object({
  DXC_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  DXC_SQLITE_FILE: z.string().regex(/^\/.+\.sqlite$/u),
  DXC_SHARED_FILES: z.enum(["0", "1"]).default("0"),
  DXC_MONGODB_URI: z.never().optional(),
  DXC_MONGODB_DATABASE: z.never().optional(),
  DXC_PUBLIC_BASE_URL: z
    .url()
    .transform((value) => new URL(value))
    .refine(
      (url) =>
        (url.protocol === "https:" ||
          (url.protocol === "http:" &&
            ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        url.pathname === "/",
    ),
  DXC_SERVER_HOST: z.string().min(1).default("127.0.0.1"),
  DXC_SERVER_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  DXC_ASSET_DIRECTORY: z.string().regex(/^\//u),
  DXC_WECHAT_APP_ID: z.string().regex(/^wx[A-Za-z0-9]{16}$/u),
  DXC_WECHAT_ACCOUNT_NAME: z.string().trim().min(1).max(100).default("我的公众号"),
});

function instanceId(purpose: string, appId: string): string {
  const bytes = createHash("sha256").update(`dxc-self-host:${purpose}:${appId}`).digest();
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function loadSelfHostConfig(environment: EnvironmentSource = process.env) {
  const result = selfHostEnvironment.safeParse(environment);
  if (!result.success) {
    throw new ConfigValidationError(result.error.issues.map((issue) => String(issue.path[0])));
  }
  const values = result.data;
  return {
    accountId: instanceId("account", values.DXC_WECHAT_APP_ID),
    accountName: values.DXC_WECHAT_ACCOUNT_NAME,
    appId: values.DXC_WECHAT_APP_ID,
    logLevel: values.DXC_LOG_LEVEL,
    sqliteFile: values.DXC_SQLITE_FILE,
    sharedFiles: values.DXC_SHARED_FILES === "1",
    objectStorage: {
      directory: values.DXC_ASSET_DIRECTORY,
      shared: values.DXC_SHARED_FILES === "1",
      mode: "filesystem",
    } as const,
    publicBaseUrl: values.DXC_PUBLIC_BASE_URL.origin,
    server: { host: values.DXC_SERVER_HOST, port: values.DXC_SERVER_PORT },
    tenantId: instanceId("tenant", values.DXC_WECHAT_APP_ID),
    userId: instanceId("owner", values.DXC_WECHAT_APP_ID),
  };
}
