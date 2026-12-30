import { z } from "zod";

import { diagnosticErrorDetailsSchema } from "./account.js";
import { wechatTemplateIdSchema } from "./publishing.js";

export * from "./content-workflow.js";
export * from "./content-author-signals.js";
export * from "./content-knowledge.js";
export * from "./content-monitor.js";
export * from "./content-source.js";
export * from "./publishing.js";
export * from "./account.js";
export * from "./self-host.js";

export const liveHealthResponseSchema = z
  .object({
    status: z.literal("ok"),
  })
  .strict();

export const readyHealthResponseSchema = z
  .object({
    status: z.literal("ready"),
    checks: z
      .object({
        configuration: z.literal("ok"),
      })
      .strict(),
  })
  .strict();

export const versionResultSchema = z
  .object({
    ok: z.literal(true),
    command: z.literal("version"),
    data: z
      .object({
        cliVersion: z.string().min(1),
        nodeVersion: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export const updateCheckResultSchema = z
  .object({
    ok: z.literal(true),
    command: z.literal("update.check"),
    data: z
      .object({
        currentVersion: z.string().min(1),
        latestVersion: z.string().min(1).nullable(),
        status: z.enum(["up-to-date", "update-available", "unavailable"]),
        notify: z.boolean(),
        cached: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type UpdateCheckResult = z.infer<typeof updateCheckResultSchema>;

export const doctorCheckSchema = z
  .object({
    name: z.enum([
      "node-runtime",
      "official-skills",
      "skill-install-residue",
      "working-directory",
      "state-directory",
    ]),
    status: z.enum(["ok", "error"]),
    message: z.string().min(1),
  })
  .strict();

export const doctorResultSchema = z
  .object({
    ok: z.boolean(),
    command: z.literal("doctor"),
    data: z
      .object({
        status: z.enum(["ok", "error"]),
        scope: z.enum(["runtime-only", "local-installation"]),
        hostCapabilities: z.literal("not-checked"),
        checks: z.array(doctorCheckSchema),
      })
      .strict(),
  })
  .strict();

export const articleAssetSchema = z
  .object({
    logicalPath: z.string().trim().min(1),
    role: z.enum(["cover", "inline"]),
  })
  .strict();

export const articleBundleSchema = z
  .object({
    schemaVersion: z.literal("1"),
    title: z.string().trim().min(1),
    author: z.string().trim().min(1),
    digest: z.string().trim().min(1),
    templateHint: wechatTemplateIdSchema.optional(),
    coverImage: z.string().trim().min(1).optional(),
    commentsEnabled: z.boolean(),
    tags: z.array(z.string().trim().min(1)),
    markdown: z.string().trim().min(1),
    assets: z.array(articleAssetSchema),
  })
  .strict();

export const preflightIssueSchema = z
  .object({
    code: z.string().trim().min(1),
    path: z.string().trim().min(1).optional(),
    message: z.string().trim().min(1),
  })
  .strict();

export const preflightResultSchema = z
  .object({
    ok: z.boolean(),
    errors: z.array(preflightIssueSchema),
    warnings: z.array(preflightIssueSchema),
    metrics: z
      .object({
        digestCharacters: z.number().int().nonnegative(),
        htmlCharacters: z.number().int().nonnegative(),
        imageCount: z.number().int().nonnegative(),
        externalLinkCount: z.number().int().nonnegative(),
        tableCount: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export const wechatRenderResultSchema = z
  .object({
    templateId: wechatTemplateIdSchema,
    rendererVersion: z.string().trim().min(1),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    htmlHash: z.string().regex(/^[a-f0-9]{64}$/u),
    html: z.string().min(1),
    preflight: preflightResultSchema,
  })
  .strict();

export const wechatPermissionIdSchema = z.union([z.literal(3), z.literal(11)]);

export const deviceBindingSessionStatusSchema = z.enum([
  "CREATED",
  "PROVED",
  "AUTHORIZATION_PENDING",
  "BOUND",
  "EXPIRED",
  "FAILED",
]);

export const createDeviceBindingSessionRequestSchema = z
  .object({
    deviceName: z.string().trim().min(1).max(80),
    installationId: z.uuid(),
    publicKeyPem: z.string().min(80).max(2_048),
  })
  .strict();

export const createDeviceBindingSessionResponseSchema = z
  .object({
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/u),
    expiresAt: z.iso.datetime(),
    id: z.uuid(),
  })
  .strict();

export const proveDeviceBindingSessionRequestSchema = z
  .object({
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/u),
    deviceRefreshTokenHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    deviceSessionTokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    signature: z.string().regex(/^[A-Za-z0-9_-]{64,256}$/u),
  })
  .strict();

export const proveDeviceBindingSessionResponseSchema = z
  .object({
    bindingToken: z.string().min(32).max(256),
    expiresAt: z.iso.datetime(),
    id: z.uuid(),
    status: z.literal("PROVED"),
  })
  .strict();

export const deviceSessionIdentitySchema = z
  .object({
    deviceId: z.uuid(),
    deviceName: z.string().trim().min(1).max(80),
    expiresAt: z.iso.datetime(),
    tenantId: z.uuid(),
    userId: z.uuid(),
  })
  .strict();

export const deviceSessionStatusResponseSchema = z
  .object({
    identity: deviceSessionIdentitySchema,
  })
  .strict();

export const deviceSessionCredentialEnrollmentRequestSchema = z
  .object({
    refreshTokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    signature: z.string().regex(/^[A-Za-z0-9_-]{64,256}$/u),
  })
  .strict();

export const deviceSessionRefreshRequestSchema = z
  .object({
    nextDeviceSessionTokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    nextRefreshTokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    refreshToken: z.string().regex(/^[A-Za-z0-9_-]{43,256}$/u),
    rotationId: z.uuid(),
    signature: z.string().regex(/^[A-Za-z0-9_-]{64,256}$/u),
  })
  .strict();

export const wechatAccountSchema = z
  .object({
    id: z.uuid(),
    displayName: z.string().trim().min(1),
    accountType: z.string().trim().min(1),
    status: z.enum(["ACTIVE", "PERMISSION_CHANGED", "REVOKED"]),
    permissions: z.array(wechatPermissionIdSchema),
    draftCapability: z.enum(["available", "missing", "revoked"]),
  })
  .strict();
export const wechatAccountsResponseSchema = z
  .object({
    accounts: z.array(wechatAccountSchema),
  })
  .strict();

export const wechatAccountDetailSchema = z
  .object({
    account: wechatAccountSchema,
    bindingVersion: z.uuid(),
  })
  .strict();
export type WechatAccountDetail = z.infer<typeof wechatAccountDetailSchema>;
export function wechatAccountTypeLabel(type: string): string {
  switch (type) {
    case "service-account":
    case "service_type:2":
    case "服务号":
      return "服务号";
    case "subscription-account":
    case "service_type:0":
    case "subscription":
    case "订阅号":
      return "订阅号";
    case "service_type:1":
    case "历史升级订阅号":
      return "历史升级订阅号";
    default:
      return "类型未确认";
  }
}
export function canWriteWechatDraft(
  account: Pick<WechatAccount, "status" | "draftCapability" | "permissions">,
): boolean {
  return (
    account.status === "ACTIVE" &&
    account.draftCapability === "available" &&
    account.permissions.includes(11)
  );
}
export function wechatAccountLabel(
  account: Pick<WechatAccount, "displayName" | "accountType">,
): string {
  return `「${account.displayName}」（${wechatAccountTypeLabel(account.accountType)}）`;
}

export const deviceLogoutResultSchema = z
  .object({
    command: z.literal("auth.logout"),
    ok: z.literal(true),
    data: z.object({ status: z.literal("disconnected") }).strict(),
  })
  .strict();

export const wechatSetupResultSchema = z
  .object({
    command: z.literal("setup"),
    ok: z.literal(true),
    data: z.object({ status: z.literal("ready") }).strict(),
  })
  .strict();

export const apiErrorResponseSchema = z
  .object({
    error: z
      .object({
        code: z.string().trim().min(1),
        details: diagnosticErrorDetailsSchema.optional(),
        message: z.string().trim().min(1),
        recovery: z.string().trim().min(1).optional(),
        retryable: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type ArticleAsset = z.infer<typeof articleAssetSchema>;
export type ArticleBundle = z.infer<typeof articleBundleSchema>;
export type ApiErrorResponse = z.infer<typeof apiErrorResponseSchema>;
export type CreateDeviceBindingSessionRequest = z.infer<
  typeof createDeviceBindingSessionRequestSchema
>;
export type CreateDeviceBindingSessionResponse = z.infer<
  typeof createDeviceBindingSessionResponseSchema
>;
export type DoctorCheck = z.infer<typeof doctorCheckSchema>;
export type DoctorResult = z.infer<typeof doctorResultSchema>;
export type DeviceBindingSessionStatus = z.infer<typeof deviceBindingSessionStatusSchema>;
export type DeviceSessionCredentialEnrollmentRequest = z.infer<
  typeof deviceSessionCredentialEnrollmentRequestSchema
>;
export type DeviceSessionIdentity = z.infer<typeof deviceSessionIdentitySchema>;
export type DeviceSessionRefreshRequest = z.infer<typeof deviceSessionRefreshRequestSchema>;
export type DeviceSessionStatusResponse = z.infer<typeof deviceSessionStatusResponseSchema>;
export type LiveHealthResponse = z.infer<typeof liveHealthResponseSchema>;
export type PreflightIssue = z.infer<typeof preflightIssueSchema>;
export type PreflightResult = z.infer<typeof preflightResultSchema>;
export type ReadyHealthResponse = z.infer<typeof readyHealthResponseSchema>;
export type ProveDeviceBindingSessionRequest = z.infer<
  typeof proveDeviceBindingSessionRequestSchema
>;
export type ProveDeviceBindingSessionResponse = z.infer<
  typeof proveDeviceBindingSessionResponseSchema
>;
export type VersionResult = z.infer<typeof versionResultSchema>;
export type WechatAccount = z.infer<typeof wechatAccountSchema>;
export type WechatAccountsResponse = z.infer<typeof wechatAccountsResponseSchema>;
export type WechatPermissionId = z.infer<typeof wechatPermissionIdSchema>;
export type WechatRenderResult = z.infer<typeof wechatRenderResultSchema>;
