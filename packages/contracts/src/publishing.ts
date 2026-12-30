import { z } from "zod";

export const wechatUploadFailureDescriptions = {
  WECHAT_UPLOAD_DEADLINE_EXCEEDED: "上传超过本地等待时限",
  WECHAT_UPLOAD_CONNECT_TIMEOUT: "建立网络连接超时",
  WECHAT_UPLOAD_CONNECTION_RESET: "网络连接中断",
  WECHAT_UPLOAD_CONNECTION_REFUSED: "网络连接被拒绝",
  WECHAT_UPLOAD_DNS_FAILED: "域名解析失败",
  WECHAT_UPLOAD_TLS_FAILED: "安全连接校验失败",
  WECHAT_UPLOAD_RESPONSE_TIMEOUT: "网络层等待响应超时",
  WECHAT_UPLOAD_HTTP_ERROR: "上传接口返回 HTTP 错误",
  WECHAT_UPLOAD_RESPONSE_READ_FAILED: "读取上传回执时连接异常",
} as const;

export const wechatUploadFailureCodeSchema = z.enum(
  Object.keys(wechatUploadFailureDescriptions) as (keyof typeof wechatUploadFailureDescriptions)[],
);

export const WECHAT_DIGEST_CHARACTER_LIMIT = 120;
export const WECHAT_TITLE_CHARACTER_LIMIT = 32;

export function unicodeCharacterCount(value: string): number {
  return Array.from(value).length;
}

function publishingTextSchema(limit: number) {
  return z
    .string()
    .min(1)
    .superRefine((value, context) => {
      const length = unicodeCharacterCount(value);
      if (length > limit) {
        context.addIssue({
          code: "too_big",
          origin: "string",
          maximum: limit,
          inclusive: true,
          message: `Expected at most ${limit} Unicode code points, received ${length}`,
        });
      }
    });
}
export const publishingDigestSchema = publishingTextSchema(WECHAT_DIGEST_CHARACTER_LIMIT);
export const publishingTitleSchema = publishingTextSchema(WECHAT_TITLE_CHARACTER_LIMIT);

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

/**
 * 微信后台把半角 ASCII 记为半个汉字宽度，其他 Unicode 码点记为一个汉字宽度。
 * 接口文档写“16 个字”，但公众号后台以 8 个汉字宽度展示；保留两个单位，避免调用方
 * 再用 UTF-8 字节数或 JavaScript 字符串长度猜测同一限制。
 */
export const WECHAT_AUTHOR_DISPLAY_CHARACTER_LIMIT = 8;
export const WECHAT_AUTHOR_WIDTH_UNIT_LIMIT = WECHAT_AUTHOR_DISPLAY_CHARACTER_LIMIT * 2;

/** 微信新增草稿接口要求正文少于 2 万字符且小于 1 MiB。 */
export const WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT = 19_999;
export const WECHAT_ARTICLE_CONTENT_BYTE_LIMIT = 1024 * 1024 - 1;

/**
 * 发布前无法知道微信上传正文图片后返回的 URL；每个图片引用按 512 个 HTML 字符做容量预算。
 * 这不是微信声明的 URL 上限，Worker 仍须以替换后的真实正文做最终校验。
 */
export const WECHAT_ARTICLE_IMAGE_URL_CHARACTER_BUDGET = 512;

export function wechatAuthorWidthUnits(value: string): number {
  return [...value].reduce(
    (total, character) => total + ((character.codePointAt(0) ?? 0) <= 0x7f ? 1 : 2),
    0,
  );
}

export function wechatAuthorDisplayCharacters(value: string): number {
  return Math.ceil(wechatAuthorWidthUnits(value) / 2);
}

export function wechatAuthorFits(value: string): boolean {
  return wechatAuthorWidthUnits(value) <= WECHAT_AUTHOR_WIDTH_UNIT_LIMIT;
}

/**
 * 模板由云端固定注册；只有短时预览页可以选择一个已发布版本，不能提交 CSS 或 HTML。
 * `wechat-minimal@1` 是既有快照兼容模板，其余主题依据 WeMD 的 MIT 主题设计
 * 转写为 DxC 的受控内联样式令牌。
 */
