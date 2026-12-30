import type {
  LegacyPreviewScope,
  PublishingDeliveryScope,
  PublishingDraftIntent,
  PublishingDraftOperation,
  PublishingDraftStatus,
  PublishingInlineAsset,
  PublishingRenderSnapshot,
  PublishingUploadKind,
  PublishingUploadMediaType,
  WechatTemplateId,
} from "@dxc/contracts";

export type PublishingUploadStatus = "PENDING" | "UPLOADED";

export interface StoredPublishingUpload {
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly fileName: string;
  readonly id: string;
  readonly kind: PublishingUploadKind;
  readonly mediaType: PublishingUploadMediaType;
  readonly objectKey: string;
  readonly sha256: string;
  readonly size: number;
  readonly status: PublishingUploadStatus;
  readonly tenantId: string;
  readonly tokenHash: string;
  readonly uploadedAt?: Date;
  readonly userId: string;
}

export interface CreatePublishingUploadRecord {
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly fileName: string;
  readonly id: string;
  readonly kind: PublishingUploadKind;
  readonly mediaType: PublishingUploadMediaType;
  readonly objectKey: string;
  readonly sha256: string;
  readonly size: number;
  readonly tenantId: string;
  readonly tokenHash: string;
  readonly userId: string;
}

export interface StoredPublishingArticle {
  readonly assetManifestHash: string;
  readonly coverCrop1To1?: string;
  readonly coverCrop235To1?: "0_0_1_1";
  readonly coverHash: string;
  readonly coverHeight: number;
  readonly coverMediaType: "image/jpeg" | "image/png";
  readonly coverObjectKey: string;
  readonly coverWidth: number;
  readonly createdAt: Date;
  readonly id: string;
  readonly inlineAssets: readonly StoredPublishingInlineAsset[];
  readonly sourceHash: string;
  readonly sourceMediaType: "text/markdown" | "text/plain";
  readonly sourceObjectKey: string;
  readonly tenantId: string;
  readonly userId: string;
}

export interface StoredPublishingInlineAsset extends PublishingInlineAsset {
  readonly objectKey: string;
}

export type CreatePublishingArticleRecord = Omit<
  StoredPublishingArticle,
  "coverCrop1To1" | "coverCrop235To1"
> & {
  readonly coverCrop1To1: string;
  readonly coverCrop235To1: "0_0_1_1";
};

export interface StoredPublishingSnapshot {
  readonly legacyPreview?: LegacyPreviewScope;
  readonly delivery?: PublishingDeliveryScope;
  readonly accountId?: string;
  readonly bindingVersion?: string;
  readonly articleId: string;
  readonly assetManifestHash: string;
  readonly author: string;
  readonly commentsEnabled: boolean;
  readonly coverCrop1To1?: string;
  readonly coverCrop235To1?: "0_0_1_1";
  readonly coverHash: string;
  readonly coverMediaType: "image/jpeg" | "image/png";
  readonly coverObjectKey: string;
  readonly createdAt: Date;
  readonly digest: string;
  readonly htmlHash: string;
  readonly htmlObjectKey: string;
  readonly id: string;
  readonly inlineAssets: readonly StoredPublishingInlineAsset[];
  readonly preflight: PublishingRenderSnapshot["preflight"];
  readonly rendererVersion: string;
  readonly snapshotHash: string;
  readonly sourceHash: string;
  readonly templateId: WechatTemplateId;
  readonly tenantId: string;
  readonly title: string;
  readonly userId: string;
}

export type CreatePublishingSnapshotRecord = Omit<
  StoredPublishingSnapshot,
  "coverCrop1To1" | "coverCrop235To1"
> & {
  readonly coverCrop1To1: string;
  readonly coverCrop235To1: "0_0_1_1";
};

export interface StoredPublishingPreview {
  readonly expiresAt: Date;
  readonly id: string;
  readonly rootSnapshotId: string;
  readonly snapshotId: string;
  readonly tenantId: string;
  readonly tokenHash: string;
  readonly userId: string;
}

export type CreatePublishingPreviewRecord = StoredPublishingPreview;

export interface StoredPublishingPreviewSelection {
  readonly createdAt: Date;
  readonly revision: number;
  readonly rootSnapshotId: string;
  readonly selectedSnapshotId: string;
  readonly tenantId: string;
  readonly updatedAt: Date;
  readonly userId: string;
  readonly viewedAt?: Date;
}

export type SelectPublishingPreviewSnapshotRecord = Omit<
  StoredPublishingPreviewSelection,
  "createdAt" | "revision" | "updatedAt" | "viewedAt"
> & {
  readonly expectedRevision: number;
  readonly expectedSelectedSnapshotId: string;
  readonly selectedAt: Date;
};

export interface MarkPublishingPreviewViewedRecord {
  readonly rootSnapshotId: string;
  readonly snapshotId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly viewedAt: Date;
}

export interface StoredPublishingApproval {
  readonly bindingVersion?: string;
  readonly accountId: string;
  readonly confirmedAt: Date;
  readonly id: string;
  readonly previewSelectionRevision?: number;
  readonly rootSnapshotId?: string;
  readonly selectedSnapshotHash: string;
  readonly selectedSnapshotId: string;
  readonly tenantId: string;
  readonly userId: string;
}

export type CreatePublishingApprovalRecord = Omit<
  StoredPublishingApproval,
  "previewSelectionRevision" | "rootSnapshotId"
> & {
  readonly previewSelectionRevision: number;
  readonly rootSnapshotId: string;
};

