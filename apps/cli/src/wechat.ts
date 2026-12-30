import { spawn } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import {
  apiErrorResponseSchema,
  selfHostPairingStartResponseSchema,
  createPublishingApprovalRequestSchema,
  createDeviceBindingSessionResponseSchema,
  deviceSessionStatusResponseSchema,
  publishingApprovalSchema,
  publishingArticleSchema,
  publishingDraftAttentionDiagnosticsSchema,
  publishingDraftIntentResponseSchema,
  publishingPreviewLinkSchema,
  publishingPreviewSelectionStateSchema,
  publishingRenderSnapshotSchema,
  publishingUploadReceiptSchema,
  publishingUploadSessionSchema,
  proveDeviceBindingSessionResponseSchema,
  wechatAccountDetailSchema,
  sameDeliveryScope,
  type PublishingDeliveryScope,
  wechatAccountsResponseSchema,
  type WechatAccount,
  type DeviceSessionStatusResponse,
  type PublishingApproval,
  type PublishingDraftAttentionDiagnostics,
  type PublishingDraftIntentResponse,
  type PublishingPreviewLink,
  type PublishingPreviewSelectionState,
  type PublishingRenderSnapshot,
} from "@dxc/contracts";
import {
  createDeviceProofMessage,
  createDeviceRefreshEnrollmentMessage,
  createDeviceSessionRefreshMessage,
  devicePublicKeyFingerprint,
  generateDeviceKeyPair,
  normalizeDevicePublicKeyPem,
  sanitizeLogString,
  signDeviceProof,
} from "@dxc/security";

import {
  preparePublishingDraft,
  publishingImageMediaType,
  type PublishingInput,
} from "./publishing-assets.js";
import { withLocalWrites, writePrivateBuffer } from "./local-state.js";
import { optimizePublishingImages } from "./publishing-image-optimization.js";
import { WechatCliError } from "./wechat-error.js";
import {
  WECHAT_AUTHOR_CHARACTER_LIMIT,
  WECHAT_DIGEST_CHARACTER_LIMIT,
  WECHAT_TEMPLATE_ID,
  WECHAT_TITLE_CHARACTER_LIMIT,
  getWechatTemplate,
  isWechatCapacityOnlyFailure,
  rewriteWechatAssetSources,
  wechatAuthorDisplayCharacters,
  wechatAuthorFits,
  wechatAuthorWidthUnits,
} from "@dxc/renderer-wechat";

const DEFAULT_API_BASE_URL = "http://127.0.0.1:8787";
function bindingChanged() {
  return new WechatCliError("WECHAT_BINDING_STALE", "实例的公众号或设备身份已更改。", false, {
    recovery: "核对实例和公众号，重新打开最终预览。",
  });
}
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEVICE_LOGIN_RECOVERY = "请执行 dxc-self-hosted setup，使用新的实例配对码连接设备。";
const MAXIMUM_LOCAL_PREVIEW_BYTES = 40 * 1024 * 1024;

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const articleLoginSchema = z
  .object({ context: digest, owner: digest, credential: digest })
  .strict();

interface StoredCliSession {
  readonly apiBaseUrl: string;
  readonly articleLogin?: z.infer<typeof articleLoginSchema>;
  readonly deviceId?: string;
  readonly deviceRefreshToken?: string;
  readonly deviceToken: string;
  readonly pendingRefresh?: {
    readonly nextDeviceRefreshToken: string;
    readonly nextDeviceToken: string;
    readonly rotationId: string;
  };
}

export type WechatDraftPreviewSelectionState = PublishingPreviewSelectionState & {
  readonly templateName: string;
};

interface StoredDeviceIdentity {
  readonly deviceName: string;
  readonly installationId: string;
  readonly privateKeyPem: string;
  readonly publicKeyFingerprint: string;
  readonly publicKeyPem: string;
}

export interface WechatCliDependencies {
  readonly fetch?: typeof fetch;
  readonly openExternal?: (url: string) => Promise<boolean>;
  readonly pollIntervalMilliseconds?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly stateDirectory?: string;
}

function userFacingDraftIntent(
  intent: PublishingDraftIntentResponse["intent"],
): Omit<PublishingDraftIntentResponse["intent"], "status"> {
  const { status, ...userFacing } = intent;
  void status;
  return userFacing;
}

export interface WechatConnectOptions {
  readonly noOpen: boolean;
  readonly server?: string;
  readonly timeoutSeconds: number;
}

export type BrowserMode = "agent" | "system";

export interface WechatDraftPreviewOptions {
  readonly delivery?: PublishingDeliveryScope;
  readonly loginContext?: string;
  readonly bindingVersion?: string;
  readonly accountId: string;
  readonly articleFile: string;
  readonly articleSha256?: string;
  readonly articleSource?: string;
  readonly assetsDirectory?: string;
  readonly browserMode?: BrowserMode;
  readonly coverFile?: string;
  readonly digest?: string;
  readonly title?: string;
  readonly templateId?: ReturnType<typeof getWechatTemplate>["id"];
  readonly visualPlanFile?: string;
  readonly visualPlanSha256?: string;
  readonly visualPlanSource?: string;
}

export interface WechatDraftLocalPreviewOptions {
  readonly articleFile: string;
  readonly assetsDirectory?: string;
  readonly coverFile?: string;
  readonly outputFile: string;
  readonly projectDirectory: string;
  readonly resultCommand?: "project.preview" | "wechat.draft.preview-local";
  readonly title?: string;
  readonly visualPlanFile?: string;
}

export interface WechatDraftImageOptimizationOptions {
  readonly projectDirectory: string;
  readonly visualPlanFile: string;
}

export interface WechatDraftPreviewRefreshOptions {
  readonly browserMode?: BrowserMode;
  readonly snapshotHash: string;
  readonly snapshotId: string;
}

export interface WechatDraftPreviewStatusOptions {
  readonly snapshotHash: string;
  readonly snapshotId: string;
}

export interface WechatDraftCreateOptions {
  readonly beforeSubmit?: () => Promise<void>;
  readonly delivery?: PublishingDeliveryScope;
  readonly loginContext?: string;
  readonly accountId: string;
  readonly confirmed: boolean;
  readonly idempotencyKey: string;
  readonly selectedSnapshotHash: string;
  readonly selectedSnapshotId: string;
  readonly selectionRevision: number;
  readonly snapshotHash: string;
  readonly snapshotId: string;
  readonly templateId: PublishingPreviewSelectionState["templateId"];
}

export interface WechatDraftUpdateOptions extends WechatDraftCreateOptions {
  readonly targetIntentId: string;
}

function assertApprovalMatchesRequest(
  approval: PublishingApproval,
  options: WechatDraftCreateOptions,
): void {
  if (
    approval.accountId !== options.accountId ||
    approval.rootSnapshotHash !== options.snapshotHash ||
    approval.rootSnapshotId !== options.snapshotId ||
    approval.selectedSnapshotHash !== options.selectedSnapshotHash ||
    approval.selectedSnapshotId !== options.selectedSnapshotId ||
    approval.templateId !== options.templateId
  ) {
    throw new WechatCliError(
      "PUBLISHING_APPROVAL_STALE",
      "服务端批准结果与当前已查看模板不一致，未创建微信公众号草稿。",
    );
  }
}

export interface WechatDraftDeleteOptions {
  readonly delivery?: PublishingDeliveryScope;
  readonly loginContext?: string;
  readonly deleteBindingVersion: string;
  readonly confirmed: boolean;
  readonly idempotencyKey: string;
  readonly targetIntentId: string;
}

export interface WechatDraftSafeRetryOptions {
  readonly idempotencyKey: string;
  readonly previousIntentId: string;
}

export interface WechatCliOutput {
  readonly writeStderr: (value: string) => void;
  readonly writeStdout: (value: string) => void;
}

export { WechatCliError } from "./wechat-error.js";

function reportDeviceFailure(
  output: WechatCliOutput,
  operation: "auth.logout",
  stage: string,
  error: unknown,
  httpStatus?: number,
): void {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  output.writeStderr(
    `${JSON.stringify({
      operation,
      stage,
      errorType: error instanceof Error ? error.name : typeof error,
      code: typeof code === "string" || typeof code === "number" ? code : undefined,
      httpStatus:
        httpStatus ?? (error instanceof WechatCliError ? error.fields?.["httpStatus"] : undefined),
      message:
        error instanceof Error
          ? sanitizeLogString(error.message).replace(/https?:\/\/[^\s]+/gu, "[REDACTED_URL]")
          : undefined,
    })}\n`,
  );
}

function writeAgentBrowserEvent(
  output: WechatCliOutput,
  event: {
    readonly expiresAt: string;
    readonly kind: "wechat-draft-preview" | "self-host-pairing";

    readonly url: string;
  },
): void {
  output.writeStderr(
    `DXC_BROWSER_EVENT ${JSON.stringify({
      action: "open-url",
      dataTransit: "self-host-to-local-device",
      ...event,
      executionLocation: "local-device",
      surface: "agent-side-panel",
    })}\n`,
  );
}

function escapeLocalPreviewText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function localPreviewImageSource(asset: { readonly bytes: Buffer; readonly path: string }): string {
  return `data:${publishingImageMediaType(asset.path)};base64,${asset.bytes.toString("base64")}`;
}