export const wechatTemplateIdSchema = z.enum([
  "wechat-minimal@1",
  "wechat-academic-paper@1",
  "wechat-aurora-glass@1",
  "wechat-bauhaus@1",
  "wechat-cyberpunk-neon@1",
  "wechat-knowledge-base@1",
  "wechat-luxury-gold@1",
  "wechat-morandi-forest@1",
  "wechat-neo-brutalism@1",
  "wechat-receipt@1",
  "wechat-sunset-film@1",
]);

export const publishingUploadKindSchema = z.enum(["article-source", "cover-image", "inline-image"]);
export const publishingUploadMediaTypeSchema = z.enum([
  "text/markdown",
  "text/plain",
  "image/jpeg",
  "image/png",
]);

export const createPublishingUploadRequestSchema = z
  .object({
    fileName: z.string().trim().min(1).max(160),
    kind: publishingUploadKindSchema,
    mediaType: publishingUploadMediaTypeSchema,
    sha256: sha256Schema,
    size: z
      .number()
      .int()
      .positive()
      .max(5 * 1024 * 1024),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.kind === "article-source" &&
      value.mediaType !== "text/markdown" &&
      value.mediaType !== "text/plain"
    ) {
      context.addIssue({
        code: "custom",
        message: "article source requires a text media type",
        path: ["mediaType"],
      });
    }
    if (
      (value.kind === "cover-image" || value.kind === "inline-image") &&
      value.mediaType !== "image/jpeg" &&
      value.mediaType !== "image/png"
    ) {
      context.addIssue({
        code: "custom",
        message: "image upload requires a supported image media type",
        path: ["mediaType"],
      });
    }
    if (value.kind === "article-source" && value.size > 512 * 1024) {
      context.addIssue({
        code: "custom",
        message: "article source exceeds the maximum size",
        path: ["size"],
      });
    }
    if (value.kind === "inline-image" && value.size >= 1024 * 1024) {
      context.addIssue({
        code: "custom",
        message: "inline image must be smaller than 1 MiB",
        path: ["size"],
      });
    }
  });

export const publishingUploadSessionSchema = z
  .object({
    expiresAt: z.iso.datetime(),
    id: z.uuid(),
    kind: publishingUploadKindSchema,
    uploadUrl: z.url(),
  })
  .strict();

export const publishingUploadReceiptSchema = z
  .object({
    id: z.uuid(),
    sha256: sha256Schema,
    size: z
      .number()
      .int()
      .positive()
      .max(5 * 1024 * 1024),
    status: z.literal("UPLOADED"),
  })
  .strict();

export const publishingCropCoordinatesSchema = z
  .string()
  .regex(
    /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)_(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)_(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)_(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/u,
  )
  .refine((value) => {
    const [x1, y1, x2, y2] = value.split("_").map(Number);
    return (
      x1 !== undefined &&
      y1 !== undefined &&
      x2 !== undefined &&
      y2 !== undefined &&
      x1 < x2 &&
      y1 < y2
    );
  }, "crop coordinates must describe a positive rectangle");

