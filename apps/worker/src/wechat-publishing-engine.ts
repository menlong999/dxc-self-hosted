import { matchesPublishingBinding, sameDeliveryScope } from "@dxc/contracts";
import { createHash } from "node:crypto";

import {
  WECHAT_ARTICLE_CONTENT_BYTE_LIMIT,
  WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT,
  type PublishingDraftStatus,
  wechatUploadFailureCodeSchema,
  wechatUploadFailureDescriptions,
} from "@dxc/contracts";
import type { ObjectStorage } from "@dxc/object-storage";
import {
  canonicalizeWechatHtml,
  canonicalizeWechatHtmlLegacyTencentOriginalProjection,
  rewriteWechatAssetSources,
  wechatSemanticSignature,
} from "@dxc/renderer-wechat";

import { WechatDraftApiError, type WechatDraftApiPort } from "./wechat-draft-api.js";
import type {
  WechatDraftAuthorization,
  WechatPublishingJob,
  WechatPublishingSnapshot,
} from "./wechat-draft-store.js";

const MAXIMUM_COVER_BYTES = 5 * 1024 * 1024;
const MAXIMUM_HTML_BYTES = 2 * 1024 * 1024;
const MAXIMUM_INLINE_IMAGE_BYTES = 1024 * 1024 - 1;

export interface WechatPublishingStorePort {
  claimNextPublishing(now: Date): Promise<WechatPublishingJob | undefined>;
  findCoverMediaId(
    tenantId: string,
    accountId: string,
    coverHash: string,
  ): Promise<string | undefined>;
  getAuthorization(
    tenantId: string,
    accountId: string,
  ): Promise<WechatDraftAuthorization | undefined>;
  getPublishingIntent(tenantId: string, id: string): Promise<WechatPublishingJob | undefined>;
  hasExactApproval(job: WechatPublishingJob): Promise<boolean>;
  getPublishingSnapshot(
    tenantId: string,
    id: string,
  ): Promise<WechatPublishingSnapshot | undefined>;
  saveCoverMediaId(input: {
    readonly accountId: string;
    readonly coverHash: string;
    readonly mediaId: string;
    readonly tenantId: string;
  }): Promise<string>;
  transitionPublishing(
    job: WechatPublishingJob,
    to: PublishingDraftStatus,
    fields?: Readonly<Record<string, unknown>>,
  ): Promise<WechatPublishingJob>;
}

interface UploadLogContext {
  readonly intentId: string;
  readonly role: "cover" | "inline";
  readonly imageIndex: number;
  readonly mediaType: "image/jpeg" | "image/png";
  readonly fileBytes: number;
}

type UploadLogEvent = UploadLogContext &
  (
    | { readonly result: "started" }
    | { readonly result: "succeeded"; readonly elapsedMs: number }
    | {
        readonly result: "unknown" | "failed";
        readonly elapsedMs: number;
        readonly errorCode: string;
        readonly httpStatus?: number;
        readonly wechatErrorCode?: number;
      }
  );

export interface WechatPublishingEngineOptions {
  readonly getAccessToken: () => Promise<string>;
  readonly now?: () => Date;
  readonly onFailure?: (result: {
    readonly errorCode: string;
    readonly intentId: string;
    readonly operation: WechatPublishingJob["operation"];
    readonly phase: PublishingDraftStatus;
    readonly status: "ASSET_UPLOAD_UNVERIFIED" | "CREATED_UNVERIFIED" | "FAILED";
  }) => void;
  readonly onUpload?: (event: UploadLogEvent) => void;
  readonly onVerification?: (result: {
    readonly intentId: string;
    readonly status: "CREATED_UNVERIFIED" | "SUCCEEDED";
    readonly verification: WechatDraftVerificationDiagnostics;
  }) => void;
}

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isWechatDraftApiError(error: unknown): error is WechatDraftApiError {
  return error instanceof WechatDraftApiError;
}

function apiErrorCode(error: unknown, fallback: string): string {
  if (!isWechatDraftApiError(error)) {
    return fallback;
  }
  if (error.wechatErrorCode === undefined) {
    return error.code;
  }
  const suffix =
    error.wechatErrorCode < 0
      ? `NEGATIVE_${String(Math.abs(error.wechatErrorCode))}`
      : String(error.wechatErrorCode);
  return `${error.code}_${suffix}`;
}

function diagnosticValue(value: string, maximumLength = 120): string {
  const sanitized = value.replaceAll(/\p{Cc}/gu, " ").trim();
  return sanitized.length <= maximumLength
    ? sanitized
    : `${sanitized.slice(0, maximumLength - 1)}…`;
}

function operationErrorMessage(
  operation: string,
  error: unknown,
  context: readonly string[] = [],
): string {
  if (isWechatDraftApiError(error) && error.code === "WECHAT_BINDING_STALE")
    return operation.includes("回读")
      ? "公众号授权发生变化，草稿结果待核验。请核对微信草稿箱，禁止重发。"
      : "原公众号授权已失效，本次操作已停止。请核对原公众号并重新预览确认。";
  const details = [...context];
  if (isWechatDraftApiError(error)) {
    const failure = wechatUploadFailureCodeSchema.safeParse(error.code);
    if (failure.success) details.push(wechatUploadFailureDescriptions[failure.data]);
    if (error.httpStatus !== undefined) details.push(`HTTP ${error.httpStatus}`);
    details.push(`错误类型：${diagnosticValue(error.code, 80)}`);
    if (error.wechatErrorCode !== undefined) {
      details.push(`微信 errorCode：${String(error.wechatErrorCode)}`);
    }
  }
  const outcome = !isWechatDraftApiError(error) || error.outcomeUnknown ? "结果无法确认" : "失败";
  return `${operation}${outcome}${details.length === 0 ? "" : `（${details.join("，")}）`}。`;
}