function localVisualPreviewHtml(prepared: Awaited<ReturnType<typeof preparePublishingDraft>>): {
  readonly hash: string;
  readonly html: string;
} {
  const replacements = new Map(
    prepared.inlineAssets.map((asset) => [asset.logicalPath, localPreviewImageSource(asset)]),
  );
  const renderedArticle = rewriteWechatAssetSources(prepared.localRender.html, replacements);
  for (const asset of prepared.inlineAssets) {
    const originalSource = `src="${escapeLocalPreviewText(asset.logicalPath)}"`;
    if (
      !prepared.localRender.html.includes(originalSource) ||
      renderedArticle.includes(originalSource)
    ) {
      throw new WechatCliError(
        "DXC_PUBLISHING_LOCAL_PREVIEW_ASSET_MISMATCH",
        `本地预览未能完整内联正文图片 ${path.basename(asset.path)}；已阻断输出。`,
      );
    }
  }
  const title = escapeLocalPreviewText(prepared.bundle.title);
  const coverSource = localPreviewImageSource(prepared.cover);
  const squareCoverSource = localPreviewImageSource(prepared.coverSquarePreview);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'">
  <title>${title} · 本地带图预览</title>
  <style>
    :root { color-scheme: light; background: #f5f5f4; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; color: #292524; }
    .dxc-shell { box-sizing: border-box; margin: 0 auto; max-width: 780px; min-height: 100vh; padding: 24px 16px 64px; }
    .dxc-notice { background: #fff7ed; border: 1px solid #fed7aa; border-radius: 12px; color: #9a3412; font-size: 13px; line-height: 1.6; margin-bottom: 16px; padding: 12px 14px; }
    .dxc-card { background: white; border: 1px solid #e7e5e4; border-radius: 16px; box-shadow: 0 12px 36px rgb(41 37 36 / 8%); overflow: hidden; }
    .dxc-cover { background: #e7e5e4; display: block; max-height: 360px; object-fit: cover; width: 100%; }
    .dxc-square-cover { background: #e7e5e4; display: block; margin: 16px auto; max-width: 320px; width: calc(100% - 32px); }
    .dxc-meta { border-bottom: 1px solid #f5f5f4; padding: 22px 24px 14px; }
    .dxc-meta h1 { font-size: 24px; line-height: 1.35; margin: 0 0 6px; }
    .dxc-meta p { color: #78716c; font-size: 13px; margin: 0; }
    .dxc-article { overflow-wrap: anywhere; padding: 8px 24px 32px; }
    .dxc-article img { height: auto; max-width: 100%; }
    .dxc-article a { pointer-events: none; }
    @media (max-width: 560px) { .dxc-shell { padding: 0 0 32px; } .dxc-card { border-radius: 0; border-width: 0; } .dxc-notice { border-radius: 0; margin: 0; } .dxc-meta, .dxc-article { padding-left: 18px; padding-right: 18px; } }
  </style>
</head>
<body>
  <main class="dxc-shell">
    <aside class="dxc-notice">本地内容与配图预览。它用于确认图片、锚点和阅读效果，不代表最终微信模板；创建草稿前仍须查看并确认云端不可变预览。</aside>
    <article class="dxc-card">
      <img class="dxc-cover" src="${coverSource}" alt="${title}封面">
      <img class="dxc-square-cover" src="${squareCoverSource}" alt="${title}的 1:1 裁切预览">
      <header class="dxc-meta"><h1>${title}</h1><p>${prepared.inlineAssets.length} 张正文配图 · 本地派生预览</p></header>
      <div class="dxc-article">${renderedArticle}</div>
    </article>
  </main>
</body>
</html>`;
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAXIMUM_LOCAL_PREVIEW_BYTES) {
    throw new WechatCliError(
      "DXC_PUBLISHING_LOCAL_PREVIEW_TOO_LARGE",
      `本地带图预览为 ${bytes} bytes，超过 ${MAXIMUM_LOCAL_PREVIEW_BYTES} bytes 上限。请先优化图片后重试。`,
    );
  }
  return {
    hash: createHash("sha256").update(html, "utf8").digest("hex"),
    html,
  };
}

function writeLocalPreviewBrowserEvent(
  output: WechatCliOutput,
  event: { readonly contentHash: string; readonly path: string },
): void {
  output.writeStderr(
    `DXC_BROWSER_EVENT ${JSON.stringify({
      action: "open-file",
      contentHash: event.contentHash,
      dataTransit: "local-only",
      executionLocation: "local-device",
      kind: "content-local-preview",
      path: event.path,
      replaceExisting: true,
      surface: "agent-side-panel",
    })}\n`,
  );
}

function fileSystemErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

function localPreviewOutputConflict(): WechatCliError {
  return new WechatCliError(
    "DXC_PUBLISHING_LOCAL_PREVIEW_OUTPUT_CONFLICT",
    "本地预览输出只能位于当前项目的 .dxc/previews 目录，且目录和文件不能是符号链接。",
  );
}

async function ensureLocalPreviewDirectory(directory: string): Promise<void> {
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    if (fileSystemErrorCode(error) !== "ENOENT") {
      throw error;
    }
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (mkdirError) {
      if (fileSystemErrorCode(mkdirError) !== "EEXIST") {
        throw mkdirError;
      }
    }
    metadata = await lstat(directory);
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw localPreviewOutputConflict();
  }
}

async function safeLocalPreviewOutput(options: {
  readonly outputFile: string;
  readonly projectDirectory: string;
}): Promise<string> {
  const projectDirectory = path.resolve(options.projectDirectory);
  const previewDirectory = path.join(projectDirectory, ".dxc", "previews");
  const outputFile = path.resolve(options.outputFile);
  const relativeOutput = path.relative(previewDirectory, outputFile);
  if (
    relativeOutput.length === 0 ||
    relativeOutput === ".." ||
    relativeOutput.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeOutput)
  ) {
    throw localPreviewOutputConflict();
  }

  try {
    const projectMetadata = await lstat(projectDirectory);
    if (!projectMetadata.isDirectory() || projectMetadata.isSymbolicLink()) {
      throw localPreviewOutputConflict();
    }
    let directory = projectDirectory;
    const relativeParent = path.relative(projectDirectory, path.dirname(outputFile));
    for (const segment of relativeParent.split(path.sep).filter((value) => value.length > 0)) {
      directory = path.join(directory, segment);
      await ensureLocalPreviewDirectory(directory);
    }
    try {
      const outputMetadata = await lstat(outputFile);
      if (!outputMetadata.isFile() || outputMetadata.isSymbolicLink()) {
        throw localPreviewOutputConflict();
      }
    } catch (error) {
      if (fileSystemErrorCode(error) !== "ENOENT") {
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    throw new WechatCliError(
      "DXC_PUBLISHING_LOCAL_PREVIEW_WRITE_FAILED",
      "无法安全写入本地带图预览，请确认当前项目和 .dxc/previews 目录可写。",
    );
  }
  return outputFile;
}

async function presentDraftPreview(
  output: WechatCliOutput,
  openExternal: (url: string) => Promise<boolean>,
  preview: PublishingPreviewLink,
  browserMode: BrowserMode,
): Promise<void> {
  if (browserMode === "agent") {
    writeAgentBrowserEvent(output, {
      expiresAt: preview.expiresAt,
      kind: "wechat-draft-preview",
      url: preview.url,
    });
    output.writeStderr(
      "请由当前 Agent 在右侧内置浏览器打开预览；CLI 正在等待页面成功打开，未登记成功时会自动回退到系统默认浏览器。\n",
    );
    return;
  }

  if (!(await openExternal(preview.url))) {
    output.writeStderr(
      `没有自动打开预览页面。请点击下面的临时链接查看预览；查看后回到这里确认。\n${preview.url}\n`,
    );
    return;
  }
  output.writeStderr("已在系统默认浏览器打开不可变预览。\n");
}

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]" || hostname === "::1") {
    return true;
  }
  const octets = hostname.split(".");
  return (
    octets.length === 4 &&
    octets.every((octet) => /^(?:0|[1-9]\d{0,2})$/u.test(octet)) &&
    Number(octets[0]) === 127 &&
    octets.every((octet) => Number(octet) <= 255)
  );
}

function apiBaseUrl(input: string | undefined): string {
  const value = input ?? DEFAULT_API_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WechatCliError("DXC_API_BASE_URL_INVALID");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.pathname !== "/" ||
    (url.protocol === "http:" && !isLoopbackHostname(url.hostname))
  ) {
    throw new WechatCliError("DXC_API_BASE_URL_INVALID");
  }
  return url.toString().replace(/\/+$/u, "");
}

export function externalOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { readonly arguments_: readonly string[]; readonly executable: string } {
  return platform === "darwin"
    ? { arguments_: [url], executable: "open" }
    : platform === "win32"
      ? { arguments_: [url], executable: "explorer.exe" }
      : { arguments_: [url], executable: "xdg-open" };
}

async function defaultOpenExternal(url: string): Promise<boolean> {
  const command = externalOpenCommand(url);

  return new Promise((resolve) => {
    const child = spawn(command.executable, command.arguments_, {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}
function sessionPath(stateDirectory: string): string {
  return path.join(stateDirectory, "wechat-session.json");
}

function deviceIdentityPath(stateDirectory: string): string {
  return path.join(stateDirectory, "device-identity.json");
}

function publishingMediaType(
  inputPath: string,
  kind: "article-source" | "cover-image" | "inline-image",
): "image/jpeg" | "image/png" | "text/markdown" {
  const extension = path.extname(inputPath).toLowerCase();
  if (kind === "article-source" && (extension === ".md" || extension === ".markdown")) {
    return "text/markdown";
  }
  if (kind === "cover-image" || kind === "inline-image") {
    return publishingImageMediaType(inputPath);
  }
  throw new WechatCliError("DXC_PUBLISHING_INPUT_TYPE_UNSUPPORTED");
}

async function readProtectedStateFile(target: string, invalidCode: string): Promise<string> {
  let handle;
  try {
    handle = await open(target, fileConstants.O_RDONLY | fileConstants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      throw error;
    }
    throw new WechatCliError(invalidCode);
  }
  try {
    const metadata = await handle.stat();
    const currentUserId = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !metadata.isFile() ||
      (currentUserId !== undefined && metadata.uid !== currentUserId) ||
      (process.platform !== "win32" && (metadata.mode & 0o077) !== 0)
    ) {
      throw new WechatCliError(invalidCode);
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function sameSession(left: StoredCliSession, right: StoredCliSession): boolean {
  return (
    left.apiBaseUrl === right.apiBaseUrl &&
    left.deviceId === right.deviceId &&
    left.deviceToken === right.deviceToken &&
    left.deviceRefreshToken === right.deviceRefreshToken
  );
}

function sessionChanged(): WechatCliError {
  return new WechatCliError("DEVICE_SESSION_UNAUTHORIZED", "操作期间本机登录身份已更换。", false, {
    recovery: "请确认当前设备登录的身份后重新打开原任务。",
  });
}

async function saveSession(
  stateDirectory: string,
  session: StoredCliSession,
  expected?: StoredCliSession,
): Promise<void> {
  const target = sessionPath(stateDirectory);
  await withLocalWrites([target], async () => {
    if (expected !== undefined) {
      const latest = await loadSession(stateDirectory);
      if (
        sameSession(latest, session) &&
        latest.articleLogin?.context === session.articleLogin?.context
      )
        return;
      if (!sameSession(latest, expected)) throw sessionChanged();
    }
    await writePrivateBuffer(target, Buffer.from(JSON.stringify(session) + "\n", "utf8"));
  });
}

function deviceRotation(
  identity: StoredDeviceIdentity,
  apiBaseUrl: string,
  deviceId: string,
  refreshToken: string,
) {
  // Independent processes must propose the same successor. The old refresh token alone cannot derive it.
  const privateKey = createPrivateKey(identity.privateKeyPem).export({
    type: "pkcs8",
    format: "der",
  });
  const context = JSON.stringify([
    "dxc-cli-device-rotation@1",
    apiBaseUrl,
    deviceId,
    identity.installationId,
  ]);
  const bytes = Buffer.from(hkdfSync("sha256", privateKey, refreshToken, context, 80));
  const uuid = bytes.subarray(64);
  uuid.writeUInt8((uuid.readUInt8(6) & 0x0f) | 0x80, 6);
  uuid.writeUInt8((uuid.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = uuid.toString("hex");
  return {
    nextDeviceRefreshToken: bytes.subarray(0, 32).toString("base64url"),
    nextDeviceToken: bytes.subarray(32, 64).toString("base64url"),
    rotationId: [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-"),
  };
}

async function readSessionValue(stateDirectory: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readProtectedStateFile(sessionPath(stateDirectory), "DXC_WECHAT_SESSION_INVALID");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      throw new WechatCliError("DXC_WECHAT_NOT_CONNECTED");
    }
    throw error;
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new WechatCliError("DXC_WECHAT_SESSION_INVALID");
  }
}

function parseCurrentSession(value: unknown): StoredCliSession {
  const storedToken =
    typeof value === "object" &&
    value !== null &&
    "deviceToken" in value &&
    typeof value.deviceToken === "string"
      ? value.deviceToken
      : undefined;
  if (
    typeof value !== "object" ||
    value === null ||
    !("apiBaseUrl" in value) ||
    typeof value.apiBaseUrl !== "string" ||
    storedToken === undefined ||
    storedToken.length < 32
  ) {
    throw new WechatCliError("DXC_WECHAT_SESSION_INVALID");
  }
  const deviceRefreshToken =
    "deviceRefreshToken" in value && value.deviceRefreshToken !== undefined
      ? value.deviceRefreshToken
      : undefined;
  if (
    deviceRefreshToken !== undefined &&
    (typeof deviceRefreshToken !== "string" || deviceRefreshToken.length < 32)
  ) {
    throw new WechatCliError("DXC_WECHAT_SESSION_INVALID");
  }
  const deviceId = "deviceId" in value && value.deviceId !== undefined ? value.deviceId : undefined;
  if (
    deviceId !== undefined &&
    (typeof deviceId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(deviceId))
  ) {
    throw new WechatCliError("DXC_WECHAT_SESSION_INVALID");
  }
  let pendingRefresh: StoredCliSession["pendingRefresh"];
  if ("pendingRefresh" in value && value.pendingRefresh !== undefined) {
    const pending = value.pendingRefresh;
    if (
      typeof pending !== "object" ||
      pending === null ||
      !("nextDeviceRefreshToken" in pending) ||
      typeof pending.nextDeviceRefreshToken !== "string" ||
      pending.nextDeviceRefreshToken.length < 32 ||
      !("nextDeviceToken" in pending) ||
      typeof pending.nextDeviceToken !== "string" ||
      pending.nextDeviceToken.length < 32 ||
      !("rotationId" in pending) ||
      typeof pending.rotationId !== "string" ||
      !/^[0-9a-f-]{36}$/iu.test(pending.rotationId) ||
      deviceRefreshToken === undefined
    ) {
      throw new WechatCliError("DXC_WECHAT_SESSION_INVALID");
    }
    pendingRefresh = {
      nextDeviceRefreshToken: pending.nextDeviceRefreshToken,
      nextDeviceToken: pending.nextDeviceToken,
      rotationId: pending.rotationId,
    };
  }
  const articleLogin = articleLoginSchema
    .optional()
    .safeParse("articleLogin" in value ? value.articleLogin : undefined);
  if (!articleLogin.success) throw new WechatCliError("DXC_WECHAT_SESSION_INVALID");
  const session: StoredCliSession = {
    apiBaseUrl: apiBaseUrl(value.apiBaseUrl),
    ...(articleLogin.data ? { articleLogin: articleLogin.data } : {}),
    ...(deviceId === undefined ? {} : { deviceId }),
    ...(deviceRefreshToken === undefined ? {} : { deviceRefreshToken }),
    deviceToken: storedToken,
    ...(pendingRefresh === undefined ? {} : { pendingRefresh }),
  };
  if (
    session.articleLogin &&
    (!deviceId ||
      !deviceRefreshToken ||
      session.articleLogin.credential !== articleCredential(session))
  )
    throw sessionChanged();
  return session;
}

async function loadSession(stateDirectory: string): Promise<StoredCliSession> {
  return parseCurrentSession(await readSessionValue(stateDirectory));
}

async function loadSessionForConnect(
  stateDirectory: string,
): Promise<StoredCliSession | undefined> {
  let value: unknown;
  try {
    value = await readSessionValue(stateDirectory);
  } catch (error) {
    if (error instanceof WechatCliError && error.code === "DXC_WECHAT_NOT_CONNECTED") {
      return undefined;
    }
    throw error;
  }
  return parseCurrentSession(value);
}

async function loadOrCreateDeviceIdentity(
  stateDirectory: string,
): Promise<{ readonly created: boolean; readonly identity: StoredDeviceIdentity }> {
  let raw: string | undefined;
  try {
    raw = await readProtectedStateFile(
      deviceIdentityPath(stateDirectory),
      "DXC_DEVICE_IDENTITY_INVALID",
    );
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "ENOENT"
    ) {
      throw new WechatCliError("DXC_DEVICE_IDENTITY_READ_FAILED");
    }
  }
  if (raw !== undefined) {
    try {
      const value = JSON.parse(raw) as Partial<StoredDeviceIdentity>;
      if (
        typeof value.deviceName === "string" &&
        value.deviceName.length > 0 &&
        typeof value.installationId === "string" &&
        typeof value.privateKeyPem === "string" &&
        typeof value.publicKeyFingerprint === "string" &&
        typeof value.publicKeyPem === "string"
      ) {
        const canonicalPublicKey = normalizeDevicePublicKeyPem(value.publicKeyPem);
        const derivedPublicKey = createPublicKey(createPrivateKey(value.privateKeyPem))
          .export({ format: "pem", type: "spki" })
          .toString();
        if (
          canonicalPublicKey !== value.publicKeyPem ||
          derivedPublicKey !== value.publicKeyPem ||
          devicePublicKeyFingerprint(value.publicKeyPem) !== value.publicKeyFingerprint
        ) {
          throw new WechatCliError("DXC_DEVICE_IDENTITY_INVALID");
        }
        return { created: false, identity: value as StoredDeviceIdentity };
      }
    } catch {
      // The explicit invalid error below preserves the existing file for recovery.
    }
    throw new WechatCliError("DXC_DEVICE_IDENTITY_INVALID");
  }

  const keyPair = generateDeviceKeyPair();
  const identity: StoredDeviceIdentity = {
    deviceName: os.hostname().trim().slice(0, 80) || "DxC 设备",
    installationId: randomUUID(),
    privateKeyPem: keyPair.privateKeyPem,
    publicKeyFingerprint: keyPair.publicKeyFingerprint,
    publicKeyPem: keyPair.publicKeyPem,
  };
  await mkdir(stateDirectory, { mode: 0o700, recursive: true });
  await chmod(stateDirectory, 0o700);
  const target = deviceIdentityPath(stateDirectory);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(identity)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
  await chmod(target, 0o600);
  return { created: true, identity };
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new WechatCliError("DXC_API_RESPONSE_INVALID");
  }
}

async function checkedJson(response: Response): Promise<unknown> {
  let value: unknown;
  try {
    value = await responseJson(response);
  } catch (error) {
    if (
      !response.ok &&
      error instanceof WechatCliError &&
      error.code === "DXC_API_RESPONSE_INVALID"
    ) {
      throw new WechatCliError(
        "DXC_API_REQUEST_FAILED",
        `DxC API 返回 HTTP ${response.status}，且响应不是可识别的 JSON 错误。请保留该状态码，并核对 CLI 与服务端是否已部署同一发布版本；在草稿创建链路中不要改用新的幂等键重试。`,
        response.status === 429 || response.status >= 500,
        { httpStatus: response.status },
      );
    }
    throw error;
  }
  if (!response.ok) {
    const apiError = apiErrorResponseSchema.safeParse(value);
    if (apiError.success) {
      const guidance =
        apiError.data.error.code === "PUBLISHING_PREVIEW_REQUIRED"
          ? "服务端尚未记录你实际查看过最终预览。请对同一 root 快照运行 preview-refresh --browser system，确认系统浏览器已打开页面后再创建草稿。"
          : apiError.data.error.message;
      const details = apiError.data.error.details;
      const fields: Record<string, string | number | boolean | readonly string[]> = {};
      if (details !== undefined) {
        for (const [key, fieldValue] of Object.entries(details)) {
          if (fieldValue !== undefined) fields[key] = fieldValue;
        }
      }
      if (apiError.data.error.recovery !== undefined) {
        fields["recovery"] = apiError.data.error.recovery;
      }
      if (
        apiError.data.error.code === "DEVICE_REFRESH_CONFLICT" ||
        apiError.data.error.code === "DEVICE_REFRESH_UNAUTHORIZED"
      ) {
        fields["httpStatus"] = response.status;
        fields["recovery"] ??= DEVICE_LOGIN_RECOVERY;
      }
      throw new WechatCliError(
        apiError.data.error.code,
        guidance,
        apiError.data.error.retryable,
        fields,
      );
    }
    throw new WechatCliError(
      "DXC_API_REQUEST_FAILED",
      `DxC API 返回 HTTP ${response.status}，但响应不符合约定错误格式。请保留该状态码，并核对 CLI 与服务端是否已部署同一发布版本；在草稿创建链路中不要改用新的幂等键重试。`,
      response.status === 429 || response.status >= 500,
      { httpStatus: response.status },
    );
  }
  return value;
}

function authorizationHeaders(clientToken: string): Readonly<Record<string, string>> {
  return {
    authorization: `Bearer ${clientToken}`,
  };
}

function secretHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function statusContext(session: StoredCliSession): string {
  return secretHash(JSON.stringify([session.apiBaseUrl, session.deviceToken]));
}

function articleCredential(session: StoredCliSession): string {
  return secretHash(
    JSON.stringify([
      session.apiBaseUrl,
      session.deviceId,
      session.deviceToken,
      session.deviceRefreshToken,
    ]),
  );
}

function articleContext(session: StoredCliSession): string {
  return session.articleLogin?.context ?? statusContext(session);
}

// Only the server-verified continuation of this login may inherit an article target.
// Signing in again (even from the same device) starts with a different context.
function verifiedArticleLogin(
  session: StoredCliSession,
  identity: DeviceSessionStatusResponse["identity"],
  previous: StoredCliSession,
) {
  const owner = secretHash(
    JSON.stringify([session.apiBaseUrl, identity.tenantId, identity.userId, identity.deviceId]),
  );
  if (
    identity.deviceId !== session.deviceId ||
    (previous.articleLogin && previous.articleLogin.owner !== owner)
  )
    throw sessionChanged();
  return { context: articleContext(previous), owner, credential: articleCredential(session) };
}

function bytesHash(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function assertCompleteInlineAssets(
  expected: readonly {
    readonly bytes: Uint8Array;
    readonly logicalPath: string;
    readonly mediaType: "image/jpeg" | "image/png";
  }[],
  actual: readonly {
    readonly logicalPath: string;
    readonly mediaType: "image/jpeg" | "image/png";
    readonly sha256: string;
  }[],
): void {
  const expectedRecords = expected
    .map((asset) => ({
      logicalPath: asset.logicalPath,
      mediaType: asset.mediaType,
      sha256: bytesHash(asset.bytes),
    }))
    .sort((left, right) => left.logicalPath.localeCompare(right.logicalPath, "en"));
  const actualRecords = [...actual].sort((left, right) =>
    left.logicalPath.localeCompare(right.logicalPath, "en"),
  );
  if (JSON.stringify(expectedRecords) !== JSON.stringify(actualRecords)) {
    throw new WechatCliError(
      "DXC_PUBLISHING_INLINE_ASSETS_MISMATCH",
      "正文图片未完整进入不可变快照；已停止创建草稿，请修复图片路径或上传结果后重新预览。",
    );
  }
}

export class WechatCli {
  readonly #fetch: typeof fetch;
  readonly #openExternal: (url: string) => Promise<boolean>;
  readonly #pollIntervalMilliseconds: number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  readonly #stateDirectory: string;

  constructor(dependencies: WechatCliDependencies = {}) {
    const request = dependencies.fetch ?? fetch;
    this.#fetch = (url, init) => request(url, { ...init, redirect: "error" });
    this.#openExternal = dependencies.openExternal ?? defaultOpenExternal;
    this.#pollIntervalMilliseconds =
      dependencies.pollIntervalMilliseconds ?? DEFAULT_POLL_INTERVAL_MS;
    this.#sleep = dependencies.sleep ?? defaultSleep;
    this.#stateDirectory =
      dependencies.stateDirectory ??
      process.env["DXC_SELF_HOST_STATE_DIR"] ??
      path.join(os.homedir(), ".dxc-self-hosted");
  }

  async #authenticatedFetch(
    session: StoredCliSession,
    url: string,
    init: RequestInit = {},
    timeoutMilliseconds = 8_000,
  ): Promise<{ readonly response: Response; readonly session: StoredCliSession }> {
    const request = async (current: StoredCliSession): Promise<Response> => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${current.deviceToken}`);
      const response = await this.#fetch(url, {
        ...init,
        redirect: "error",
        headers,
        signal: AbortSignal.timeout(timeoutMilliseconds),
      });
      if (
        response.ok &&
        (init.method ?? "GET") === "GET" &&
        url === current.apiBaseUrl + "/api/v1/device-sessions/current"
      ) {
        const status = deviceSessionStatusResponseSchema.parse(await checkedJson(response.clone()));
        if (current.deviceId && current.deviceId !== status.identity.deviceId)
          throw sessionChanged();
        if (current.articleLogin) verifiedArticleLogin(current, status.identity, current);
      }
      return response;
    };
    const initial = await request(session);
    if (
      initial.ok &&
      session.deviceRefreshToken !== undefined &&
      session.deviceId === undefined &&
      (init.method ?? "GET") === "GET" &&
      url === `${session.apiBaseUrl}/api/v1/device-sessions/current`
    ) {
      const { identity } = deviceSessionStatusResponseSchema.parse(
        await checkedJson(initial.clone()),
      );
      const recovered = { ...session, deviceId: identity.deviceId };
      await saveSession(this.#stateDirectory, recovered, session);
      return { response: initial, session: recovered };
    }
    if (initial.status !== 401 || session.deviceRefreshToken === undefined) {
      return { response: initial, session };
    }
    if (init.method === "POST" && url === session.apiBaseUrl + "/api/v1/draft-intents")
      throw bindingChanged();
    const refreshed = await this.#refreshSession(session);
    return {
      response: await request(refreshed),
      session: refreshed,
    };
  }

  async #ensureRefreshCredential(session: StoredCliSession): Promise<StoredCliSession> {
    if (session.deviceRefreshToken !== undefined) {
      return session;
    }
    const { created, identity } = await loadOrCreateDeviceIdentity(this.#stateDirectory);
    if (created) {
      throw new WechatCliError("DXC_DEVICE_IDENTITY_MISSING");
    }
    const deviceRefreshToken = randomBytes(32).toString("base64url");
    const refreshTokenHash = secretHash(deviceRefreshToken);
    const status = deviceSessionStatusResponseSchema.parse(
      await checkedJson(
        await this.#fetch(`${session.apiBaseUrl}/api/v1/device-sessions/current`, {
          headers: authorizationHeaders(session.deviceToken),
          signal: AbortSignal.timeout(8_000),
        }),
      ),
    );
    const message = createDeviceRefreshEnrollmentMessage({
      deviceId: status.identity.deviceId,
      deviceRefreshTokenHash: refreshTokenHash,
      deviceSessionTokenHash: secretHash(session.deviceToken),
      installationId: identity.installationId,
      publicKeyFingerprint: identity.publicKeyFingerprint,
    });
    const response = await this.#fetch(
      `${session.apiBaseUrl}/api/v1/device-sessions/current/refresh-credential`,
      {
        body: JSON.stringify({
          refreshTokenHash,
          signature: signDeviceProof(identity.privateKeyPem, message),
        }),
        headers: {
          ...authorizationHeaders(session.deviceToken),
          "content-type": "application/json",
        },
        method: "POST",
        signal: AbortSignal.timeout(8_000),
      },
    );
    deviceSessionStatusResponseSchema.parse(await checkedJson(response));
    const updated: StoredCliSession = {
      apiBaseUrl: session.apiBaseUrl,
      deviceId: status.identity.deviceId,
      deviceRefreshToken,
      deviceToken: session.deviceToken,
    };
    await saveSession(this.#stateDirectory, updated, session);
    return updated;
  }

  async #refreshSession(session: StoredCliSession): Promise<StoredCliSession> {
    if (session.deviceRefreshToken === undefined) {
      throw new WechatCliError("DEVICE_REFRESH_UNAVAILABLE");
    }
    const { created, identity } = await loadOrCreateDeviceIdentity(this.#stateDirectory);
    if (created) {
      throw new WechatCliError("DXC_DEVICE_IDENTITY_MISSING");
    }
    const deviceId = session.deviceId;
    if (deviceId === undefined) {
      throw new WechatCliError(
        "DXC_DEVICE_REFRESH_CONTEXT_MISSING",
        "本机缺少续期所需的设备标识。",
        false,
        { recovery: DEVICE_LOGIN_RECOVERY },
      );
    }
    const latest = await loadSession(this.#stateDirectory);
    const pending =
      session.pendingRefresh ??
      (sameSession(latest, session) ? latest.pendingRefresh : undefined) ??
      deviceRotation(identity, session.apiBaseUrl, deviceId, session.deviceRefreshToken);
    const refreshed: StoredCliSession = {
      apiBaseUrl: session.apiBaseUrl,
      deviceId,
      deviceRefreshToken: pending.nextDeviceRefreshToken,
      deviceToken: pending.nextDeviceToken,
    };
    if (sameSession(latest, refreshed)) return latest;
    if (!sameSession(latest, session)) throw sessionChanged();
    const currentRefreshTokenHash = secretHash(session.deviceRefreshToken);
    const nextDeviceSessionTokenHash = secretHash(pending.nextDeviceToken);
    const nextRefreshTokenHash = secretHash(pending.nextDeviceRefreshToken);
    const response = await this.#fetch(`${session.apiBaseUrl}/api/v1/device-sessions/refresh`, {
      body: JSON.stringify({
        nextDeviceSessionTokenHash,
        nextRefreshTokenHash,
        refreshToken: session.deviceRefreshToken,
        rotationId: pending.rotationId,
        signature: signDeviceProof(
          identity.privateKeyPem,
          createDeviceSessionRefreshMessage({
            currentRefreshTokenHash,
            deviceId,
            installationId: identity.installationId,
            nextDeviceSessionTokenHash,
            nextRefreshTokenHash,
            publicKeyFingerprint: identity.publicKeyFingerprint,
            rotationId: pending.rotationId,
          }),
        ),
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 409) {
      const current = await loadSession(this.#stateDirectory);
      if (sameSession(current, refreshed)) return current;
    }
    const status = deviceSessionStatusResponseSchema.parse(await checkedJson(response));
    if (status.identity.deviceId !== deviceId) throw sessionChanged();
    const renewed = session.articleLogin
      ? { ...refreshed, articleLogin: verifiedArticleLogin(refreshed, status.identity, session) }
      : refreshed;
    await saveSession(this.#stateDirectory, renewed, session);
    return renewed;
  }

  async accounts(
    output: WechatCliOutput,
    json = false,
    forDeletion?: string,
    forDelivery = false,
  ): Promise<readonly (WechatAccount & { bindingVersion?: string; context?: string })[]> {
    let session = await loadSession(this.#stateDirectory);
    if (forDelivery && session.deviceRefreshToken && !session.articleLogin) {
      const current = await this.#authenticatedFetch(
        session,
        session.apiBaseUrl + "/api/v1/device-sessions/current",
      );
      const { identity } = deviceSessionStatusResponseSchema.parse(
        await checkedJson(current.response),
      );
      session = {
        ...current.session,
        articleLogin: verifiedArticleLogin(current.session, identity, current.session),
      };
      await saveSession(this.#stateDirectory, session, current.session);
    }
    if (forDeletion) {
      const { response } = await this.#authenticatedFetch(
        session,
        session.apiBaseUrl + "/api/v1/wechat/accounts/" + encodeURIComponent(forDeletion),
      );
      const { account, bindingVersion } = wechatAccountDetailSchema.parse(
        await checkedJson(response),
      );
      return account.id === forDeletion ? [{ ...account, bindingVersion }] : [];
    }
    const listed = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/wechat/accounts`,
    );
    const result = wechatAccountsResponseSchema.parse(await checkedJson(listed.response));
    if (forDelivery) {
      const context = articleContext(listed.session);
      const verified = [];
      for (const candidate of result.accounts) {
        const detail = await this.#authenticatedFetch(
          listed.session,
          `${listed.session.apiBaseUrl}/api/v1/wechat/accounts/${candidate.id}`,
        );
        const read = wechatAccountDetailSchema.parse(await checkedJson(detail.response));
        if (
          articleContext(detail.session) !== context ||
          JSON.stringify(read.account) !== JSON.stringify(candidate)
        )
          throw bindingChanged();
        verified.push({ ...candidate, bindingVersion: read.bindingVersion, context });
      }
      if (context !== articleContext(await loadSession(this.#stateDirectory)))
        throw bindingChanged();
      return verified;
    }
    if (json) {
      output.writeStdout(`${JSON.stringify(result)}\n`);
    } else {
      for (const account of result.accounts) {
        output.writeStdout(
          `${account.id}\t${account.displayName}\t${account.draftCapability}\t${account.permissions.join(",")}\n`,
        );
      }
    }
    return result.accounts;
  }

  async previewLocalDraft(
    options: WechatDraftLocalPreviewOptions,
    output: WechatCliOutput,
  ): Promise<{
    readonly command: "project.preview" | "wechat.draft.preview-local";
    readonly data: {
      readonly contentHash: string;
      readonly inlineImageCount: number;
      readonly path: string;
      readonly presentation: {
        readonly action: "open-file";
        readonly replaceExisting: true;
        readonly surface: "agent-side-panel";
      };
      readonly templateId: string;
    };
    readonly ok: true;
  }> {
    const prepared = await preparePublishingDraft({
      articleFile: options.articleFile,
      ...(options.assetsDirectory === undefined
        ? {}
        : { assetsDirectory: options.assetsDirectory }),
      ...(options.coverFile === undefined ? {} : { coverFile: options.coverFile }),
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.visualPlanFile === undefined ? {} : { visualPlanFile: options.visualPlanFile }),
    });
    const preview = localVisualPreviewHtml(prepared);
    const outputFile = await safeLocalPreviewOutput({
      outputFile: options.outputFile,
      projectDirectory: options.projectDirectory,
    });
    const protectedInputs = new Set([
      path.resolve(prepared.article.path),
      path.resolve(prepared.cover.path),
      ...prepared.inlineAssets.map((asset) => path.resolve(asset.path)),
      ...(options.visualPlanFile === undefined ? [] : [path.resolve(options.visualPlanFile)]),
    ]);
    if (protectedInputs.has(outputFile)) {
      throw new WechatCliError(
        "DXC_PUBLISHING_LOCAL_PREVIEW_OUTPUT_CONFLICT",
        "本地预览输出不能覆盖正文、视觉计划、封面或正文图片；请使用项目的 .dxc/previews 目录。",
      );
    }
    try {
      await writePrivateBuffer(outputFile, Buffer.from(preview.html, "utf8"));
    } catch {
      throw new WechatCliError(
        "DXC_PUBLISHING_LOCAL_PREVIEW_WRITE_FAILED",
        "无法安全写入本地带图预览，请确认输出目录位于当前内容项目且可写。",
      );
    }
    const result = {
      command: options.resultCommand ?? ("wechat.draft.preview-local" as const),
      data: {
        contentHash: preview.hash,
        inlineImageCount: prepared.inlineAssets.length,
        path: outputFile,
        presentation: {
          action: "open-file" as const,
          replaceExisting: true as const,
          surface: "agent-side-panel" as const,
        },
        templateId: prepared.localRender.templateId,
      },
      ok: true as const,
    };
    output.writeStdout(`${JSON.stringify(result)}\n`);
    writeLocalPreviewBrowserEvent(output, { contentHash: preview.hash, path: outputFile });
    output.writeStderr(
      "本地带图预览已更新；请在 Agent 右侧替换当前文章预览。最终微信模板仍以云端不可变预览为准。\n",
    );
    return result;
  }

  async optimizeDraftImages(
    options: WechatDraftImageOptimizationOptions,
    output: WechatCliOutput,
  ): Promise<Awaited<ReturnType<typeof optimizePublishingImages>>> {
    const result = await optimizePublishingImages(options);
    output.writeStdout(`${JSON.stringify(result)}\n`);
    output.writeStderr(
      result.data.mutations.length === 0
        ? `图片均已符合微信交付体积要求；已复算 ${result.data.unchangedCount} 张图片哈希。\n`
        : `已生成 ${result.data.mutations.length} 张优化派生图并更新视觉计划；本次预览将直接使用派生图，原图未被覆盖。\n`,
    );
    return result;
  }

  async previewDraft(
    options: WechatDraftPreviewOptions,
    output: WechatCliOutput,
  ): Promise<{
    readonly account: WechatAccount;
    readonly presentation: {
      readonly instruction: string;
      readonly surface: "agent-side-panel" | "system-browser";
    };
    readonly preview: PublishingPreviewLink;
    readonly snapshot: PublishingRenderSnapshot;
    readonly warnings?: readonly {
      readonly code: "DXC_PUBLISHING_TEMPLATE_HINT_MISMATCH";
      readonly effectiveTemplateId: string;
      readonly requestedHintTemplateId: string;
    }[];
  }> {
    let session = await loadSession(this.#stateDirectory);
    if (options.loginContext && articleContext(session) !== options.loginContext)
      throw bindingChanged();
    if (options.title !== undefined && options.title.trim().length === 0) {
      throw new WechatCliError(
        "DXC_PUBLISHING_TITLE_TOO_LONG",
        `标题不能为空；请通过 article frontmatter 或 --title 提供不超过 ${WECHAT_TITLE_CHARACTER_LIMIT} 个 Unicode 字符的标题。`,
        false,
        { currentLength: 0, empty: true, max: WECHAT_TITLE_CHARACTER_LIMIT },
      );
    }
    let prepared: Awaited<ReturnType<typeof preparePublishingDraft>>;
    try {
      prepared = await preparePublishingDraft({
        articleFile: options.articleFile,
        allowCapacityRecoveryPreview: true,
        ...(options.templateId === undefined ? {} : { templateId: options.templateId }),
        ...(options.articleSha256 === undefined ? {} : { articleSha256: options.articleSha256 }),
        ...(options.articleSource === undefined ? {} : { articleSource: options.articleSource }),
        ...(options.assetsDirectory === undefined
          ? {}
          : { assetsDirectory: options.assetsDirectory }),
        ...(options.coverFile === undefined ? {} : { coverFile: options.coverFile }),
        ...(options.digest === undefined ? {} : { digest: options.digest }),
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.visualPlanFile === undefined ? {} : { visualPlanFile: options.visualPlanFile }),
        ...(options.visualPlanSha256 === undefined
          ? {}
          : { visualPlanSha256: options.visualPlanSha256 }),
        ...(options.visualPlanSource === undefined
          ? {}
          : { visualPlanSource: options.visualPlanSource }),
      });
    } catch (error) {
      if (
        error instanceof WechatCliError &&
        error.code === "DXC_PUBLISHING_PREFLIGHT_FAILED" &&
        error.fields?.["metadataField"] === "digest"
      ) {
        const currentLength = error.fields["currentLength"];
        const max = error.fields["max"];
        throw new WechatCliError("DXC_PUBLISHING_DIGEST_TOO_LONG", error.guidance, false, {
          ...(typeof currentLength === "number" ? { currentLength } : {}),
          ...(typeof max === "number" ? { max } : {}),
        });
      }
      throw error;
    }
    const finalBundle = prepared.bundle;
    const titleLength = [...finalBundle.title].length;
    if (titleLength === 0 || titleLength > WECHAT_TITLE_CHARACTER_LIMIT) {
      throw new WechatCliError(
        "DXC_PUBLISHING_TITLE_TOO_LONG",
        titleLength === 0
          ? `标题不能为空；请通过 article frontmatter 或 --title 提供不超过 ${WECHAT_TITLE_CHARACTER_LIMIT} 个 Unicode 字符的标题。`
          : `标题为 ${titleLength}/${WECHAT_TITLE_CHARACTER_LIMIT} 个 Unicode 字符；请缩短 article frontmatter 中的 title，或使用 --title 覆盖后重新预览。`,
        false,
        { currentLength: titleLength, empty: titleLength === 0, max: WECHAT_TITLE_CHARACTER_LIMIT },
      );
    }
    const authorLength = wechatAuthorDisplayCharacters(finalBundle.author);
    if (!wechatAuthorFits(finalBundle.author)) {
      throw new WechatCliError(
        "DXC_PUBLISHING_AUTHOR_TOO_LONG",
        `作者为 ${authorLength}/${WECHAT_AUTHOR_CHARACTER_LIMIT} 个微信显示字符（宽度权重 ${wechatAuthorWidthUnits(finalBundle.author)}/16）；请缩短 article frontmatter 中的 author 后重新预览。`,
        false,
        {
          currentLength: authorLength,
          max: WECHAT_AUTHOR_CHARACTER_LIMIT,
          widthUnits: wechatAuthorWidthUnits(finalBundle.author),
        },
      );
    }
    const digestLength = [...finalBundle.digest].length;
    if (digestLength > WECHAT_DIGEST_CHARACTER_LIMIT) {
      throw new WechatCliError(
        "DXC_PUBLISHING_DIGEST_TOO_LONG",
        `摘要为 ${digestLength}/${WECHAT_DIGEST_CHARACTER_LIMIT} 个 Unicode 字符；请缩短 article frontmatter 中的 digest，或使用 --digest 覆盖后重新预览。`,
        false,
        { currentLength: digestLength, max: WECHAT_DIGEST_CHARACTER_LIMIT },
      );
    }
    const accountsResult = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/wechat/accounts`,
    );
    session = accountsResult.session;
    if (options.loginContext && articleContext(session) !== options.loginContext)
      throw bindingChanged();
    const accounts = wechatAccountsResponseSchema.parse(await checkedJson(accountsResult.response));
    const account = accounts.accounts.find((value) => value.id === options.accountId);
    if (
      account === undefined ||
      account.status !== "ACTIVE" ||
      account.draftCapability !== "available" ||
      !account.permissions.includes(11)
    ) {
      throw new WechatCliError("DXC_PUBLISHING_ACCOUNT_UNAVAILABLE");
    }

    const sourceUpload = await this.#uploadPublishingFile(
      session,
      "article-source",
      prepared.article,
    );
    session = sourceUpload.session;
    const coverUpload = await this.#uploadPublishingFile(session, "cover-image", prepared.cover);
    session = coverUpload.session;
    const inlineUploads: Array<{ readonly logicalPath: string; readonly uploadId: string }> = [];
    for (const inlineAsset of prepared.inlineAssets) {
      const uploaded = await this.#uploadPublishingFile(session, "inline-image", inlineAsset);
      session = uploaded.session;
      inlineUploads.push({
        logicalPath: inlineAsset.logicalPath,
        uploadId: uploaded.id,
      });
    }

    const articleResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/articles`,
      {
        body: JSON.stringify({
          coverCrop1To1: prepared.coverCrop.picCrop1To1,
          coverCrop235To1: prepared.coverCrop.picCrop235To1,
          coverUploadId: coverUpload.id,
          inlineAssets: inlineUploads,
          sourceUploadId: sourceUpload.id,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    session = articleResponse.session;
    const article = publishingArticleSchema.parse(await checkedJson(articleResponse.response));
    assertCompleteInlineAssets(prepared.inlineAssets, article.inlineAssets);

    const finalTemplateId =
      options.templateId ?? prepared.bundle.templateHint ?? WECHAT_TEMPLATE_ID;
    const snapshotResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/articles/${encodeURIComponent(article.id)}/render-snapshots`,
      {
        body: JSON.stringify({
          accountId: options.accountId,
          ...(options.delivery
            ? { delivery: options.delivery, bindingVersion: options.bindingVersion }
            : {}),
          templateId: finalTemplateId,
          ...(options.title === undefined ? {} : { title: options.title.trim() }),
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    session = snapshotResponse.session;
    const snapshot = publishingRenderSnapshotSchema.parse(
      await checkedJson(snapshotResponse.response),
    );
    if (
      !sameDeliveryScope(snapshot.delivery, options.delivery) ||
      (options.delivery && snapshot.bindingVersion !== options.bindingVersion)
    )
      throw bindingChanged();
    assertCompleteInlineAssets(prepared.inlineAssets, snapshot.inlineAssets);
    if (!snapshot.preflight.ok && !isWechatCapacityOnlyFailure(snapshot.preflight)) {
      const errorCodes = snapshot.preflight.errors.map((error) => error.code);
      throw new WechatCliError(
        "DXC_PUBLISHING_CLOUD_PREFLIGHT_FAILED",
        `云端最终模板预检未通过：${snapshot.preflight.errors
          .map((error) => `${error.code}（${error.message}）`)
          .join("；")}`,
        false,
        { errorCodes },
      );
    }
    if (snapshot.templateId !== finalTemplateId) {
      throw new WechatCliError(
        "DXC_PUBLISHING_TEMPLATE_HINT_MISMATCH",
        "云端没有绑定预览前确定的最终模板；本次未生成可确认预览。",
        false,
      );
    }

    const previewResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/render-snapshots/${encodeURIComponent(snapshot.id)}/preview-links`,
      {
        body: JSON.stringify({ snapshotHash: snapshot.snapshotHash }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    const preview = publishingPreviewLinkSchema.parse(await checkedJson(previewResponse.response));
    const browserMode = options.browserMode ?? "agent";
    const result = {
      account,
      presentation: {
        dataTransit: "self-host-to-local-device" as const,
        executionLocation: "local-device" as const,
        instruction: isWechatCapacityOnlyFailure(snapshot.preflight)
          ? "当前模板的实际 HTML 容量超限，尚不能创建草稿；请在预览页选择较轻模板，或由作者决定精简内容。"
          : browserMode === "agent"
            ? "请在右侧内置浏览器查看预览；宿主不支持时回退系统默认浏览器。"
            : "请在系统默认浏览器查看预览。",
        surface:
          browserMode === "agent" ? ("agent-side-panel" as const) : ("system-browser" as const),
      },
      preview,
      snapshot,
    };
    output.writeStdout(`${JSON.stringify(result)}\n`);
    const previewSecondsRemaining =
      preview.expiresInSeconds ??
      Math.max(0, Math.floor((Date.parse(preview.expiresAt) - Date.now()) / 1000));
    output.writeStderr(
      `预览将在 ${previewSecondsRemaining} 秒后失效；快照本身不变，过期后可重建短时链接。\n`,
    );
    const coverDescription = {
      "article-frontmatter": "文章声明的内容封面",
      "assets-directory": "视觉阶段准备的内容封面",
      "explicit-file": "显式指定的内容封面",
      "visual-plan": "视觉计划确认的内容封面",
    }[prepared.coverMode];
    output.writeStderr(
      `封面：${coverDescription}；正文图片：${prepared.inlineAssets.length} 张（其中从指定素材目录采集 ${prepared.collectedInlineCount} 张）。\n`,
    );
    output.writeStderr("预览已准备好；不要在对话中发送短时链接。\n");
    await presentDraftPreview(output, this.#openExternal, preview, browserMode);
    return result;
  }

  async refreshDraftPreview(
    options: WechatDraftPreviewRefreshOptions,
    output: WechatCliOutput,
  ): Promise<PublishingPreviewLink> {
    const session = await loadSession(this.#stateDirectory);
    const { response } = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/render-snapshots/${encodeURIComponent(options.snapshotId)}/preview-links`,
      {
        body: JSON.stringify({ snapshotHash: options.snapshotHash }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    const preview = publishingPreviewLinkSchema.parse(await checkedJson(response));
    output.writeStdout(`${JSON.stringify({ preview, snapshotId: options.snapshotId })}\n`);
    const secondsRemaining =
      preview.expiresInSeconds ??
      Math.max(0, Math.floor((Date.parse(preview.expiresAt) - Date.now()) / 1000));
    output.writeStderr(`已为同一个不可变快照重建预览链接，将在 ${secondsRemaining} 秒后失效。\n`);
    await presentDraftPreview(output, this.#openExternal, preview, options.browserMode ?? "agent");
    return preview;
  }

  async draftPreviewStatus(
    options: WechatDraftPreviewStatusOptions,
    output: WechatCliOutput,
  ): Promise<WechatDraftPreviewSelectionState> {
    const session = await loadSession(this.#stateDirectory);
    const { response } = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/render-snapshots/${encodeURIComponent(options.snapshotId)}/preview-state?snapshotHash=${encodeURIComponent(options.snapshotHash)}`,
    );
    const parsedState = publishingPreviewSelectionStateSchema.parse(await checkedJson(response));
    const state = {
      ...parsedState,
      templateName: getWechatTemplate(parsedState.templateId).name,
    };
    output.writeStdout(`${JSON.stringify({ previewState: state })}\n`);
    output.writeStderr(
      state.viewed
        ? `当前最终模板：${state.templateId}；选择修订 ${state.selectionRevision} 已成功打开。\n`
        : `当前最终模板：${state.templateId}；选择修订 ${state.selectionRevision} 尚未成功打开，不能确认创建草稿。\n`,
    );
    return state;
  }

  async createDraft(
    options: WechatDraftCreateOptions,
    output: WechatCliOutput,
  ): Promise<PublishingDraftIntentResponse> {
    if (!options.confirmed) {
      throw new WechatCliError(
        "DXC_DRAFT_CONFIRMATION_REQUIRED",
        "请先查看不可变预览并确认目标公众号，然后在同一命令中增加 --confirm。",
      );
    }
    let session = await loadSession(this.#stateDirectory);
    if (options.loginContext && articleContext(session) !== options.loginContext)
      throw bindingChanged();
    const approvalRequest = createPublishingApprovalRequestSchema.parse({
      accountId: options.accountId,
      confirmed: true,
      selectedSnapshotHash: options.selectedSnapshotHash,
      selectedSnapshotId: options.selectedSnapshotId,
      selectionRevision: options.selectionRevision,
      snapshotHash: options.snapshotHash,
      templateId: options.templateId,
    });
    const approvalResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/render-snapshots/${encodeURIComponent(options.snapshotId)}/approvals`,
      {
        body: JSON.stringify(approvalRequest),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    session = approvalResponse.session;
    const approval = publishingApprovalSchema.parse(await checkedJson(approvalResponse.response));
    assertApprovalMatchesRequest(approval, options);
    if (
      options.loginContext &&
      (articleContext(session) !== options.loginContext ||
        articleContext(await loadSession(this.#stateDirectory)) !== options.loginContext)
    )
      throw bindingChanged();
    await options.beforeSubmit?.();
    const intentResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents`,
      {
        body: JSON.stringify({ approvalId: approval.id, delivery: options.delivery }),
        headers: {
          "content-type": "application/json",
          "idempotency-key": options.idempotencyKey,
        },
        method: "POST",
      },
    );
    const result = publishingDraftIntentResponseSchema.parse(
      await checkedJson(intentResponse.response),
    );
    output.writeStdout(
      `${JSON.stringify({ approval, intent: userFacingDraftIntent(result.intent) })}\n`,
    );
    const progress = result.intent.progress;
    output.writeStderr(
      `${progress.label}：${progress.message}${progress.nextAction.length > 0 ? ` ${progress.nextAction}` : ""}${
        progress.pollAfterSeconds === null
          ? "\n"
          : ` 建议 ${progress.pollAfterSeconds} 秒后再次查看处理进度。\n`
      }`,
    );
    return result;
  }

  async updateDraft(
    options: WechatDraftUpdateOptions,
    output: WechatCliOutput,
  ): Promise<PublishingDraftIntentResponse> {
    if (!options.confirmed) {
      throw new WechatCliError(
        "DXC_DRAFT_CONFIRMATION_REQUIRED",
        "请先查看不可变预览并明确选择覆盖原草稿，然后增加 --confirm。",
      );
    }
    let session = await loadSession(this.#stateDirectory);
    if (options.loginContext && articleContext(session) !== options.loginContext)
      throw bindingChanged();
    const approvalResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/render-snapshots/${encodeURIComponent(options.snapshotId)}/approvals`,
      {
        body: JSON.stringify(
          createPublishingApprovalRequestSchema.parse({
            accountId: options.accountId,
            confirmed: true,
            selectedSnapshotHash: options.selectedSnapshotHash,
            selectedSnapshotId: options.selectedSnapshotId,
            selectionRevision: options.selectionRevision,
            snapshotHash: options.snapshotHash,
            templateId: options.templateId,
          }),
        ),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    session = approvalResponse.session;
    const approval = publishingApprovalSchema.parse(await checkedJson(approvalResponse.response));
    assertApprovalMatchesRequest(approval, options);
    if (
      options.loginContext &&
      (articleContext(session) !== options.loginContext ||
        articleContext(await loadSession(this.#stateDirectory)) !== options.loginContext)
    )
      throw bindingChanged();
    await options.beforeSubmit?.();
    const intentResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents`,
      {
        body: JSON.stringify({
          approvalId: approval.id,
          operation: "UPDATE",
          delivery: options.delivery,
          targetIntentId: options.targetIntentId,
        }),
        headers: {
          "content-type": "application/json",
          "idempotency-key": options.idempotencyKey,
        },
        method: "POST",
      },
    );
    const result = publishingDraftIntentResponseSchema.parse(
      await checkedJson(intentResponse.response),
    );
    output.writeStdout(`${JSON.stringify({ intent: userFacingDraftIntent(result.intent) })}\n`);
    return result;
  }

  async deleteDraft(
    options: WechatDraftDeleteOptions,
    output: WechatCliOutput,
  ): Promise<PublishingDraftIntentResponse> {
    if (!options.confirmed) {
      throw new WechatCliError(
        "DXC_DRAFT_DELETE_CONFIRMATION_REQUIRED",
        "删除微信公众号草稿不可恢复；请确认结构化结果中的精确目标后再增加 --confirm。",
      );
    }
    const session = await loadSession(this.#stateDirectory);
    if (options.loginContext && articleContext(session) !== options.loginContext)
      throw bindingChanged();
    const { response } = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents`,
      {
        body: JSON.stringify({
          deleteBindingVersion: options.deleteBindingVersion,
          operation: "DELETE",
          delivery: options.delivery,
          targetIntentId: options.targetIntentId,
        }),
        headers: {
          "content-type": "application/json",
          "idempotency-key": options.idempotencyKey,
        },
        method: "POST",
      },
    );
    const result = publishingDraftIntentResponseSchema.parse(await checkedJson(response));
    output.writeStdout(`${JSON.stringify({ intent: userFacingDraftIntent(result.intent) })}\n`);
    return result;
  }

  async retryFailedDraft(
    options: WechatDraftSafeRetryOptions,
    output: WechatCliOutput,
  ): Promise<PublishingDraftIntentResponse> {
    let session = await loadSession(this.#stateDirectory);
    const previousResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents/${encodeURIComponent(options.previousIntentId)}`,
    );
    session = previousResponse.session;
    const previous = publishingDraftIntentResponseSchema.parse(
      await checkedJson(previousResponse.response),
    ).intent;
    if (previous.status !== "FAILED") {
      throw new WechatCliError(
        "DXC_DRAFT_RETRY_NOT_SAFE",
        "服务端未证明原意图在微信副作用发生前失败，禁止重试。",
      );
    }
    const retryResponse = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents`,
      {
        body: JSON.stringify({
          approvalId: previous.approvalId,
          operation: previous.operation,
          delivery: previous.delivery,
          previousIntentId: previous.id,
          ...(previous.targetIntentId === undefined
            ? {}
            : { targetIntentId: previous.targetIntentId }),
        }),
        headers: {
          "content-type": "application/json",
          "idempotency-key": options.idempotencyKey,
        },
        method: "POST",
      },
    );
    const result = publishingDraftIntentResponseSchema.parse(
      await checkedJson(retryResponse.response),
    );
    output.writeStdout(`${JSON.stringify({ intent: userFacingDraftIntent(result.intent) })}\n`);
    return result;
  }

  async publishingDraftByKey(key: string): Promise<PublishingDraftIntentResponse> {
    const session = await loadSession(this.#stateDirectory);
    const { response } = await this.#authenticatedFetch(
      session,
      session.apiBaseUrl + "/api/v1/draft-intents/by-key",
      { headers: { "idempotency-key": key }, redirect: "error" },
    );
    return publishingDraftIntentResponseSchema.parse(await checkedJson(response));
  }

  async publishingDraftStatus(
    intentId: string,
    output: WechatCliOutput,
  ): Promise<PublishingDraftIntentResponse> {
    const session = await loadSession(this.#stateDirectory);
    const { response } = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents/${encodeURIComponent(intentId)}`,
    );
    const result = publishingDraftIntentResponseSchema.parse(await checkedJson(response));
    output.writeStdout(`${JSON.stringify({ intent: userFacingDraftIntent(result.intent) })}\n`);
    const progress = result.intent.progress;
    output.writeStderr(
      `${progress.label}：${progress.message} ${progress.nextAction}${
        progress.pollAfterSeconds === null
          ? "\n"
          : `；建议 ${progress.pollAfterSeconds} 秒后再次查询。\n`
      }`,
    );
    return result;
  }

  async publishingDraftDiagnostics(
    intentId: string,
    output: WechatCliOutput,
  ): Promise<PublishingDraftAttentionDiagnostics> {
    const session = await loadSession(this.#stateDirectory);
    const { response } = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents/${encodeURIComponent(intentId)}/diagnostics`,
    );
    const result = publishingDraftAttentionDiagnosticsSchema.parse(await checkedJson(response));
    output.writeStdout(`${JSON.stringify({ diagnostics: result })}\n`);
    return result;
  }

  async reverifyDraft(
    intentId: string,
    output: WechatCliOutput,
  ): Promise<PublishingDraftIntentResponse> {
    const session = await loadSession(this.#stateDirectory);
    const { response } = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/draft-intents/${encodeURIComponent(intentId)}/reverify`,
      { method: "POST" },
    );
    const result = publishingDraftIntentResponseSchema.parse(await checkedJson(response));
    output.writeStderr("正在重新回读微信草稿；不会再次调用 draft/add。\n");
    return result;
  }

  async #uploadPublishingFile(
    session: StoredCliSession,
    kind: "article-source" | "cover-image" | "inline-image",
    input: PublishingInput,
  ): Promise<{ readonly id: string; readonly session: StoredCliSession }> {
    const mediaType = publishingMediaType(input.path, kind);
    const created = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/uploads`,
      {
        body: JSON.stringify({
          fileName: path.basename(input.path),
          kind,
          mediaType,
          sha256: bytesHash(input.bytes),
          size: input.bytes.byteLength,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
    const upload = publishingUploadSessionSchema.parse(await checkedJson(created.response));
    const uploadUrl = new URL(upload.uploadUrl);
    if (uploadUrl.origin !== new URL(created.session.apiBaseUrl).origin) {
      throw new WechatCliError("DXC_PUBLISHING_UPLOAD_URL_INVALID");
    }
    const completed = await this.#authenticatedFetch(
      created.session,
      upload.uploadUrl,
      {
        body: input.bytes,
        headers: { "content-type": "application/octet-stream" },
        method: "PUT",
      },
      30_000,
    );
    publishingUploadReceiptSchema.parse(await checkedJson(completed.response));
    return {
      id: upload.id,
      session: completed.session,
    };
  }

  async #pairSelfHost(
    baseUrl: string,
    options: WechatConnectOptions,
    output: WechatCliOutput,
  ): Promise<void> {
    const binding = await this.#createDeviceBinding(baseUrl, output);
    const response = await this.#fetch(`${baseUrl}/api/v1/self-host/pairing`, {
      headers: authorizationHeaders(binding.bindingToken),
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    const pairing = selfHostPairingStartResponseSchema.parse(await checkedJson(response));
    const url = new URL(pairing.authorizationUrl);
    if (url.origin !== new URL(baseUrl).origin || !url.pathname.startsWith("/self-host/pair/")) {
      throw new WechatCliError(
        "DXC_SELF_HOST_PAIRING_URL_INVALID",
        "自托管服务返回的配对地址无效。",
        false,
        { recovery: "核对实例的公开地址配置后重新连接。" },
      );
    }
    if (options.noOpen === true) {
      writeAgentBrowserEvent(output, {
        expiresAt: pairing.expiresAt,
        kind: "self-host-pairing",
        url: url.href,
      });
    } else if (!(await this.#openExternal(url.href))) {
      output.writeStderr(`请打开配对页面并输入实例配对码：${url.href}
`);
    }
    output.writeStderr("请在配对页面批准此设备后继续。\n");
    const deadline = Math.min(
      Date.now() + options.timeoutSeconds * 1000,
      Date.parse(pairing.expiresAt),
    );
    while (Date.now() < deadline) {
      const statusResponse = await this.#fetch(`${baseUrl}/api/v1/device-sessions/current`, {
        headers: authorizationHeaders(binding.deviceSessionToken),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (statusResponse.status !== 401) {
        const status = deviceSessionStatusResponseSchema.parse(await checkedJson(statusResponse));
        await saveSession(this.#stateDirectory, {
          apiBaseUrl: baseUrl,
          deviceId: status.identity.deviceId,
          deviceToken: binding.deviceSessionToken,
          deviceRefreshToken: binding.deviceRefreshToken,
        });
        return;
      }
      await this.#sleep(this.#pollIntervalMilliseconds);
    }
    throw new WechatCliError("DXC_SELF_HOST_PAIRING_EXPIRED", "未在有效期内完成设备配对。", false, {
      recovery: "由管理员生成新的配对码后重新连接设备。",
    });
  }

  async setup(options: WechatConnectOptions, output: WechatCliOutput): Promise<void> {
    const previous = await loadSessionForConnect(this.#stateDirectory);
    const baseUrl = apiBaseUrl(
      options.server ?? process.env["DXC_SELF_HOST_URL"] ?? previous?.apiBaseUrl,
    );
    let hasSession = false;
    try {
      const existing = await loadSession(this.#stateDirectory);
      if (existing.apiBaseUrl === baseUrl) {
        const { response } = await this.#authenticatedFetch(
          existing,
          `${baseUrl}/api/v1/device-sessions/current`,
        );
        if (response.ok) {
          deviceSessionStatusResponseSchema.parse(await checkedJson(response));
          await this.#ensureRefreshCredential(existing);
          hasSession = true;
        } else if (response.status !== 401) {
          await checkedJson(response);
        }
      }
    } catch (error) {
      if (
        !(error instanceof WechatCliError) ||
        (error.code !== "DXC_WECHAT_NOT_CONNECTED" &&
          error.code !== "DEVICE_REFRESH_UNAUTHORIZED" &&
          error.code !== "DEVICE_SESSION_UNAUTHORIZED")
      ) {
        throw error;
      }
    }
    if (!hasSession) {
      await this.#pairSelfHost(baseUrl, options, output);
    }
    const accounts = await this.accounts(output);
    const activeAccounts = accounts.filter((account) => account.status === "ACTIVE");
    if (activeAccounts.length === 0) {
      throw new WechatCliError(
        "DXC_PUBLISHING_ACCOUNT_UNAVAILABLE",
        "自托管实例没有可用的公众号。",
        false,
        { recovery: "由实例管理员核对公众号配置后再次连接。" },
      );
    } else {
      output.writeStdout(
        `DxC 已连接自托管实例，当前共有 ${activeAccounts.length} 个有效绑定公众号。\n`,
      );
    }
  }

  async logout(output: WechatCliOutput): Promise<void> {
    const session = await loadSessionForConnect(this.#stateDirectory);
    if (!session) {
      output.writeStdout("当前设备已退出。\n");
      return;
    }
    let current = session;
    let stage = "revoke";
    let inactive: boolean;
    try {
      inactive = !(await this.#revokeSession(current, output));
      // A lost rotation response can leave the previous credential on disk.
      if (inactive && current.deviceRefreshToken && current.deviceId) {
        stage = "refresh";
        try {
          current = await this.#refreshSession(current);
        } catch (error) {
          if (!(
            error instanceof WechatCliError &&
            error.code === "DEVICE_REFRESH_UNAUTHORIZED" &&
            error.fields?.["httpStatus"] === 401 &&
            !error.retryable
          ))
            throw error;
          reportDeviceFailure(output, "auth.logout", stage, error, 401);
        }
        if (current !== session) {
          stage = "revoke-renewed";
          inactive = !(await this.#revokeSession(current, output));
        }
      }
      stage = "clear-local";
      const target = sessionPath(this.#stateDirectory);
      await withLocalWrites([target], async () => {
        const latest = await loadSessionForConnect(this.#stateDirectory);
        if (!latest) return;
        if (!sameSession(latest, current)) throw sessionChanged();
        await rm(target, { force: true });
      });
    } catch (error) {
      reportDeviceFailure(output, "auth.logout", stage, error);
      throw error;
    }
    output.writeStdout(
      inactive
        ? "当前设备登录已失效，已清理本机登录。\n"
        : "当前设备已退出；设备私钥仍保留用于后续重新绑定。\n",
    );
  }

  async #revokeSession(session: StoredCliSession, output: WechatCliOutput): Promise<boolean> {
    const response = await this.#fetch(`${session.apiBaseUrl}/api/v1/device-sessions/current`, {
      method: "DELETE",
      headers: authorizationHeaders(session.deviceToken),
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status !== 204) {
      try {
        await checkedJson(response);
        throw new WechatCliError("DXC_API_RESPONSE_INVALID", "服务端未确认退出。");
      } catch (error) {
        if (!(
          response.status === 401 &&
          error instanceof WechatCliError &&
          error.code === "DEVICE_SESSION_UNAUTHORIZED" &&
          !error.retryable
        ))
          throw error;
        reportDeviceFailure(output, "auth.logout", "revoke", error, response.status);
      }
    }
    return response.status === 204;
  }

  async status(): Promise<DeviceSessionStatusResponse> {
    const session = await loadSession(this.#stateDirectory);
    const { response } = await this.#authenticatedFetch(
      session,
      `${session.apiBaseUrl}/api/v1/device-sessions/current`,
    );
    return deviceSessionStatusResponseSchema.parse(await checkedJson(response));
  }

  async #createDeviceBinding(
    baseUrl: string,
    output: WechatCliOutput,
    deadline?: AbortSignal,
  ): Promise<{
    readonly bindingSessionId: string;
    readonly bindingToken: string;
    readonly deviceRefreshToken: string;
    readonly deviceSessionToken: string;
  }> {
    const { created, identity } = await loadOrCreateDeviceIdentity(this.#stateDirectory);
    if (created) {
      output.writeStderr("已生成本机设备密钥；当前宿主使用仅本用户可读的 0600 文件保存私钥。\n");
    }
    deadline?.throwIfAborted();
    const createResponse = await this.#fetch(`${baseUrl}/api/v1/device-binding-sessions`, {
      body: JSON.stringify({
        deviceName: identity.deviceName,
        installationId: identity.installationId,
        publicKeyPem: identity.publicKeyPem,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
      redirect: "error",
      signal: deadline ?? AbortSignal.timeout(8_000),
    });
    const binding = createDeviceBindingSessionResponseSchema.parse(
      await checkedJson(createResponse),
    );
    deadline?.throwIfAborted();
    const deviceSessionToken = randomBytes(32).toString("base64url");
    const deviceRefreshToken = randomBytes(32).toString("base64url");
    const deviceSessionTokenHash = createHash("sha256")
      .update(deviceSessionToken, "utf8")
      .digest("hex");
    const deviceRefreshTokenHash = createHash("sha256")
      .update(deviceRefreshToken, "utf8")
      .digest("hex");
    const message = createDeviceProofMessage({
      bindingSessionId: binding.id,
      challenge: binding.challenge,
      deviceRefreshTokenHash,
      deviceSessionTokenHash,
      installationId: identity.installationId,
      publicKeyFingerprint: identity.publicKeyFingerprint,
    });
    const proofResponse = await this.#fetch(
      `${baseUrl}/api/v1/device-binding-sessions/${binding.id}/proof`,
      {
        body: JSON.stringify({
          challenge: binding.challenge,
          deviceRefreshTokenHash,
          deviceSessionTokenHash,
          signature: signDeviceProof(identity.privateKeyPem, message),
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
        redirect: "error",
        signal: deadline ?? AbortSignal.timeout(8_000),
      },
    );
    const proof = proveDeviceBindingSessionResponseSchema.parse(await checkedJson(proofResponse));
    return {
      bindingSessionId: binding.id,
      bindingToken: proof.bindingToken,
      deviceRefreshToken,
      deviceSessionToken,
    };
  }
}