export const createPublishingArticleRequestSchema = z
  .object({
    coverCrop1To1: publishingCropCoordinatesSchema,
    coverCrop235To1: z.literal("0_0_1_1"),
    coverUploadId: z.uuid(),
    inlineAssets: z
      .array(
        z
          .object({
            logicalPath: z.string().trim().min(1).max(240),
            uploadId: z.uuid(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    sourceUploadId: z.uuid(),
  })
  .strict()
  .superRefine((value, context) => {
    const inlineAssets = value.inlineAssets ?? [];
    const logicalPaths = inlineAssets.map((asset) => asset.logicalPath);
    const uploadIds = inlineAssets.map((asset) => asset.uploadId);
    if (new Set(logicalPaths).size !== logicalPaths.length) {
      context.addIssue({
        code: "custom",
        message: "inline asset logical paths must be unique",
        path: ["inlineAssets"],
      });
    }
    if (new Set(uploadIds).size !== uploadIds.length) {
      context.addIssue({
        code: "custom",
        message: "inline asset uploads must be unique",
        path: ["inlineAssets"],
      });
    }
  });

export const publishingInlineAssetSchema = z
  .object({
    logicalPath: z.string().trim().min(1).max(240),
    mediaType: z.enum(["image/jpeg", "image/png"]),
    sha256: sha256Schema,
  })
  .strict();

export const publishingArticleSchema = z
  .object({
    cover: z
      .object({
        height: z.number().int().positive().max(12_000),
        mediaType: z.enum(["image/jpeg", "image/png"]),
        width: z.number().int().positive().max(12_000),
      })
      .strict(),
    coverCrop1To1: publishingCropCoordinatesSchema,
    coverCrop235To1: z.literal("0_0_1_1"),
    coverHash: sha256Schema,
    createdAt: z.iso.datetime(),
    id: z.uuid(),
    inlineAssets: z.array(publishingInlineAssetSchema).max(20).default([]),
    sourceHash: sha256Schema,
  })
  .strict();

export function verifiedDraftContent(
  value:
    | {
        readonly authorMatched: boolean;
        readonly titleMatched: boolean;
        readonly digestMatched: boolean;
        readonly contentMatched: boolean;
        readonly coverMatched?: boolean | null | undefined;
        readonly imageMismatches?: readonly unknown[] | undefined;
        readonly firstDifference?: string | null | undefined;
      }
    | undefined,
) {
  return (
    !!value &&
    value.authorMatched &&
    value.titleMatched &&
    value.digestMatched &&
    value.contentMatched &&
    value.coverMatched === true &&
    !value.firstDifference &&
    !value.imageMismatches?.length
  );
}
export function draftSelectionIdentity(
  rootHash: string,
  selectedHash: string,
  revision: number,
  operation: string,
  targetId?: string,
) {
  return [rootHash, selectedHash, revision, operation, targetId ?? "new"].join(":");
}
export const publishingDeliveryScopeSchema = z.discriminatedUnion("operation", [
  z.object({ projectId: z.uuid(), roundId: z.uuid(), operation: z.literal("CREATE") }).strict(),
  z
    .object({
      projectId: z.uuid(),
      roundId: z.uuid(),
      operation: z.literal("UPDATE"),
      targetIntentId: z.uuid(),
    })
    .strict(),
  z
    .object({
      projectId: z.uuid(),
      roundId: z.uuid(),
      operation: z.literal("DELETE"),
      targetIntentId: z.uuid(),
    })
    .strict(),
]);
export type PublishingDeliveryScope = z.infer<typeof publishingDeliveryScopeSchema>;
export function sameDeliveryScope(
  a: PublishingDeliveryScope | undefined,
  b: PublishingDeliveryScope | undefined,
) {
  return (
    a?.projectId === b?.projectId &&
    a?.roundId === b?.roundId &&
    a?.operation === b?.operation &&
    (a && a.operation !== "CREATE" ? a.targetIntentId : undefined) ===
      (b && b.operation !== "CREATE" ? b.targetIntentId : undefined)
  );
}
// Pre-0.3.30 clients supply their selected account only at approval. Never accept this scope over HTTP.
export const legacyPreviewScopeSchema = z
  .object({
    roundId: z.uuid(),
    bindings: z
      .array(z.object({ accountId: z.uuid(), bindingVersion: z.uuid() }).strict())
      .min(1)
      .refine((items) => new Set(items.map((item) => item.accountId)).size === items.length),
  })
  .strict();
export type LegacyPreviewScope = z.infer<typeof legacyPreviewScopeSchema>;

export function matchesPublishingBinding(
  snapshot: {
    readonly accountId?: string;
    readonly bindingVersion?: string;
    readonly legacyPreview?: LegacyPreviewScope;
    readonly delivery?: PublishingDeliveryScope;
  },
  accountId: string,
  bindingVersion: string,
) {
  if (!snapshot.legacyPreview)
    return snapshot.accountId === accountId && snapshot.bindingVersion === bindingVersion;
  return (
    !snapshot.delivery &&
    !snapshot.accountId &&
    !snapshot.bindingVersion &&
    snapshot.legacyPreview.bindings.some(
      (item) => item.accountId === accountId && item.bindingVersion === bindingVersion,
    )
  );
}

export const createPublishingRenderSnapshotRequestSchema = z
  .object({
    delivery: publishingDeliveryScopeSchema.optional(),
    bindingVersion: z.uuid().optional(),
    accountId: z.uuid().optional(),
    templateId: wechatTemplateIdSchema.optional(),
    title: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .refine(
    (value) =>
      !!value.delivery === !!value.bindingVersion &&
      value.delivery?.operation !== "DELETE" &&
      (!value.delivery || !!value.accountId) &&
      (!!value.accountId || !!value.templateId),
    { message: "Snapshot requires matching delivery and binding version" },
  );

export const publishingPreflightIssueSchema = z
  .object({
    code: z.string().trim().min(1),
    message: z.string().trim().min(1),
    path: z.string().trim().min(1).optional(),
  })
  .strict();

export const publishingPreflightSchema = z
  .object({
    errors: z.array(publishingPreflightIssueSchema),
    metrics: z
      .object({
        digestCharacters: z.number().int().nonnegative(),
        externalLinkCount: z.number().int().nonnegative(),
        htmlCharacters: z.number().int().nonnegative(),
        imageCount: z.number().int().nonnegative(),
        tableCount: z.number().int().nonnegative(),
      })
      .strict(),
    ok: z.boolean(),
    warnings: z.array(publishingPreflightIssueSchema),
  })
  .strict();

export const publishingRenderSnapshotSchema = z
  .object({
    delivery: publishingDeliveryScopeSchema.optional(),
    bindingVersion: z.uuid().optional(),
    articleId: z.uuid(),
    assetManifestHash: sha256Schema,
    author: z
      .string()
      .trim()
      .min(1)
      .max(WECHAT_AUTHOR_WIDTH_UNIT_LIMIT)
      .refine(wechatAuthorFits, "author exceeds the WeChat display-width limit"),
    commentsEnabled: z.boolean(),
    coverCrop1To1: publishingCropCoordinatesSchema,
    coverCrop235To1: z.literal("0_0_1_1"),
    coverHash: sha256Schema,
    createdAt: z.iso.datetime(),
    digest: z.string().trim().pipe(publishingDigestSchema),
    htmlHash: sha256Schema,
    id: z.uuid(),
    inlineAssets: z.array(publishingInlineAssetSchema).max(20).default([]),
    preflight: publishingPreflightSchema,
    rendererVersion: z.string().trim().min(1),
    snapshotHash: sha256Schema,
    sourceHash: sha256Schema,
    templateId: wechatTemplateIdSchema,
    title: z.string().trim().pipe(publishingTitleSchema),
  })
  .strict();

export const createPublishingPreviewLinkRequestSchema = z
  .object({
    snapshotHash: sha256Schema,
  })
  .strict();

export const publishingPreviewLinkSchema = z
  .object({
    createdAt: z.iso.datetime().optional(),
    expiresAt: z.iso.datetime(),
    expiresInSeconds: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60)
      .optional(),
    snapshotHash: sha256Schema,
    url: z.url(),
  })
  .strict();

export const publishingPreviewSelectionStateSchema = z
  .object({
    rootSnapshotHash: sha256Schema,
    rootSnapshotId: z.uuid(),
    selectedSnapshotHash: sha256Schema,
    selectedSnapshotId: z.uuid(),
    selectionRevision: z.number().int().nonnegative(),
    templateId: wechatTemplateIdSchema,
    updatedAt: z.iso.datetime(),
    preflightOk: z.boolean().optional(),
    viewed: z.boolean(),
    viewedAt: z.iso.datetime().nullable(),
  })
  .strict();

export const createPublishingApprovalRequestSchema = z
  .object({
    accountId: z.uuid(),
    confirmed: z.literal(true),
    selectedSnapshotHash: sha256Schema,
    selectedSnapshotId: z.uuid(),
    selectionRevision: z.number().int().nonnegative(),
    snapshotHash: sha256Schema,
    templateId: wechatTemplateIdSchema,
  })
  .strict();

export const publishingApprovalSchema = z
  .object({
    accountId: z.uuid(),
    confirmedAt: z.iso.datetime(),
    id: z.uuid(),
    rootSnapshotHash: sha256Schema,
    rootSnapshotId: z.uuid(),
    selectedSnapshotHash: sha256Schema,
    selectedSnapshotId: z.uuid(),
    templateId: wechatTemplateIdSchema,
  })
  .strict();

export const publishingDraftOperationSchema = z.enum(["CREATE", "UPDATE", "DELETE"]);

export const createPublishingDraftIntentRequestSchema = z
  .object({
    delivery: publishingDeliveryScopeSchema.optional(),
    deleteBindingVersion: z.uuid().optional(),
    approvalId: z.uuid().optional(),
    operation: publishingDraftOperationSchema.default("CREATE"),
    previousIntentId: z.uuid().optional(),
    targetIntentId: z.uuid().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.delivery &&
      (value.operation !== value.delivery.operation ||
        (value.delivery.operation !== "CREATE" &&
          value.delivery.targetIntentId !== value.targetIntentId))
    ) {
      context.addIssue({
        code: "custom",
        path: ["delivery"],
        message: "Delivery operation or target mismatch",
      });
    }
    if (
      value.operation === "DELETE"
        ? value.delivery && !value.deleteBindingVersion
        : !!value.deleteBindingVersion
    )
      context.addIssue({
        code: "custom",
        path: ["deleteBindingVersion"],
        message: "Only scoped DELETE requires an explicit binding version",
      });
    const requiresApproval = value.operation === "CREATE" || value.operation === "UPDATE";
    if (requiresApproval !== (value.approvalId !== undefined)) {
      context.addIssue({
        code: "custom",
        message: requiresApproval
          ? `${value.operation} requires approvalId`
          : "DELETE does not accept approvalId",
        path: ["approvalId"],
      });
    }
    const requiresTarget = value.operation === "UPDATE" || value.operation === "DELETE";
    if (requiresTarget !== (value.targetIntentId !== undefined)) {
      context.addIssue({
        code: "custom",
        message: requiresTarget
          ? `${value.operation} requires targetIntentId`
          : "CREATE does not accept targetIntentId",
        path: ["targetIntentId"],
      });
    }
    if (value.operation === "DELETE" && value.previousIntentId !== undefined) {
      context.addIssue({
        code: "custom",
        message: "DELETE does not accept previousIntentId",
        path: ["previousIntentId"],
      });
    }
  });

export const publishingDraftStatusSchema = z.enum([
  "QUEUED",
  "PREPARING",
  "UPLOADING_ASSETS",
  "ASSET_UPLOAD_UNVERIFIED",
  "CREATING_DRAFT",
  "VERIFYING",
  "SUCCEEDED",
  "CREATED_UNVERIFIED",
  "FAILED",
]);

export const publishingDraftIntentSchema = z
  .object({
    delivery: publishingDeliveryScopeSchema.optional(),
    bindingVersion: z.uuid().optional(),
    accountId: z.uuid(),
    approvalId: z.uuid(),
    createdAt: z.iso.datetime(),
    errorCode: z.string().trim().min(1).optional(),
    id: z.uuid(),
    mediaId: z.string().trim().min(1).max(128).optional(),
    operation: publishingDraftOperationSchema.default("CREATE"),
    progress: z
      .object({
        label: z.string().trim().min(1).max(40),
        message: z.string().trim().min(1).max(300),
        nextAction: z.string().trim().min(1).max(300),
        pollAfterSeconds: z.number().int().positive().max(60).nullable(),
        terminal: z.boolean(),
      })
      .strict(),
    snapshotHash: sha256Schema,
    status: publishingDraftStatusSchema,
    targetIntentId: z.uuid().optional(),
    updatedAt: z.iso.datetime(),
    verification: z
      .object({
        authorMatched: z.boolean(),
        contentMatched: z.boolean(),
        digestMatched: z.boolean(),
        titleMatched: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const publishingDraftIntentResponseSchema = z
  .object({
    intent: publishingDraftIntentSchema,
  })
  .strict();

export const publishingDraftAttentionDiagnosticsSchema = z
  .object({
    articleTitle: publishingTitleSchema.optional(),
    errorCode: z.string().trim().min(1).optional(),
    intentId: z.uuid(),
    reason: z
      .object({
        draftEffect: z.enum(["not-created", "may-exist", "exists"]),
        message: z.string().trim().min(1).max(500),
        nextAction: z.string().trim().min(1).max(500),
        phase: z.enum([
          "preparation",
          "asset-upload",
          "draft-create",
          "draft-readback",
          "verification",
          "unknown",
        ]),
        recoveryKind: z.enum(["revise-input", "retry-same", "reverify", "stop"]),
        retryAllowed: z.boolean(),
      })
      .strict(),
    status: publishingDraftStatusSchema,
    verification: z
      .object({
        authorMatched: z.boolean(),
        coverMatched: z.boolean().nullable(),
        contentMatched: z.boolean(),
        digestMatched: z.boolean(),
        firstDifference: z
          .enum(["image-count", "image-identity", "image-order", "text"])
          .nullable()
          .optional(),
        imageMismatches: z
          .array(
            z
              .object({
                actualIndex: z.number().int().nonnegative().optional(),
                expectedIndex: z.number().int().nonnegative().optional(),
                kind: z.enum(["identity", "missing", "order", "unexpected"]),
                logicalPath: z.string().trim().min(1).max(240).optional(),
                role: z.enum(["cover", "inline-image"]),
              })
              .strict(),
          )
          .max(41),
        titleMatched: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type CreatePublishingApprovalRequest = z.infer<typeof createPublishingApprovalRequestSchema>;
export type CreatePublishingArticleRequest = z.infer<typeof createPublishingArticleRequestSchema>;
export type CreatePublishingDraftIntentRequest = z.input<
  typeof createPublishingDraftIntentRequestSchema
>;
export type CreatePublishingPreviewLinkRequest = z.infer<
  typeof createPublishingPreviewLinkRequestSchema
>;
export type CreatePublishingRenderSnapshotRequest = z.infer<
  typeof createPublishingRenderSnapshotRequestSchema
>;
export type CreatePublishingUploadRequest = z.infer<typeof createPublishingUploadRequestSchema>;
export type PublishingApproval = z.infer<typeof publishingApprovalSchema>;
export type PublishingArticle = z.infer<typeof publishingArticleSchema>;
export type PublishingDraftIntent = z.infer<typeof publishingDraftIntentSchema>;
export type PublishingDraftOperation = z.infer<typeof publishingDraftOperationSchema>;
export type PublishingDraftIntentResponse = z.infer<typeof publishingDraftIntentResponseSchema>;
export type PublishingDraftAttentionDiagnostics = z.infer<
  typeof publishingDraftAttentionDiagnosticsSchema
>;
export type PublishingDraftStatus = z.infer<typeof publishingDraftStatusSchema>;
export type PublishingInlineAsset = z.infer<typeof publishingInlineAssetSchema>;
export type PublishingPreviewLink = z.infer<typeof publishingPreviewLinkSchema>;
export type PublishingPreviewSelectionState = z.infer<typeof publishingPreviewSelectionStateSchema>;
export type PublishingRenderSnapshot = z.infer<typeof publishingRenderSnapshotSchema>;
export type WechatTemplateId = z.infer<typeof wechatTemplateIdSchema>;
export type PublishingUploadKind = z.infer<typeof publishingUploadKindSchema>;
export type PublishingUploadMediaType = z.infer<typeof publishingUploadMediaTypeSchema>;
export type PublishingUploadReceipt = z.infer<typeof publishingUploadReceiptSchema>;
export type PublishingUploadSession = z.infer<typeof publishingUploadSessionSchema>;