function inlineAssetContext(
  asset: NonNullable<WechatPublishingSnapshot["inlineAssets"]>[number],
  index: number,
): readonly string[] {
  return [
    `素材：${diagnosticValue(asset.logicalPath)}`,
    `序号：${String(index + 1)}`,
    `格式：${asset.mediaType}`,
  ];
}

export interface WechatDraftVerificationDiagnostics {
  readonly authorMatched: boolean;
  readonly actualContentHash: string;
  readonly actualImageCount: number;
  readonly actualSemanticHash: string;
  readonly actualTextLength: number;
  readonly contentComparisonMode: "wechat-canonical-v1" | "wechat-stable-image-v2";
  readonly contentMatched: boolean;
  readonly coverMatched: boolean;
  readonly digestMatched: boolean;
  readonly expectedContentHash: string;
  readonly expectedImageCount: number;
  readonly expectedSemanticHash: string;
  readonly expectedTextLength: number;
  /** Null can also mean text/images match while canonical structure or presentation differs. */
  readonly firstDifference: "image-count" | "image-identity" | "image-order" | "text" | null;
  readonly imageMismatches: readonly WechatDraftImageMismatch[];
  readonly titleMatched: boolean;
}

export interface WechatDraftImageMismatch {
  readonly actualIndex?: number;
  readonly expectedIndex?: number;
  readonly kind: "identity" | "missing" | "order" | "unexpected";
  readonly logicalPath?: string;
}

export interface WechatDraftVerificationExpectation {
  readonly contentComparisonMode: "wechat-canonical-v1" | "wechat-stable-image-v2";
  readonly expectedContentHash: string;
  readonly expectedInlineAssets?: readonly {
    readonly expectedIndex: number;
    readonly identityHash: string;
    readonly logicalPath?: string;
  }[];
  readonly expectedImageCount: number;
  readonly expectedSemanticHash: string;
  readonly expectedTextHash?: string;
  readonly expectedTextLength: number;
}

function htmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function verificationExpectation(
  html: string,
  inlineReplacements: ReadonlyMap<string, string>,
): WechatDraftVerificationExpectation {
  const content = canonicalizeWechatHtml(html);
  const semantic = wechatSemanticSignature(html);
  const logicalPathsByIdentityHash = new Map<string, Set<string>>();
  for (const [logicalPath, source] of inlineReplacements) {
    const identity = wechatSemanticSignature(`<img src="${htmlAttribute(source)}">`).images[0];
    if (identity !== undefined) {
      const identityHash = sha256(identity);
      const paths = logicalPathsByIdentityHash.get(identityHash) ?? new Set<string>();
      paths.add(logicalPath);
      logicalPathsByIdentityHash.set(identityHash, paths);
    }
  }
  return {
    contentComparisonMode: "wechat-stable-image-v2",
    expectedContentHash: sha256(content),
    expectedInlineAssets: semantic.images.map((identity, expectedIndex) => {
      const identityHash = sha256(identity);
      const logicalPaths = logicalPathsByIdentityHash.get(identityHash);
      const logicalPath = logicalPaths?.size === 1 ? [...logicalPaths][0] : undefined;
      return {
        expectedIndex,
        identityHash,
        ...(logicalPath === undefined ? {} : { logicalPath }),
      };
    }),
    expectedImageCount: semantic.images.length,
    expectedSemanticHash: sha256(JSON.stringify({ images: semantic.images, text: semantic.text })),
    expectedTextHash: sha256(semantic.text),
    expectedTextLength: [...semantic.text].length,
  };
}

function imageMismatches(
  actualImages: readonly string[],
  expectedAssets: WechatDraftVerificationExpectation["expectedInlineAssets"],
): readonly WechatDraftImageMismatch[] {
  if (expectedAssets === undefined) {
    return [];
  }
  const actualHashes = actualImages.map((identity) => sha256(identity));
  const matchedExpectedIndexes = new Set<number>();
  const usedActualIndexes = new Set<number>();
  const mismatches: WechatDraftImageMismatch[] = [];
  for (const expected of expectedAssets) {
    const sameIndexHash = actualHashes[expected.expectedIndex];
    if (sameIndexHash === expected.identityHash && !usedActualIndexes.has(expected.expectedIndex)) {
      matchedExpectedIndexes.add(expected.expectedIndex);
      usedActualIndexes.add(expected.expectedIndex);
    }
  }
  for (const expected of expectedAssets) {
    if (matchedExpectedIndexes.has(expected.expectedIndex)) {
      continue;
    }
    const matchingIndex = actualHashes.findIndex(
      (identityHash, index) =>
        identityHash === expected.identityHash && !usedActualIndexes.has(index),
    );
    if (matchingIndex >= 0) {
      matchedExpectedIndexes.add(expected.expectedIndex);
      usedActualIndexes.add(matchingIndex);
      mismatches.push({
        actualIndex: matchingIndex,
        expectedIndex: expected.expectedIndex,
        kind: "order",
        ...(expected.logicalPath === undefined ? {} : { logicalPath: expected.logicalPath }),
      });
    }
  }
  for (const expected of expectedAssets) {
    if (matchedExpectedIndexes.has(expected.expectedIndex)) {
      continue;
    }
    const replacementIndex = actualHashes.findIndex((_, index) => !usedActualIndexes.has(index));
    if (replacementIndex >= 0) {
      usedActualIndexes.add(replacementIndex);
      mismatches.push({
        actualIndex: replacementIndex,
        expectedIndex: expected.expectedIndex,
        kind: "identity",
        ...(expected.logicalPath === undefined ? {} : { logicalPath: expected.logicalPath }),
      });
      continue;
    }
    mismatches.push({
      expectedIndex: expected.expectedIndex,
      kind: "missing",
      ...(expected.logicalPath === undefined ? {} : { logicalPath: expected.logicalPath }),
    });
  }
  for (const actualIndex of actualHashes.keys()) {
    if (!usedActualIndexes.has(actualIndex)) {
      mismatches.push({ actualIndex, kind: "unexpected" });
    }
  }
  return mismatches.slice(0, 41);
}

