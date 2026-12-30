import {
  publishingDeliveryScopeSchema,
  legacyPreviewScopeSchema,
  sameDeliveryScope,
  publishingDraftStatusSchema,
  publishingDraftOperationSchema,
  publishingDigestSchema,
  publishingTitleSchema,
  publishingCropCoordinatesSchema,
  publishingPreflightSchema,
  publishingUploadKindSchema,
  publishingUploadMediaTypeSchema,
  WECHAT_AUTHOR_WIDTH_UNIT_LIMIT,
  wechatTemplateIdSchema,
  wechatAuthorFits,
} from "@dxc/contracts";
import { type Collection, type Db, type Document, MongoClient } from "mongodb";
import { z } from "zod";

import type {
  CreatePublishingApprovalRecord,
  CreatePublishingArticleRecord,
  CreatePublishingDraftIntentRecord,
  CreatePublishingPreviewRecord,
  CreatePublishingSnapshotRecord,
  CreatePublishingUploadRecord,
  MarkPublishingPreviewViewedRecord,
  PublishingStore,
  StoredPublishingApproval,
  StoredPublishingArticle,
  StoredPublishingDraftIntent,
  StoredPublishingPreview,
  StoredPublishingPreviewSelection,
  StoredPublishingSnapshot,
  StoredPublishingUpload,
  SelectPublishingPreviewSnapshotRecord,
} from "./model.js";
import { PublishingStoreConflictError } from "./model.js";

const uploadDocumentSchema = z
  .object({
    _id: z.uuid(),
    cleanupAt: z.date(),
    createdAt: z.date(),
    expiresAt: z.date(),
    fileName: z.string().min(1).max(160),
    kind: publishingUploadKindSchema,
    mediaType: publishingUploadMediaTypeSchema,
    objectKey: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    size: z
      .number()
      .int()
      .positive()
      .max(5 * 1024 * 1024),
    status: z.enum(["PENDING", "UPLOADED"]),
    tenantId: z.uuid(),
    tokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    uploadedAt: z.date().optional(),
    userId: z.uuid(),
  })
  .strict();

const storedInlineAssetSchema = z
  .object({
    logicalPath: z.string().min(1).max(240),
    mediaType: z.enum(["image/jpeg", "image/png"]),
    objectKey: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

const articleDocumentSchema = z
  .object({
    _id: z.uuid(),
    assetManifestHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    coverCrop1To1: publishingCropCoordinatesSchema.optional(),
    coverCrop235To1: z.literal("0_0_1_1").optional(),
    coverHash: z.string().regex(/^[a-f0-9]{64}$/u),
    coverHeight: z.number().int().positive().max(12_000),
    coverMediaType: z.enum(["image/jpeg", "image/png"]),
    coverObjectKey: z.string().min(1),
    coverWidth: z.number().int().positive().max(12_000),
    createdAt: z.date(),
    inlineAssets: z.array(storedInlineAssetSchema).max(20).default([]),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    sourceMediaType: z.enum(["text/markdown", "text/plain"]),
    sourceObjectKey: z.string().min(1),
    tenantId: z.uuid(),
    userId: z.uuid(),
  })
  .strict();

const snapshotDocumentSchema = z
  .object({
    legacyPreview: legacyPreviewScopeSchema.optional(),
    delivery: publishingDeliveryScopeSchema.optional(),
    accountId: z.uuid().optional(),
    bindingVersion: z.uuid().optional(),
    _id: z.uuid(),
    articleId: z.uuid(),
    assetManifestHash: z.string().regex(/^[a-f0-9]{64}$/u),
    author: z.string().min(1).max(WECHAT_AUTHOR_WIDTH_UNIT_LIMIT).refine(wechatAuthorFits),
    commentsEnabled: z.boolean(),
    coverCrop1To1: publishingCropCoordinatesSchema.optional(),
    coverCrop235To1: z.literal("0_0_1_1").optional(),
    coverHash: z.string().regex(/^[a-f0-9]{64}$/u),
    coverMediaType: z.enum(["image/jpeg", "image/png"]),
    coverObjectKey: z.string().min(1),
    createdAt: z.date(),
    digest: publishingDigestSchema,
    htmlHash: z.string().regex(/^[a-f0-9]{64}$/u),
    htmlObjectKey: z.string().min(1),
    inlineAssets: z.array(storedInlineAssetSchema).max(20).default([]),
    preflight: publishingPreflightSchema,
    rendererVersion: z.string().min(1),
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/u),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    templateId: wechatTemplateIdSchema,
    tenantId: z.uuid(),
    title: publishingTitleSchema,
    userId: z.uuid(),
  })
  .strict();

const previewDocumentSchema = z
  .object({
    _id: z.uuid(),
    cleanupAt: z.date(),
    expiresAt: z.date(),
    rootSnapshotId: z.uuid().optional(),
    snapshotId: z.uuid(),
    tenantId: z.uuid(),
    tokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    userId: z.uuid(),
  })
  .strict();

const previewSelectionDocumentSchema = z
  .object({
    _id: z.string().min(1),
    createdAt: z.date(),
    revision: z.number().int().nonnegative().optional(),
    rootSnapshotId: z.uuid(),
    selectedSnapshotId: z.uuid(),
    tenantId: z.uuid(),
    updatedAt: z.date(),
    userId: z.uuid(),
    viewedAt: z.date().optional(),
  })
  .strict();

const approvalDocumentSchema = z
  .object({
    bindingVersion: z.uuid().optional(),
    _id: z.uuid(),
    accountId: z.uuid(),
    confirmedAt: z.date(),
    previewSelectionRevision: z.number().int().nonnegative().optional(),
    rootSnapshotId: z.uuid().optional(),
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/u),
    snapshotId: z.uuid(),
    tenantId: z.uuid(),
    userId: z.uuid(),
  })
  .strict();

