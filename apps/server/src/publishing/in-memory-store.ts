import { isDeepStrictEqual } from "node:util";
import { sameDeliveryScope } from "@dxc/contracts";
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

function copyDate(value: Date): Date {
  return new Date(value);
}

function copyUpload(value: StoredPublishingUpload): StoredPublishingUpload {
  return {
    ...value,
    createdAt: copyDate(value.createdAt),
    expiresAt: copyDate(value.expiresAt),
    ...(value.uploadedAt === undefined ? {} : { uploadedAt: copyDate(value.uploadedAt) }),
  };
}

function copyArticle(value: StoredPublishingArticle): StoredPublishingArticle {
  return {
    ...value,
    createdAt: copyDate(value.createdAt),
    inlineAssets: value.inlineAssets.map((asset) => ({ ...asset })),
  };
}

function copySnapshot(value: StoredPublishingSnapshot): StoredPublishingSnapshot {
  return {
    ...value,
    ...(value.legacyPreview ? { legacyPreview: structuredClone(value.legacyPreview) } : {}),
    ...(value.delivery ? { delivery: structuredClone(value.delivery) } : {}),
    createdAt: copyDate(value.createdAt),
    inlineAssets: value.inlineAssets.map((asset) => ({ ...asset })),
    preflight: structuredClone(value.preflight),
  };
}

function copyApproval(value: StoredPublishingApproval): StoredPublishingApproval {
  return {
    ...value,
    confirmedAt: copyDate(value.confirmedAt),
  };
}

function copyPreviewSelection(
  value: StoredPublishingPreviewSelection,
): StoredPublishingPreviewSelection {
  return {
    ...value,
    createdAt: copyDate(value.createdAt),
    updatedAt: copyDate(value.updatedAt),
    ...(value.viewedAt === undefined ? {} : { viewedAt: copyDate(value.viewedAt) }),
  };
}

function copyIntent(value: StoredPublishingDraftIntent): StoredPublishingDraftIntent {
  return {
    ...value,
    ...(value.delivery ? { delivery: structuredClone(value.delivery) } : {}),
    createdAt: copyDate(value.createdAt),
    updatedAt: copyDate(value.updatedAt),
    ...(value.reverifyRequestedAt === undefined
      ? {}
      : { reverifyRequestedAt: copyDate(value.reverifyRequestedAt) }),
    ...(value.verification === undefined
      ? {}
      : { verification: structuredClone(value.verification) }),
    ...(value.verificationExpectation === undefined
      ? {}
      : { verificationExpectation: structuredClone(value.verificationExpectation) }),
  };
}

export class InMemoryPublishingStore implements PublishingStore {
  readonly #approvals = new Map<string, StoredPublishingApproval>();
  readonly #articles = new Map<string, StoredPublishingArticle>();
  readonly #intents = new Map<string, StoredPublishingDraftIntent>();
  readonly #previews = new Map<string, StoredPublishingPreview>();
  readonly #previewSelections = new Map<string, StoredPublishingPreviewSelection>();
  readonly #snapshots = new Map<string, StoredPublishingSnapshot>();
  readonly #uploads = new Map<string, StoredPublishingUpload>();

  close(): Promise<void> {
    return Promise.resolve();
  }

  createApproval(input: CreatePublishingApprovalRecord): Promise<StoredPublishingApproval> {
    const existing = this.#approvals.get(input.id);
    if (existing !== undefined) {
      if (
        existing.tenantId !== input.tenantId ||
        existing.userId !== input.userId ||
        existing.selectedSnapshotId !== input.selectedSnapshotId ||
        existing.selectedSnapshotHash !== input.selectedSnapshotHash ||
        existing.bindingVersion !== input.bindingVersion ||
        existing.accountId !== input.accountId ||
        existing.rootSnapshotId !== input.rootSnapshotId ||
        existing.previewSelectionRevision !== input.previewSelectionRevision
      ) {
        throw new PublishingStoreConflictError("PUBLISHING_APPROVAL_CONFLICT");
      }
      return Promise.resolve(copyApproval(existing));
    }
    this.#approvals.set(input.id, copyApproval(input));
    return Promise.resolve(copyApproval(input));
  }

