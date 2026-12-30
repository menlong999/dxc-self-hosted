import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  CONTENT_WORKFLOW_COVER_ASPECT_RATIO,
  CONTENT_WORKFLOW_COVER_ASPECT_RATIO_TOLERANCE,
  publishingDigestSchema,
  publishingTitleSchema,
  publishingApprovalSchema,
  publishingArticleSchema,
  publishingDraftAttentionDiagnosticsSchema,
  publishingDraftIntentResponseSchema,
  publishingPreviewLinkSchema,
  publishingPreviewSelectionStateSchema,
  publishingRenderSnapshotSchema,
  type PublishingDeliveryScope,
  draftSelectionIdentity,
  verifiedDraftContent,
  matchesPublishingBinding,
  type LegacyPreviewScope,
  sameDeliveryScope,
  wechatAccountLabel,
  canWriteWechatDraft,
  publishingUploadReceiptSchema,
  publishingUploadSessionSchema,
  type CreatePublishingApprovalRequest,
  type CreatePublishingArticleRequest,
  type CreatePublishingDraftIntentRequest,
  type CreatePublishingPreviewLinkRequest,
  type CreatePublishingRenderSnapshotRequest,
  type CreatePublishingUploadRequest,
  type PublishingApproval,
  type PublishingArticle,
  type PublishingDraftAttentionDiagnostics,
  type PublishingDraftIntentResponse,
  type PublishingPreviewLink,
  type PublishingPreviewSelectionState,
  type PublishingRenderSnapshot,
  type PublishingUploadReceipt,
  type PublishingUploadSession,
  type WechatTemplateId,
  type WechatAccount,
  wechatAuthorFits,
} from "@dxc/contracts";
import type { ObjectStorage, StoredObject } from "@dxc/object-storage";
import {
  ArticleDocumentValidationError,
  applyPublishingTitle,
  getWechatTemplate,
  isSafeLogicalAssetPath,
  isWechatCapacityOnlyFailure,
  listWechatTemplates,
  parseArticleDocument,
  renderWechatArticle,
  rewriteWechatAssetSources,
} from "@dxc/renderer-wechat";

import { hashSecret } from "../wechat/crypto.js";
import type { IdentityService } from "../identity/service.js";
import type {
  CreatePublishingSnapshotRecord,
  PublishingStore,
  StoredPublishingDraftIntent,
  StoredPublishingArticle,
  StoredPublishingPreview,
  StoredPublishingSnapshot,
  StoredPublishingUpload,
} from "./model.js";
import { PublishingStoreConflictError } from "./model.js";

const UPLOAD_LIFETIME_MS = 15 * 60 * 1000;
const PREVIEW_LIFETIME_MS = 30 * 60 * 1000;
const MAXIMUM_ARTICLE_BYTES = 512 * 1024;
const MAXIMUM_COVER_BYTES = 5 * 1024 * 1024;
const MAXIMUM_INLINE_IMAGE_BYTES = 1024 * 1024 - 1;
const MAXIMUM_HTML_BYTES = 2 * 1024 * 1024;
const MINIMUM_COVER_WIDTH = 300;
const MINIMUM_COVER_HEIGHT = 128;
const MAXIMUM_COVER_DIMENSION = 12_000;
const PREVIEW_TEMPLATE_AUTO_SUBMIT_SCRIPT =
  'const select=document.querySelector("[data-template-select]");let submitting=false;select?.addEventListener("change",()=>{const form=select.form;if(form===null||submitting)return;submitting=true;select.setAttribute("aria-disabled","true");form.setAttribute("aria-busy","true");document.querySelector("[data-template-status]")?.removeAttribute("hidden");form.requestSubmit();});';

export const PUBLISHING_PREVIEW_SCRIPT_CSP_SOURCE = `'sha256-${createHash("sha256")
  .update(PREVIEW_TEMPLATE_AUTO_SUBMIT_SCRIPT, "utf8")
  .digest("base64")}'`;

type PublishingIdentity = Pick<
  Awaited<ReturnType<IdentityService["resolveDeviceSession"]>>,
  "tenantId" | "userId"
>;
type VersionedAccount = WechatAccount & { readonly bindingVersion: string };
function bindingChanged(reason = "Authorization version no longer matches"): PublishingError {
  return new PublishingError(
    "WECHAT_BINDING_STALE",
    409,
    { reason },
    "公众号已停用或授权发生变化，旧预览和确认已失效。",
    "请核对原公众号，重新生成并查看预览后再确认。",
  );
}
type SnapshotRenderInput = (
  | {
      readonly delivery?: PublishingDeliveryScope;
      readonly accountId: string;
      readonly bindingVersion: string;
      readonly legacyPreview?: never;
    }
  | {
      readonly legacyPreview: LegacyPreviewScope;
      readonly delivery?: never;
      readonly accountId?: never;
      readonly bindingVersion?: never;
    }
) & {
  readonly templateId?: WechatTemplateId;
  readonly title?: string;
};

export class PublishingError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: string,
    readonly statusCode: number,
    retryable: boolean | { reason: string; cause?: unknown } = false,
    readonly guidance?: string,
    readonly recovery?: string,
  ) {
    super(
      typeof retryable === "boolean" ? code : retryable.reason,
      typeof retryable === "boolean" ? undefined : retryable,
    );
    this.retryable = retryable === true;
    this.name = "PublishingError";
  }
}

export const PREVIEW_REOPEN_INSTRUCTION =
  "回到制作这篇文章的原对话，发送“重新打开这篇文章的最终预览”。";

function previewNotFound(reason: string): PublishingError {
  return new PublishingError(
    "PUBLISHING_PREVIEW_NOT_FOUND",
    404,
    { reason },
    "此链接无法打开文章预览。",
    PREVIEW_REOPEN_INSTRUCTION,
  );
}

function snapshotPreflightError(snapshot: StoredPublishingSnapshot): PublishingError {
  return new PublishingError(
    "PUBLISHING_SNAPSHOT_NOT_APPROVABLE",
    409,
    false,
    `当前模板「${getWechatTemplate(snapshot.templateId).name}」不能创建草稿：${snapshot.preflight.errors.map((issue) => issue.message).join("；")}。草稿尚未创建。`,
    isWechatCapacityOnlyFailure(snapshot.preflight)
      ? "请在预览页选择其他模板并查看新预览，再明确确认创建草稿。"
      : "请按提示修正文章或素材，重新生成预览并确认。",
  );
}

export interface PublishingAccountStore {
  listAccounts(tenantId: string): Promise<readonly VersionedAccount[]>;
}

function secret(): string {
  return randomBytes(32).toString("base64url");
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalHash(value: Readonly<Record<string, unknown>>): string {
  const sorted = Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
  );
  return sha256(JSON.stringify(sorted));
}