function verificationForExpectation(
  actual: {
    readonly author: string;
    readonly content: string;
    readonly digest: string;
    readonly thumbMediaId: string;
    readonly title: string;
  },
  expected: WechatPublishingSnapshot,
  expectation: WechatDraftVerificationExpectation,
  expectedCoverMediaId: string,
): WechatDraftVerificationDiagnostics {
  const actualSemantic = wechatSemanticSignature(actual.content);
  const actualContent =
    expectation.contentComparisonMode === "wechat-canonical-v1"
      ? canonicalizeWechatHtmlLegacyTencentOriginalProjection(actual.content)
      : canonicalizeWechatHtml(actual.content);
  const actualContentHash = sha256(actualContent);
  const contentMatched = actualContentHash === expectation.expectedContentHash;
  const actualSemanticHash = sha256(
    JSON.stringify({ images: actualSemantic.images, text: actualSemantic.text }),
  );
  const mismatches = imageMismatches(actualSemantic.images, expectation.expectedInlineAssets);
  const textMatched =
    expectation.expectedTextHash === undefined
      ? [...actualSemantic.text].length === expectation.expectedTextLength
      : sha256(actualSemantic.text) === expectation.expectedTextHash;
  return {
    actualContentHash,
    actualImageCount: actualSemantic.images.length,
    actualSemanticHash,
    actualTextLength: [...actualSemantic.text].length,
    authorMatched: actual.author === expected.author,
    contentComparisonMode: expectation.contentComparisonMode,
    contentMatched,
    coverMatched: actual.thumbMediaId === expectedCoverMediaId,
    digestMatched: actual.digest === expected.digest,
    expectedContentHash: expectation.expectedContentHash,
    expectedImageCount: expectation.expectedImageCount,
    expectedSemanticHash: expectation.expectedSemanticHash,
    expectedTextLength: expectation.expectedTextLength,
    imageMismatches: mismatches,
    firstDifference: contentMatched
      ? null
      : !textMatched
        ? "text"
        : mismatches.some(
              (mismatch) => mismatch.kind === "missing" || mismatch.kind === "unexpected",
            ) || actualSemantic.images.length !== expectation.expectedImageCount
          ? "image-count"
          : mismatches.some((mismatch) => mismatch.kind === "identity")
            ? "image-identity"
            : mismatches.some((mismatch) => mismatch.kind === "order")
              ? "image-order"
              : actualSemanticHash !== expectation.expectedSemanticHash
                ? "image-identity"
                : null,
    titleMatched: actual.title === expected.title,
  };
}

function verificationPassed(verification: WechatDraftVerificationDiagnostics): boolean {
  return (
    verification.authorMatched &&
    verification.contentMatched &&
    verification.coverMatched &&
    verification.digestMatched &&
    verification.titleMatched
  );
}

function verificationMismatchErrorCode(verification: WechatDraftVerificationDiagnostics): string {
  if (!verification.coverMatched) {
    return "WECHAT_DRAFT_VERIFICATION_COVER_MISMATCH";
  }
  if (!verification.titleMatched) {
    return "WECHAT_DRAFT_VERIFICATION_TITLE_MISMATCH";
  }
  if (!verification.authorMatched) {
    return "WECHAT_DRAFT_VERIFICATION_AUTHOR_MISMATCH";
  }
  if (!verification.digestMatched) {
    return "WECHAT_DRAFT_VERIFICATION_DIGEST_MISMATCH";
  }
  if (!verification.contentMatched) {
    switch (verification.firstDifference) {
      case "text":
        return "WECHAT_DRAFT_VERIFICATION_TEXT_MISMATCH";
      case "image-count":
        return "WECHAT_DRAFT_VERIFICATION_IMAGE_COUNT_MISMATCH";
      case "image-order":
        return "WECHAT_DRAFT_VERIFICATION_IMAGE_ORDER_MISMATCH";
      case "image-identity":
        return "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH";
      case null:
        return "WECHAT_DRAFT_VERIFICATION_CONTENT_STRUCTURE_MISMATCH";
    }
  }
  return "WECHAT_DRAFT_VERIFICATION_MISMATCH";
}

export class WechatPublishingEngine {
  readonly #api: WechatDraftApiPort;
  readonly #now: () => Date;
  readonly #objects: ObjectStorage;
  readonly #options: WechatPublishingEngineOptions;
  readonly #store: WechatPublishingStorePort;