  createArticle(input: CreatePublishingArticleRecord): Promise<StoredPublishingArticle> {
    const existing = this.#articles.get(input.id);
    if (existing !== undefined) {
      if (
        existing.tenantId !== input.tenantId ||
        existing.sourceHash !== input.sourceHash ||
        existing.coverHash !== input.coverHash ||
        existing.assetManifestHash !== input.assetManifestHash
      ) {
        throw new PublishingStoreConflictError("PUBLISHING_ARTICLE_CONFLICT");
      }
      return Promise.resolve(copyArticle(existing));
    }
    this.#articles.set(input.id, copyArticle(input));
    return Promise.resolve(copyArticle(input));
  }

  createOrGetDraftIntent(
    input: CreatePublishingDraftIntentRecord,
  ): Promise<StoredPublishingDraftIntent> {
    const existing = [...this.#intents.values()].find(
      (value) =>
        value.tenantId === input.tenantId && value.idempotencyKeyHash === input.idempotencyKeyHash,
    );
    if (existing !== undefined) {
      if (
        existing.userId !== input.userId ||
        !sameDeliveryScope(existing.delivery, input.delivery) ||
        existing.requestHash !== input.requestHash
      ) {
        throw new PublishingStoreConflictError("PUBLISHING_IDEMPOTENCY_CONFLICT");
      }
      return Promise.resolve(copyIntent(existing));
    }
    if (
      input.previousIntentId !== undefined &&
      [...this.#intents.values()].some(
        (value) =>
          value.tenantId === input.tenantId && value.previousIntentId === input.previousIntentId,
      )
    ) {
      throw new PublishingStoreConflictError("PUBLISHING_RETRY_ALREADY_EXISTS");
    }
    if (
      input.delivery &&
      [...this.#intents.values()].some(
        (value) =>
          value.tenantId === input.tenantId &&
          value.delivery &&
          ((value.delivery.roundId === input.delivery?.roundId &&
            !input.previousIntentId &&
            !value.previousIntentId) ||
            (input.targetIntentId &&
              value.targetIntentId === input.targetIntentId &&
              value.status !== "FAILED")),
      )
    )
      throw new PublishingStoreConflictError("PUBLISHING_INTENT_CONFLICT");
    const created: StoredPublishingDraftIntent = {
      ...(input.delivery ? { delivery: structuredClone(input.delivery) } : {}),
      ...(input.bindingVersion ? { bindingVersion: input.bindingVersion } : {}),
      accountId: input.accountId,
      approvalId: input.approvalId,
      createdAt: copyDate(input.createdAt),
      id: input.id,
      idempotencyKeyHash: input.idempotencyKeyHash,
      operation: input.operation ?? "CREATE",
      ...(input.previousIntentId === undefined ? {} : { previousIntentId: input.previousIntentId }),
      requestHash: input.requestHash,
      snapshotHash: input.snapshotHash,
      snapshotId: input.snapshotId,
      status: "QUEUED",
      ...(input.targetIntentId === undefined ? {} : { targetIntentId: input.targetIntentId }),
      tenantId: input.tenantId,
      updatedAt: copyDate(input.createdAt),
      userId: input.userId,
    };
    this.#intents.set(created.id, created);
    return Promise.resolve(copyIntent(created));
  }

