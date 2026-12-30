import { randomUUID } from "node:crypto";

import {
  verifiedDraftContent,
  legacyPreviewScopeSchema,
  type LegacyPreviewScope,
  publishingDeliveryScopeSchema,
  type PublishingDeliveryScope,
  publishingDraftStatusSchema,
  publishingDraftOperationSchema,
  publishingDigestSchema,
  publishingTitleSchema,
  publishingCropCoordinatesSchema,
  publishingPreflightSchema,
  WECHAT_AUTHOR_WIDTH_UNIT_LIMIT,
  wechatTemplateIdSchema,
  wechatAuthorFits,
  type PublishingDraftStatus,
  type WechatPermissionId,
} from "@dxc/contracts";
import { assertPublishingDraftTransition } from "@dxc/workflow-state";
import { type Collection, type Db, type Document, MongoClient } from "mongodb";
import { z } from "zod";

const RECOVERY_BATCH_LIMIT = 100;

const publishingIntentDocumentSchema = z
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

const publishingSnapshotDocumentSchema = z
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
    inlineAssets: z
      .array(
        z
          .object({
            logicalPath: z.string().min(1).max(240),
            mediaType: z.enum(["image/jpeg", "image/png"]),
            objectKey: z.string().min(1),
            sha256: z.string().regex(/^[a-f0-9]{64}$/u),
          })
          .strict(),
      )
      .max(20)
      .default([]),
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

const coverAssetDocumentSchema = z
  .object({
    _id: z.uuid(),
    accountId: z.uuid(),
    coverHash: z.string().regex(/^[a-f0-9]{64}$/u),
    createdAt: z.date(),
    mediaId: z.string().min(1).max(128),
    tenantId: z.uuid(),
  })
  .strict();

interface StringIdDocument extends Document {
  readonly _id: string;
}

interface Collections {
  readonly auditEvents: Collection<StringIdDocument>;
  readonly coverAssets: Collection<StringIdDocument>;
  readonly approvals: Collection<StringIdDocument>;
  readonly publishingIntents: Collection<StringIdDocument>;
  readonly snapshots: Collection<StringIdDocument>;
}

export interface WechatDraftAuthorization {
  readonly bindingVersion: string;
  readonly authorizationId: string;
  readonly authorizerAppId: string;
  readonly permissions: readonly WechatPermissionId[];
  readonly status: "ACTIVE" | "PERMISSION_CHANGED" | "REVOKED";
  readonly tenantId: string;
}

export interface WechatPublishingJob {
  readonly verifiedContent?: boolean;
  readonly delivery?: PublishingDeliveryScope;
  readonly userId?: string;
  readonly bindingVersion?: string;
  readonly accountId: string;
  readonly approvalId: string;
  readonly coverMediaId?: string;
  readonly id: string;
  readonly mediaId?: string;
  readonly operation: "CREATE" | "UPDATE" | "DELETE";
  readonly requestHash: string;
  readonly snapshotHash: string;
  readonly snapshotId: string;
  readonly status: PublishingDraftStatus;
  readonly tenantId: string;
  readonly targetIntentId?: string;
  readonly verificationExpectation?: {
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
  };
}

export interface WechatPublishingSnapshot {
  readonly legacyPreview?: LegacyPreviewScope;
  readonly delivery?: PublishingDeliveryScope;
  readonly userId?: string;
  readonly bindingVersion?: string;
  readonly accountId?: string;
  readonly author: string;
  readonly commentsEnabled: boolean;
  readonly coverCrop1To1?: string;
  readonly coverCrop235To1?: "0_0_1_1";
  readonly coverHash: string;
  readonly coverMediaType: "image/jpeg" | "image/png";
  readonly coverObjectKey: string;
  readonly digest: string;
  readonly htmlHash: string;
  readonly htmlObjectKey: string;
  readonly id: string;
  readonly inlineAssets?: readonly {
    readonly logicalPath: string;
    readonly mediaType: "image/jpeg" | "image/png";
    readonly objectKey: string;
    readonly sha256: string;
  }[];
  readonly preflightOk: boolean;
  readonly snapshotHash: string;
  readonly tenantId: string;
  readonly title: string;
}