  constructor(input: {
    readonly api: WechatDraftApiPort;
    readonly objects: ObjectStorage;
    readonly options: WechatPublishingEngineOptions;
    readonly store: WechatPublishingStorePort;
  }) {
    this.#api = input.api;
    this.#now = input.options.now ?? (() => new Date());
    this.#objects = input.objects;
    this.#options = input.options;
    this.#store = input.store;
  }

  async processNext(): Promise<PublishingDraftStatus | undefined> {
    const claimed = await this.#store.claimNextPublishing(this.#now());
    if (claimed === undefined) {
      return undefined;
    }
    return this.#process(claimed);
  }

  async #permit(job: WechatPublishingJob, authorization: WechatDraftAuthorization) {
    const current = await this.#store.getAuthorization(job.tenantId, job.accountId);
    if (
      !job.bindingVersion ||
      current?.bindingVersion !== job.bindingVersion ||
      current.status !== "ACTIVE" ||
      !current.permissions.includes(11) ||
      current.authorizationId !== authorization.authorizationId ||
      current.authorizerAppId !== authorization.authorizerAppId ||
      current.tenantId !== job.tenantId
    )
      throw new WechatDraftApiError("WECHAT_BINDING_STALE", false);
  }
  async #accessToken(
    authorization: WechatDraftAuthorization,
    job: WechatPublishingJob,
  ): Promise<string> {
    await this.#permit(job, authorization);
    return this.#options.getAccessToken();
  }
  #logUpload(event: UploadLogEvent): void {
    try {
      this.#options.onUpload?.(event);
    } catch {
      // A logging failure must never change the outcome of a WeChat write.
    }
  }

  async #upload<T>(context: UploadLogContext, send: () => Promise<T>): Promise<T> {
    const start = performance.now();
    this.#logUpload({ ...context, result: "started" });
    try {
      const result = await send();
      this.#logUpload({
        ...context,
        result: "succeeded",
        elapsedMs: Math.round(performance.now() - start),
      });
      return result;
    } catch (error) {
      const apiError = isWechatDraftApiError(error) ? error : undefined;
      this.#logUpload({
        ...context,
        result: apiError?.outcomeUnknown === false ? "failed" : "unknown",
        elapsedMs: Math.round(performance.now() - start),
        errorCode: apiError?.code ?? "WECHAT_REQUEST_FAILED",
        ...(apiError?.httpStatus === undefined ? {} : { httpStatus: apiError.httpStatus }),
        ...(apiError?.wechatErrorCode === undefined
          ? {}
          : { wechatErrorCode: apiError.wechatErrorCode }),
      });
      throw error;
    }
  }

  async #fail(
    job: WechatPublishingJob,
    code: string,
    status: "ASSET_UPLOAD_UNVERIFIED" | "CREATED_UNVERIFIED" | "FAILED" = "FAILED",
    errorMessage?: string,
    fields: Readonly<Record<string, unknown>> = {},
  ): Promise<PublishingDraftStatus> {
    const updated = await this.#store.transitionPublishing(job, status, {
      ...fields,
      errorCode: code,
      ...(errorMessage === undefined ? {} : { errorMessage }),
    });
    try {
      this.#options.onFailure?.({
        errorCode: code,
        intentId: job.id,
        operation: job.operation,
        phase: job.status,
        status,
      });
    } catch {
      // Logging must not change an already persisted result.
    }
    return updated.status;
  }

  async #delete(claimed: WechatPublishingJob): Promise<PublishingDraftStatus> {
    const target =
      claimed.targetIntentId === undefined
        ? undefined
        : await this.#store.getPublishingIntent(claimed.tenantId, claimed.targetIntentId);
    if (
      target === undefined ||
      target.operation === "DELETE" ||
      target.status !== "SUCCEEDED" ||
      target.accountId !== claimed.accountId ||
      target.tenantId !== claimed.tenantId ||
      target.userId !== claimed.userId ||
      (target.delivery && target.delivery.projectId !== claimed.delivery?.projectId) ||
      (claimed.delivery &&
        (!target.verifiedContent ||
          target.snapshotHash !== claimed.snapshotHash ||
          target.snapshotId !== claimed.snapshotId ||
          claimed.delivery.operation !== claimed.operation ||
          claimed.delivery.operation === "CREATE" ||
          claimed.delivery.targetIntentId !== target.id)) ||
      target.mediaId === undefined
    ) {
      return this.#fail(
        claimed,
        "WECHAT_DRAFT_TARGET_NOT_AVAILABLE",
        "FAILED",
        "待删除草稿不存在或不再可安全删除；尚未向微信发起请求。",
      );
    }
    const authorization = await this.#store.getAuthorization(claimed.tenantId, claimed.accountId);
    if (
      !claimed.bindingVersion ||
      authorization?.bindingVersion !== claimed.bindingVersion ||
      authorization.tenantId !== claimed.tenantId ||
      authorization.status !== "ACTIVE" ||
      !authorization.permissions.includes(11)
    ) {
      return this.#fail(
        claimed,
        "WECHAT_BINDING_STALE",
        "FAILED",
        "目标公众号授权不可用或缺少素材管理权限；尚未向微信删除草稿。",
      );
    }
    let accessToken: string;
    try {
      accessToken = await this.#accessToken(authorization, claimed);
    } catch (error) {
      return this.#fail(
        claimed,
        apiErrorCode(error, "WECHAT_TOKEN_UNAVAILABLE"),
        "FAILED",
        operationErrorMessage("获取公众号访问凭据", error),
      );
    }
    const deleting = await this.#store.transitionPublishing(claimed, "CREATING_DRAFT");
    try {
      await this.#permit(claimed, authorization);
      await this.#api.deleteDraft({
        accessToken,
        authorizerAppId: authorization.authorizerAppId,
        mediaId: target.mediaId,
      });
    } catch (error) {
      const unknown = !isWechatDraftApiError(error) || error.outcomeUnknown;
      return this.#fail(
        deleting,
        apiErrorCode(error, "WECHAT_DRAFT_DELETE_RESULT_UNKNOWN"),
        unknown ? "CREATED_UNVERIFIED" : "FAILED",
        operationErrorMessage("删除微信公众号草稿", error),
      );
    }
    const verifying = await this.#store.transitionPublishing(deleting, "VERIFYING");
    const succeeded = await this.#store.transitionPublishing(verifying, "SUCCEEDED", {
      errorCode: null,
    });
    return succeeded.status;
  }

  async #process(claimed: WechatPublishingJob): Promise<PublishingDraftStatus> {
    // A legacy record can lack read-back evidence. It must never fall through to a write.
    if (claimed.status === "VERIFYING") {
      return this.#reverify(claimed);
    }
    if (claimed.operation === "DELETE") {
      return this.#delete(claimed);
    }
    const targetIntent =
      claimed.operation === "UPDATE" && claimed.targetIntentId !== undefined
        ? await this.#store.getPublishingIntent(claimed.tenantId, claimed.targetIntentId)
        : undefined;
    if (
      claimed.operation === "UPDATE" &&
      (targetIntent === undefined ||
        targetIntent.operation === "DELETE" ||
        targetIntent.status !== "SUCCEEDED" ||
        targetIntent.accountId !== claimed.accountId ||
        targetIntent.tenantId !== claimed.tenantId ||
        targetIntent.userId !== claimed.userId ||
        (targetIntent.delivery &&
          targetIntent.delivery.projectId !== claimed.delivery?.projectId) ||
        (claimed.delivery &&
          (!targetIntent.verifiedContent ||
            claimed.delivery.operation !== claimed.operation ||
            claimed.delivery.targetIntentId !== targetIntent.id)) ||
        targetIntent.mediaId === undefined)
    ) {
      return this.#fail(
        claimed,
        "WECHAT_DRAFT_TARGET_NOT_AVAILABLE",
        "FAILED",
        "待覆盖草稿不存在或不再可安全修改；尚未向微信发起请求。",
      );
    }
    const snapshot = await this.#store.getPublishingSnapshot(claimed.tenantId, claimed.snapshotId);
    if (
      snapshot === undefined ||
      !claimed.bindingVersion ||
      snapshot.tenantId !== claimed.tenantId ||
      snapshot.userId !== claimed.userId ||
      !sameDeliveryScope(snapshot.delivery, claimed.delivery) ||
      (claimed.delivery && claimed.delivery.operation !== claimed.operation) ||
      !matchesPublishingBinding(snapshot, claimed.accountId, claimed.bindingVersion) ||
      snapshot.snapshotHash !== claimed.snapshotHash ||
      (snapshot.legacyPreview && !(await this.#store.hasExactApproval(claimed))) ||
      !snapshot.preflightOk ||
      snapshot.coverCrop1To1 === undefined ||
      snapshot.coverCrop235To1 === undefined
    ) {
      return this.#fail(
        claimed,
        "SNAPSHOT_STALE",
        "FAILED",
        "发布快照不存在、校验失败或已经失效；尚未向微信发起请求。",
      );
    }
    const inlineAssets = snapshot.inlineAssets ?? [];
    const [cover, htmlObject, inlineObjects] = await Promise.all([
      this.#objects.getObject(snapshot.coverObjectKey, MAXIMUM_COVER_BYTES),
      this.#objects.getObject(snapshot.htmlObjectKey, MAXIMUM_HTML_BYTES),
      Promise.all(
        inlineAssets.map((asset) =>
          this.#objects.getObject(asset.objectKey, MAXIMUM_INLINE_IMAGE_BYTES),
        ),
      ),
    ]);
    if (cover === undefined || sha256(cover.bytes) !== snapshot.coverHash) {
      return this.#fail(
        claimed,
        "SNAPSHOT_OBJECT_INVALID",
        "FAILED",
        "封面对象缺失或内容校验失败；尚未向微信发起请求。",
      );
    }
    if (htmlObject === undefined || sha256(htmlObject.bytes) !== snapshot.htmlHash) {
      return this.#fail(
        claimed,
        "SNAPSHOT_OBJECT_INVALID",
        "FAILED",
        "正文 HTML 对象缺失或内容校验失败；尚未向微信发起请求。",
      );
    }
    const invalidInlineIndex = inlineObjects.findIndex(
      (object, index) =>
        object === undefined || sha256(object.bytes) !== inlineAssets[index]?.sha256,
    );
    if (invalidInlineIndex >= 0) {
      const asset = inlineAssets[invalidInlineIndex];
      return this.#fail(
        claimed,
        "SNAPSHOT_OBJECT_INVALID",
        "FAILED",
        asset === undefined
          ? `第 ${String(invalidInlineIndex + 1)} 张正文图片对象缺失或内容校验失败；尚未向微信发起请求。`
          : `正文图片对象缺失或内容校验失败（${inlineAssetContext(asset, invalidInlineIndex).join("，")}）；尚未向微信发起请求。`,
      );
    }
    let html: string;
    try {
      html = new TextDecoder("utf-8", { fatal: true }).decode(htmlObject.bytes);
    } catch {
      return this.#fail(
        claimed,
        "SNAPSHOT_HTML_INVALID",
        "FAILED",
        "正文 HTML 不是有效的 UTF-8 文本；尚未向微信发起请求。",
      );
    }

    const authorization = await this.#store.getAuthorization(claimed.tenantId, claimed.accountId);
    if (
      !claimed.bindingVersion ||
      authorization?.bindingVersion !== claimed.bindingVersion ||
      authorization.tenantId !== claimed.tenantId ||
      authorization.status !== "ACTIVE" ||
      !authorization.permissions.includes(11)
    ) {
      return this.#fail(
        claimed,
        "WECHAT_BINDING_STALE",
        "FAILED",
        "目标公众号授权不可用或缺少素材管理权限；尚未向微信上传图片或创建草稿。",
      );
    }

    let accessToken: string;
    try {
      accessToken = await this.#accessToken(authorization, claimed);
    } catch (error) {
      return this.#fail(
        claimed,
        apiErrorCode(error, "WECHAT_TOKEN_UNAVAILABLE"),
        "FAILED",
        operationErrorMessage("获取公众号访问凭据", error),
      );
    }

    const uploading = await this.#store.transitionPublishing(claimed, "UPLOADING_ASSETS");
    let coverMediaId = uploading.coverMediaId;
    if (coverMediaId === undefined) {
      try {
        coverMediaId = await this.#store.findCoverMediaId(
          uploading.tenantId,
          uploading.accountId,
          snapshot.coverHash,
        );
      } catch {
        return this.#fail(
          uploading,
          "WECHAT_COVER_ASSET_LOOKUP_FAILED",
          "FAILED",
          "查询可复用封面回执失败；尚未向微信上传图片或创建草稿。",
        );
      }
    }
    if (coverMediaId === undefined) {
      let uploadedMediaId: string;
      try {
        const extension = snapshot.coverMediaType === "image/png" ? "png" : "jpg";
        const uploaded = await this.#upload(
          {
            intentId: uploading.id,
            role: "cover",
            imageIndex: 1,
            mediaType: snapshot.coverMediaType,
            fileBytes: cover.bytes.byteLength,
          },
          async () => {
            await this.#permit(claimed, authorization);
            return this.#api.uploadPermanentImage({
              accessToken,
              authorizerAppId: authorization.authorizerAppId,
              bytes: cover.bytes,
              filename: `dxc-cover-${snapshot.coverHash.slice(0, 12)}.${extension}`,
              mediaType: snapshot.coverMediaType,
            });
          },
        );
        uploadedMediaId = uploaded.mediaId;
      } catch (error) {
        const unknown = !isWechatDraftApiError(error) || error.outcomeUnknown;
        return this.#fail(
          uploading,
          apiErrorCode(error, "WECHAT_COVER_UPLOAD_RESULT_UNKNOWN"),
          unknown ? "ASSET_UPLOAD_UNVERIFIED" : "FAILED",
          operationErrorMessage("上传封面", error, [
            "素材角色：封面",
            `格式：${snapshot.coverMediaType}`,
          ]),
        );
      }
      try {
        coverMediaId = await this.#store.saveCoverMediaId({
          accountId: uploading.accountId,
          coverHash: snapshot.coverHash,
          mediaId: uploadedMediaId,
          tenantId: uploading.tenantId,
        });
      } catch {
        return this.#fail(
          uploading,
          "WECHAT_COVER_ASSET_STORE_FAILED",
          "ASSET_UPLOAD_UNVERIFIED",
          "微信已返回封面上传成功，但 DxC 保存封面回执失败；尚未创建草稿，也没有重复上传封面。",
          { coverMediaId: uploadedMediaId },
        );
      }
    }

    const inlineReplacements = new Map<string, string>();
    for (const [index, asset] of inlineAssets.entries()) {
      const object = inlineObjects[index];
      if (object === undefined) {
        return this.#fail(
          uploading,
          "SNAPSHOT_INLINE_OBJECT_INVALID",
          "FAILED",
          `正文图片对象缺失（${inlineAssetContext(asset, index).join("，")}）；尚未创建草稿。`,
        );
      }
      const sendInline = this.#api.uploadArticleImage?.bind(this.#api);
      if (sendInline === undefined) {
        return this.#fail(
          uploading,
          "WECHAT_INLINE_IMAGE_UPLOAD_UNAVAILABLE",
          "FAILED",
          `当前微信适配器不支持上传正文图片（${inlineAssetContext(asset, index).join("，")}）；尚未创建草稿。`,
        );
      }
      let uploadedUrl: string;
      try {
        const extension = asset.mediaType === "image/png" ? "png" : "jpg";
        const uploaded = await this.#upload(
          {
            intentId: uploading.id,
            role: "inline",
            imageIndex: index + 1,
            mediaType: asset.mediaType,
            fileBytes: object.bytes.byteLength,
          },
          async () => {
            await this.#permit(claimed, authorization);
            return sendInline({
              accessToken,
              authorizerAppId: authorization.authorizerAppId,
              bytes: object.bytes,
              filename: `dxc-inline-${asset.sha256.slice(0, 12)}.${extension}`,
              mediaType: asset.mediaType,
            });
          },
        );
        uploadedUrl = uploaded.url;
      } catch (error) {
        const unknown = !isWechatDraftApiError(error) || error.outcomeUnknown;
        return this.#fail(
          uploading,
          apiErrorCode(error, "WECHAT_INLINE_IMAGE_UPLOAD_RESULT_UNKNOWN"),
          unknown ? "ASSET_UPLOAD_UNVERIFIED" : "FAILED",
          operationErrorMessage("上传正文图片", error, inlineAssetContext(asset, index)),
        );
      }
      let parsedUploadedUrl: URL;
      try {
        parsedUploadedUrl = new URL(uploadedUrl);
      } catch {
        return this.#fail(
          uploading,
          "WECHAT_INLINE_IMAGE_URL_INVALID",
          "FAILED",
          `微信返回的正文图片地址不是有效 URL（${inlineAssetContext(asset, index).join("，")}）；尚未创建草稿。`,
        );
      }
      if (parsedUploadedUrl.protocol !== "https:" && parsedUploadedUrl.protocol !== "http:") {
        return this.#fail(
          uploading,
          "WECHAT_INLINE_IMAGE_URL_INVALID",
          "FAILED",
          `微信返回的正文图片地址不是 HTTP(S) URL（${inlineAssetContext(asset, index).join("，")}）；尚未创建草稿。`,
        );
      }
      inlineReplacements.set(asset.logicalPath, uploadedUrl);
    }
    const deliveryHtml = rewriteWechatAssetSources(html, inlineReplacements);
    const deliveryHtmlBytes = Buffer.byteLength(deliveryHtml, "utf8");
    const draftEndpoint = claimed.operation === "UPDATE" ? "draft/update" : "draft/add";
    if (deliveryHtmlBytes > WECHAT_ARTICLE_CONTENT_BYTE_LIMIT) {
      return this.#fail(
        uploading,
        "WECHAT_DELIVERY_HTML_BYTE_LIMIT_EXCEEDED",
        "FAILED",
        `正文图片替换后的最终正文为 ${String(deliveryHtmlBytes)}/${String(WECHAT_ARTICLE_CONTENT_BYTE_LIMIT)} 个 UTF-8 字节，超过微信正文小于 1 MiB 的限制，已在调用 ${draftEndpoint} 前停止。请缩短正文并重新生成不可变预览、重新查看确认后创建新草稿任务。`,
      );
    }
    if (deliveryHtml.length > WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT) {
      return this.#fail(
        uploading,
        "WECHAT_DELIVERY_HTML_CHARACTER_LIMIT_EXCEEDED",
        "FAILED",
        `正文图片替换后的最终正文为 ${String(deliveryHtml.length)}/${String(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)} 个字符，渲染正文为 ${String(html.length)} 个字符，共替换 ${String(inlineReplacements.size)} 张正文图片；超过微信正文少于 2 万字符的限制，已在调用 ${draftEndpoint} 前停止。请缩短正文并重新生成不可变预览、重新查看确认后创建新草稿任务。`,
      );
    }
    const expectation = verificationExpectation(deliveryHtml, inlineReplacements);

    const creating = await this.#store.transitionPublishing(uploading, "CREATING_DRAFT", {
      coverMediaId,
      ...(claimed.operation === "UPDATE" && targetIntent?.mediaId !== undefined
        ? { mediaId: targetIntent.mediaId }
        : {}),
      verificationExpectation: expectation,
    });
    let mediaId: string;
    try {
      const article = {
        author: snapshot.author,
        content: deliveryHtml,
        digest: snapshot.digest,
        needOpenComment: snapshot.commentsEnabled ? (1 as const) : (0 as const),
        onlyFansCanComment: 0 as const,
        picCrop1To1: snapshot.coverCrop1To1,
        picCrop235To1: snapshot.coverCrop235To1,
        thumbMediaId: coverMediaId,
        title: snapshot.title,
      };
      if (claimed.operation === "UPDATE") {
        if (targetIntent?.mediaId === undefined) {
          throw new WechatDraftApiError("WECHAT_DRAFT_TARGET_NOT_AVAILABLE", false);
        }
        mediaId = targetIntent.mediaId;
        await this.#permit(claimed, authorization);
        await this.#api.updateDraft({
          accessToken,
          authorizerAppId: authorization.authorizerAppId,
          article,
          mediaId,
        });
      } else {
        await this.#permit(claimed, authorization);
        const created = await this.#api.addDraft({
          accessToken,
          authorizerAppId: authorization.authorizerAppId,
          article,
        });
        mediaId = created.mediaId;
      }
    } catch (error) {
      const unknown = !isWechatDraftApiError(error) || error.outcomeUnknown;
      const requestInvalid =
        isWechatDraftApiError(error) && error.code === "WECHAT_REQUEST_INVALID";
      return this.#fail(
        creating,
        apiErrorCode(
          error,
          claimed.operation === "UPDATE"
            ? "WECHAT_DRAFT_UPDATE_RESULT_UNKNOWN"
            : "WECHAT_DRAFT_CREATE_RESULT_UNKNOWN",
        ),
        unknown ? "CREATED_UNVERIFIED" : "FAILED",
        requestInvalid
          ? `微信公众号草稿请求未通过本地参数校验；请核对标题、作者、摘要、最终正文长度、封面 MediaID 和裁切坐标。校验发生在调用 ${draftEndpoint} 前，请求未发送给微信；修改输入后必须重新生成不可变预览并重新确认。`
          : operationErrorMessage(
              claimed.operation === "UPDATE" ? "覆盖微信公众号草稿" : "创建微信公众号草稿",
              error,
            ),
      );
    }

    const verifying = await this.#store.transitionPublishing(creating, "VERIFYING", {
      mediaId,
    });
    let draft: Awaited<ReturnType<WechatDraftApiPort["getDraft"]>>;
    try {
      await this.#permit(claimed, authorization);
      draft = await this.#api.getDraft({
        accessToken,
        authorizerAppId: authorization.authorizerAppId,
        mediaId,
      });
    } catch (error) {
      return this.#fail(
        verifying,
        apiErrorCode(error, "WECHAT_DRAFT_READBACK_FAILED"),
        "CREATED_UNVERIFIED",
        operationErrorMessage("回读微信公众号草稿", error),
      );
    }

    const verification = verificationForExpectation(
      draft.article,
      snapshot,
      expectation,
      coverMediaId,
    );
    if (!verificationPassed(verification)) {
      this.#options.onVerification?.({
        intentId: verifying.id,
        status: "CREATED_UNVERIFIED",
        verification,
      });
      return this.#fail(
        verifying,
        verificationMismatchErrorCode(verification),
        "CREATED_UNVERIFIED",
        undefined,
        { verification },
      );
    }
    this.#options.onVerification?.({
      intentId: verifying.id,
      status: "SUCCEEDED",
      verification,
    });
    const succeeded = await this.#store.transitionPublishing(verifying, "SUCCEEDED", {
      verification,
    });
    return succeeded.status;
  }

  async #reverify(original: WechatPublishingJob): Promise<PublishingDraftStatus> {
    // Only a read may use the migration baseline. A later grant always has a new UUID.
    const claimed = original.bindingVersion
      ? original
      : { ...original, bindingVersion: original.accountId };
    const mediaId = claimed.mediaId;
    const expectation = claimed.verificationExpectation;
    const coverMediaId = claimed.coverMediaId;
    if (mediaId === undefined || expectation === undefined || coverMediaId === undefined) {
      return this.#fail(
        claimed,
        "WECHAT_DRAFT_REVERIFY_EXPECTATION_MISSING",
        "CREATED_UNVERIFIED",
        "重新回读草稿所需的草稿回执、封面回执或核验预期不完整；没有重新创建草稿。",
      );
    }
    const snapshot = await this.#store.getPublishingSnapshot(claimed.tenantId, claimed.snapshotId);
    if (
      snapshot === undefined ||
      (snapshot.legacyPreview
        ? !original.bindingVersion ||
          !matchesPublishingBinding(snapshot, claimed.accountId, original.bindingVersion)
        : snapshot.bindingVersion !== original.bindingVersion) ||
      snapshot.tenantId !== original.tenantId ||
      snapshot.userId !== original.userId ||
      !sameDeliveryScope(snapshot.delivery, original.delivery) ||
      (snapshot.accountId !== undefined && snapshot.accountId !== claimed.accountId) ||
      snapshot.snapshotHash !== claimed.snapshotHash ||
      (snapshot.legacyPreview && !(await this.#store.hasExactApproval(claimed))) ||
      !snapshot.preflightOk
    ) {
      return this.#fail(
        claimed,
        "SNAPSHOT_STALE",
        "CREATED_UNVERIFIED",
        "重新回读草稿时发现发布快照不存在、校验失败或已经失效；没有重新创建草稿。",
      );
    }
    const authorization = await this.#store.getAuthorization(claimed.tenantId, claimed.accountId);
    if (
      !claimed.bindingVersion ||
      authorization?.bindingVersion !== claimed.bindingVersion ||
      authorization.tenantId !== claimed.tenantId ||
      authorization.status !== "ACTIVE" ||
      !authorization.permissions.includes(11)
    ) {
      return this.#fail(
        claimed,
        "WECHAT_BINDING_STALE",
        "CREATED_UNVERIFIED",
        "重新回读草稿时目标公众号授权不可用或缺少素材管理权限；没有重新创建草稿。",
      );
    }
    let accessToken: string;
    try {
      accessToken = await this.#accessToken(authorization, claimed);
    } catch (error) {
      return this.#fail(
        claimed,
        apiErrorCode(error, "WECHAT_TOKEN_UNAVAILABLE"),
        "CREATED_UNVERIFIED",
        operationErrorMessage("重新回读前获取公众号访问凭据", error),
      );
    }
    let draft: Awaited<ReturnType<WechatDraftApiPort["getDraft"]>>;
    try {
      await this.#permit(claimed, authorization);
      draft = await this.#api.getDraft({
        accessToken,
        authorizerAppId: authorization.authorizerAppId,
        mediaId,
      });
    } catch (error) {
      return this.#fail(
        claimed,
        apiErrorCode(error, "WECHAT_DRAFT_READBACK_FAILED"),
        "CREATED_UNVERIFIED",
        operationErrorMessage("重新回读微信公众号草稿", error),
      );
    }
    const verification = verificationForExpectation(
      draft.article,
      snapshot,
      expectation,
      coverMediaId,
    );
    const status = verificationPassed(verification) ? "SUCCEEDED" : "CREATED_UNVERIFIED";
    this.#options.onVerification?.({ intentId: claimed.id, status, verification });
    if (status === "CREATED_UNVERIFIED") {
      return this.#fail(claimed, verificationMismatchErrorCode(verification), status, undefined, {
        verification,
      });
    }
    const updated = await this.#store.transitionPublishing(claimed, status, {
      errorCode: null,
      verification,
    });
    return updated.status;
  }
}