  createPreview(input: CreatePublishingPreviewRecord): Promise<void> {
    this.#previews.set(input.tokenHash, {
      ...input,
      expiresAt: copyDate(input.expiresAt),
    });
    return Promise.resolve();
  }

  findPreviewSelection(
    tenantId: string,
    userId: string,
    rootSnapshotId: string,
  ): Promise<StoredPublishingPreviewSelection | undefined> {
    const value = this.#previewSelections.get(`${tenantId}:${userId}:${rootSnapshotId}`);
    return Promise.resolve(value === undefined ? undefined : copyPreviewSelection(value));
  }

  createSnapshot(input: CreatePublishingSnapshotRecord): Promise<StoredPublishingSnapshot> {
    const existing = this.#snapshots.get(input.id);
    if (existing !== undefined) {
      if (
        existing.tenantId !== input.tenantId ||
        existing.userId !== input.userId ||
        existing.bindingVersion !== input.bindingVersion ||
        existing.accountId !== input.accountId ||
        !isDeepStrictEqual(existing.legacyPreview, input.legacyPreview) ||
        !sameDeliveryScope(existing.delivery, input.delivery) ||
        existing.snapshotHash !== input.snapshotHash ||
        existing.articleId !== input.articleId ||
        existing.assetManifestHash !== input.assetManifestHash ||
        existing.coverHash !== input.coverHash ||
        existing.htmlHash !== input.htmlHash ||
        existing.sourceHash !== input.sourceHash ||
        existing.coverCrop1To1 !== input.coverCrop1To1 ||
        existing.coverCrop235To1 !== input.coverCrop235To1
      ) {
        throw new PublishingStoreConflictError("PUBLISHING_SNAPSHOT_CONFLICT");
      }
      return Promise.resolve(copySnapshot(existing));
    }
    this.#snapshots.set(input.id, copySnapshot(input));
    return Promise.resolve(copySnapshot(input));
  }

  createUpload(input: CreatePublishingUploadRecord): Promise<void> {
    if (this.#uploads.has(input.id)) {
      throw new PublishingStoreConflictError("PUBLISHING_UPLOAD_CONFLICT");
    }
    this.#uploads.set(input.id, {
      ...input,
      createdAt: copyDate(input.createdAt),
      expiresAt: copyDate(input.expiresAt),
      status: "PENDING",
    });
    return Promise.resolve();
  }

  findApproval(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<StoredPublishingApproval | undefined> {
    const value = this.#approvals.get(id);
    return Promise.resolve(
      value === undefined || value.tenantId !== tenantId || value.userId !== userId
        ? undefined
        : copyApproval(value),
    );
  }

  findArticle(tenantId: string, id: string): Promise<StoredPublishingArticle | undefined> {
    const value = this.#articles.get(id);
    return Promise.resolve(
      value === undefined || value.tenantId !== tenantId ? undefined : copyArticle(value),
    );
  }

  findDraftByKey(tenantId: string, userId: string, keyHash: string) {
    const match = [...this.#intents.values()].find(
      (i) => i.tenantId === tenantId && i.userId === userId && i.idempotencyKeyHash === keyHash,
    );
    return Promise.resolve(match ? copyIntent(match) : undefined);
  }
  findDraftIntent(tenantId: string, id: string): Promise<StoredPublishingDraftIntent | undefined> {
    const value = this.#intents.get(id);
    return Promise.resolve(
      value === undefined || value.tenantId !== tenantId ? undefined : copyIntent(value),
    );
  }

  findPreviewByTokenHash(
    tenantId: string,
    tokenHash: string,
  ): Promise<StoredPublishingPreview | undefined> {
    const value = this.#previews.get(tokenHash);
    return Promise.resolve(
      value === undefined || value.tenantId !== tenantId
        ? undefined
        : {
            ...value,
            expiresAt: copyDate(value.expiresAt),
          },
    );
  }

  findSnapshot(tenantId: string, id: string): Promise<StoredPublishingSnapshot | undefined> {
    const value = this.#snapshots.get(id);
    return Promise.resolve(
      value === undefined || value.tenantId !== tenantId ? undefined : copySnapshot(value),
    );
  }

  findUpload(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<StoredPublishingUpload | undefined> {
    const value = this.#uploads.get(id);
    return Promise.resolve(
      value === undefined || value.tenantId !== tenantId || value.userId !== userId
        ? undefined
        : copyUpload(value),
    );
  }

  findUploads(
    tenantId: string,
    userId: string,
    ids: readonly string[],
  ): Promise<readonly (StoredPublishingUpload | undefined)[]> {
    return Promise.resolve(
      ids.map((id) => {
        const value = this.#uploads.get(id);
        return value === undefined || value.tenantId !== tenantId || value.userId !== userId
          ? undefined
          : copyUpload(value);
      }),
    );
  }

  markUploadComplete(
    tenantId: string,
    userId: string,
    id: string,
    tokenHash: string,
    uploadedAt: Date,
  ): Promise<boolean> {
    const value = this.#uploads.get(id);
    if (
      value === undefined ||
      value.tenantId !== tenantId ||
      value.userId !== userId ||
      value.tokenHash !== tokenHash
    ) {
      return Promise.resolve(false);
    }
    if (value.status === "UPLOADED") {
      return Promise.resolve(true);
    }
    this.#uploads.set(id, {
      ...value,
      status: "UPLOADED",
      uploadedAt: copyDate(uploadedAt),
    });
    return Promise.resolve(true);
  }

  markPreviewViewed(
    input: MarkPublishingPreviewViewedRecord,
  ): Promise<StoredPublishingPreviewSelection | undefined> {
    const key = `${input.tenantId}:${input.userId}:${input.rootSnapshotId}`;
    const existing = this.#previewSelections.get(key);
    if (existing !== undefined && existing.selectedSnapshotId !== input.snapshotId) {
      return Promise.resolve(undefined);
    }
    const value: StoredPublishingPreviewSelection =
      existing === undefined
        ? {
            createdAt: copyDate(input.viewedAt),
            revision: 0,
            rootSnapshotId: input.rootSnapshotId,
            selectedSnapshotId: input.snapshotId,
            tenantId: input.tenantId,
            updatedAt: copyDate(input.viewedAt),
            userId: input.userId,
            viewedAt: copyDate(input.viewedAt),
          }
        : {
            ...existing,
            viewedAt: copyDate(input.viewedAt),
          };
    this.#previewSelections.set(key, value);
    return Promise.resolve(copyPreviewSelection(value));
  }

  requestDraftIntentReverification(
    tenantId: string,
    userId: string,
    id: string,
    requestedAt: Date,
  ): Promise<StoredPublishingDraftIntent | undefined> {
    const value = this.#intents.get(id);
    if (
      value === undefined ||
      value.tenantId !== tenantId ||
      value.userId !== userId ||
      value.status !== "CREATED_UNVERIFIED" ||
      value.mediaId === undefined ||
      (value.verificationExpectation === undefined &&
        value.verification?.expectedContentHash === undefined)
    ) {
      return Promise.resolve(undefined);
    }
    const updated = {
      ...value,
      reverifyRequestedAt: copyDate(requestedAt),
      updatedAt: copyDate(requestedAt),
    };
    this.#intents.set(id, updated);
    return Promise.resolve(copyIntent(updated));
  }

  selectPreviewSnapshot(
    input: SelectPublishingPreviewSnapshotRecord,
  ): Promise<StoredPublishingPreviewSelection> {
    const key = `${input.tenantId}:${input.userId}:${input.rootSnapshotId}`;
    const existing = this.#previewSelections.get(key);
    if (
      existing === undefined ||
      existing.revision !== input.expectedRevision ||
      existing.selectedSnapshotId !== input.expectedSelectedSnapshotId
    ) {
      throw new PublishingStoreConflictError("PUBLISHING_PREVIEW_SELECTION_CONFLICT");
    }
    const value: StoredPublishingPreviewSelection = {
      createdAt: existing.createdAt,
      revision: existing.revision + 1,
      rootSnapshotId: input.rootSnapshotId,
      selectedSnapshotId: input.selectedSnapshotId,
      tenantId: input.tenantId,
      updatedAt: copyDate(input.selectedAt),
      userId: input.userId,
    };
    this.#previewSelections.set(key, value);
    return Promise.resolve(copyPreviewSelection(value));
  }
}