const draftIntentDocumentSchema = z
  .object({
    delivery: publishingDeliveryScopeSchema.optional(),
    bindingVersion: z.uuid().optional(),
    _id: z.uuid(),
    accountId: z.uuid(),
    approvalId: z.uuid(),
    coverMediaId: z.string().min(1).max(128).optional(),
    createdAt: z.date(),
    errorCode: z.string().min(1).optional(),
    errorMessage: z.string().min(1).max(300).optional(),
    idempotencyKeyHash: z.string().regex(/^[a-f0-9]{64}$/u),
    mediaId: z.string().min(1).max(128).optional(),
    operation: publishingDraftOperationSchema.default("CREATE"),
    previousIntentId: z.uuid().optional(),
    requestHash: z.string().regex(/^[a-f0-9]{64}$/u),
    reverifyRequestedAt: z.date().optional(),
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/u),
    snapshotId: z.uuid(),
    status: publishingDraftStatusSchema,
    targetIntentId: z.uuid().optional(),
    tenantId: z.uuid(),
    updatedAt: z.date(),
    userId: z.uuid(),
    verification: z
      .object({
        actualContentHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        actualImageCount: z.number().int().nonnegative().optional(),
        actualSemanticHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        actualTextLength: z.number().int().nonnegative().optional(),
        authorMatched: z.boolean(),
        contentComparisonMode: z
          .enum(["wechat-canonical-v1", "wechat-semantic-v1", "wechat-stable-image-v2"])
          .optional(),
        contentMatched: z.boolean(),
        coverMatched: z.boolean().optional(),
        digestMatched: z.boolean(),
        expectedContentHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        expectedImageCount: z.number().int().nonnegative().optional(),
        expectedSemanticHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        expectedTextLength: z.number().int().nonnegative().optional(),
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
                logicalPath: z.string().min(1).max(240).optional(),
              })
              .strict(),
          )
          .max(41)
          .optional(),
        titleMatched: z.boolean(),
      })
      .strict()
      .optional(),
    verificationExpectation: z
      .object({
        contentComparisonMode: z.enum(["wechat-canonical-v1", "wechat-stable-image-v2"]),
        expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/u),
        expectedInlineAssets: z
          .array(
            z
              .object({
                expectedIndex: z.number().int().nonnegative(),
                identityHash: z.string().regex(/^[a-f0-9]{64}$/u),
                logicalPath: z.string().min(1).max(240).optional(),
              })
              .strict(),
          )
          .max(20)
          .optional(),
        expectedImageCount: z.number().int().nonnegative(),
        expectedSemanticHash: z.string().regex(/^[a-f0-9]{64}$/u),
        expectedTextHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        expectedTextLength: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();

interface StringIdDocument extends Document {
  readonly _id: string;
}

interface PublishingCollections {
  readonly approvals: Collection<StringIdDocument>;
  readonly articles: Collection<StringIdDocument>;
  readonly intents: Collection<StringIdDocument>;
  readonly previews: Collection<StringIdDocument>;
  readonly previewSelections: Collection<StringIdDocument>;
  readonly snapshots: Collection<StringIdDocument>;
  readonly uploads: Collection<StringIdDocument>;
}

const indexMetadataSchema = z
  .object({
    collation: z.unknown().optional(),
    expireAfterSeconds: z.number().optional(),
    hidden: z.boolean().optional(),
    key: z.record(z.string(), z.unknown()),
    name: z.string(),
    partialFilterExpression: z.unknown().optional(),
    sparse: z.boolean().optional(),
    unique: z.boolean().optional(),
  })
  .passthrough();

function isMongoErrorCode(error: unknown, code: number): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isLegacyArticleUniquenessIndex(index: z.infer<typeof indexMetadataSchema>): boolean {
  const expectedFields = new Set(["tenantId", "sourceHash", "coverHash"]);
  const keys = Object.keys(index.key);
  return (
    index.name === "tenantId_1_sourceHash_1_coverHash_1" &&
    keys.length === expectedFields.size &&
    keys.every((key) => expectedFields.has(key) && index.key[key] === 1) &&
    index.unique === true &&
    index.expireAfterSeconds === undefined &&
    index.partialFilterExpression === undefined &&
    index.sparse !== true &&
    index.collation === undefined &&
    index.hidden !== true
  );
}

function isLegacyApprovalUniquenessIndex(index: z.infer<typeof indexMetadataSchema>): boolean {
  const expectedFields = new Set(["tenantId", "userId", "snapshotId", "accountId"]);
  const keys = Object.keys(index.key);
  return (
    index.name === "tenantId_1_userId_1_snapshotId_1_accountId_1" &&
    keys.length === expectedFields.size &&
    keys.every((key) => expectedFields.has(key) && index.key[key] === 1) &&
    index.unique === true &&
    index.expireAfterSeconds === undefined &&
    index.partialFilterExpression === undefined &&
    index.sparse !== true &&
    index.collation === undefined &&
    index.hidden !== true
  );
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11_000;
}

function toUpload(value: z.infer<typeof uploadDocumentSchema>): StoredPublishingUpload {
  return {
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
    fileName: value.fileName,
    id: value._id,
    kind: value.kind,
    mediaType: value.mediaType,
    objectKey: value.objectKey,
    sha256: value.sha256,
    size: value.size,
    status: value.status,
    tenantId: value.tenantId,
    tokenHash: value.tokenHash,
    ...(value.uploadedAt === undefined ? {} : { uploadedAt: value.uploadedAt }),
    userId: value.userId,
  };
}

function toArticle(value: z.infer<typeof articleDocumentSchema>): StoredPublishingArticle {
  return {
    assetManifestHash: value.assetManifestHash ?? value.coverHash,
    ...(value.coverCrop1To1 === undefined ? {} : { coverCrop1To1: value.coverCrop1To1 }),
    ...(value.coverCrop235To1 === undefined ? {} : { coverCrop235To1: value.coverCrop235To1 }),
    coverHash: value.coverHash,
    coverHeight: value.coverHeight,
    coverMediaType: value.coverMediaType,
    coverObjectKey: value.coverObjectKey,
    coverWidth: value.coverWidth,
    createdAt: value.createdAt,
    id: value._id,
    inlineAssets: value.inlineAssets,
    sourceHash: value.sourceHash,
    sourceMediaType: value.sourceMediaType,
    sourceObjectKey: value.sourceObjectKey,
    tenantId: value.tenantId,
    userId: value.userId,
  };
}

function toSnapshot(value: z.infer<typeof snapshotDocumentSchema>): StoredPublishingSnapshot {
  return {
    ...(value.legacyPreview ? { legacyPreview: value.legacyPreview } : {}),
    ...(value.delivery ? { delivery: value.delivery } : {}),
    ...(value.accountId ? { accountId: value.accountId } : {}),
    ...(value.bindingVersion ? { bindingVersion: value.bindingVersion } : {}),
    articleId: value.articleId,
    assetManifestHash: value.assetManifestHash,
    author: value.author,
    commentsEnabled: value.commentsEnabled,
    ...(value.coverCrop1To1 === undefined ? {} : { coverCrop1To1: value.coverCrop1To1 }),
    ...(value.coverCrop235To1 === undefined ? {} : { coverCrop235To1: value.coverCrop235To1 }),
    coverHash: value.coverHash,
    coverMediaType: value.coverMediaType,
    coverObjectKey: value.coverObjectKey,
    createdAt: value.createdAt,
    digest: value.digest,
    htmlHash: value.htmlHash,
    htmlObjectKey: value.htmlObjectKey,
    id: value._id,
    inlineAssets: value.inlineAssets,
    preflight: value.preflight,
    rendererVersion: value.rendererVersion,
    snapshotHash: value.snapshotHash,
    sourceHash: value.sourceHash,
    templateId: value.templateId,
    tenantId: value.tenantId,
    title: value.title,
    userId: value.userId,
  };
}

function toPreview(value: z.infer<typeof previewDocumentSchema>): StoredPublishingPreview {
  return {
    expiresAt: value.expiresAt,
    id: value._id,
    rootSnapshotId: value.rootSnapshotId ?? value.snapshotId,
    snapshotId: value.snapshotId,
    tenantId: value.tenantId,
    tokenHash: value.tokenHash,
    userId: value.userId,
  };
}

function toPreviewSelection(
  value: z.infer<typeof previewSelectionDocumentSchema>,
): StoredPublishingPreviewSelection {
  return {
    createdAt: value.createdAt,
    revision: value.revision ?? 0,
    rootSnapshotId: value.rootSnapshotId,
    selectedSnapshotId: value.selectedSnapshotId,
    tenantId: value.tenantId,
    updatedAt: value.updatedAt,
    userId: value.userId,
    ...(value.viewedAt === undefined ? {} : { viewedAt: value.viewedAt }),
  };
}

function toApproval(value: z.infer<typeof approvalDocumentSchema>): StoredPublishingApproval {
  return {
    ...(value.bindingVersion ? { bindingVersion: value.bindingVersion } : {}),
    accountId: value.accountId,
    confirmedAt: value.confirmedAt,
    id: value._id,
    ...(value.previewSelectionRevision === undefined
      ? {}
      : { previewSelectionRevision: value.previewSelectionRevision }),
    ...(value.rootSnapshotId === undefined ? {} : { rootSnapshotId: value.rootSnapshotId }),
    selectedSnapshotHash: value.snapshotHash,
    selectedSnapshotId: value.snapshotId,
    tenantId: value.tenantId,
    userId: value.userId,
  };
}

function toIntent(value: z.infer<typeof draftIntentDocumentSchema>): StoredPublishingDraftIntent {
  return {
    ...(value.delivery ? { delivery: value.delivery } : {}),
    ...(value.bindingVersion ? { bindingVersion: value.bindingVersion } : {}),
    accountId: value.accountId,
    approvalId: value.approvalId,
    ...(value.coverMediaId === undefined ? {} : { coverMediaId: value.coverMediaId }),
    createdAt: value.createdAt,
    ...(value.errorCode === undefined ? {} : { errorCode: value.errorCode }),
    ...(value.errorMessage === undefined ? {} : { errorMessage: value.errorMessage }),
    id: value._id,
    idempotencyKeyHash: value.idempotencyKeyHash,
    ...(value.mediaId === undefined ? {} : { mediaId: value.mediaId }),
    operation: value.operation,
    ...(value.previousIntentId === undefined ? {} : { previousIntentId: value.previousIntentId }),
    requestHash: value.requestHash,
    ...(value.reverifyRequestedAt === undefined
      ? {}
      : { reverifyRequestedAt: value.reverifyRequestedAt }),
    snapshotHash: value.snapshotHash,
    snapshotId: value.snapshotId,
    status: value.status,
    ...(value.targetIntentId === undefined ? {} : { targetIntentId: value.targetIntentId }),
    tenantId: value.tenantId,
    updatedAt: value.updatedAt,
    userId: value.userId,
    ...(value.verification === undefined ? {} : { verification: value.verification }),
    ...(value.verificationExpectation === undefined
      ? {}
      : { verificationExpectation: value.verificationExpectation }),
  };
}

export class MongoPublishingStore implements PublishingStore {
  readonly #client: MongoClient;
  readonly #collections: PublishingCollections;

  private constructor(client: MongoClient, database: Db) {
    this.#client = client;
    this.#collections = {
      approvals: database.collection<StringIdDocument>("publishing_approvals"),
      articles: database.collection<StringIdDocument>("publishing_articles"),
      intents: database.collection<StringIdDocument>("wechat_draft_intents"),
      previews: database.collection<StringIdDocument>("publishing_previews"),
      previewSelections: database.collection<StringIdDocument>("publishing_preview_selections"),
      snapshots: database.collection<StringIdDocument>("render_snapshots"),
      uploads: database.collection<StringIdDocument>("publishing_uploads"),
    };
  }

  static async connect(uri: string, databaseName: string): Promise<MongoPublishingStore> {
    const client = new MongoClient(uri, {
      appName: "dxc-server-publishing",
      serverSelectionTimeoutMS: 5_000,
    });
    try {
      await client.connect();
      const database = client.db(databaseName);
      await database.command({ ping: 1 });
      const store = new MongoPublishingStore(client, database);
      await store.#ensureIndexes();
      return store;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  async createApproval(input: CreatePublishingApprovalRecord): Promise<StoredPublishingApproval> {
    try {
      await this.#collections.approvals.updateOne(
        {
          _id: input.id,
          ...(input.bindingVersion ? { bindingVersion: input.bindingVersion } : {}),
          accountId: input.accountId,
          previewSelectionRevision: input.previewSelectionRevision,
          rootSnapshotId: input.rootSnapshotId,
          snapshotHash: input.selectedSnapshotHash,
          snapshotId: input.selectedSnapshotId,
          tenantId: input.tenantId,
          userId: input.userId,
        },
        {
          $setOnInsert: {
            _id: input.id,
            ...(input.bindingVersion ? { bindingVersion: input.bindingVersion } : {}),
            accountId: input.accountId,
            confirmedAt: input.confirmedAt,
            previewSelectionRevision: input.previewSelectionRevision,
            rootSnapshotId: input.rootSnapshotId,
            snapshotHash: input.selectedSnapshotHash,
            snapshotId: input.selectedSnapshotId,
            tenantId: input.tenantId,
            userId: input.userId,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      throw new PublishingStoreConflictError("PUBLISHING_APPROVAL_CONFLICT");
    }
    const document = await this.#collections.approvals.findOne({
      _id: input.id,
      tenantId: input.tenantId,
    });
    if (document === null) {
      throw new PublishingStoreConflictError("PUBLISHING_APPROVAL_CONFLICT");
    }
    return toApproval(approvalDocumentSchema.parse(document));
  }

  async createArticle(input: CreatePublishingArticleRecord): Promise<StoredPublishingArticle> {
    const articleIdentity = {
      _id: input.id,
      assetManifestHash: input.assetManifestHash,
      coverHash: input.coverHash,
      sourceHash: input.sourceHash,
      tenantId: input.tenantId,
    };
    try {
      await this.#collections.articles.updateOne(
        articleIdentity,
        {
          $setOnInsert: {
            _id: input.id,
            assetManifestHash: input.assetManifestHash,
            coverCrop1To1: input.coverCrop1To1,
            coverCrop235To1: input.coverCrop235To1,
            coverHash: input.coverHash,
            coverHeight: input.coverHeight,
            coverMediaType: input.coverMediaType,
            coverObjectKey: input.coverObjectKey,
            coverWidth: input.coverWidth,
            createdAt: input.createdAt,
            inlineAssets: input.inlineAssets,
            sourceHash: input.sourceHash,
            sourceMediaType: input.sourceMediaType,
            sourceObjectKey: input.sourceObjectKey,
            tenantId: input.tenantId,
            userId: input.userId,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      throw new PublishingStoreConflictError("PUBLISHING_ARTICLE_CONFLICT");
    }
    // The crop-contract release could insert this exact content-addressed article without either
    // crop field. Repair only that known shape; partial or conflicting values remain untouched.
    await this.#collections.articles.updateOne(
      {
        ...articleIdentity,
        coverCrop1To1: { $exists: false },
        coverCrop235To1: { $exists: false },
      },
      {
        $set: {
          coverCrop1To1: input.coverCrop1To1,
          coverCrop235To1: input.coverCrop235To1,
        },
      },
    );
    const document = await this.#collections.articles.findOne(articleIdentity);
    if (document === null) {
      throw new PublishingStoreConflictError("PUBLISHING_ARTICLE_CONFLICT");
    }
    const article = toArticle(articleDocumentSchema.parse(document));
    if (
      article.coverCrop1To1 !== input.coverCrop1To1 ||
      article.coverCrop235To1 !== input.coverCrop235To1
    ) {
      throw new PublishingStoreConflictError("PUBLISHING_ARTICLE_CONFLICT");
    }
    return article;
  }

  async createOrGetDraftIntent(
    input: CreatePublishingDraftIntentRecord,
  ): Promise<StoredPublishingDraftIntent> {
    try {
      await this.#collections.intents.updateOne(
        {
          idempotencyKeyHash: input.idempotencyKeyHash,
          requestHash: input.requestHash,
          tenantId: input.tenantId,
        },
        {
          $setOnInsert: {
            _id: input.id,
            ...(input.bindingVersion ? { bindingVersion: input.bindingVersion } : {}),
            accountId: input.accountId,
            approvalId: input.approvalId,
            createdAt: input.createdAt,
            ...(input.delivery ? { delivery: input.delivery } : {}),
            idempotencyKeyHash: input.idempotencyKeyHash,
            operation: input.operation ?? "CREATE",
            ...(input.previousIntentId === undefined
              ? {}
              : { previousIntentId: input.previousIntentId }),
            requestHash: input.requestHash,
            snapshotHash: input.snapshotHash,
            snapshotId: input.snapshotId,
            status: "QUEUED",
            ...(input.targetIntentId === undefined ? {} : { targetIntentId: input.targetIntentId }),
            tenantId: input.tenantId,
            updatedAt: input.createdAt,
            userId: input.userId,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
    }
    const document = await this.#collections.intents.findOne({
      idempotencyKeyHash: input.idempotencyKeyHash,
      tenantId: input.tenantId,
    });
    if (document === null && input.previousIntentId !== undefined) {
      const existingRetry = await this.#collections.intents.findOne({
        previousIntentId: input.previousIntentId,
        tenantId: input.tenantId,
      });
      if (existingRetry !== null) {
        throw new PublishingStoreConflictError("PUBLISHING_RETRY_ALREADY_EXISTS");
      }
    }
    if (document === null) {
      throw new PublishingStoreConflictError("PUBLISHING_INTENT_CONFLICT");
    }
    const intent = toIntent(draftIntentDocumentSchema.parse(document));
    if (
      intent.userId !== input.userId ||
      !sameDeliveryScope(intent.delivery, input.delivery) ||
      intent.requestHash !== input.requestHash
    ) {
      throw new PublishingStoreConflictError("PUBLISHING_IDEMPOTENCY_CONFLICT");
    }
    return intent;
  }

  async createPreview(input: CreatePublishingPreviewRecord): Promise<void> {
    await this.#collections.previews.insertOne({
      _id: input.id,
      cleanupAt: input.expiresAt,
      expiresAt: input.expiresAt,
      rootSnapshotId: input.rootSnapshotId,
      snapshotId: input.snapshotId,
      tenantId: input.tenantId,
      tokenHash: input.tokenHash,
      userId: input.userId,
    });
  }

  async findPreviewSelection(
    tenantId: string,
    userId: string,
    rootSnapshotId: string,
  ): Promise<StoredPublishingPreviewSelection | undefined> {
    const document = await this.#collections.previewSelections.findOne({
      rootSnapshotId,
      tenantId,
      userId,
    });
    return document === null
      ? undefined
      : toPreviewSelection(previewSelectionDocumentSchema.parse(document));
  }

  async createSnapshot(input: CreatePublishingSnapshotRecord): Promise<StoredPublishingSnapshot> {
    const snapshotIdentity = {
      legacyPreview: input.legacyPreview ?? { $exists: false },
      delivery: input.delivery ?? { $exists: false },
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.bindingVersion ? { bindingVersion: input.bindingVersion } : {}),
      _id: input.id,
      articleId: input.articleId,
      assetManifestHash: input.assetManifestHash,
      coverHash: input.coverHash,
      htmlHash: input.htmlHash,
      snapshotHash: input.snapshotHash,
      sourceHash: input.sourceHash,
      tenantId: input.tenantId,
      userId: input.userId,
    };
    try {
      await this.#collections.snapshots.updateOne(
        snapshotIdentity,
        {
          $setOnInsert: {
            _id: input.id,
            ...(input.legacyPreview ? { legacyPreview: input.legacyPreview } : {}),
            ...(input.delivery ? { delivery: input.delivery } : {}),
            ...(input.bindingVersion ? { bindingVersion: input.bindingVersion } : {}),
            ...(input.accountId ? { accountId: input.accountId } : {}),
            articleId: input.articleId,
            assetManifestHash: input.assetManifestHash,
            author: input.author,
            commentsEnabled: input.commentsEnabled,
            coverCrop1To1: input.coverCrop1To1,
            coverCrop235To1: input.coverCrop235To1,
            coverHash: input.coverHash,
            coverMediaType: input.coverMediaType,
            coverObjectKey: input.coverObjectKey,
            createdAt: input.createdAt,
            digest: input.digest,
            htmlHash: input.htmlHash,
            htmlObjectKey: input.htmlObjectKey,
            inlineAssets: input.inlineAssets,
            preflight: input.preflight,
            rendererVersion: input.rendererVersion,
            snapshotHash: input.snapshotHash,
            sourceHash: input.sourceHash,
            templateId: input.templateId,
            tenantId: input.tenantId,
            title: input.title,
            userId: input.userId,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      throw new PublishingStoreConflictError("PUBLISHING_SNAPSHOT_CONFLICT");
    }
    // The crop-contract release could insert this exact content-addressed snapshot without either
    // crop field. Repair only that known shape; partial or conflicting values remain untouched.
    await this.#collections.snapshots.updateOne(
      {
        ...snapshotIdentity,
        coverCrop1To1: { $exists: false },
        coverCrop235To1: { $exists: false },
      },
      {
        $set: {
          coverCrop1To1: input.coverCrop1To1,
          coverCrop235To1: input.coverCrop235To1,
        },
      },
    );
    const document = await this.#collections.snapshots.findOne(snapshotIdentity);
    if (document === null) {
      throw new PublishingStoreConflictError("PUBLISHING_SNAPSHOT_CONFLICT");
    }
    const snapshot = toSnapshot(snapshotDocumentSchema.parse(document));
    if (
      snapshot.coverCrop1To1 !== input.coverCrop1To1 ||
      snapshot.coverCrop235To1 !== input.coverCrop235To1
    ) {
      throw new PublishingStoreConflictError("PUBLISHING_SNAPSHOT_CONFLICT");
    }
    return snapshot;
  }

  async createUpload(input: CreatePublishingUploadRecord): Promise<void> {
    await this.#collections.uploads.insertOne({
      _id: input.id,
      cleanupAt: input.expiresAt,
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      fileName: input.fileName,
      kind: input.kind,
      mediaType: input.mediaType,
      objectKey: input.objectKey,
      sha256: input.sha256,
      size: input.size,
      status: "PENDING",
      tenantId: input.tenantId,
      tokenHash: input.tokenHash,
      userId: input.userId,
    });
  }

  async findApproval(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<StoredPublishingApproval | undefined> {
    const document = await this.#collections.approvals.findOne({
      _id: id,
      tenantId,
      userId,
    });
    return document === null ? undefined : toApproval(approvalDocumentSchema.parse(document));
  }

  async findArticle(tenantId: string, id: string): Promise<StoredPublishingArticle | undefined> {
    const document = await this.#collections.articles.findOne({ _id: id, tenantId });
    return document === null ? undefined : toArticle(articleDocumentSchema.parse(document));
  }

  async findDraftByKey(tenantId: string, userId: string, keyHash: string) {
    const document = await this.#collections.intents.findOne({
      tenantId,
      userId,
      idempotencyKeyHash: keyHash,
    });
    return document === null ? undefined : toIntent(draftIntentDocumentSchema.parse(document));
  }
  async findDraftIntent(
    tenantId: string,
    id: string,
  ): Promise<StoredPublishingDraftIntent | undefined> {
    const document = await this.#collections.intents.findOne({ _id: id, tenantId });
    return document === null ? undefined : toIntent(draftIntentDocumentSchema.parse(document));
  }

  async findPreviewByTokenHash(
    tenantId: string,
    tokenHash: string,
  ): Promise<StoredPublishingPreview | undefined> {
    const document = await this.#collections.previews.findOne({ tenantId, tokenHash });
    return document === null ? undefined : toPreview(previewDocumentSchema.parse(document));
  }

  async findSnapshot(tenantId: string, id: string): Promise<StoredPublishingSnapshot | undefined> {
    const document = await this.#collections.snapshots.findOne({ _id: id, tenantId });
    return document === null ? undefined : toSnapshot(snapshotDocumentSchema.parse(document));
  }

  async findUpload(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<StoredPublishingUpload | undefined> {
    const document = await this.#collections.uploads.findOne({
      _id: id,
      tenantId,
      userId,
    });
    return document === null ? undefined : toUpload(uploadDocumentSchema.parse(document));
  }

  async findUploads(
    tenantId: string,
    userId: string,
    ids: readonly string[],
  ): Promise<readonly (StoredPublishingUpload | undefined)[]> {
    if (ids.length === 0) {
      return [];
    }
    const documents = await this.#collections.uploads
      .find({
        _id: { $in: [...new Set(ids)] },
        tenantId,
        userId,
      })
      .toArray();
    const byId = new Map(
      documents.map((document) => {
        const upload = toUpload(uploadDocumentSchema.parse(document));
        return [upload.id, upload] as const;
      }),
    );
    return ids.map((id) => byId.get(id));
  }

  async markUploadComplete(
    tenantId: string,
    userId: string,
    id: string,
    tokenHash: string,
    uploadedAt: Date,
  ): Promise<boolean> {
    const result = await this.#collections.uploads.updateOne(
      {
        _id: id,
        status: { $in: ["PENDING", "UPLOADED"] },
        tenantId,
        tokenHash,
        userId,
      },
      {
        $set: {
          status: "UPLOADED",
          uploadedAt,
        },
      },
    );
    return result.matchedCount === 1;
  }

  async markPreviewViewed(
    input: MarkPublishingPreviewViewedRecord,
  ): Promise<StoredPublishingPreviewSelection | undefined> {
    const id = `${input.tenantId}:${input.userId}:${input.rootSnapshotId}`;
    const result = await this.#collections.previewSelections.updateOne(
      {
        _id: id,
        selectedSnapshotId: input.snapshotId,
        tenantId: input.tenantId,
        userId: input.userId,
      },
      { $set: { viewedAt: input.viewedAt } },
    );
    if (result.matchedCount === 0) {
      try {
        await this.#collections.previewSelections.insertOne({
          _id: id,
          createdAt: input.viewedAt,
          revision: 0,
          rootSnapshotId: input.rootSnapshotId,
          selectedSnapshotId: input.snapshotId,
          tenantId: input.tenantId,
          updatedAt: input.viewedAt,
          userId: input.userId,
          viewedAt: input.viewedAt,
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          return undefined;
        }
        throw error;
      }
    }
    const document = await this.#collections.previewSelections.findOne({
      _id: id,
      selectedSnapshotId: input.snapshotId,
      tenantId: input.tenantId,
      userId: input.userId,
    });
    return document === null
      ? undefined
      : toPreviewSelection(previewSelectionDocumentSchema.parse(document));
  }

  async requestDraftIntentReverification(
    tenantId: string,
    userId: string,
    id: string,
    requestedAt: Date,
  ): Promise<StoredPublishingDraftIntent | undefined> {
    const document = await this.#collections.intents.findOneAndUpdate(
      {
        _id: id,
        mediaId: { $exists: true },
        status: "CREATED_UNVERIFIED",
        tenantId,
        userId,
        $or: [
          { verificationExpectation: { $exists: true } },
          { "verification.expectedContentHash": { $exists: true } },
        ],
      },
      { $set: { reverifyRequestedAt: requestedAt, updatedAt: requestedAt } },
      { returnDocument: "after" },
    );
    return document === null ? undefined : toIntent(draftIntentDocumentSchema.parse(document));
  }

  async selectPreviewSnapshot(
    input: SelectPublishingPreviewSnapshotRecord,
  ): Promise<StoredPublishingPreviewSelection> {
    const id = `${input.tenantId}:${input.userId}:${input.rootSnapshotId}`;
    const result = await this.#collections.previewSelections.updateOne(
      {
        _id: id,
        ...(input.expectedRevision === 0
          ? {
              $or: [{ revision: 0 }, { revision: { $exists: false } }],
            }
          : { revision: input.expectedRevision }),
        selectedSnapshotId: input.expectedSelectedSnapshotId,
        tenantId: input.tenantId,
        userId: input.userId,
      },
      {
        $set: {
          rootSnapshotId: input.rootSnapshotId,
          selectedSnapshotId: input.selectedSnapshotId,
          updatedAt: input.selectedAt,
        },
        $inc: { revision: 1 },
        $unset: { viewedAt: "" },
      },
    );
    if (result.matchedCount !== 1) {
      throw new PublishingStoreConflictError("PUBLISHING_PREVIEW_SELECTION_CONFLICT");
    }
    const document = await this.#collections.previewSelections.findOne({
      _id: id,
      tenantId: input.tenantId,
      userId: input.userId,
    });
    if (document === null) {
      throw new PublishingStoreConflictError("PUBLISHING_PREVIEW_SELECTION_CONFLICT");
    }
    return toPreviewSelection(previewSelectionDocumentSchema.parse(document));
  }

  async #ensureIndexes(): Promise<void> {
    await Promise.all([this.#migrateArticleIndexes(), this.#migrateApprovalIndexes()]);
    await Promise.all([
      this.#collections.uploads.createIndex({ cleanupAt: 1 }, { expireAfterSeconds: 0 }),
      this.#collections.uploads.createIndex({ tenantId: 1, userId: 1, createdAt: -1 }),
      this.#collections.articles.createIndex(
        { tenantId: 1, sourceHash: 1, coverHash: 1, assetManifestHash: 1 },
        { unique: true },
      ),
      this.#collections.snapshots.createIndex({ tenantId: 1, snapshotHash: 1 }, { unique: true }),
      this.#collections.previews.createIndex({ cleanupAt: 1 }, { expireAfterSeconds: 0 }),
      this.#collections.previews.createIndex({ tokenHash: 1 }, { unique: true }),
      this.#collections.previewSelections.createIndex(
        { tenantId: 1, userId: 1, rootSnapshotId: 1 },
        { unique: true },
      ),
      this.#collections.approvals.createIndex(
        {
          tenantId: 1,
          userId: 1,
          rootSnapshotId: 1,
          previewSelectionRevision: 1,
          accountId: 1,
        },
        {
          name: "publishing_approval_selection_unique",
          partialFilterExpression: {
            previewSelectionRevision: { $exists: true },
            rootSnapshotId: { $exists: true },
          },
          unique: true,
        },
      ),
      this.#collections.intents.createIndex(
        { tenantId: 1, idempotencyKeyHash: 1 },
        { unique: true },
      ),
      this.#collections.intents.createIndex(
        { tenantId: 1, previousIntentId: 1 },
        {
          name: "publishing_retry_previous_unique",
          partialFilterExpression: { previousIntentId: { $exists: true } },
          unique: true,
        },
      ),
      this.#collections.intents.createIndex(
        { tenantId: 1, "delivery.roundId": 1 },
        {
          name: "publishing_delivery_round_unique",
          unique: true,
          partialFilterExpression: {
            "delivery.roundId": { $exists: true },
            previousIntentId: null,
          },
        },
      ),
      this.#collections.intents.createIndex(
        { tenantId: 1, targetIntentId: 1 },
        {
          name: "publishing_delivery_target_unique",
          unique: true,
          partialFilterExpression: {
            "delivery.roundId": { $exists: true },
            targetIntentId: { $exists: true },
            status: { $in: publishingDraftStatusSchema.options.filter((s) => s !== "FAILED") },
          },
        },
      ),
      this.#collections.intents.createIndex({ tenantId: 1, status: 1, createdAt: 1 }),
      this.#collections.intents.createIndex({ status: 1, reverifyRequestedAt: 1 }),
    ]);
  }

  async #migrateArticleIndexes(): Promise<void> {
    let rawIndexes: readonly unknown[];
    try {
      rawIndexes = await this.#collections.articles.listIndexes().toArray();
    } catch (error) {
      if (isMongoErrorCode(error, 26)) {
        return;
      }
      throw error;
    }
    const indexes = z.array(indexMetadataSchema).parse(rawIndexes);
    for (const index of indexes) {
      if (!isLegacyArticleUniquenessIndex(index)) {
        continue;
      }
      try {
        await this.#collections.articles.dropIndex(index.name);
      } catch (error) {
        if (!isMongoErrorCode(error, 27)) {
          throw error;
        }
      }
    }
  }

  async #migrateApprovalIndexes(): Promise<void> {
    let rawIndexes: readonly unknown[];
    try {
      rawIndexes = await this.#collections.approvals.listIndexes().toArray();
    } catch (error) {
      if (isMongoErrorCode(error, 26)) {
        return;
      }
      throw error;
    }
    const indexes = z.array(indexMetadataSchema).parse(rawIndexes);
    for (const index of indexes) {
      if (!isLegacyApprovalUniquenessIndex(index)) {
        continue;
      }
      try {
        await this.#collections.approvals.dropIndex(index.name);
      } catch (error) {
        if (!isMongoErrorCode(error, 27)) {
          throw error;
        }
      }
    }
  }
}