function deterministicUuid(namespace: string, values: readonly string[]): string {
  const bytes = createHash("sha256")
    .update(`${namespace}\n${values.join("\n")}`, "utf8")
    .digest()
    .subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function assertSnapshotCoverCrop(
  value: StoredPublishingSnapshot,
): asserts value is StoredPublishingSnapshot & {
  readonly coverCrop1To1: string;
  readonly coverCrop235To1: "0_0_1_1";
} {
  if (value.coverCrop1To1 === undefined || value.coverCrop235To1 === undefined) {
    throw new PublishingError("PUBLISHING_SNAPSHOT_STALE", 409);
  }
}

function toSnapshot(value: StoredPublishingSnapshot): PublishingRenderSnapshot {
  assertSnapshotCoverCrop(value);
  return publishingRenderSnapshotSchema.parse({
    ...(value.delivery ? { delivery: value.delivery, bindingVersion: value.bindingVersion } : {}),
    articleId: value.articleId,
    assetManifestHash: value.assetManifestHash,
    author: value.author,
    commentsEnabled: value.commentsEnabled,
    coverCrop1To1: value.coverCrop1To1,
    coverCrop235To1: value.coverCrop235To1,
    coverHash: value.coverHash,
    createdAt: value.createdAt.toISOString(),
    digest: value.digest,
    htmlHash: value.htmlHash,
    id: value.id,
    inlineAssets: value.inlineAssets.map(({ logicalPath, mediaType, sha256: hash }) => ({
      logicalPath,
      mediaType,
      sha256: hash,
    })),
    preflight: value.preflight,
    rendererVersion: value.rendererVersion,
    snapshotHash: value.snapshotHash,
    sourceHash: value.sourceHash,
    templateId: value.templateId,
    title: value.title,
  });
}

function toApproval(
  value: Awaited<ReturnType<PublishingStore["createApproval"]>>,
  rootSnapshot: StoredPublishingSnapshot,
  selectedSnapshot: StoredPublishingSnapshot,
): PublishingApproval {
  return publishingApprovalSchema.parse({
    accountId: value.accountId,
    confirmedAt: value.confirmedAt.toISOString(),
    id: value.id,
    rootSnapshotHash: rootSnapshot.snapshotHash,
    rootSnapshotId: rootSnapshot.id,
    selectedSnapshotHash: value.selectedSnapshotHash,
    selectedSnapshotId: value.selectedSnapshotId,
    templateId: selectedSnapshot.templateId,
  });
}

const RETRY_SAFE_FAILURE_CODES = new Set([
  "SNAPSHOT_HTML_INVALID",
  "SNAPSHOT_OBJECT_INVALID",
  "SNAPSHOT_STALE",
  "WECHAT_COVER_ASSET_LOOKUP_FAILED",
  "WECHAT_COMPONENT_TICKET_UNAVAILABLE",
  "WECHAT_PERMISSION_MISSING",
  "WECHAT_TOKEN_UNAVAILABLE",
]);

export function publishingDraftRetryIsSafe(
  value: Pick<StoredPublishingDraftIntent, "errorCode" | "status">,
): boolean {
  return (
    value.status === "FAILED" &&
    value.errorCode !== undefined &&
    RETRY_SAFE_FAILURE_CODES.has(value.errorCode)
  );
}

export function publishingDraftProgress(
  status: StoredPublishingDraftIntent["status"],
  errorCode?: string,
  verification?: StoredPublishingDraftIntent["verification"],
  errorMessage?: string,
  operation: StoredPublishingDraftIntent["operation"] = "CREATE",
): {
  readonly label: string;
  readonly message: string;
  readonly nextAction: string;
  readonly pollAfterSeconds: number | null;
  readonly terminal: boolean;
} {
  if (
    errorMessage !== undefined &&
    (status === "ASSET_UPLOAD_UNVERIFIED" || status === "CREATED_UNVERIFIED" || status === "FAILED")
  ) {
    return {
      ...publishingDraftProgress(status, errorCode, verification, undefined, operation),
      message: errorMessage,
    };
  }
  switch (status) {
    case "QUEUED":
      return {
        label: "等待处理",
        message:
          operation === "DELETE"
            ? "草稿删除请求已收到，系统会按顺序处理，请勿重复提交。"
            : operation === "UPDATE"
              ? "草稿覆盖请求已收到，系统会按顺序处理，请勿重复提交。"
              : "草稿创建请求已收到，系统会按顺序处理，请勿重复提交。",
        nextAction: "请稍候，系统会继续处理。",
        pollAfterSeconds: 2,
        terminal: false,
      };
    case "PREPARING":
      return {
        label: "准备中",
        message: "系统正在核对文章预览和公众号授权。",
        nextAction: "无需操作，请稍候。",
        pollAfterSeconds: 2,
        terminal: false,
      };
    case "UPLOADING_ASSETS":
      return {
        label: "正在上传图片",
        message: "系统正在把封面和正文图片安全地交给微信。",
        nextAction: "请勿重复创建草稿。",
        pollAfterSeconds: 3,
        terminal: false,
      };
    case "CREATING_DRAFT":
      return {
        label:
          operation === "DELETE"
            ? "正在删除草稿"
            : operation === "UPDATE"
              ? "正在覆盖草稿"
              : "正在创建草稿",
        message:
          operation === "DELETE"
            ? "系统正在删除已明确选择的微信公众号草稿；删除不可恢复。"
            : operation === "UPDATE"
              ? "图片已经准备好，系统正在覆盖同一份微信公众号草稿。"
              : "图片已经准备好，系统正在创建微信公众号草稿。",
        nextAction: "请勿重复提交。",
        pollAfterSeconds: 3,
        terminal: false,
      };
    case "VERIFYING":
      return {
        label: "正在核验草稿",
        message: "微信已返回结果，系统正在核对标题、摘要和正文。",
        nextAction: "无需操作，请稍候。",
        pollAfterSeconds: 2,
        terminal: false,
      };
    case "SUCCEEDED":
      return {
        label: "已完成",
        message:
          operation === "DELETE"
            ? "目标微信草稿已删除，删除不可恢复。"
            : operation === "UPDATE"
              ? "同一份微信草稿已覆盖，封面、标题、作者、摘要和正文核验通过。"
              : "微信草稿已创建，封面、标题、作者、摘要和正文核验通过。",
        nextAction: operation === "DELETE" ? "无需操作。" : "可以前往微信公众号后台查看草稿。",
        pollAfterSeconds: null,
        terminal: true,
      };
    case "ASSET_UPLOAD_UNVERIFIED":
      return {
        label: "需要人工核对",
        message: "系统无法确认图片是否已被微信接受；草稿尚未创建，已停止自动重试。",
        nextAction: "请先核对微信公众号后台的素材，再让 Agent 根据诊断信息继续处理。",
        pollAfterSeconds: null,
        terminal: true,
      };
    case "CREATED_UNVERIFIED":
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_COVER_MISMATCH") {
        return {
          label: "草稿封面待核验",
          message: "微信草稿已创建，但回读封面与提交封面不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对草稿封面；不要重新创建草稿。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_TITLE_MISMATCH") {
        return {
          label: "草稿标题待核验",
          message: "微信草稿已创建，但回读标题与提交标题不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对草稿标题，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_AUTHOR_MISMATCH") {
        return {
          label: "草稿作者待核验",
          message: "微信草稿已创建，但回读作者与提交作者不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对草稿作者，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_DIGEST_MISMATCH") {
        return {
          label: "草稿摘要待核验",
          message: "微信草稿已创建，但回读摘要与提交摘要不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对草稿摘要，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH") {
        const paths = (verification?.imageMismatches ?? [])
          .flatMap((mismatch) => (mismatch.logicalPath === undefined ? [] : [mismatch.logicalPath]))
          .filter((value, index, values) => values.indexOf(value) === index)
          .map((value) => (value.length <= 60 ? value : `${value.slice(0, 59)}…`))
          .slice(0, 3);
        const subject = paths.length === 0 ? "正文图片" : `以下正文图片：${paths.join("、")}`;
        return {
          label: "草稿图片待核验",
          message: `微信草稿已创建，但${subject}的回读引用与提交素材不一致；系统未自动重新创建草稿。`,
          nextAction: "请在微信公众号后台核对正文图片是否正确，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_IMAGE_COUNT_MISMATCH") {
        return {
          label: "草稿图片数量待核验",
          message: "微信草稿已创建，但正文图片数量与提交内容不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对正文图片数量，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_IMAGE_ORDER_MISMATCH") {
        return {
          label: "草稿图片顺序待核验",
          message: "微信草稿已创建，但正文图片顺序与提交内容不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对正文图片顺序，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_TEXT_MISMATCH") {
        return {
          label: "草稿正文待核验",
          message: "微信草稿已创建，但正文文本与提交内容不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对正文文本，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_VERIFICATION_CONTENT_STRUCTURE_MISMATCH") {
        return {
          label: "草稿正文结构待核验",
          message: "微信草稿已创建，但回读正文结构或样式与提交内容不一致；系统未自动重新创建草稿。",
          nextAction: "请在微信公众号后台核对正文结构和样式，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_READBACK_FAILED") {
        return {
          label: "草稿回读失败",
          message: "微信草稿创建结果已返回，但系统无法读回草稿内容进行核验。",
          nextAction: "请在微信公众号后台核对是否出现草稿；不要重新创建草稿。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      if (errorCode === "WECHAT_DRAFT_CREATE_RESULT_UNKNOWN") {
        return {
          label: "草稿创建结果待核对",
          message: "创建草稿时未获得可确认的微信结果；为避免重复草稿，系统已停止自动重试。",
          nextAction: "请在微信公众号后台核对是否出现草稿，再把结果告诉 Agent。",
          pollAfterSeconds: null,
          terminal: true,
        };
      }
      return {
        label: "草稿待核验",
        message: "草稿创建后未能通过完整核验；系统已停止自动重试，避免重复草稿。",
        nextAction: "请在微信公众号后台核对草稿，再把结果告诉 Agent。",
        pollAfterSeconds: null,
        terminal: true,
      };
    case "FAILED":
      return {
        label: "未完成",
        message: "草稿没有创建成功。",
        nextAction: "请让 Agent 根据诊断信息处理；确认可以安全重试后再发起新任务。",
        pollAfterSeconds: null,
        terminal: true,
      };
  }
}

function toDraftIntent(value: StoredPublishingDraftIntent): PublishingDraftIntentResponse {
  const progress =
    value.status === "CREATED_UNVERIFIED" && value.reverifyRequestedAt !== undefined
      ? {
          label: "等待重新核验",
          message: "只读重新核验已排队，系统将重新读取现有草稿。",
          nextAction: "无需操作，请稍候；系统不会重新创建草稿。",
          pollAfterSeconds: 2,
          terminal: false,
        }
      : publishingDraftProgress(
          value.status,
          value.errorCode,
          value.verification,
          value.errorMessage,
          value.operation,
        );
  return publishingDraftIntentResponseSchema.parse({
    intent: {
      ...(value.delivery ? { delivery: value.delivery, bindingVersion: value.bindingVersion } : {}),
      accountId: value.accountId,
      approvalId: value.approvalId,
      createdAt: value.createdAt.toISOString(),
      ...(value.errorCode === undefined ? {} : { errorCode: value.errorCode }),
      id: value.id,
      ...(value.mediaId === undefined ? {} : { mediaId: value.mediaId }),
      operation: value.operation,
      progress,
      snapshotHash: value.snapshotHash,
      status: value.status,
      ...(value.targetIntentId === undefined ? {} : { targetIntentId: value.targetIntentId }),
      updatedAt: value.updatedAt.toISOString(),
      ...(value.verification === undefined
        ? {}
        : {
            verification: {
              authorMatched: value.verification.authorMatched,
              contentMatched: value.verification.contentMatched,
              digestMatched: value.verification.digestMatched,
              titleMatched: value.verification.titleMatched,
            },
          }),
    },
  });
}

function draftAttentionReason(
  value: StoredPublishingDraftIntent,
): PublishingDraftAttentionDiagnostics["reason"] {
  const code = value.errorCode ?? "";
  const progress = publishingDraftProgress(
    value.status,
    value.errorCode,
    value.verification,
    value.errorMessage,
    value.operation,
  );
  const result = (
    phase: PublishingDraftAttentionDiagnostics["reason"]["phase"],
    message: string,
    nextAction: string,
    recoveryKind: PublishingDraftAttentionDiagnostics["reason"]["recoveryKind"] = publishingDraftRetryIsSafe(
      value,
    )
      ? "retry-same"
      : value.status === "CREATED_UNVERIFIED" && value.mediaId !== undefined
        ? "reverify"
        : "stop",
  ): PublishingDraftAttentionDiagnostics["reason"] => ({
    draftEffect:
      value.status === "SUCCEEDED" || value.status === "VERIFYING"
        ? "exists"
        : value.status === "CREATING_DRAFT" || value.status === "CREATED_UNVERIFIED"
          ? "may-exist"
          : "not-created",
    message: value.errorMessage ?? message,
    nextAction,
    phase,
    recoveryKind,
    retryAllowed: publishingDraftRetryIsSafe(value),
  });
  if (value.status === "SUCCEEDED") {
    return result("verification", progress.message, progress.nextAction);
  }
  if (code === "WECHAT_BINDING_STALE") {
    return value.status === "CREATED_UNVERIFIED"
      ? result(
          "verification",
          "公众号授权已变化，草稿结果待核验。",
          "请由管理员核对微信草稿箱，禁止重发。",
          "stop",
        )
      : result(
          "preparation",
          "公众号已停用或重新授权，本次草稿操作已停止。",
          "核对原公众号，重新预览并确认。",
          "revise-input",
        );
  }
  if (code === "SNAPSHOT_STALE") {
    return result(
      "preparation",
      "不可变预览已失效或与交付请求不一致，微信草稿尚未创建。",
      "重新生成并查看预览，确认后再创建草稿。",
    );
  }
  if (code === "WECHAT_API_REJECTED_45110") {
    return result(
      "draft-create",
      "微信明确拒绝了当前作者署名，草稿没有创建。",
      "缩短或移除作者署名，重新查看并确认新的最终预览。",
      "revise-input",
    );
  }
  if (
    code === "WECHAT_DELIVERY_HTML_CHARACTER_LIMIT_EXCEEDED" ||
    code === "WECHAT_DELIVERY_HTML_BYTE_LIMIT_EXCEEDED"
  ) {
    return result(
      "preparation",
      code === "WECHAT_DELIVERY_HTML_CHARACTER_LIMIT_EXCEEDED"
        ? "正文图片替换后的最终 HTML 超过微信少于 2 万字符的限制，草稿请求没有发送。"
        : "正文图片替换后的最终 HTML 超过微信小于 1 MiB 的限制，草稿请求没有发送。",
      "缩短正文，重新生成并查看不可变预览，重新确认后创建新的草稿任务。",
      "revise-input",
    );
  }
  if (code === "WECHAT_REQUEST_INVALID") {
    return result(
      "preparation",
      "微信公众号草稿请求未通过本地参数校验，请求没有发送给微信。",
      "按错误详情核对标题、作者、摘要、最终正文长度、封面 MediaID 和裁切坐标；修改后重新生成预览并重新确认。",
      "revise-input",
    );
  }
  if (
    code === "SNAPSHOT_OBJECT_INVALID" ||
    code === "SNAPSHOT_HTML_INVALID" ||
    code === "SNAPSHOT_INLINE_OBJECT_INVALID"
  ) {
    return result(
      "preparation",
      "预览对应的正文或图片对象缺失、损坏或哈希不一致，微信草稿尚未创建。",
      "重新生成预览；如果仍失败，请保留 intentId 交给 DxC 排查存储完整性。",
    );
  }
  if (code === "WECHAT_PERMISSION_MISSING") {
    return result(
      "preparation",
      "目标公众号未处于有效授权状态，或缺少素材管理权限，微信草稿尚未创建。",
      "重新授权公众号并确认素材管理权限后再试。",
    );
  }
  if (code.includes("TOKEN") || code.includes("COMPONENT_TICKET")) {
    return result(
      "preparation",
      "公众号授权令牌或第三方平台票据当前不可用，微信草稿尚未创建。",
      "修复公众号授权状态后再试；无需在微信后台查找草稿。",
    );
  }
  if (code.startsWith("WECHAT_DRAFT_VERIFICATION_")) {
    return result("verification", progress.message, progress.nextAction);
  }
  if (code === "WECHAT_COVER_ASSET_LOOKUP_FAILED") {
    return result(
      "preparation",
      "DxC 无法查询可复用的封面回执，系统尚未向微信上传图片或创建草稿。",
      "修复封面回执存储后，可通过安全重试入口重新处理。",
    );
  }
  if (code === "WECHAT_COVER_ASSET_STORE_FAILED") {
    return result(
      "asset-upload",
      "微信已返回封面上传成功，但 DxC 未能持久化封面回执；系统未创建草稿，也未自动重复上传封面。",
      "保留 intentId 交给 DxC 恢复已保存的封面回执；不要直接重复上传或创建草稿。",
    );
  }
  if (value.status === "ASSET_UPLOAD_UNVERIFIED") {
    const role = code.includes("INLINE") ? "正文图片" : code.includes("COVER") ? "封面" : "图片";
    return result(
      "asset-upload",
      `${role}上传请求的结果无法确认；系统已在创建草稿前停止。`,
      `先在微信公众号素材库核对${role}，不要直接重复上传或创建草稿。`,
    );
  }
  if (code === "WECHAT_INLINE_IMAGE_UPLOAD_UNAVAILABLE") {
    return result(
      "asset-upload",
      "当前微信适配器不支持正文图片上传，微信草稿尚未创建。",
      "修复正文图片上传能力后，使用安全重试入口重新处理。",
    );
  }
  if (code === "WECHAT_INLINE_IMAGE_URL_INVALID") {
    return result(
      "asset-upload",
      "微信返回了不可用的正文图片地址，系统已在创建草稿前停止。",
      "保留 intentId 交给 DxC 排查微信图片上传回执。",
    );
  }
  if (code.includes("COVER") || code.includes("INLINE_IMAGE_UPLOAD")) {
    return result(
      "asset-upload",
      "图片上传被微信明确拒绝或未完成，微信草稿尚未创建。",
      "根据 errorCode 修复图片格式、大小或微信接口问题后，再使用安全重试入口。",
    );
  }
  if (code.includes("DRAFT_DELETE")) {
    return result(
      "draft-create",
      "删除草稿的外部结果无法确认；系统已停止自动重试。",
      "请在微信公众号草稿箱核对精确目标；确认结果前不要再次删除。",
    );
  }
  if (code.includes("DRAFT_UPDATE")) {
    return result(
      "draft-create",
      "覆盖草稿的外部结果无法确认；系统已停止自动重试。",
      "优先只读回读同一草稿；确认结果前不要再次覆盖或新建。",
    );
  }
  if (code.includes("DRAFT_CREATE") || code === "WORKER_INTERRUPTED_AFTER_DRAFT_BOUNDARY") {
    if (code === "WORKER_INTERRUPTED_AFTER_DRAFT_BOUNDARY" && value.operation !== "CREATE") {
      return result(
        "draft-create",
        value.operation === "DELETE"
          ? "删除草稿时处理进程中断，外部结果无法确认；系统已停止自动重试。"
          : "覆盖草稿时处理进程中断，外部结果无法确认；系统已停止自动重试。",
        value.operation === "DELETE"
          ? "请核对精确目标；确认结果前不要再次删除。"
          : "请只读核对同一草稿；确认结果前不要再次覆盖或新建。",
      );
    }
    return result(
      "draft-create",
      "创建草稿的外部结果无法确认；系统已停止自动重试以避免重复草稿。",
      "先在微信公众号草稿箱核对是否已有草稿；不要重新调用创建草稿。",
    );
  }
  if (code.includes("READBACK") || code.includes("REVERIFY")) {
    return result(
      "draft-readback",
      "草稿已有 mediaId，但微信回读失败或缺少可安全复核的预期数据。",
      "优先使用只读重新核验；不可用时再到微信公众号草稿箱人工核对。",
    );
  }
  if (code.startsWith("WORKER_INTERRUPTED_")) {
    return result(
      code.includes("ASSET") ? "asset-upload" : "preparation",
      "处理进程在外部副作用边界附近中断，系统已按最保守状态停止自动推进。",
      "根据当前状态核对素材库或草稿箱；在确认结果前不要重复创建草稿。",
    );
  }
  return result("unknown", progress.message, progress.nextAction);
}

function draftAttentionDiagnostics(
  value: StoredPublishingDraftIntent,
  snapshot?: StoredPublishingSnapshot,
): PublishingDraftAttentionDiagnostics {
  const verification = value.verification;
  const soleLegacyAsset =
    snapshot?.inlineAssets.length === 1 ? snapshot.inlineAssets[0] : undefined;
  const imageMismatches =
    verification?.imageMismatches ??
    (verification?.firstDifference === "image-identity" && soleLegacyAsset !== undefined
      ? [
          {
            expectedIndex: 0,
            kind: "identity" as const,
            logicalPath: soleLegacyAsset.logicalPath,
          },
        ]
      : []);
  return publishingDraftAttentionDiagnosticsSchema.parse({
    ...(value.errorCode === undefined ? {} : { errorCode: value.errorCode }),
    ...(value.delivery &&
    snapshot &&
    snapshot.userId === value.userId &&
    snapshot.snapshotHash === value.snapshotHash
      ? { articleTitle: snapshot.title }
      : {}),
    intentId: value.id,
    reason: draftAttentionReason(value),
    status: value.status,
    ...(verification === undefined
      ? {}
      : {
          verification: {
            authorMatched: verification.authorMatched,
            coverMatched: verification.coverMatched ?? null,
            contentMatched: verification.contentMatched,
            digestMatched: verification.digestMatched,
            ...(verification.firstDifference === undefined
              ? {}
              : { firstDifference: verification.firstDifference }),
            imageMismatches: [
              ...(verification.coverMatched === false
                ? [{ kind: "identity" as const, role: "cover" as const }]
                : []),
              ...imageMismatches.map((mismatch) => ({
                ...mismatch,
                role: "inline-image" as const,
              })),
            ],
            titleMatched: verification.titleMatched,
          },
        }),
  });
}

function activeDraftAccount(
  accounts: readonly VersionedAccount[],
  accountId: string,
): VersionedAccount {
  const account = accounts.find((value) => value.id === accountId);
  if (account === undefined || !canWriteWechatDraft(account)) {
    throw new PublishingError(
      "PUBLISHING_ACCOUNT_UNAVAILABLE",
      409,
      {
        reason: !account
          ? "Account not bound"
          : account.status !== "ACTIVE"
            ? "Inactive authorization"
            : !account.permissions.includes(11)
              ? "Draft permission missing"
              : "Draft capability unavailable",
      },
      "当前公众号没有可用的草稿权限。",
      "请由管理员核对当前公众号的授权。",
    );
  }
  return account;
}

function sourceText(object: StoredObject): string {
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(object.bytes);
  } catch {
    throw new PublishingError("PUBLISHING_ARTICLE_ENCODING_INVALID", 400);
  }
  if (value.includes("\u0000") || value.trim().length === 0) {
    throw new PublishingError("PUBLISHING_ARTICLE_INVALID", 400);
  }
  return value;
}

function pngDimensions(
  bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
  if (bytes.byteLength < 24) {
    return undefined;
  }
  const signature = Buffer.from(bytes.subarray(0, 8)).toString("hex");
  if (signature !== "89504e470d0a1a0a") {
    return undefined;
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    height: view.readUInt32BE(20),
    width: view.readUInt32BE(16),
  };
}

function jpegDimensions(
  bytes: Uint8Array,
): { readonly height: number; readonly width: number } | undefined {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 4 || view.readUInt16BE(0) !== 0xffd8) {
    return undefined;
  }
  const startOfFrameMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);
  let offset = 2;
  while (offset + 8 < view.byteLength) {
    if (view.readUInt8(offset) !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = view.readUInt8(offset + 1);
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (marker === 0x00 || marker === 0xff) {
      offset += 1;
      continue;
    }
    const segmentLength = view.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + segmentLength + 2 > view.byteLength) {
      return undefined;
    }
    if (startOfFrameMarkers.has(marker)) {
      return {
        height: view.readUInt16BE(offset + 5),
        width: view.readUInt16BE(offset + 7),
      };
    }
    offset += segmentLength + 2;
  }
  return undefined;
}

function coverDimensions(
  mediaType: StoredPublishingUpload["mediaType"],
  bytes: Uint8Array,
): { readonly height: number; readonly width: number } {
  const dimensions =
    mediaType === "image/png"
      ? pngDimensions(bytes)
      : mediaType === "image/jpeg"
        ? jpegDimensions(bytes)
        : undefined;
  if (
    dimensions === undefined ||
    dimensions.width < MINIMUM_COVER_WIDTH ||
    dimensions.height < MINIMUM_COVER_HEIGHT ||
    dimensions.width > MAXIMUM_COVER_DIMENSION ||
    dimensions.height > MAXIMUM_COVER_DIMENSION
  ) {
    throw new PublishingError("PUBLISHING_COVER_IMAGE_INVALID", 400);
  }
  return dimensions;
}

function assertCoverCropCoordinates(
  dimensions: { readonly height: number; readonly width: number },
  crop: string,
): void {
  const coordinates = crop.split("_").map(Number);
  const [x1, y1, x2, y2] = coordinates;
  const expectedWidth = dimensions.height / dimensions.width;
  if (
    Math.abs(dimensions.width / dimensions.height - CONTENT_WORKFLOW_COVER_ASPECT_RATIO) >
      CONTENT_WORKFLOW_COVER_ASPECT_RATIO_TOLERANCE ||
    x1 === undefined ||
    y1 === undefined ||
    x2 === undefined ||
    y2 === undefined ||
    y1 !== 0 ||
    y2 !== 1 ||
    Math.abs(x2 - x1 - expectedWidth) > 0.000_002
  ) {
    throw new PublishingError("PUBLISHING_COVER_CROP_INVALID", 400);
  }
}

function inlineImageDimensions(
  mediaType: StoredPublishingUpload["mediaType"],
  bytes: Uint8Array,
): { readonly height: number; readonly width: number } {
  const dimensions =
    mediaType === "image/png"
      ? pngDimensions(bytes)
      : mediaType === "image/jpeg"
        ? jpegDimensions(bytes)
        : undefined;
  if (
    dimensions === undefined ||
    dimensions.width <= 0 ||
    dimensions.height <= 0 ||
    dimensions.width > MAXIMUM_COVER_DIMENSION ||
    dimensions.height > MAXIMUM_COVER_DIMENSION
  ) {
    throw new PublishingError("PUBLISHING_INLINE_IMAGE_INVALID", 400);
  }
  return dimensions;
}

function requireUploaded(
  upload: StoredPublishingUpload | undefined,
  kind: StoredPublishingUpload["kind"],
  now: Date,
): StoredPublishingUpload {
  if (
    upload === undefined ||
    upload.kind !== kind ||
    upload.status !== "UPLOADED" ||
    upload.expiresAt.getTime() <= now.getTime()
  ) {
    throw new PublishingError("PUBLISHING_UPLOAD_UNAVAILABLE", 409);
  }
  return upload;
}

export class PublishingService {
  readonly #accounts: PublishingAccountStore;
  readonly #identity: IdentityService;
  readonly #now: () => Date;
  readonly #objects: ObjectStorage;
  readonly #publicBaseUrl: string;
  readonly #store: PublishingStore;

  constructor(input: {
    readonly accounts: PublishingAccountStore;
    readonly identity: IdentityService;
    readonly now?: () => Date;
    readonly objects: ObjectStorage;
    readonly publicBaseUrl: string;
    readonly store: PublishingStore;
  }) {
    this.#accounts = input.accounts;
    this.#identity = input.identity;
    this.#now = input.now ?? (() => new Date());
    this.#objects = input.objects;
    this.#publicBaseUrl = input.publicBaseUrl;
    this.#store = input.store;
  }

  close(): Promise<void> {
    return this.#store.close();
  }

  async createUpload(
    token: string,
    input: CreatePublishingUploadRequest,
  ): Promise<PublishingUploadSession> {
    const context = await this.#identity.resolveDeviceSession(token);
    const now = this.#now();
    const id = randomUUID();
    const uploadToken = secret();
    const expiresAt = new Date(now.getTime() + UPLOAD_LIFETIME_MS);
    await this.#store.createUpload({
      createdAt: now,
      expiresAt,
      fileName: input.fileName,
      id,
      kind: input.kind,
      mediaType: input.mediaType,
      objectKey: `tenants/${context.tenantId}/uploads/${id}`,
      sha256: input.sha256,
      size: input.size,
      tenantId: context.tenantId,
      tokenHash: hashSecret(uploadToken),
      userId: context.userId,
    });
    const url = new URL(`/api/v1/uploads/${id}/content`, this.#publicBaseUrl);
    url.searchParams.set("token", uploadToken);
    return publishingUploadSessionSchema.parse({
      expiresAt: expiresAt.toISOString(),
      id,
      kind: input.kind,
      uploadUrl: url.toString(),
    });
  }

  async completeUpload(
    deviceToken: string,
    id: string,
    uploadToken: string,
    bytes: Uint8Array,
  ): Promise<PublishingUploadReceipt> {
    const context = await this.#identity.resolveDeviceSession(deviceToken);
    const upload = await this.#store.findUpload(context.tenantId, context.userId, id);
    const now = this.#now();
    if (upload === undefined)
      throw new PublishingError("PUBLISHING_UPLOAD_UNAUTHORIZED", 401, {
        reason: "Upload not found for principal",
      });
    if (upload.tokenHash !== hashSecret(uploadToken))
      throw new PublishingError("PUBLISHING_UPLOAD_UNAUTHORIZED", 401, {
        reason: "Upload credential mismatch",
      });
    if (upload.expiresAt.getTime() <= now.getTime())
      throw new PublishingError("PUBLISHING_UPLOAD_UNAUTHORIZED", 401, {
        reason: "Upload expired",
      });
    if (bytes.byteLength !== upload.size)
      throw new PublishingError("PUBLISHING_UPLOAD_HASH_MISMATCH", 400, {
        reason: `Upload size mismatch: expected ${upload.size} bytes, received ${bytes.byteLength}`,
      });
    if (sha256(bytes) !== upload.sha256)
      throw new PublishingError("PUBLISHING_UPLOAD_HASH_MISMATCH", 400, {
        reason: "Upload SHA-256 mismatch",
      });
    if (upload.status !== "UPLOADED") {
      await this.#objects.putObject({
        bytes,
        contentType: upload.mediaType,
        key: upload.objectKey,
      });
      if (
        !(await this.#store.markUploadComplete(
          context.tenantId,
          context.userId,
          id,
          upload.tokenHash,
          now,
        ))
      ) {
        throw new PublishingError("PUBLISHING_UPLOAD_CONFLICT", 409);
      }
    }
    return publishingUploadReceiptSchema.parse({
      id,
      sha256: upload.sha256,
      size: upload.size,
      status: "UPLOADED",
    });
  }

  async createArticle(
    token: string,
    input: CreatePublishingArticleRequest,
  ): Promise<PublishingArticle> {
    const context = await this.#identity.resolveDeviceSession(token);
    const now = this.#now();
    const requestedInlineAssets = input.inlineAssets ?? [];
    const [sourceUploadValue, coverUploadValue, ...inlineUploadValues] =
      await this.#store.findUploads(context.tenantId, context.userId, [
        input.sourceUploadId,
        input.coverUploadId,
        ...requestedInlineAssets.map((asset) => asset.uploadId),
      ]);
    const sourceUpload = requireUploaded(sourceUploadValue, "article-source", now);
    const coverUpload = requireUploaded(coverUploadValue, "cover-image", now);
    const inlineUploads = inlineUploadValues.map((upload) =>
      requireUploaded(upload, "inline-image", now),
    );
    const [source, cover, inlineObjects] = await Promise.all([
      this.#objects.getObject(sourceUpload.objectKey, MAXIMUM_ARTICLE_BYTES),
      this.#objects.getObject(coverUpload.objectKey, MAXIMUM_COVER_BYTES),
      Promise.all(
        inlineUploads.map((upload) =>
          this.#objects.getObject(upload.objectKey, MAXIMUM_INLINE_IMAGE_BYTES),
        ),
      ),
    ]);
    if (
      source === undefined ||
      cover === undefined ||
      inlineObjects.some((object) => object === undefined)
    ) {
      throw new PublishingError("PUBLISHING_UPLOAD_OBJECT_MISSING", 409);
    }
    let bundle;
    try {
      bundle = parseArticleDocument(sourceText(source));
    } catch (error) {
      if (error instanceof ArticleDocumentValidationError) {
        throw new PublishingError("PUBLISHING_ARTICLE_INVALID", 400);
      }
      throw error;
    }
    const declaredInlinePaths = bundle.assets
      .filter((asset) => asset.role === "inline")
      .map((asset) => asset.logicalPath);
    const suppliedInlinePaths = requestedInlineAssets.map((asset) => asset.logicalPath);
    if (
      declaredInlinePaths.length !== suppliedInlinePaths.length ||
      declaredInlinePaths.some(
        (logicalPath, index) =>
          logicalPath !== suppliedInlinePaths[index] || !isSafeLogicalAssetPath(logicalPath),
      )
    ) {
      throw new PublishingError("PUBLISHING_INLINE_ASSET_MANIFEST_INVALID", 400);
    }
    const dimensions = coverDimensions(coverUpload.mediaType, cover.bytes);
    assertCoverCropCoordinates(dimensions, input.coverCrop1To1);
    const inlineAssets = requestedInlineAssets.map((asset, index) => {
      const upload = inlineUploads[index];
      const object = inlineObjects[index];
      if (upload === undefined || object === undefined) {
        throw new PublishingError("PUBLISHING_UPLOAD_OBJECT_MISSING", 409);
      }
      inlineImageDimensions(upload.mediaType, object.bytes);
      return {
        bytes: object.bytes,
        logicalPath: asset.logicalPath,
        mediaType: upload.mediaType as "image/jpeg" | "image/png",
        sha256: upload.sha256,
      };
    });
    const assetManifestHash = canonicalHash({
      coverCrop1To1: input.coverCrop1To1,
      coverCrop235To1: input.coverCrop235To1,
      coverHash: coverUpload.sha256,
      coverMediaType: coverUpload.mediaType,
      inlineAssets: inlineAssets.map(({ logicalPath, mediaType, sha256: hash }) => ({
        logicalPath,
        mediaType,
        sha256: hash,
      })),
    });
    const articleId = deterministicUuid("dxc-publishing-article@1", [
      context.tenantId,
      sourceUpload.sha256,
      assetManifestHash,
    ]);
    const coverExtension = coverUpload.mediaType === "image/png" ? "png" : "jpg";
    const sourceObjectKey = `tenants/${context.tenantId}/articles/${articleId}/source.md`;
    const coverObjectKey = `tenants/${context.tenantId}/articles/${articleId}/cover.${coverExtension}`;
    const storedInlineAssets = inlineAssets.map((asset, index) => ({
      logicalPath: asset.logicalPath,
      mediaType: asset.mediaType,
      objectKey: `tenants/${context.tenantId}/articles/${articleId}/inline/${String(index).padStart(2, "0")}-${asset.sha256.slice(0, 16)}.${asset.mediaType === "image/png" ? "png" : "jpg"}`,
      sha256: asset.sha256,
    }));
    await Promise.all([
      this.#objects.putObject({
        bytes: source.bytes,
        contentType: sourceUpload.mediaType,
        key: sourceObjectKey,
      }),
      this.#objects.putObject({
        bytes: cover.bytes,
        contentType: coverUpload.mediaType,
        key: coverObjectKey,
      }),
      ...storedInlineAssets.map((asset, index) =>
        this.#objects.putObject({
          bytes: inlineAssets[index]?.bytes ?? new Uint8Array(),
          contentType: asset.mediaType,
          key: asset.objectKey,
        }),
      ),
    ]);
    const article = await this.#store.createArticle({
      assetManifestHash,
      coverCrop1To1: input.coverCrop1To1,
      coverCrop235To1: input.coverCrop235To1,
      coverHash: coverUpload.sha256,
      coverHeight: dimensions.height,
      coverMediaType: coverUpload.mediaType as "image/jpeg" | "image/png",
      coverObjectKey,
      coverWidth: dimensions.width,
      createdAt: now,
      id: articleId,
      inlineAssets: storedInlineAssets,
      sourceHash: sourceUpload.sha256,
      sourceMediaType: sourceUpload.mediaType as "text/markdown" | "text/plain",
      sourceObjectKey,
      tenantId: context.tenantId,
      userId: context.userId,
    });
    return publishingArticleSchema.parse({
      cover: {
        height: article.coverHeight,
        mediaType: article.coverMediaType,
        width: article.coverWidth,
      },
      coverCrop1To1: article.coverCrop1To1,
      coverCrop235To1: article.coverCrop235To1,
      coverHash: article.coverHash,
      createdAt: article.createdAt.toISOString(),
      id: article.id,
      inlineAssets: article.inlineAssets.map(({ logicalPath, mediaType, sha256: hash }) => ({
        logicalPath,
        mediaType,
        sha256: hash,
      })),
      sourceHash: article.sourceHash,
    });
  }

  async #draftTarget(
    owner: PublishingIdentity,
    id: string,
    projectId?: string,
    accountId?: string,
  ) {
    const target = await this.#store.findDraftIntent(owner.tenantId, id);
    const reject = (reason: string): never => {
      throw new PublishingError("PUBLISHING_DRAFT_TARGET_NOT_AVAILABLE", 409, { reason });
    };
    if (!target) return reject("Draft target missing in tenant");
    if (target.userId !== owner.userId) return reject("Draft target owner mismatch");
    if (accountId && target.accountId !== accountId) return reject("Draft target account mismatch");
    if (target.operation === "DELETE") return reject("Deletion is not a draft target");
    if (target.status !== "SUCCEEDED") return reject("Draft target has not succeeded");
    if (!target.mediaId) return reject("Draft target media receipt missing");
    if (target.delivery && target.delivery.projectId !== projectId)
      return reject("Draft target project mismatch");
    if (projectId) await this.#assertArticleTarget(target, projectId);
    return target;
  }

  async #assertArticleTarget(target: StoredPublishingDraftIntent, projectId: string) {
    const reject = (reason: string): never => {
      throw new PublishingError("PUBLISHING_DRAFT_TARGET_NOT_AVAILABLE", 409, { reason });
    };
    if (!verifiedDraftContent(target.verification)) reject("Draft readback evidence incomplete");
    if (target.delivery) return;
    // Legacy keys included the project, root and selected snapshots. Never infer it from a title.
    const approval = await this.#store.findApproval(
      target.tenantId,
      target.userId,
      target.approvalId,
    );
    if (
      !approval?.rootSnapshotId ||
      approval.previewSelectionRevision === undefined ||
      approval.accountId !== target.accountId ||
      approval.selectedSnapshotHash !== target.snapshotHash
    )
      return reject("Legacy approval evidence incomplete");
    const root = await this.#store.findSnapshot(target.tenantId, approval.rootSnapshotId);
    if (!root || root.userId !== target.userId || root.delivery)
      return reject("Legacy root snapshot mismatch");
    const digest = sha256(
      draftSelectionIdentity(
        root.snapshotHash,
        target.snapshotHash,
        approval.previewSelectionRevision,
        target.operation,
        target.targetIntentId,
      ),
    );
    if (target.idempotencyKeyHash !== hashSecret(`dxc:${projectId}:${digest}`))
      reject("Legacy draft project mismatch");
  }

  async createRenderSnapshot(
    token: string,
    articleId: string,
    input: CreatePublishingRenderSnapshotRequest,
  ): Promise<PublishingRenderSnapshot> {
    const context = await this.#identity.resolveDeviceSession(token);
    const article = await this.#store.findArticle(context.tenantId, articleId);
    if (article === undefined) {
      throw new PublishingError("PUBLISHING_ARTICLE_NOT_FOUND", 404);
    }
    const accounts = await this.#accounts.listAccounts(context.tenantId);
    if (input.accountId === undefined) {
      if (input.delivery || input.bindingVersion || !input.templateId)
        throw bindingChanged("Incomplete scoped preview");
      const available = accounts.filter(canWriteWechatDraft);
      if (!available.length || available.some((a) => !a.bindingVersion))
        throw bindingChanged("No versioned writable account for legacy preview");
      if (new Set(available.map((a) => a.displayName)).size !== available.length)
        throw new PublishingError(
          "PUBLISHING_ACCOUNT_UNAVAILABLE",
          409,
          { reason: "Ambiguous legacy account labels" },
          "存在同名公众号，旧版无法安全区分。",
          "请更新客户端，核对公众号后再预览。",
        );
      const bindings = available
        .map((a) => ({ accountId: a.id, bindingVersion: a.bindingVersion }))
        .sort((a, b) => a.accountId.localeCompare(b.accountId));
      return this.#renderSnapshotForArticle(context, article, {
        legacyPreview: { roundId: randomUUID(), bindings },
        templateId: input.templateId,
        ...(input.title === undefined ? {} : { title: input.title }),
      });
    }
    const account = activeDraftAccount(accounts, input.accountId);
    if (
      !account.bindingVersion ||
      (input.delivery && input.bindingVersion !== account.bindingVersion)
    )
      throw bindingChanged();
    if (input.delivery?.operation === "DELETE")
      throw new PublishingError("PUBLISHING_DRAFT_TARGET_NOT_AVAILABLE", 409, {
        reason: "Deletion cannot use a render snapshot",
      });
    if (input.delivery?.operation === "UPDATE") {
      await this.#draftTarget(
        context,
        input.delivery.targetIntentId,
        input.delivery.projectId,
        account.id,
      );
    }
    return this.#renderSnapshotForArticle(context, article, {
      ...(input.delivery ? { delivery: input.delivery } : {}),
      accountId: account.id,
      bindingVersion: account.bindingVersion,
      ...(input.templateId === undefined ? {} : { templateId: input.templateId }),
      ...(input.title === undefined ? {} : { title: input.title }),
    });
  }

  async #renderSnapshotForArticle(
    context: PublishingIdentity,
    article: StoredPublishingArticle,
    input: SnapshotRenderInput,
  ): Promise<PublishingRenderSnapshot> {
    if (article.coverCrop1To1 === undefined || article.coverCrop235To1 === undefined) {
      throw new PublishingError("PUBLISHING_ARTICLE_CROP_REQUIRED", 409);
    }
    const source = await this.#objects.getObject(article.sourceObjectKey, MAXIMUM_ARTICLE_BYTES);
    if (source === undefined || sha256(source.bytes) !== article.sourceHash) {
      throw new PublishingError("PUBLISHING_ARTICLE_OBJECT_INVALID", 409);
    }
    let bundle;
    try {
      bundle = parseArticleDocument(sourceText(source));
    } catch (error) {
      if (error instanceof ArticleDocumentValidationError) {
        throw new PublishingError("PUBLISHING_ARTICLE_INVALID", 400);
      }
      throw error;
    }
    const finalBundle =
      input.title === undefined ? bundle : applyPublishingTitle(bundle, input.title);
    if (
      !publishingTitleSchema.safeParse(finalBundle.title).success ||
      !wechatAuthorFits(finalBundle.author) ||
      !publishingDigestSchema.safeParse(finalBundle.digest).success
    ) {
      throw new PublishingError("PUBLISHING_WECHAT_METADATA_INVALID", 422);
    }
    const selectedTemplateId = input.templateId ?? finalBundle.templateHint;
    const rendered = renderWechatArticle(finalBundle, {
      ...(selectedTemplateId === undefined ? {} : { templateId: selectedTemplateId }),
    });
    const errors = [...rendered.preflight.errors];
    const warnings = [...rendered.preflight.warnings];
    const renderedInlinePaths = finalBundle.assets
      .filter((asset) => asset.role === "inline")
      .map((asset) => asset.logicalPath);
    if (
      renderedInlinePaths.length !== article.inlineAssets.length ||
      renderedInlinePaths.some(
        (logicalPath, index) => logicalPath !== article.inlineAssets[index]?.logicalPath,
      )
    ) {
      errors.push({
        code: "INLINE_ASSET_MANIFEST_MISMATCH",
        message: "正文图片清单与已上传素材不一致，请重新生成预览",
        path: "markdown",
      });
    }
    const aspectRatio = article.coverWidth / article.coverHeight;
    if (aspectRatio < 2 || aspectRatio > 2.7) {
      warnings.push({
        code: "COVER_ASPECT_RATIO_RECOMMENDED",
        message: "封面建议使用接近 2.35:1 的横图",
        path: "coverImage",
      });
    }
    const preflight = {
      ...rendered.preflight,
      errors,
      ok: errors.length === 0,
      warnings,
    };
    const assetManifestHash = article.assetManifestHash;
    const scope = input.legacyPreview
      ? { legacyPreview: input.legacyPreview }
      : {
          ...(input.delivery ? { delivery: input.delivery } : {}),
          accountId: input.accountId,
          bindingVersion: input.bindingVersion,
        };
    const snapshotHash = canonicalHash({
      ...scope,
      assetManifestHash,
      coverCrop1To1: article.coverCrop1To1,
      coverCrop235To1: article.coverCrop235To1,
      htmlHash: rendered.htmlHash,
      preflight,
      rendererVersion: rendered.rendererVersion,
      sourceHash: rendered.sourceHash,
      templateId: rendered.templateId,
    });
    const id = deterministicUuid("dxc-render-snapshot@1", [context.tenantId, snapshotHash]);
    const htmlObjectKey = `tenants/${context.tenantId}/snapshots/${id}/article.html`;
    const candidate: CreatePublishingSnapshotRecord = {
      ...scope,
      articleId: article.id,
      assetManifestHash,
      author: finalBundle.author,
      commentsEnabled: finalBundle.commentsEnabled,
      coverCrop1To1: article.coverCrop1To1,
      coverCrop235To1: article.coverCrop235To1,
      coverHash: article.coverHash,
      coverMediaType: article.coverMediaType,
      coverObjectKey: article.coverObjectKey,
      createdAt: this.#now(),
      digest: finalBundle.digest,
      htmlHash: rendered.htmlHash,
      htmlObjectKey,
      id,
      inlineAssets: article.inlineAssets,
      preflight,
      rendererVersion: rendered.rendererVersion,
      snapshotHash,
      sourceHash: rendered.sourceHash,
      templateId: rendered.templateId,
      tenantId: context.tenantId,
      title: finalBundle.title,
      userId: context.userId,
    };
    toSnapshot(candidate);
    await this.#objects.putObject({
      bytes: Buffer.from(rendered.html, "utf8"),
      contentType: "text/html; charset=utf-8",
      key: htmlObjectKey,
    });
    const snapshot = await this.#store.createSnapshot(candidate);
    return toSnapshot(snapshot);
  }

  async createPreviewLink(
    token: string,
    snapshotId: string,
    input: CreatePublishingPreviewLinkRequest,
  ): Promise<PublishingPreviewLink> {
    const context = await this.#identity.resolveDeviceSession(token);
    const rootSnapshot = await this.#store.findSnapshot(context.tenantId, snapshotId);
    if (
      rootSnapshot === undefined ||
      rootSnapshot.userId !== context.userId ||
      rootSnapshot.snapshotHash !== input.snapshotHash
    ) {
      throw new PublishingError("PUBLISHING_SNAPSHOT_NOT_FOUND", 404);
    }
    assertSnapshotCoverCrop(rootSnapshot);
    const selection = await this.#store.findPreviewSelection(
      context.tenantId,
      context.userId,
      rootSnapshot.id,
    );
    const snapshot =
      selection === undefined
        ? rootSnapshot
        : await this.#store.findSnapshot(context.tenantId, selection.selectedSnapshotId);
    if (
      snapshot === undefined ||
      snapshot.userId !== context.userId ||
      !isDeepStrictEqual(rootSnapshot.legacyPreview, snapshot.legacyPreview) ||
      !sameDeliveryScope(rootSnapshot.delivery, snapshot.delivery) ||
      snapshot.bindingVersion !== rootSnapshot.bindingVersion ||
      snapshot.accountId !== rootSnapshot.accountId
    ) {
      throw new PublishingError("PUBLISHING_SNAPSHOT_NOT_FOUND", 404);
    }
    assertSnapshotCoverCrop(snapshot);
    return this.#createPreviewLinkForSnapshot(context, snapshot, rootSnapshot.id);
  }

  async getPreviewSelectionState(
    token: string,
    rootSnapshotId: string,
    rootSnapshotHash: string,
  ): Promise<PublishingPreviewSelectionState> {
    const context = await this.#identity.resolveDeviceSession(token);
    const rootSnapshot = await this.#store.findSnapshot(context.tenantId, rootSnapshotId);
    if (
      rootSnapshot === undefined ||
      rootSnapshot.userId !== context.userId ||
      rootSnapshot.snapshotHash !== rootSnapshotHash
    ) {
      throw new PublishingError("PUBLISHING_SNAPSHOT_NOT_FOUND", 404);
    }
    const selection = await this.#store.findPreviewSelection(
      context.tenantId,
      context.userId,
      rootSnapshot.id,
    );
    const selectedSnapshot =
      selection === undefined
        ? rootSnapshot
        : await this.#store.findSnapshot(context.tenantId, selection.selectedSnapshotId);
    if (
      selectedSnapshot === undefined ||
      selectedSnapshot.userId !== context.userId ||
      !isDeepStrictEqual(rootSnapshot.legacyPreview, selectedSnapshot.legacyPreview) ||
      !sameDeliveryScope(rootSnapshot.delivery, selectedSnapshot.delivery) ||
      selectedSnapshot.bindingVersion !== rootSnapshot.bindingVersion ||
      selectedSnapshot.accountId !== rootSnapshot.accountId
    ) {
      throw new PublishingError(
        "PUBLISHING_PREVIEW_STALE",
        409,
        { reason: "Current preview selection has no matching owned snapshot" },
        undefined,
        PREVIEW_REOPEN_INSTRUCTION,
      );
    }
    assertSnapshotCoverCrop(rootSnapshot);
    assertSnapshotCoverCrop(selectedSnapshot);
    const updatedAt = selection?.updatedAt ?? rootSnapshot.createdAt;
    const viewedAt = selection?.viewedAt;
    return publishingPreviewSelectionStateSchema.parse({
      rootSnapshotHash: rootSnapshot.snapshotHash,
      rootSnapshotId: rootSnapshot.id,
      selectedSnapshotHash: selectedSnapshot.snapshotHash,
      selectedSnapshotId: selectedSnapshot.id,
      selectionRevision: selection?.revision ?? 0,
      templateId: selectedSnapshot.templateId,
      updatedAt: updatedAt.toISOString(),
      ...(rootSnapshot.delivery ? { preflightOk: selectedSnapshot.preflight.ok } : {}),
      viewed: viewedAt !== undefined && viewedAt.getTime() >= updatedAt.getTime(),
      viewedAt: viewedAt?.toISOString() ?? null,
    });
  }

  async #legacyAccounts(snapshot: StoredPublishingSnapshot) {
    const scope = snapshot.legacyPreview;
    if (!scope || snapshot.delivery || snapshot.accountId || snapshot.bindingVersion)
      throw bindingChanged("Malformed legacy preview");
    const accounts = await this.#accounts.listAccounts(snapshot.tenantId);
    return scope.bindings.map(({ accountId, bindingVersion }) => {
      const account = activeDraftAccount(accounts, accountId);
      if (account.bindingVersion !== bindingVersion)
        throw bindingChanged("Legacy preview binding changed");
      return account;
    });
  }

  async selectPreviewTemplate(
    token: string,
    templateId: WechatTemplateId,
    expectedRevision: number,
  ): Promise<PublishingPreviewLink> {
    const { preview, snapshot } = await this.#previewContext(token);
    let scope: SnapshotRenderInput;
    if (snapshot.legacyPreview) {
      await this.#legacyAccounts(snapshot);
      scope = { legacyPreview: snapshot.legacyPreview };
    } else {
      if (!snapshot.accountId || !snapshot.bindingVersion) throw bindingChanged();
      scope = {
        accountId: snapshot.accountId,
        bindingVersion: snapshot.bindingVersion,
        ...(snapshot.delivery ? { delivery: snapshot.delivery } : {}),
      };
    }
    if (snapshot.delivery) {
      const account = activeDraftAccount(
        await this.#accounts.listAccounts(snapshot.tenantId),
        snapshot.accountId ?? "",
      );
      if (account.bindingVersion !== snapshot.bindingVersion) throw bindingChanged();
    }
    const selectedSnapshot =
      snapshot.templateId === templateId
        ? snapshot
        : await this.#renderSnapshotForArticle(
            { tenantId: preview.tenantId, userId: preview.userId },
            await this.#requiredArticle(preview.tenantId, snapshot.articleId),
            {
              ...scope,
              templateId,
              title: snapshot.title,
            },
          );
    if (
      !selectedSnapshot.preflight.ok &&
      !isWechatCapacityOnlyFailure(selectedSnapshot.preflight)
    ) {
      throw new PublishingError("PUBLISHING_TEMPLATE_PREFLIGHT_FAILED", 422);
    }
    try {
      await this.#store.selectPreviewSnapshot({
        expectedRevision,
        expectedSelectedSnapshotId: snapshot.id,
        rootSnapshotId: preview.rootSnapshotId,
        selectedAt: this.#now(),
        selectedSnapshotId: selectedSnapshot.id,
        tenantId: preview.tenantId,
        userId: preview.userId,
      });
    } catch (error) {
      if (error instanceof PublishingStoreConflictError) {
        throw new PublishingError(
          "PUBLISHING_PREVIEW_STALE",
          409,
          { reason: "Template selection no longer current", cause: error },
          undefined,
          PREVIEW_REOPEN_INSTRUCTION,
        );
      }
      throw error;
    }
    const selectedStoredSnapshot = await this.#store.findSnapshot(
      preview.tenantId,
      selectedSnapshot.id,
    );
    if (selectedStoredSnapshot === undefined) {
      throw new PublishingError("PUBLISHING_SNAPSHOT_NOT_FOUND", 404);
    }
    return this.#createPreviewLinkForSnapshot(
      { tenantId: preview.tenantId, userId: preview.userId },
      selectedStoredSnapshot,
      preview.rootSnapshotId,
    );
  }

  async #requiredArticle(tenantId: string, articleId: string): Promise<StoredPublishingArticle> {
    const article = await this.#store.findArticle(tenantId, articleId);
    if (article === undefined) {
      throw new PublishingError("PUBLISHING_ARTICLE_NOT_FOUND", 404);
    }
    return article;
  }

  async #createPreviewLinkForSnapshot(
    context: PublishingIdentity,
    snapshot: StoredPublishingSnapshot,
    rootSnapshotId: string,
  ): Promise<PublishingPreviewLink> {
    const previewToken = `${context.tenantId}.${secret()}`;
    const now = this.#now();
    const expiresAt = new Date(now.getTime() + PREVIEW_LIFETIME_MS);
    await this.#store.createPreview({
      expiresAt,
      id: randomUUID(),
      rootSnapshotId,
      snapshotId: snapshot.id,
      tenantId: context.tenantId,
      tokenHash: hashSecret(previewToken),
      userId: context.userId,
    });
    const url = new URL(`/previews/${previewToken}`, this.#publicBaseUrl);
    return publishingPreviewLinkSchema.parse({
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      expiresInSeconds: Math.floor(PREVIEW_LIFETIME_MS / 1000),
      snapshotHash: snapshot.snapshotHash,
      url: url.toString(),
    });
  }

  async getPreview(token: string): Promise<string> {
    const { preview, snapshot, html } = await this.#previewSnapshot(token);
    assertSnapshotCoverCrop(snapshot);
    let destination = "";
    const action = snapshot.legacyPreview
      ? "写入草稿"
      : snapshot.delivery?.operation === "UPDATE"
        ? "覆盖草稿"
        : "创建草稿";
    if (snapshot.legacyPreview) {
      const available = await this.#legacyAccounts(snapshot);
      destination =
        available.length === 1
          ? `<strong>${escapeHtml(wechatAccountLabel(available[0]!))} · 请在原对话核对新建或覆盖操作</strong>`
          : "<strong>当前使用旧版，请在原对话核对所选公众号和新建或覆盖操作，无法确认时请勿继续。</strong>";
    }
    if (snapshot.delivery) {
      const account = activeDraftAccount(
        await this.#accounts.listAccounts(snapshot.tenantId),
        snapshot.accountId ?? "",
      );
      if (!account.bindingVersion || account.bindingVersion !== snapshot.bindingVersion)
        throw bindingChanged();
      let targetLabel = "";
      if (snapshot.delivery.operation === "UPDATE") {
        const target = await this.#draftTarget(
          snapshot,
          snapshot.delivery.targetIntentId,
          snapshot.delivery.projectId,
          account.id,
        );
        targetLabel = " · 原稿记录时间 " + target.createdAt.toISOString();
      }
      destination = `<strong>${escapeHtml(wechatAccountLabel(account))} · ${action}${targetLabel}</strong>`;
    }
    const viewedSelection = await this.#store.markPreviewViewed({
      rootSnapshotId: preview.rootSnapshotId,
      snapshotId: snapshot.id,
      tenantId: preview.tenantId,
      userId: preview.userId,
      viewedAt: this.#now(),
    });
    if (viewedSelection === undefined) {
      throw new PublishingError(
        "PUBLISHING_PREVIEW_STALE",
        409,
        { reason: "Opened snapshot is no longer the current preview selection" },
        undefined,
        PREVIEW_REOPEN_INSTRUCTION,
      );
    }
    const coverPath = `/previews/${encodeURIComponent(token)}/cover`;
    const inlineReplacements = new Map(
      snapshot.inlineAssets.map((asset, index) => [
        asset.logicalPath,
        `/previews/${encodeURIComponent(token)}/assets/${index}`,
      ]),
    );
    const previewHtml = rewriteWechatAssetSources(html, inlineReplacements);
    const templateOptions = listWechatTemplates()
      .map(
        (template) =>
          `<option value="${escapeHtml(template.id)}"${template.id === snapshot.templateId ? " selected" : ""}>${escapeHtml(template.name)} — ${escapeHtml(template.description)}</option>`,
      )
      .join("");
    const selectedTemplate = listWechatTemplates().find(
      (template) => template.id === snapshot.templateId,
    );
    const cropX = Number(snapshot.coverCrop1To1.split("_")[0]);
    return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(snapshot.title)} | DxC 预览</title>
    <style>
      :root { color-scheme: light; }
      * { box-sizing: border-box; }
      body { margin: 0; background: #eef1f4; color: #1f2937; font: 15px/1.75 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      .notice { position: sticky; top: 0; z-index: 1; padding: 10px 16px; background: #17202a; color: #fff; text-align: center; font-size: 13px; }
      .template-picker { width: min(100%, 430px); margin: 16px auto 0; padding: 16px; background: #fff; box-shadow: 0 8px 24px rgb(15 23 42 / 8%); }
      .template-picker h2 { margin: 0 0 4px; font-size: 16px; }
      .template-picker p { margin: 0 0 12px; color: #667085; font-size: 13px; }
      .template-picker label { display: block; margin-bottom: 6px; color: #344054; font-size: 13px; font-weight: 700; }
      .template-select { width: 100%; min-height: 44px; padding: 9px 36px 9px 11px; border: 1px solid #cfd4dc; border-radius: 6px; background: #fff; color: #1f2937; font: inherit; }
      .template-select:focus { border-color: #17202a; outline: 2px solid rgb(23 32 42 / 18%); outline-offset: 1px; }
      .template-select:disabled { color: #667085; background: #f7f8fa; }
      .template-select[aria-disabled="true"] { color: #667085; background: #f7f8fa; pointer-events: none; }
      .template-status { margin: 8px 0 0 !important; color: #344054 !important; }
      .template-submit { width: 100%; margin-top: 12px; padding: 10px 12px; border: 0; border-radius: 6px; background: #17202a; color: #fff; font-weight: 700; }
      .next-step { width: min(100%, 430px); margin: 12px auto 0; padding: 14px 16px; border: 1px solid #f2c94c; border-radius: 8px; background: #fff9e8; color: #5f4600; }
      .next-step strong { display: block; margin-bottom: 3px; color: #493600; font-size: 15px; }
      .next-step p { margin: 0; font-size: 13px; line-height: 1.65; }
      .phone { width: min(100%, 430px); min-height: 100vh; margin: 24px auto; padding: 24px 20px 48px; background: #fff; box-shadow: 0 12px 48px rgb(15 23 42 / 12%); }
      .cover { display: block; width: 100%; margin: 0 0 22px; border-radius: 4px; }
      .crop-label { margin: -10px 0 8px; color: #667085; font-size: 13px; text-align: center; }
      .square-cover { aspect-ratio: 1; width: min(62%, 240px); margin: 0 auto 22px; overflow: hidden; border-radius: 4px; background: #eef1f4; }
      .square-cover img { display: block; height: 100%; max-width: none; transform: translateX(-${cropX * 100}%); }
      h1 { margin: 0 0 10px; color: #111827; font-size: 25px; line-height: 1.35; }
      .meta { margin: 0 0 20px; color: #8c8c8c; font-size: 14px; }
      .digest { margin: 0 0 24px; padding: 12px 14px; background: #f7f8fa; color: #57606a; }
    </style>
  </head>
  <body>
    <div class="notice">DxC 高保真模拟预览，不保证与微信客户端逐像素一致</div>
    <form class="template-picker" method="post" action="/previews/${encodeURIComponent(token)}/template">
      <input type="hidden" name="selectionRevision" value="${viewedSelection.revision}">
      ${destination}
      <h2>选择文章排版</h2>
      <p>当前只在预览；切换会生成新的不可变预览，不会创建或修改公众号草稿。确认${action}前，请以切换后的预览为准。</p>
      ${isWechatCapacityOnlyFailure(snapshot.preflight) ? `<p role="alert">当前模板容量超限，不能创建草稿。${snapshot.preflight.errors.map((issue) => escapeHtml(issue.message)).join("；")}</p>` : ""}
      <label for="template-select">模板样式</label>
      <select class="template-select" id="template-select" name="templateId" data-template-select>${templateOptions}</select>
      <p class="template-status" data-template-receipt>已应用：${escapeHtml(selectedTemplate?.name ?? snapshot.templateId)} · 选择修订 ${viewedSelection.revision}</p>
      <p class="template-status" data-template-status aria-live="polite" hidden>正在生成新的云端不可变预览…</p>
      <noscript><button class="template-submit" type="submit">切换并重新预览</button></noscript>
    </form>
    <section class="next-step" data-preview-only aria-label="预览后的下一步">
      <strong>确认最终样式后，返回 Agent 对话</strong>
      <p>请返回发起本次预览的 Agent 对话，明确确认${action}。此页面不会创建草稿，也不会修改已经创建的草稿。</p>
    </section>
    <main class="phone">
      <img class="cover" src="${coverPath}" alt="">
      <p class="crop-label">1:1 分享裁切预览</p>
      <div class="square-cover"><img src="${coverPath}" alt=""></div>
      <h1>${escapeHtml(snapshot.title)}</h1>
      <p class="meta">${escapeHtml(snapshot.author)}</p>
      <p class="digest">${escapeHtml(snapshot.digest)}</p>
      ${previewHtml}
    </main>
    <footer class="next-step" data-preview-only><a download href="/source">下载此版本源码 · AGPL-3.0-only</a></footer>
    <script>${PREVIEW_TEMPLATE_AUTO_SUBMIT_SCRIPT}</script>
  </body>
</html>`;
  }

  async getPreviewCover(token: string): Promise<StoredObject> {
    const snapshot = await this.#previewSnapshotByToken(token);
    const cover = await this.#objects.getObject(snapshot.coverObjectKey, MAXIMUM_COVER_BYTES);
    if (cover === undefined || sha256(cover.bytes) !== snapshot.coverHash) {
      throw new PublishingError("PUBLISHING_PREVIEW_COVER_INVALID", 409);
    }
    return cover;
  }

  async getPreviewInlineAsset(token: string, index: number): Promise<StoredObject> {
    const snapshot = await this.#previewSnapshotByToken(token);
    const asset = snapshot.inlineAssets[index];
    if (asset === undefined) {
      throw new PublishingError("PUBLISHING_PREVIEW_ASSET_NOT_FOUND", 404);
    }
    const object = await this.#objects.getObject(asset.objectKey, MAXIMUM_INLINE_IMAGE_BYTES);
    if (object === undefined || sha256(object.bytes) !== asset.sha256) {
      throw new PublishingError("PUBLISHING_PREVIEW_ASSET_INVALID", 409);
    }
    return object;
  }

  async createApproval(
    token: string,
    snapshotId: string,
    input: CreatePublishingApprovalRequest,
  ): Promise<PublishingApproval> {
    const context = await this.#identity.resolveDeviceSession(token);
    const rootSnapshot = await this.#store.findSnapshot(context.tenantId, snapshotId);
    if (rootSnapshot === undefined || rootSnapshot.userId !== context.userId) {
      throw new PublishingError("PUBLISHING_SNAPSHOT_NOT_FOUND", 404);
    }
    if (rootSnapshot.snapshotHash !== input.snapshotHash) {
      throw new PublishingError("PUBLISHING_APPROVAL_STALE", 409);
    }
    if (!rootSnapshot.preflight.ok && !isWechatCapacityOnlyFailure(rootSnapshot.preflight)) {
      throw snapshotPreflightError(rootSnapshot);
    }
    const selection = await this.#store.findPreviewSelection(
      context.tenantId,
      context.userId,
      rootSnapshot.id,
    );
    if (
      selection === undefined ||
      selection.viewedAt === undefined ||
      selection.viewedAt.getTime() < selection.updatedAt.getTime()
    ) {
      throw new PublishingError("PUBLISHING_PREVIEW_REQUIRED", 409);
    }
    if (
      selection.revision !== input.selectionRevision ||
      selection.selectedSnapshotId !== input.selectedSnapshotId
    ) {
      throw new PublishingError("PUBLISHING_APPROVAL_STALE", 409);
    }
    const snapshot = await this.#store.findSnapshot(context.tenantId, selection.selectedSnapshotId);
    if (snapshot === undefined || snapshot.userId !== context.userId) {
      throw new PublishingError("PUBLISHING_SNAPSHOT_NOT_FOUND", 404);
    }
    if (!snapshot.preflight.ok) {
      throw snapshotPreflightError(snapshot);
    }
    if (
      snapshot.snapshotHash !== input.selectedSnapshotHash ||
      snapshot.templateId !== input.templateId
    ) {
      throw new PublishingError("PUBLISHING_APPROVAL_STALE", 409);
    }
    assertSnapshotCoverCrop(rootSnapshot);
    assertSnapshotCoverCrop(snapshot);
    const { bindingVersion } = activeDraftAccount(
      await this.#accounts.listAccounts(context.tenantId),
      input.accountId,
    );
    if (
      !bindingVersion ||
      !sameDeliveryScope(snapshot.delivery, rootSnapshot.delivery) ||
      !isDeepStrictEqual(snapshot.legacyPreview, rootSnapshot.legacyPreview) ||
      !matchesPublishingBinding(rootSnapshot, input.accountId, bindingVersion) ||
      !matchesPublishingBinding(snapshot, input.accountId, bindingVersion)
    )
      throw bindingChanged();
    const id = deterministicUuid("dxc-publishing-approval@1", [
      context.tenantId,
      context.userId,
      ...(rootSnapshot.legacyPreview
        ? ["legacy", rootSnapshot.legacyPreview.roundId]
        : [
            rootSnapshot.id,
            snapshot.id,
            String(selection.revision),
            input.accountId,
            bindingVersion,
          ]),
    ]);
    return toApproval(
      await this.#store.createApproval({
        bindingVersion,
        accountId: input.accountId,
        confirmedAt: this.#now(),
        id,
        previewSelectionRevision: selection.revision,
        rootSnapshotId: rootSnapshot.id,
        selectedSnapshotHash: snapshot.snapshotHash,
        selectedSnapshotId: snapshot.id,
        tenantId: context.tenantId,
        userId: context.userId,
      }),
      rootSnapshot,
      snapshot,
    );
  }

  async createDraftIntent(
    token: string,
    idempotencyKey: string,
    input: CreatePublishingDraftIntentRequest,
  ): Promise<PublishingDraftIntentResponse> {
    const context = await this.#identity.resolveDeviceSession(token);
    const operation = input.operation ?? "CREATE";
    if (
      input.delivery &&
      (input.delivery.operation !== operation ||
        (input.delivery.operation === "CREATE" ? undefined : input.delivery.targetIntentId) !==
          input.targetIntentId)
    )
      throw new PublishingError("PUBLISHING_DRAFT_TARGET_NOT_AVAILABLE", 409, {
        reason: "Delivery request changed action or target",
      });
    const targetIntent =
      input.targetIntentId === undefined
        ? undefined
        : await this.#draftTarget(context, input.targetIntentId, input.delivery?.projectId);
    const approval =
      input.approvalId === undefined
        ? undefined
        : await this.#store.findApproval(context.tenantId, context.userId, input.approvalId);
    if (operation !== "DELETE" && approval === undefined) {
      throw new PublishingError("PUBLISHING_APPROVAL_NOT_FOUND", 404);
    }
    if (operation === "UPDATE" && targetIntent?.accountId !== approval?.accountId) {
      throw new PublishingError("PUBLISHING_DRAFT_TARGET_ACCOUNT_MISMATCH", 409);
    }

    if (approval !== undefined) {
      if (!approval.bindingVersion) throw bindingChanged();
      const snapshot = await this.#store.findSnapshot(
        context.tenantId,
        approval.selectedSnapshotId,
      );
      if (
        snapshot === undefined ||
        !sameDeliveryScope(snapshot.delivery, input.delivery) ||
        snapshot.userId !== context.userId ||
        !matchesPublishingBinding(snapshot, approval.accountId, approval.bindingVersion) ||
        snapshot.snapshotHash !== approval.selectedSnapshotHash ||
        !snapshot.preflight.ok ||
        approval.rootSnapshotId === undefined ||
        approval.previewSelectionRevision === undefined
      ) {
        throw new PublishingError("PUBLISHING_APPROVAL_STALE", 409);
      }
      assertSnapshotCoverCrop(snapshot);
      const selection = await this.#store.findPreviewSelection(
        context.tenantId,
        context.userId,
        approval.rootSnapshotId,
      );
      if (
        selection === undefined ||
        selection.selectedSnapshotId !== approval.selectedSnapshotId ||
        selection.revision !== approval.previewSelectionRevision ||
        selection.viewedAt === undefined ||
        selection.viewedAt.getTime() < selection.updatedAt.getTime()
      ) {
        throw new PublishingError("PUBLISHING_APPROVAL_STALE", 409);
      }
    }

    if (input.previousIntentId !== undefined) {
      const previousIntent = await this.#store.findDraftIntent(
        context.tenantId,
        input.previousIntentId,
      );
      if (previousIntent === undefined || previousIntent.userId !== context.userId) {
        throw new PublishingError("PUBLISHING_RETRY_SOURCE_NOT_FOUND", 404);
      }
      if (!publishingDraftRetryIsSafe(previousIntent)) {
        throw new PublishingError("PUBLISHING_RETRY_NOT_SAFE", 409);
      }
      if (
        approval === undefined ||
        previousIntent.operation !== operation ||
        previousIntent.targetIntentId !== input.targetIntentId ||
        previousIntent.bindingVersion !== approval.bindingVersion ||
        previousIntent.approvalId !== approval.id ||
        previousIntent.accountId !== approval.accountId ||
        previousIntent.snapshotId !== approval.selectedSnapshotId ||
        previousIntent.snapshotHash !== approval.selectedSnapshotHash
      ) {
        throw new PublishingError("PUBLISHING_RETRY_SOURCE_MISMATCH", 409);
      }
    }
    const source = approval ?? targetIntent;
    if (source === undefined) {
      throw new PublishingError("PUBLISHING_DRAFT_TARGET_NOT_AVAILABLE", 409);
    }
    const accountId = source.accountId;
    const approvalId = approval?.id ?? targetIntent?.approvalId;
    const snapshotHash = approval?.selectedSnapshotHash ?? targetIntent?.snapshotHash;
    const snapshotId = approval?.selectedSnapshotId ?? targetIntent?.snapshotId;
    if (approvalId === undefined || snapshotHash === undefined || snapshotId === undefined) {
      throw new PublishingError("PUBLISHING_DRAFT_TARGET_NOT_AVAILABLE", 409);
    }
    const { bindingVersion } = activeDraftAccount(
      await this.#accounts.listAccounts(context.tenantId),
      accountId,
    );
    let expectedVersion =
      operation === "DELETE" ? input.deleteBindingVersion : source.bindingVersion;
    if (operation === "DELETE" && !expectedVersion) {
      if (
        input.delivery ||
        !targetIntent ||
        targetIntent.delivery ||
        !verifiedDraftContent(targetIntent.verification)
      )
        throw bindingChanged("Unversioned delete lacks verified legacy receipt");
      // The pre-versioning migration used the stable account ID only for the original grant.
      expectedVersion = targetIntent.bindingVersion ?? targetIntent.accountId;
    }
    if (!bindingVersion || expectedVersion !== bindingVersion)
      throw bindingChanged("Intent binding changed before enqueue");
    const requestHash = canonicalHash({
      ...(input.delivery ? { delivery: input.delivery } : {}),
      bindingVersion,
      accountId,
      approvalId,
      operation,
      ...(input.previousIntentId === undefined ? {} : { previousIntentId: input.previousIntentId }),
      snapshotHash,
      ...(input.targetIntentId === undefined ? {} : { targetIntentId: input.targetIntentId }),
    });
    try {
      return toDraftIntent(
        await this.#store.createOrGetDraftIntent({
          ...(input.delivery ? { delivery: input.delivery } : {}),
          bindingVersion,
          accountId,
          approvalId,
          createdAt: this.#now(),
          id: randomUUID(),
          idempotencyKeyHash: hashSecret(idempotencyKey),
          operation,
          ...(input.previousIntentId === undefined
            ? {}
            : { previousIntentId: input.previousIntentId }),
          requestHash,
          snapshotHash,
          snapshotId,
          ...(input.targetIntentId === undefined ? {} : { targetIntentId: input.targetIntentId }),
          tenantId: context.tenantId,
          userId: context.userId,
        }),
      );
    } catch (error) {
      if (error instanceof PublishingStoreConflictError) {
        throw new PublishingError(error.code, 409);
      }
      throw error;
    }
  }

  async getDraftByKey(token: string, key: string): Promise<PublishingDraftIntentResponse> {
    const context = await this.#identity.resolveDeviceSession(token);
    const intent = await this.#store.findDraftByKey(
      context.tenantId,
      context.userId,
      hashSecret(key),
    );
    if (!intent)
      throw new PublishingError("PUBLISHING_DRAFT_INTENT_NOT_FOUND", 404, {
        reason: "No owned intent for this request",
      });
    return toDraftIntent(intent);
  }

  async getDraftIntent(token: string, id: string): Promise<PublishingDraftIntentResponse> {
    const context = await this.#identity.resolveDeviceSession(token);
    const intent = await this.#store.findDraftIntent(context.tenantId, id);
    if (intent === undefined || intent.userId !== context.userId) {
      throw new PublishingError("PUBLISHING_DRAFT_INTENT_NOT_FOUND", 404, {
        reason: intent ? "Intent owner mismatch" : "Intent missing in tenant",
      });
    }
    return toDraftIntent(intent);
  }

  async getDraftIntentDiagnostics(
    token: string,
    id: string,
  ): Promise<PublishingDraftAttentionDiagnostics> {
    const context = await this.#identity.resolveDeviceSession(token);
    const intent = await this.#store.findDraftIntent(context.tenantId, id);
    if (intent === undefined || intent.userId !== context.userId) {
      throw new PublishingError("PUBLISHING_DRAFT_INTENT_NOT_FOUND", 404, {
        reason: intent ? "Intent owner mismatch" : "Intent missing in tenant",
      });
    }
    const snapshot = await this.#store.findSnapshot(context.tenantId, intent.snapshotId);
    if (
      snapshot &&
      (snapshot.userId !== context.userId ||
        snapshot.snapshotHash !== intent.snapshotHash ||
        (intent.operation !== "DELETE" && !sameDeliveryScope(snapshot.delivery, intent.delivery)))
    )
      throw new PublishingError("PUBLISHING_DRAFT_INTENT_NOT_FOUND", 404, {
        reason: "Draft diagnostics snapshot identity mismatch",
      });
    return draftAttentionDiagnostics(intent, snapshot);
  }

  async requestDraftIntentReverification(
    token: string,
    id: string,
  ): Promise<PublishingDraftIntentResponse> {
    const context = await this.#identity.resolveDeviceSession(token);
    const intent = await this.#store.findDraftIntent(context.tenantId, id);
    if (intent === undefined || intent.userId !== context.userId) {
      throw new PublishingError("PUBLISHING_DRAFT_INTENT_NOT_FOUND", 404);
    }
    if (intent.status === "VERIFYING" || intent.status === "SUCCEEDED") {
      return toDraftIntent(intent);
    }
    if (
      intent.operation === "DELETE" ||
      intent.status !== "CREATED_UNVERIFIED" ||
      intent.mediaId === undefined ||
      (intent.verificationExpectation === undefined &&
        intent.verification?.expectedContentHash === undefined)
    ) {
      throw new PublishingError("PUBLISHING_DRAFT_REVERIFY_UNAVAILABLE", 409);
    }
    // Legacy unverified drafts may only be read under their original migration baseline.
    const account = activeDraftAccount(
      await this.#accounts.listAccounts(context.tenantId),
      intent.accountId,
    );
    if (account.bindingVersion !== (intent.bindingVersion ?? intent.accountId))
      throw bindingChanged();
    const requested = await this.#store.requestDraftIntentReverification(
      context.tenantId,
      context.userId,
      id,
      this.#now(),
    );
    if (requested === undefined) {
      throw new PublishingError("PUBLISHING_DRAFT_REVERIFY_CONFLICT", 409);
    }
    return toDraftIntent(requested);
  }

  async #previewSnapshot(token: string): Promise<{
    readonly html: string;
    readonly preview: StoredPublishingPreview;
    readonly snapshot: StoredPublishingSnapshot;
  }> {
    const { preview, snapshot } = await this.#previewContext(token);
    const htmlObject = await this.#objects.getObject(snapshot.htmlObjectKey, MAXIMUM_HTML_BYTES);
    if (htmlObject === undefined) {
      throw new PublishingError("PUBLISHING_PREVIEW_OBJECT_MISSING", 409);
    }
    const html = sourceText(htmlObject);
    if (sha256(html) !== snapshot.htmlHash) {
      throw new PublishingError("PUBLISHING_PREVIEW_OBJECT_INVALID", 409);
    }
    return { html, preview, snapshot };
  }

  async #previewSnapshotByToken(token: string): Promise<StoredPublishingSnapshot> {
    return (await this.#previewContext(token)).snapshot;
  }

  async #previewContext(token: string): Promise<{
    readonly preview: StoredPublishingPreview;
    readonly snapshot: StoredPublishingSnapshot;
  }> {
    const tokenMatch =
      /^(?<tenantId>[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/iu.exec(
        token,
      );
    const tenantId = tokenMatch?.groups?.["tenantId"];
    if (tenantId === undefined) throw previewNotFound("Invalid preview link format");
    const preview = await this.#store.findPreviewByTokenHash(tenantId, hashSecret(token));
    if (preview === undefined) throw previewNotFound("No matching preview link record");
    if (preview.expiresAt.getTime() <= this.#now().getTime())
      throw previewNotFound("Preview link expired");
    const snapshot = await this.#store.findSnapshot(preview.tenantId, preview.snapshotId);
    if (snapshot === undefined) throw previewNotFound("Preview snapshot missing");
    if (snapshot.userId !== preview.userId)
      throw previewNotFound("Preview snapshot owner mismatch");
    assertSnapshotCoverCrop(snapshot);
    return { preview, snapshot };
  }
}