export interface StoredPublishingDraftIntent extends Omit<
  PublishingDraftIntent,
  "createdAt" | "progress" | "updatedAt" | "verification"
> {
  readonly bindingVersion?: string;
  readonly coverMediaId?: string;
  readonly createdAt: Date;
  readonly errorMessage?: string;
  readonly idempotencyKeyHash: string;
  readonly previousIntentId?: string;
  readonly requestHash: string;
  readonly reverifyRequestedAt?: Date;
  readonly snapshotId: string;
  readonly status: PublishingDraftStatus;
  readonly tenantId: string;
  readonly updatedAt: Date;
  readonly userId: string;
  readonly verification?: {
    readonly actualContentHash?: string | undefined;
    readonly actualImageCount?: number | undefined;
    readonly actualSemanticHash?: string | undefined;
    readonly actualTextLength?: number | undefined;
    readonly authorMatched: boolean;
    readonly contentComparisonMode?:
      "wechat-canonical-v1" | "wechat-semantic-v1" | "wechat-stable-image-v2" | undefined;
    readonly contentMatched: boolean;
    readonly coverMatched?: boolean | undefined;
    readonly digestMatched: boolean;
    readonly expectedContentHash?: string | undefined;
    readonly expectedImageCount?: number | undefined;
    readonly expectedSemanticHash?: string | undefined;
    readonly expectedTextLength?: number | undefined;
    readonly firstDifference?:
      "image-count" | "image-identity" | "image-order" | "text" | null | undefined;
    readonly imageMismatches?:
      | readonly {
          readonly actualIndex?: number | undefined;
          readonly expectedIndex?: number | undefined;
          readonly kind: "identity" | "missing" | "order" | "unexpected";
          readonly logicalPath?: string | undefined;
        }[]
      | undefined;
    readonly titleMatched: boolean;
  };
  readonly verificationExpectation?: {
    readonly contentComparisonMode: "wechat-canonical-v1" | "wechat-stable-image-v2";
    readonly expectedContentHash: string;
    readonly expectedInlineAssets?:
      | readonly {
          readonly expectedIndex: number;
          readonly identityHash: string;
          readonly logicalPath?: string | undefined;
        }[]
      | undefined;
    readonly expectedImageCount: number;
    readonly expectedSemanticHash: string;
    readonly expectedTextHash?: string | undefined;
    readonly expectedTextLength: number;
  };
}

export interface CreatePublishingDraftIntentRecord {
  readonly delivery?: PublishingDeliveryScope;
  readonly bindingVersion?: string;
  readonly accountId: string;
  readonly approvalId: string;
  readonly createdAt: Date;
  readonly id: string;
  readonly idempotencyKeyHash: string;
  readonly operation?: PublishingDraftOperation;
  readonly previousIntentId?: string;
  readonly requestHash: string;
  readonly snapshotHash: string;
  readonly snapshotId: string;
  readonly targetIntentId?: string;
  readonly tenantId: string;
  readonly userId: string;
}

export class PublishingStoreConflictError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PublishingStoreConflictError";
  }
}

export interface PublishingStore {
  close(): Promise<void>;
  createApproval(input: CreatePublishingApprovalRecord): Promise<StoredPublishingApproval>;
  createArticle(input: CreatePublishingArticleRecord): Promise<StoredPublishingArticle>;
  createOrGetDraftIntent(
    input: CreatePublishingDraftIntentRecord,
  ): Promise<StoredPublishingDraftIntent>;
  createPreview(input: CreatePublishingPreviewRecord): Promise<void>;
  findPreviewSelection(
    tenantId: string,
    userId: string,
    rootSnapshotId: string,
  ): Promise<StoredPublishingPreviewSelection | undefined>;
  createSnapshot(input: CreatePublishingSnapshotRecord): Promise<StoredPublishingSnapshot>;
  createUpload(input: CreatePublishingUploadRecord): Promise<void>;
  findApproval(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<StoredPublishingApproval | undefined>;
  findArticle(tenantId: string, id: string): Promise<StoredPublishingArticle | undefined>;
  findDraftByKey(
    tenantId: string,
    userId: string,
    keyHash: string,
  ): Promise<StoredPublishingDraftIntent | undefined>;
  findDraftIntent(tenantId: string, id: string): Promise<StoredPublishingDraftIntent | undefined>;
  findPreviewByTokenHash(
    tenantId: string,
    tokenHash: string,
  ): Promise<StoredPublishingPreview | undefined>;
  findSnapshot(tenantId: string, id: string): Promise<StoredPublishingSnapshot | undefined>;
  findUpload(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<StoredPublishingUpload | undefined>;
  findUploads(
    tenantId: string,
    userId: string,
    ids: readonly string[],
  ): Promise<readonly (StoredPublishingUpload | undefined)[]>;
  markUploadComplete(
    tenantId: string,
    userId: string,
    id: string,
    tokenHash: string,
    uploadedAt: Date,
  ): Promise<boolean>;
  markPreviewViewed(
    input: MarkPublishingPreviewViewedRecord,
  ): Promise<StoredPublishingPreviewSelection | undefined>;
  requestDraftIntentReverification(
    tenantId: string,
    userId: string,
    id: string,
    requestedAt: Date,
  ): Promise<StoredPublishingDraftIntent | undefined>;
  selectPreviewSnapshot(
    input: SelectPublishingPreviewSnapshotRecord,
  ): Promise<StoredPublishingPreviewSelection>;
}

export function draftStatus(value: PublishingDraftStatus): PublishingDraftStatus {
  return value;
}