function asPublishingJob(
  value: z.infer<typeof publishingIntentDocumentSchema>,
): WechatPublishingJob {
  const legacyMode = value.verification?.contentComparisonMode;
  const legacyExpectation =
    value.verification?.expectedContentHash === undefined || legacyMode === "wechat-semantic-v1"
      ? undefined
      : {
          contentComparisonMode: legacyMode ?? "wechat-canonical-v1",
          expectedContentHash: value.verification.expectedContentHash,
          expectedImageCount: value.verification.expectedImageCount ?? 0,
          expectedSemanticHash: value.verification.expectedSemanticHash ?? "0".repeat(64),
          expectedTextLength: value.verification.expectedTextLength ?? 0,
        };
  return {
    verifiedContent: verifiedDraftContent(value.verification),
    userId: value.userId,
    ...(value.delivery ? { delivery: value.delivery } : {}),
    ...(value.bindingVersion ? { bindingVersion: value.bindingVersion } : {}),
    accountId: value.accountId,
    approvalId: value.approvalId,
    ...(value.coverMediaId === undefined ? {} : { coverMediaId: value.coverMediaId }),
    id: value._id,
    ...(value.mediaId === undefined ? {} : { mediaId: value.mediaId }),
    operation: value.operation,
    requestHash: value.requestHash,
    snapshotHash: value.snapshotHash,
    snapshotId: value.snapshotId,
    status: value.status,
    tenantId: value.tenantId,
    ...(value.targetIntentId === undefined ? {} : { targetIntentId: value.targetIntentId }),
    ...(value.verificationExpectation !== undefined
      ? { verificationExpectation: value.verificationExpectation }
      : legacyExpectation === undefined
        ? {}
        : { verificationExpectation: legacyExpectation }),
  };
}

interface InstanceAccount {
  readonly accountId: string;
  readonly appId: string;
  readonly tenantId: string;
}
export class WechatPublishingStore {
  readonly #account: InstanceAccount;
  getAuthorization(
    tenantId: string,
    accountId: string,
  ): Promise<WechatDraftAuthorization | undefined> {
    if (tenantId !== this.#account.tenantId || accountId !== this.#account.accountId)
      return Promise.resolve(undefined);
    return Promise.resolve<WechatDraftAuthorization>({
      tenantId,
      authorizationId: accountId,
      bindingVersion: accountId,
      authorizerAppId: this.#account.appId,
      permissions: [11],
      status: "ACTIVE",
    });
  }

  readonly #client: MongoClient;
  readonly #collections: Collections;

  private constructor(client: MongoClient, database: Db, account: InstanceAccount) {
    this.#account = account;
    this.#client = client;
    this.#collections = {
      auditEvents: database.collection<StringIdDocument>("audit_events"),
      coverAssets: database.collection<StringIdDocument>("wechat_cover_assets"),
      approvals: database.collection<StringIdDocument>("publishing_approvals"),
      publishingIntents: database.collection<StringIdDocument>("wechat_draft_intents"),
      snapshots: database.collection<StringIdDocument>("render_snapshots"),
    };
  }

  static async connect(
    uri: string,
    databaseName: string,
    account: InstanceAccount,
  ): Promise<WechatPublishingStore> {
    const client = new MongoClient(uri, {
      appName: "dxc-worker",
      serverSelectionTimeoutMS: 5_000,
    });
    try {
      await client.connect();
      const database = client.db(databaseName);
      const instance = await database
        .collection<{ _id: string; appId: string }>("self_host_instance")
        .findOne({ _id: "instance" });
      if (instance?.appId !== account.appId) throw new Error("DXC_SELF_HOST_ACCOUNT_MISMATCH");
      const store = new WechatPublishingStore(client, database, account);
      await store.#ensureIndexes();
      return store;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async claimNextPublishing(now: Date): Promise<WechatPublishingJob | undefined> {
    const document = await this.#collections.publishingIntents.findOneAndUpdate(
      { tenantId: this.#account.tenantId, status: "QUEUED" },
      {
        $set: {
          status: "PREPARING",
          updatedAt: now,
        },
      },
      {
        returnDocument: "after",
        sort: { createdAt: 1 },
      },
    );
    if (document === null) {
      const reverifyDocument = await this.#collections.publishingIntents.findOneAndUpdate(
        {
          tenantId: this.#account.tenantId,
          mediaId: { $exists: true },
          reverifyRequestedAt: { $exists: true },
          status: "CREATED_UNVERIFIED",
          $or: [
            { verificationExpectation: { $exists: true } },
            { "verification.expectedContentHash": { $exists: true } },
          ],
        },
        {
          $set: { status: "VERIFYING", updatedAt: now },
          $unset: { reverifyRequestedAt: "" },
        },
        { returnDocument: "after", sort: { reverifyRequestedAt: 1 } },
      );
      if (reverifyDocument === null) {
        return undefined;
      }
      const reverifyJob = asPublishingJob(publishingIntentDocumentSchema.parse(reverifyDocument));
      await this.#appendPublishingAuditEvent({
        action: "wechat.draft.reverify",
        from: "CREATED_UNVERIFIED",
        intentId: reverifyJob.id,
        tenantId: reverifyJob.tenantId,
        to: "VERIFYING",
      });
      return reverifyJob;
    }
    const job = asPublishingJob(publishingIntentDocumentSchema.parse(document));
    await this.#appendPublishingAuditEvent({
      action: "wechat.draft.prepare",
      from: "QUEUED",
      intentId: job.id,
      tenantId: job.tenantId,
      to: "PREPARING",
    });
    return job;
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  async findCoverMediaId(
    tenantId: string,
    accountId: string,
    coverHash: string,
  ): Promise<string | undefined> {
    const document = await this.#collections.coverAssets.findOne({
      accountId,
      coverHash,
      tenantId,
    });
    return document === null ? undefined : coverAssetDocumentSchema.parse(document).mediaId;
  }

  // The published clients choose one member of a frozen set at approval.
  async hasExactApproval(job: WechatPublishingJob): Promise<boolean> {
    if (!job.bindingVersion || !job.userId) return false;
    const match = await this.#collections.approvals.findOne(
      {
        _id: job.approvalId,
        tenantId: job.tenantId,
        userId: job.userId,
        accountId: job.accountId,
        bindingVersion: job.bindingVersion,
        snapshotId: job.snapshotId,
        snapshotHash: job.snapshotHash,
      },
      { projection: { _id: 1 } },
    );
    return match !== null;
  }

  async getPublishingSnapshot(
    tenantId: string,
    id: string,
  ): Promise<WechatPublishingSnapshot | undefined> {
    const document = await this.#collections.snapshots.findOne({
      _id: id,
      tenantId,
    });
    if (document === null) {
      return undefined;
    }
    const snapshot = publishingSnapshotDocumentSchema.parse(document);
    return {
      userId: snapshot.userId,
      ...(snapshot.legacyPreview ? { legacyPreview: snapshot.legacyPreview } : {}),
      ...(snapshot.delivery ? { delivery: snapshot.delivery } : {}),
      ...(snapshot.accountId ? { accountId: snapshot.accountId } : {}),
      ...(snapshot.bindingVersion ? { bindingVersion: snapshot.bindingVersion } : {}),
      author: snapshot.author,
      commentsEnabled: snapshot.commentsEnabled,
      ...(snapshot.coverCrop1To1 === undefined ? {} : { coverCrop1To1: snapshot.coverCrop1To1 }),
      ...(snapshot.coverCrop235To1 === undefined
        ? {}
        : { coverCrop235To1: snapshot.coverCrop235To1 }),
      coverHash: snapshot.coverHash,
      coverMediaType: snapshot.coverMediaType,
      coverObjectKey: snapshot.coverObjectKey,
      digest: snapshot.digest,
      htmlHash: snapshot.htmlHash,
      htmlObjectKey: snapshot.htmlObjectKey,
      id: snapshot._id,
      inlineAssets: snapshot.inlineAssets,
      preflightOk: snapshot.preflight.ok,
      snapshotHash: snapshot.snapshotHash,
      tenantId: snapshot.tenantId,
      title: snapshot.title,
    };
  }

  async getPublishingIntent(
    tenantId: string,
    id: string,
  ): Promise<WechatPublishingJob | undefined> {
    const document = await this.#collections.publishingIntents.findOne({ _id: id, tenantId });
    return document === null
      ? undefined
      : asPublishingJob(publishingIntentDocumentSchema.parse(document));
  }

  async saveCoverMediaId(input: {
    readonly accountId: string;
    readonly coverHash: string;
    readonly mediaId: string;
    readonly tenantId: string;
  }): Promise<string> {
    await this.#collections.coverAssets.updateOne(
      {
        accountId: input.accountId,
        coverHash: input.coverHash,
        tenantId: input.tenantId,
      },
      {
        $setOnInsert: {
          _id: randomUUID(),
          accountId: input.accountId,
          coverHash: input.coverHash,
          createdAt: new Date(),
          mediaId: input.mediaId,
          tenantId: input.tenantId,
        },
      },
      { upsert: true },
    );
    const stored = await this.#collections.coverAssets.findOne({
      accountId: input.accountId,
      coverHash: input.coverHash,
      tenantId: input.tenantId,
    });
    if (stored === null) {
      throw new Error("WECHAT_COVER_ASSET_STORE_FAILED");
    }
    return coverAssetDocumentSchema.parse(stored).mediaId;
  }

  async recoverAbandonedPublishing(cutoff: Date, now: Date): Promise<number> {
    const candidates = await this.#collections.publishingIntents
      .find({
        tenantId: this.#account.tenantId,
        status: {
          $in: ["PREPARING", "UPLOADING_ASSETS", "CREATING_DRAFT", "VERIFYING"],
        },
        updatedAt: { $lte: cutoff },
      })
      .sort({ updatedAt: 1 })
      .limit(RECOVERY_BATCH_LIMIT)
      .toArray();
    let recovered = 0;

    for (const candidateDocument of candidates) {
      const candidate = publishingIntentDocumentSchema.parse(candidateDocument);
      const afterAssetBoundary = candidate.status === "UPLOADING_ASSETS";
      const afterDraftBoundary =
        candidate.status === "CREATING_DRAFT" || candidate.status === "VERIFYING";
      const target: PublishingDraftStatus = afterDraftBoundary
        ? "CREATED_UNVERIFIED"
        : afterAssetBoundary
          ? "ASSET_UPLOAD_UNVERIFIED"
          : "FAILED";
      assertPublishingDraftTransition(candidate.status, target);
      const result = await this.#collections.publishingIntents.updateOne(
        {
          _id: candidate._id,
          status: candidate.status,
          tenantId: candidate.tenantId,
          updatedAt: candidate.updatedAt,
        },
        {
          $set: {
            errorCode: afterDraftBoundary
              ? "WORKER_INTERRUPTED_AFTER_DRAFT_BOUNDARY"
              : afterAssetBoundary
                ? "WORKER_INTERRUPTED_DURING_ASSET_UPLOAD"
                : "WORKER_INTERRUPTED_BEFORE_ASSET_BOUNDARY",
            errorMessage: afterDraftBoundary
              ? candidate.operation === "DELETE"
                ? "Worker 在删除微信公众号草稿时中断，外部结果无法确认；已停止自动重试。"
                : candidate.operation === "UPDATE"
                  ? "Worker 在覆盖或回读微信公众号草稿时中断，外部结果无法确认；已停止自动重试。"
                  : "Worker 在创建或回读微信公众号草稿时中断，外部结果无法确认；已停止自动重试。"
              : afterAssetBoundary
                ? "Worker 在上传图片时中断，图片上传结果无法确认；尚未创建草稿。"
                : "Worker 在向微信发起外部操作前中断；尚未上传图片或创建草稿。",
            status: target,
            updatedAt: now,
          },
        },
      );
      if (result.modifiedCount !== 1) {
        continue;
      }
      recovered += 1;
      await this.#appendPublishingAuditEvent({
        action: "wechat.draft.recover_abandoned",
        from: candidate.status,
        intentId: candidate._id,
        tenantId: candidate.tenantId,
        to: target,
      });
    }
    return recovered;
  }

  async transitionPublishing(
    job: WechatPublishingJob,
    to: PublishingDraftStatus,
    fields: Readonly<Record<string, unknown>> = {},
  ): Promise<WechatPublishingJob> {
    assertPublishingDraftTransition(job.status, to);
    const { errorCode, errorMessage, ...storedFields } = fields;
    const unsetErrorMessage =
      errorMessage === null ||
      errorCode === null ||
      (typeof errorCode === "string" && errorMessage === undefined);
    const unsetFields = {
      ...(errorCode === null ? { errorCode: "" } : {}),
      ...(unsetErrorMessage ? { errorMessage: "" } : {}),
    };
    const document = await this.#collections.publishingIntents.findOneAndUpdate(
      {
        _id: job.id,
        status: job.status,
        tenantId: job.tenantId,
      },
      {
        $set: {
          ...storedFields,
          ...(typeof errorCode === "string" ? { errorCode } : {}),
          ...(typeof errorMessage === "string" ? { errorMessage } : {}),
          status: to,
          updatedAt: new Date(),
        },
        ...(Object.keys(unsetFields).length === 0 ? {} : { $unset: unsetFields }),
      },
      { returnDocument: "after" },
    );
    if (document === null) {
      throw new Error("WECHAT_DRAFT_TRANSITION_CONFLICT");
    }
    const updated = asPublishingJob(publishingIntentDocumentSchema.parse(document));
    await this.#appendPublishingAuditEvent({
      action: `wechat.draft.${to.toLowerCase()}`,
      from: job.status,
      intentId: job.id,
      tenantId: job.tenantId,
      to,
      ...(fields["verification"] === undefined ? {} : { verification: fields["verification"] }),
    });
    return updated;
  }

  async #appendPublishingAuditEvent(input: {
    readonly action: string;
    readonly from: PublishingDraftStatus;
    readonly intentId: string;
    readonly tenantId: string;
    readonly to: PublishingDraftStatus;
    readonly verification?: unknown;
  }): Promise<void> {
    await this.#collections.auditEvents.insertOne({
      _id: randomUUID(),
      action: input.action,
      actor: "dxc-worker",
      createdAt: new Date(),
      from: input.from,
      resourceId: input.intentId,
      resourceType: "wechat_draft_intent",
      tenantId: input.tenantId,
      to: input.to,
      ...(input.verification === undefined ? {} : { verification: input.verification }),
    });
  }

  async #ensureIndexes(): Promise<void> {
    await Promise.all([
      this.#collections.coverAssets.createIndex(
        { tenantId: 1, accountId: 1, coverHash: 1 },
        { unique: true },
      ),
      this.#collections.publishingIntents.createIndex({
        status: 1,
        createdAt: 1,
      }),
      this.#collections.publishingIntents.createIndex({
        status: 1,
        updatedAt: 1,
      }),
      this.#collections.publishingIntents.createIndex({
        status: 1,
        reverifyRequestedAt: 1,
      }),
      this.#collections.snapshots.createIndex({ tenantId: 1, snapshotHash: 1 }, { unique: true }),
    ]);
  }
}
