import { createHash, randomUUID } from "node:crypto";

import {
  WECHAT_ARTICLE_CONTENT_BYTE_LIMIT,
  WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT,
  type PublishingDraftStatus,
} from "@dxc/contracts";
import { InMemoryObjectStorage } from "@dxc/object-storage";
import {
  canonicalizeWechatHtmlLegacyTencentOriginalProjection,
  rewriteWechatAssetSources,
} from "@dxc/renderer-wechat";
import { assertPublishingDraftTransition } from "@dxc/workflow-state";
import { describe, expect, it, vi } from "vitest";

import { type WechatDraftApiPort, WechatDraftApiError } from "../src/wechat-draft-api.js";
import type {
  WechatDraftAuthorization,
  WechatPublishingJob,
  WechatPublishingSnapshot,
} from "../src/wechat-draft-store.js";
import {
  WechatPublishingEngine,
  type WechatPublishingEngineOptions,
  type WechatPublishingStorePort,
} from "../src/wechat-publishing-engine.js";

const now = new Date("2026-07-27T08:00:00.000Z");
const tenantId = "9d2d4c10-eaab-4b4b-9bd1-a7643afed762";
const accountId = "c75e7247-650c-4854-8be4-343c46121c35";
const authorizationId = "25449603-c590-4513-8e7e-bef310908903";
const intentId = "de460f5b-f170-4c1d-b216-9d93802bf155";
const snapshotId = "f5401b48-913f-5e06-8004-65440cb9b5ab";
const cover = Buffer.from("valid-cover-bytes");
const html = Buffer.from('<section style="color:#1f2937"><p>可用闭环正文</p></section>');
const inlineImage = Buffer.from("valid-inline-image-bytes");
const secondInlineImage = Buffer.from("second-valid-inline-image-bytes");
const htmlWithInlineImage = Buffer.from(
  '<section style="color:#1f2937"><img src="assets/body.png" alt="正文图"></section>',
);
const htmlWithTwoInlineImages = Buffer.from(
  '<section style="color:#1f2937"><img src="assets/body.png" alt="正文图"><img src="assets/second.png" alt="第二张正文图"></section>',
);

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function authorization(): WechatDraftAuthorization {
  return {
    bindingVersion: authorizationId,
    authorizationId,
    authorizerAppId: "wxauthorizer123456",
    permissions: [3, 11],
    status: "ACTIVE",
    tenantId,
  };
}

class FakePublishingStore implements WechatPublishingStorePort {
  readonly transitions: string[] = [];
  readonly transitionFields: Readonly<Record<string, unknown>>[] = [];
  authorization: WechatDraftAuthorization | undefined;
  coverLookupError = false;
  coverStoreError = false;
  job: WechatPublishingJob | undefined;
  snapshot: WechatPublishingSnapshot;
  targetJob: WechatPublishingJob | undefined;
  #claimed = false;
  #coverMediaId: string | undefined;

  constructor(includeInlineImage: boolean | "two" = false) {
    const inlineImageCount = includeInlineImage === "two" ? 2 : includeInlineImage ? 1 : 0;
    this.authorization = authorization();
    this.job = {
      bindingVersion: authorizationId,
      accountId,
      approvalId: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
      id: intentId,
      operation: "CREATE",
      requestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      snapshotId,
      status: "QUEUED",
      tenantId,
    };
    this.snapshot = {
      accountId,
      bindingVersion: authorizationId,
      author: "DxC",
      commentsEnabled: false,
      coverCrop1To1: "0.287234_0_0.712766_1",
      coverCrop235To1: "0_0_1_1",
      coverHash: sha256(cover),
      coverMediaType: "image/png",
      coverObjectKey: `tenants/${tenantId}/articles/article/cover.png`,
      digest: "这是可用闭环摘要",
      htmlHash: sha256(
        inlineImageCount === 2
          ? htmlWithTwoInlineImages
          : inlineImageCount === 1
            ? htmlWithInlineImage
            : html,
      ),
      htmlObjectKey: `tenants/${tenantId}/snapshots/${snapshotId}/article.html`,
      id: snapshotId,
      inlineAssets:
        inlineImageCount > 0
          ? [
              {
                logicalPath: "assets/body.png",
                mediaType: "image/png",
                objectKey: `tenants/${tenantId}/articles/article/inline/body.png`,
                sha256: sha256(inlineImage),
              },
              ...(inlineImageCount === 2
                ? [
                    {
                      logicalPath: "assets/second.png",
                      mediaType: "image/png" as const,
                      objectKey: `tenants/${tenantId}/articles/article/inline/second.png`,
                      sha256: sha256(secondInlineImage),
                    },
                  ]
                : []),
            ]
          : [],
      preflightOk: true,
      snapshotHash: "b".repeat(64),
      tenantId,
      title: "可用闭环标题",
    };
  }

  claimNextPublishing(): Promise<WechatPublishingJob | undefined> {
    if (this.#claimed || this.job === undefined) {
      return Promise.resolve(undefined);
    }
    this.#claimed = true;
    const nextStatus = this.job.status === "CREATED_UNVERIFIED" ? "VERIFYING" : "PREPARING";
    this.transitions.push(`${this.job.status}->${nextStatus}`);
    this.job = { ...this.job, status: nextStatus };
    return Promise.resolve(this.job);
  }

  findCoverMediaId(): Promise<string | undefined> {
    if (this.coverLookupError) {
      return Promise.reject(new Error("simulated cover lookup failure"));
    }
    return Promise.resolve(this.#coverMediaId);
  }

  getAuthorization(): Promise<WechatDraftAuthorization | undefined> {
    return Promise.resolve(this.authorization);
  }

  getPublishingIntent(_tenantId: string, id: string): Promise<WechatPublishingJob | undefined> {
    return Promise.resolve(this.targetJob?.id === id ? this.targetJob : undefined);
  }

  hasExactApproval(): Promise<boolean> {
    return Promise.resolve(true);
  }

  getPublishingSnapshot(): Promise<WechatPublishingSnapshot> {
    return Promise.resolve(this.snapshot);
  }

  saveCoverMediaId(input: { readonly mediaId: string }): Promise<string> {
    if (this.coverStoreError) {
      return Promise.reject(new Error("simulated cover store failure"));
    }
    this.#coverMediaId = input.mediaId;
    return Promise.resolve(input.mediaId);
  }

  transitionPublishing(
    job: WechatPublishingJob,
    to: PublishingDraftStatus,
    fields: Readonly<Record<string, unknown>> = {},
  ): Promise<WechatPublishingJob> {
    assertPublishingDraftTransition(job.status, to);
    this.transitions.push(`${job.status}->${to}`);
    this.transitionFields.push(fields);
    const updated: WechatPublishingJob = {
      ...job,
      ...(typeof fields["coverMediaId"] === "string"
        ? { coverMediaId: fields["coverMediaId"] }
        : {}),
      ...(typeof fields["mediaId"] === "string" ? { mediaId: fields["mediaId"] } : {}),
      ...(fields["verificationExpectation"] === undefined
        ? {}
        : {
            verificationExpectation: fields["verificationExpectation"] as NonNullable<
              WechatPublishingJob["verificationExpectation"]
            >,
          }),
      status: to,
    };
    this.job = updated;
    return Promise.resolve(updated);
  }
}

class FakePublishingApi implements WechatDraftApiPort {
  addCalls = 0;
  addError: WechatDraftApiError | undefined;
  addedCrop1To1: string | undefined;
  addedCrop235To1: string | undefined;
  deleteCalls = 0;
  deleteError: WechatDraftApiError | undefined;
  uploadCalls = 0;
  uploadError: WechatDraftApiError | undefined;
  inlineUploadCalls = 0;
  inlineUploadError: WechatDraftApiError | undefined;
  inlineUploadUrls: string[] | undefined;
  inlineUploadUrl = "https://mmbiz.qpic.cn/dxc-inline-image";
  readbackError: WechatDraftApiError | undefined;
  readbackCoverMediaId = "cover-media-id";
  expectedHtml = html.toString("utf8");
  readbackContent: ((value: string) => string) | undefined;
  updateCalls = 0;
  updateError: WechatDraftApiError | undefined;

  addDraft(
    input: Parameters<WechatDraftApiPort["addDraft"]>[0],
  ): Promise<{ readonly mediaId: string }> {
    this.addCalls += 1;
    this.addedCrop1To1 = input.article.picCrop1To1;
    this.addedCrop235To1 = input.article.picCrop235To1;
    if (this.addError !== undefined) {
      return Promise.reject(this.addError);
    }
    this.expectedHtml = input.article.content;
    return Promise.resolve({ mediaId: "draft-media-id" });
  }

  deleteDraft(): Promise<void> {
    this.deleteCalls += 1;
    if (this.deleteError !== undefined) {
      return Promise.reject(this.deleteError);
    }
    return Promise.resolve();
  }

  updateDraft(input: Parameters<WechatDraftApiPort["updateDraft"]>[0]): Promise<void> {
    this.updateCalls += 1;
    if (this.updateError !== undefined) {
      return Promise.reject(this.updateError);
    }
    this.expectedHtml = input.article.content;
    return Promise.resolve();
  }

  getDraft(): Promise<{
    readonly article: {
      readonly author: string;
      readonly content: string;
      readonly digest: string;
      readonly thumbMediaId: string;
      readonly title: string;
    };
  }> {
    if (this.readbackError !== undefined) {
      return Promise.reject(this.readbackError);
    }
    return Promise.resolve({
      article: {
        author: "DxC",
        content: this.readbackContent?.(this.expectedHtml) ?? this.expectedHtml,
        digest: "这是可用闭环摘要",
        thumbMediaId: this.readbackCoverMediaId,
        title: "可用闭环标题",
      },
    });
  }

  uploadPermanentImage(): Promise<{ readonly mediaId: string }> {
    this.uploadCalls += 1;
    if (this.uploadError !== undefined) {
      return Promise.reject(this.uploadError);
    }
    return Promise.resolve({ mediaId: "cover-media-id" });
  }

  uploadArticleImage(): Promise<{ readonly url: string }> {
    this.inlineUploadCalls += 1;
    if (this.inlineUploadError !== undefined) {
      return Promise.reject(this.inlineUploadError);
    }
    return Promise.resolve({
      url: this.inlineUploadUrls?.[this.inlineUploadCalls - 1] ?? this.inlineUploadUrl,
    });
  }
}

async function engineFixture(
  includeInlineImage: boolean | "two" = false,
  options: Partial<
    Pick<WechatPublishingEngineOptions, "onFailure" | "onVerification" | "onUpload">
  > = {},
) {
  const store = new FakePublishingStore(includeInlineImage);
  const api = new FakePublishingApi();
  const objects = new InMemoryObjectStorage();
  await objects.putObject({
    bytes: cover,
    contentType: "image/png",
    key: store.snapshot.coverObjectKey,
  });
  await objects.putObject({
    bytes:
      includeInlineImage === "two"
        ? htmlWithTwoInlineImages
        : includeInlineImage
          ? htmlWithInlineImage
          : html,
    contentType: "text/html; charset=utf-8",
    key: store.snapshot.htmlObjectKey,
  });
  if (includeInlineImage) {
    for (const [index, asset] of (store.snapshot.inlineAssets ?? []).entries()) {
      await objects.putObject({
        bytes: index === 0 ? inlineImage : secondInlineImage,
        contentType: "image/png",
        key: asset.objectKey,
      });
    }
  }
  const engine = new WechatPublishingEngine({
    api,
    objects,
    options: {
      getAccessToken: () => Promise.resolve("test-token"),
      now: () => now,
      ...options,
    },
    store,
  });
  return { api, engine, objects, store };
}

describe("generic WeChat publishing engine", () => {
  it("allows only a frozen account and version from the published client preview", async () => {
    for (const kind of ["valid", "other", "renewed", "missing", "mixed", "unapproved"]) {
      const { store, api, engine } = await engineFixture();
      if (kind === "unapproved") vi.spyOn(store, "hasExactApproval").mockResolvedValue(false);
      const { accountId: original, bindingVersion, ...snapshot } = store.snapshot;
      store.snapshot = {
        ...snapshot,
        ...(kind === "mixed" ? { accountId: original!, bindingVersion: bindingVersion! } : {}),
        ...(kind === "missing"
          ? {}
          : {
              legacyPreview: {
                roundId: intentId,
                bindings: [
                  {
                    accountId: kind === "other" ? intentId : accountId,
                    bindingVersion: kind === "renewed" ? accountId : authorizationId,
                  },
                ],
              },
            }),
      };
      expect(await engine.processNext()).toBe(kind === "valid" ? "SUCCEEDED" : "FAILED");
      expect(api.addCalls).toBe(kind === "valid" ? 1 : 0);
      if (kind !== "valid") expect(api.uploadCalls + api.inlineUploadCalls).toBe(0);
    }
  });

  it("does not revive an old job after reauthorization or trust an unversioned job", async () => {
    for (const legacy of [false, true]) {
      const { store, api, engine } = await engineFixture();
      if (legacy) delete (store.job as { bindingVersion?: string }).bindingVersion;
      else store.authorization = { ...store.authorization!, bindingVersion: accountId };
      expect(await engine.processNext()).toBe("FAILED");
      expect(api.addCalls + api.uploadCalls).toBe(0);
    }
  });

  it("stops between individual image uploads after a binding change", async () => {
    const { store, api, engine } = await engineFixture("two");
    const upload = api.uploadArticleImage.bind(api);
    vi.spyOn(api, "uploadArticleImage").mockImplementation(async (...args) => {
      const result = await upload(...args);
      store.authorization = undefined;
      return result;
    });
    expect(await engine.processNext()).toBe("FAILED");
    expect(api.inlineUploadCalls).toBe(1);
    expect(api.addCalls).toBe(0);
    expect(store.transitionFields.at(-1)).toMatchObject({ errorCode: "WECHAT_BINDING_STALE" });
  });

  it("retains the result of an in-flight write and never reads it with another authorization", async () => {
    const { store, api, engine } = await engineFixture();
    const add = api.addDraft.bind(api);
    vi.spyOn(api, "addDraft").mockImplementation((input) => {
      store.authorization = { ...store.authorization!, bindingVersion: accountId };
      return add(input);
    });
    const read = vi.spyOn(api, "getDraft");
    expect(await engine.processNext()).toBe("CREATED_UNVERIFIED");
    expect(store.job?.mediaId).toBe("draft-media-id");
    expect(api.addCalls).toBe(1);
    expect(read).not.toHaveBeenCalled();
    expect(store.transitionFields.at(-1)).toMatchObject({ errorCode: "WECHAT_BINDING_STALE" });
  });

  it("uploads the cover, creates exactly one draft, and verifies immutable content", async () => {
    const { api, engine, store } = await engineFixture();

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(api.uploadCalls).toBe(1);
    expect(api.addCalls).toBe(1);
    expect(api.addedCrop1To1).toBe("0.287234_0_0.712766_1");
    expect(api.addedCrop235To1).toBe("0_0_1_1");
    expect(store.transitions).toEqual([
      "QUEUED->PREPARING",
      "PREPARING->UPLOADING_ASSETS",
      "UPLOADING_ASSETS->CREATING_DRAFT",
      "CREATING_DRAFT->VERIFYING",
      "VERIFYING->SUCCEEDED",
    ]);
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      coverMatched: true,
    });
  });

  it("blocks a legacy snapshot without immutable crop coordinates before any WeChat write", async () => {
    const { api, engine, store } = await engineFixture();
    delete (store.snapshot as { coverCrop1To1?: string }).coverCrop1To1;
    delete (store.snapshot as { coverCrop235To1?: "0_0_1_1" }).coverCrop235To1;

    await expect(engine.processNext()).resolves.toBe("FAILED");
    expect(api.uploadCalls).toBe(0);
    expect(api.addCalls).toBe(0);
    expect(store.job).toMatchObject({ status: "FAILED" });
    expect(store.transitionFields.at(-1)).toMatchObject({ errorCode: "SNAPSHOT_STALE" });
  });

  it("overwrites the target draft once and verifies the new immutable snapshot", async () => {
    const { api, engine, store } = await engineFixture();
    const targetIntentId = "a2ad4a55-d30b-45f6-b9cf-25a2c06058b0";
    store.targetJob = {
      ...store.job!,
      id: targetIntentId,
      mediaId: "existing-draft-media-id",
      status: "SUCCEEDED",
    };
    store.job = { ...store.job!, operation: "UPDATE", targetIntentId };

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(api.addCalls).toBe(0);
    expect(api.updateCalls).toBe(1);
    expect(store.job).toMatchObject({ mediaId: "existing-draft-media-id" });
  });

  it("never retries an update whose external result is unknown", async () => {
    const { api, engine, store } = await engineFixture();
    const targetIntentId = "a2ad4a55-d30b-45f6-b9cf-25a2c06058b0";
    store.targetJob = {
      ...store.job!,
      id: targetIntentId,
      mediaId: "existing-draft-media-id",
      status: "SUCCEEDED",
    };
    store.job = { ...store.job!, operation: "UPDATE", targetIntentId };
    api.updateError = new WechatDraftApiError("WECHAT_DRAFT_UPDATE_RESULT_UNKNOWN", true, -1);

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    await expect(engine.processNext()).resolves.toBeUndefined();
    expect(api.updateCalls).toBe(1);
    expect(store.job).toMatchObject({ mediaId: "existing-draft-media-id" });
  });

  it.each(["project", "owner", "permission", "readback", "target", "round"] as const)(
    "refuses a mismatched %s before a scoped external write",
    async (mismatch) => {
      const { api, engine, store } = await engineFixture();
      const projectId = randomUUID(),
        userId = randomUUID(),
        targetIntentId = randomUUID();
      const delivery = {
        operation: "UPDATE" as const,
        targetIntentId,
        roundId: randomUUID(),
        projectId,
      };
      store.targetJob = {
        ...store.job!,
        status: "SUCCEEDED",
        id: targetIntentId,
        mediaId: "verified-media",
        verifiedContent: mismatch !== "readback",
        userId: mismatch === "owner" ? randomUUID() : userId,
        delivery: {
          operation: "CREATE",
          projectId: mismatch === "project" ? randomUUID() : projectId,
          roundId: randomUUID(),
        },
      };
      store.job = {
        ...store.job!,
        userId,
        operation: "UPDATE",
        targetIntentId,
        ...(mismatch === "permission" ? { bindingVersion: randomUUID() } : {}),
        delivery: mismatch === "target" ? { ...delivery, targetIntentId: randomUUID() } : delivery,
      };
      store.snapshot = {
        ...store.snapshot,
        userId,
        delivery: mismatch === "round" ? { ...delivery, roundId: randomUUID() } : delivery,
      };
      await expect(engine.processNext()).resolves.toBe("FAILED");
      expect([api.uploadCalls, api.updateCalls, api.addCalls, api.deleteCalls]).toEqual([
        0, 0, 0, 0,
      ]);
    },
  );

  it("deletes the exact target once without loading or uploading snapshot assets", async () => {
    const { api, engine, store } = await engineFixture();
    const targetIntentId = "a2ad4a55-d30b-45f6-b9cf-25a2c06058b0";
    store.targetJob = {
      ...store.job!,
      id: targetIntentId,
      mediaId: "existing-draft-media-id",
      status: "SUCCEEDED",
    };
    store.job = { ...store.job!, operation: "DELETE", targetIntentId };

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(api.deleteCalls).toBe(1);
    expect(api.addCalls).toBe(0);
    expect(api.uploadCalls).toBe(0);
    expect(store.transitions).toEqual([
      "QUEUED->PREPARING",
      "PREPARING->CREATING_DRAFT",
      "CREATING_DRAFT->VERIFYING",
      "VERIFYING->SUCCEEDED",
    ]);
  });

  it("never retries a delete whose external result is unknown", async () => {
    const { api, engine, store } = await engineFixture();
    const targetIntentId = "a2ad4a55-d30b-45f6-b9cf-25a2c06058b0";
    store.targetJob = {
      ...store.job!,
      id: targetIntentId,
      mediaId: "existing-draft-media-id",
      status: "SUCCEEDED",
    };
    store.job = { ...store.job!, operation: "DELETE", targetIntentId };
    api.deleteError = new WechatDraftApiError("WECHAT_DRAFT_DELETE_RESULT_UNKNOWN", true, -1);

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    await expect(engine.processNext()).resolves.toBeUndefined();
    expect(api.deleteCalls).toBe(1);
  });

  it("uploads inline images and replaces logical sources before draft creation", async () => {
    const { api, engine } = await engineFixture(true);

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(api.inlineUploadCalls).toBe(1);
    expect(api.expectedHtml).toContain("https://mmbiz.qpic.cn/dxc-inline-image");
    expect(api.expectedHtml).not.toContain("assets/body.png");
  });

  it("rejects near-limit HTML after multiple long image URLs expand the final delivery", async () => {
    const { api, engine, objects, store } = await engineFixture("two");
    const nearLimitHtml = htmlWithTwoInlineImages
      .toString("utf8")
      .replace(
        "</section>",
        `${"x".repeat(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT - htmlWithTwoInlineImages.length - 50)}</section>`,
      );
    const inlineUploadUrls = [
      `https://mmbiz.qpic.cn/${"a".repeat(240)}`,
      `https://mmbiz.qpic.cn/${"b".repeat(240)}`,
    ] as const;
    api.inlineUploadUrls = [...inlineUploadUrls];
    const expectedDeliveryHtml = rewriteWechatAssetSources(
      nearLimitHtml,
      new Map([
        ["assets/body.png", inlineUploadUrls[0]],
        ["assets/second.png", inlineUploadUrls[1]],
      ]),
    );
    store.snapshot = {
      ...store.snapshot,
      htmlHash: sha256(Buffer.from(nearLimitHtml)),
    };
    await objects.putObject({
      bytes: Buffer.from(nearLimitHtml),
      contentType: "text/html; charset=utf-8",
      key: store.snapshot.htmlObjectKey,
    });

    await expect(engine.processNext()).resolves.toBe("FAILED");
    expect(api.inlineUploadCalls).toBe(2);
    expect(api.addCalls).toBe(0);
    expect(api.updateCalls).toBe(0);
    expect(store.transitions).not.toContain("UPLOADING_ASSETS->CREATING_DRAFT");
    expect(store.transitionFields.at(-1)).toMatchObject({
      errorCode: "WECHAT_DELIVERY_HTML_CHARACTER_LIMIT_EXCEEDED",
    });
    expect(store.transitionFields.at(-1)?.["errorMessage"]).toBe(
      `正文图片替换后的最终正文为 ${String(expectedDeliveryHtml.length)}/${String(WECHAT_ARTICLE_CONTENT_CHARACTER_LIMIT)} 个字符，渲染正文为 ${String(nearLimitHtml.length)} 个字符，共替换 2 张正文图片；超过微信正文少于 2 万字符的限制，已在调用 draft/add 前停止。请缩短正文并重新生成不可变预览、重新查看确认后创建新草稿任务。`,
    );
  });

  it("reports the byte limit separately before entering draft creation", async () => {
    const { api, engine, objects, store } = await engineFixture();
    const oversizedHtml = `<section>${"x".repeat(WECHAT_ARTICLE_CONTENT_BYTE_LIMIT)}</section>`;
    store.snapshot = {
      ...store.snapshot,
      htmlHash: sha256(Buffer.from(oversizedHtml)),
    };
    await objects.putObject({
      bytes: Buffer.from(oversizedHtml),
      contentType: "text/html; charset=utf-8",
      key: store.snapshot.htmlObjectKey,
    });

    await expect(engine.processNext()).resolves.toBe("FAILED");
    expect(api.inlineUploadCalls).toBe(0);
    expect(api.addCalls).toBe(0);
    expect(store.transitions).not.toContain("UPLOADING_ASSETS->CREATING_DRAFT");
    expect(store.transitionFields.at(-1)?.["errorCode"]).toBe(
      "WECHAT_DELIVERY_HTML_BYTE_LIMIT_EXCEEDED",
    );
    expect(store.transitionFields.at(-1)?.["errorMessage"]).toContain(
      `/${String(WECHAT_ARTICLE_CONTENT_BYTE_LIMIT)} 个 UTF-8 字节`,
    );
  });

  it("accepts host-only attributes and harmless style formatting in read-back HTML", async () => {
    const { api, engine, store } = await engineFixture();
    api.readbackContent = (value) =>
      value
        .replace(
          '<section style="color:#1f2937">',
          '<section class="rich_media_content" data-tools="wechat" style="color: #1f2937">',
        )
        .replace("<p>", '<p class="host-paragraph">');

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      contentComparisonMode: "wechat-stable-image-v2",
      contentMatched: true,
    });
  });

  it("keeps wrapper and style loss unverified when visible text and images are unchanged", async () => {
    const { api, engine, store } = await engineFixture();
    api.readbackContent = (value) =>
      `<div class="rich_media_content">${value.replaceAll(/ style="[^"]*"/gu, "")}</div>`;

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      contentComparisonMode: "wechat-stable-image-v2",
      contentMatched: false,
      firstDifference: null,
    });
  });

  it("accepts WeChat data-src rewrites when the ordered image identity is unchanged", async () => {
    const { api, engine, store } = await engineFixture(true);
    api.readbackContent = (value) =>
      value.replaceAll(
        /<img src="([^"]+)" alt="([^"]+)">/gu,
        '<img alt="$2" data-src="$1?wx_fmt=jpeg">',
      );

    const status = await engine.processNext();
    expect(status, JSON.stringify(store.transitionFields.at(-1))).toBe("SUCCEEDED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      actualImageCount: 1,
      contentMatched: true,
      expectedImageCount: 1,
      firstDifference: null,
    });
  });

  it("accepts any numeric Tencent rendition for the same stable image token", async () => {
    const { api, engine, store } = await engineFixture(true);
    api.inlineUploadUrl = "http://mmbiz.qpic.cn/mmbiz_png/stable-token/0";
    api.readbackContent = (value) =>
      value.replace(
        'src="http://mmbiz.qpic.cn/mmbiz_png/stable-token/0"',
        'data-src="https://mmbiz.qpic.cn/mmbiz_png/stable-token/1080?wx_fmt=png&amp;from=appmsg"',
      );

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      contentMatched: true,
      firstDifference: null,
    });
  });

  it("accepts Tencent regional namespace rendition rewrites for the same image token", async () => {
    const { api, engine, store } = await engineFixture(true);
    api.inlineUploadUrl = "http://mmbiz.qpic.cn/sz_mmbiz_png/stable-token/0";
    api.readbackContent = (value) =>
      value.replace(
        'src="http://mmbiz.qpic.cn/sz_mmbiz_png/stable-token/0"',
        'data-src="https://mmbiz.qpic.cn/sz_mmbiz_png/stable-token/640?from=appmsg"',
      );

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      contentMatched: true,
      firstDifference: null,
    });
  });

  it("never turns an incomplete or stale historical verification into a write", async () => {
    for (const missingEvidence of [false, true]) {
      const { api, engine, store } = await engineFixture();
      const read = vi.spyOn(api, "getDraft");
      store.job = {
        ...store.job!,
        status: "CREATED_UNVERIFIED",
        mediaId: "already-created",
        coverMediaId: "cover",
        ...(!missingEvidence
          ? {
              verificationExpectation: {
                contentComparisonMode: "wechat-canonical-v1" as const,
                expectedContentHash: "a".repeat(64),
                expectedImageCount: 0,
                expectedSemanticHash: "0".repeat(64),
                expectedTextLength: 0,
              },
            }
          : {}),
      };
      if (!missingEvidence) {
        delete (store.job as { bindingVersion?: string }).bindingVersion;
        delete (store.snapshot as { bindingVersion?: string }).bindingVersion;
        delete (store.snapshot as { accountId?: string }).accountId;
      }
      expect(await engine.processNext()).toBe("CREATED_UNVERIFIED");
      expect(store.transitionFields.at(-1)).toMatchObject({
        errorCode: missingEvidence
          ? "WECHAT_DRAFT_REVERIFY_EXPECTATION_MISSING"
          : "WECHAT_BINDING_STALE",
      });
      expect(read).not.toHaveBeenCalled();
      expect(api.addCalls + api.uploadCalls + api.inlineUploadCalls).toBe(0);
    }
  });
  it("re-verifies a legacy intent by draft/get without calling draft/add again", async () => {
    const { api, engine, store } = await engineFixture(true);
    delete (store.job as { bindingVersion?: string }).bindingVersion;
    delete (store.snapshot as { bindingVersion?: string }).bindingVersion;
    delete (store.snapshot as { accountId?: string }).accountId;
    store.authorization = { ...store.authorization!, bindingVersion: accountId };
    const legacyExpected =
      '<section style="color:#1f2937"><img src="http://mmbiz.qpic.cn/mmbiz_png/stable-token/0" alt="正文图"></section>';
    api.expectedHtml = legacyExpected
      .replace("http://", "https://")
      .replace("/0", "/640?from=appmsg");
    store.job = {
      ...store.job!,
      coverMediaId: "cover-media-id",
      mediaId: "existing-draft-media-id",
      status: "CREATED_UNVERIFIED",
      verificationExpectation: {
        contentComparisonMode: "wechat-canonical-v1",
        expectedContentHash: createHash("sha256")
          .update(canonicalizeWechatHtmlLegacyTencentOriginalProjection(legacyExpected))
          .digest("hex"),
        expectedImageCount: 1,
        expectedSemanticHash: "0".repeat(64),
        expectedTextLength: 0,
      },
    };

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(api.addCalls).toBe(0);
    expect(api.uploadCalls).toBe(0);
    expect(api.inlineUploadCalls).toBe(0);
    expect(store.transitions).toEqual(["CREATED_UNVERIFIED->VERIFYING", "VERIFYING->SUCCEEDED"]);
  });

  it("keeps a visible read-back change in CREATED_UNVERIFIED", async () => {
    const verificationEvents: Parameters<
      NonNullable<WechatPublishingEngineOptions["onVerification"]>
    >[0][] = [];
    const { api, engine, store } = await engineFixture(false, {
      onVerification: (event) => verificationEvents.push(event),
    });
    api.readbackContent = (value) => value.replace("可用闭环正文", "正文被微信改写");

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    expect(store.transitions.at(-1)).toBe("VERIFYING->CREATED_UNVERIFIED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      contentComparisonMode: "wechat-stable-image-v2",
      contentMatched: false,
      firstDifference: "text",
    });
    expect(verificationEvents).toHaveLength(1);
    expect(verificationEvents[0]).toMatchObject({
      intentId,
      status: "CREATED_UNVERIFIED",
      verification: { firstDifference: "text" },
    });
  });

  it("keeps a changed inline image identity in CREATED_UNVERIFIED", async () => {
    const { api, engine, store } = await engineFixture(true);
    api.readbackContent = (value) => value.replace("dxc-inline-image", "different-image");

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      actualImageCount: 1,
      contentMatched: false,
      expectedImageCount: 1,
      firstDifference: "image-identity",
      imageMismatches: [
        {
          actualIndex: 0,
          expectedIndex: 0,
          kind: "identity",
          logicalPath: "assets/body.png",
        },
      ],
    });
    expect(store.transitionFields.at(-1)?.["errorCode"]).toBe(
      "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH",
    );
  });

  it("locates a missing inline asset without mislabeling the following asset", async () => {
    const { api, engine, store } = await engineFixture("two");
    api.inlineUploadUrls = [
      "https://mmbiz.qpic.cn/mmbiz_png/first-token/0",
      "https://mmbiz.qpic.cn/mmbiz_png/second-token/0",
    ];
    api.readbackContent = (value) =>
      value.replace(/<img src="[^"]*first-token[^"]*" alt="正文图">/u, "");

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      actualImageCount: 1,
      expectedImageCount: 2,
      firstDifference: "image-count",
      imageMismatches: [
        {
          expectedIndex: 1,
          kind: "order",
          logicalPath: "assets/second.png",
        },
        {
          expectedIndex: 0,
          kind: "missing",
          logicalPath: "assets/body.png",
        },
      ],
    });
  });

  it("keeps a changed cover identity in CREATED_UNVERIFIED", async () => {
    const { api, engine, store } = await engineFixture();
    api.readbackCoverMediaId = "different-cover-media-id";

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    expect(store.transitionFields.at(-1)?.["verification"]).toMatchObject({
      contentMatched: true,
      coverMatched: false,
    });
    expect(store.transitionFields.at(-1)?.["errorCode"]).toBe(
      "WECHAT_DRAFT_VERIFICATION_COVER_MISMATCH",
    );
  });

  it.each([
    {
      expectedStatus: "FAILED",
      outcomeUnknown: false,
      transition: "UPLOADING_ASSETS->FAILED",
    },
    {
      expectedStatus: "ASSET_UPLOAD_UNVERIFIED",
      outcomeUnknown: true,
      transition: "UPLOADING_ASSETS->ASSET_UPLOAD_UNVERIFIED",
    },
  ] as const)(
    "stops before draft creation when an inline image upload fails with $expectedStatus",
    async ({ expectedStatus, outcomeUnknown, transition }) => {
      const { api, engine, store } = await engineFixture(true);
      api.inlineUploadError = new WechatDraftApiError(
        "WECHAT_INLINE_IMAGE_UPLOAD_FAILED",
        outcomeUnknown,
        40_007,
      );

      await expect(engine.processNext()).resolves.toBe(expectedStatus);
      expect(api.addCalls).toBe(0);
      expect(store.transitions.at(-1)).toBe(transition);
      expect(store.transitionFields.at(-1)?.["errorMessage"]).toBe(
        `上传正文图片${outcomeUnknown ? "结果无法确认" : "失败"}（素材：assets/body.png，序号：1，格式：image/png，错误类型：WECHAT_INLINE_IMAGE_UPLOAD_FAILED，微信 errorCode：40007）。`,
      );
    },
  );

  it("accepts the HTTP article image URL documented by WeChat", async () => {
    const { api, engine } = await engineFixture(true);
    api.inlineUploadUrl = "http://mmbiz.qpic.cn/dxc-inline-image";

    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(api.addCalls).toBe(1);
    expect(api.expectedHtml).toContain("http://mmbiz.qpic.cn/dxc-inline-image");
  });

  it("rejects a non-HTTP(S) inline image URL before draft creation", async () => {
    const { api, engine, store } = await engineFixture(true);
    api.inlineUploadUrl = "ftp://mmbiz.qpic.cn/dxc-inline-image";

    await expect(engine.processNext()).resolves.toBe("FAILED");
    expect(api.addCalls).toBe(0);
    expect(store.transitions.at(-1)).toBe("UPLOADING_ASSETS->FAILED");
    expect(store.transitionFields.at(-1)?.["errorCode"]).toBe("WECHAT_INLINE_IMAGE_URL_INVALID");
  });

  it("classifies an invalid inline image URL separately from an unknown upload result", async () => {
    const { api, engine, store } = await engineFixture(true);
    api.inlineUploadUrl = "not-a-url";

    await expect(engine.processNext()).resolves.toBe("FAILED");
    expect(store.transitionFields.at(-1)?.["errorCode"]).toBe("WECHAT_INLINE_IMAGE_URL_INVALID");
  });

  it("never retries draft/add after an unknown side-effect result", async () => {
    const failures: Parameters<NonNullable<WechatPublishingEngineOptions["onFailure"]>>[0][] = [];
    const { api, engine, store } = await engineFixture(false, {
      onFailure: (failure) => {
        failures.push(failure);
      },
    });
    api.addError = new WechatDraftApiError("WECHAT_DRAFT_CREATE_RESULT_UNKNOWN", true, -1);

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    await expect(engine.processNext()).resolves.toBeUndefined();
    expect(api.addCalls).toBe(1);
    expect(store.transitions.at(-1)).toBe("CREATING_DRAFT->CREATED_UNVERIFIED");
    expect(failures).toEqual([
      {
        errorCode: "WECHAT_DRAFT_CREATE_RESULT_UNKNOWN_NEGATIVE_1",
        intentId,
        operation: "CREATE",
        phase: "CREATING_DRAFT",
        status: "CREATED_UNVERIFIED",
      },
    ]);
    expect(store.transitionFields.at(-1)?.["errorMessage"]).toBe(
      "创建微信公众号草稿结果无法确认（错误类型：WECHAT_DRAFT_CREATE_RESULT_UNKNOWN，微信 errorCode：-1）。",
    );
  });

  it("explains residual local draft validation failures without marking the result unknown", async () => {
    const { api, engine, store } = await engineFixture();
    api.addError = new WechatDraftApiError("WECHAT_REQUEST_INVALID", false);

    await expect(engine.processNext()).resolves.toBe("FAILED");
    expect(api.addCalls).toBe(1);
    expect(store.transitions.at(-1)).toBe("CREATING_DRAFT->FAILED");
    expect(store.transitionFields.at(-1)).toMatchObject({
      errorCode: "WECHAT_REQUEST_INVALID",
      errorMessage:
        "微信公众号草稿请求未通过本地参数校验；请核对标题、作者、摘要、最终正文长度、封面 MediaID 和裁切坐标。校验发生在调用 draft/add 前，请求未发送给微信；修改输入后必须重新生成不可变预览并重新确认。",
    });
  });

  it("records the read-back operation when draft verification cannot finish", async () => {
    const { api, engine, store } = await engineFixture();
    api.readbackError = new WechatDraftApiError("WECHAT_REQUEST_FAILED", false, 40_001);

    await expect(engine.processNext()).resolves.toBe("CREATED_UNVERIFIED");
    expect(store.transitionFields.at(-1)?.["errorMessage"]).toBe(
      "回读微信公众号草稿失败（错误类型：WECHAT_REQUEST_FAILED，微信 errorCode：40001）。",
    );
  });

  it("correlates each real image upload without logging content or credentials", async () => {
    const events: Parameters<NonNullable<WechatPublishingEngineOptions["onUpload"]>>[0][] = [];
    const { engine, store } = await engineFixture(true, {
      onUpload: (event) => events.push(event),
    });
    await expect(engine.processNext()).resolves.toBe("SUCCEEDED");
    expect(events.map((event) => [event.role, event.result])).toEqual([
      ["cover", "started"],
      ["cover", "succeeded"],
      ["inline", "started"],
      ["inline", "succeeded"],
    ]);
    for (const event of events) {
      expect(event).toEqual({
        intentId: store.job?.id,
        role: event.role,
        imageIndex: 1,
        mediaType: "image/png",
        fileBytes: event.role === "cover" ? cover.byteLength : inlineImage.byteLength,
        result: event.result,
        ...(event.result === "started" ? {} : { elapsedMs: expect.any(Number) as unknown }),
      });
    }
  });

  it("keeps the HTTP failure correlated with the intent and stops before draft creation", async () => {
    const events: unknown[] = [];
    const { api, engine, store } = await engineFixture(false, {
      onUpload: (event) => events.push(event),
    });
    api.uploadError = new WechatDraftApiError("WECHAT_UPLOAD_HTTP_ERROR", true, undefined, 503);
    await expect(engine.processNext()).resolves.toBe("ASSET_UPLOAD_UNVERIFIED");
    expect(api.addCalls).toBe(0);
    expect(api.uploadCalls).toBe(1);
    expect(events[1]).toMatchObject({
      role: "cover",
      result: "unknown",
      errorCode: "WECHAT_UPLOAD_HTTP_ERROR",
      httpStatus: 503,
      elapsedMs: expect.any(Number) as unknown,
    });
    expect(store.transitionFields.at(-1)).toMatchObject({
      errorCode: "WECHAT_UPLOAD_HTTP_ERROR",
      errorMessage: expect.stringContaining("HTTP 503") as unknown,
    });
  });
  it("stops before draft creation when cover upload is uncertain", async () => {
    const { api, engine, store } = await engineFixture();
    api.uploadError = new WechatDraftApiError("WECHAT_NETWORK_ERROR", true, 45_009);

    await expect(engine.processNext()).resolves.toBe("ASSET_UPLOAD_UNVERIFIED");
    expect(api.addCalls).toBe(0);
    expect(store.transitions.at(-1)).toBe("UPLOADING_ASSETS->ASSET_UPLOAD_UNVERIFIED");
    expect(store.transitionFields.at(-1)?.["errorMessage"]).toBe(
      "上传封面结果无法确认（素材角色：封面，格式：image/png，错误类型：WECHAT_NETWORK_ERROR，微信 errorCode：45009）。",
    );
  });

  it("fails safely before upload when the cover cache lookup is unavailable", async () => {
    const { api, engine, store } = await engineFixture();
    store.coverLookupError = true;

    await expect(engine.processNext()).resolves.toBe("FAILED");
    expect(api.uploadCalls).toBe(0);
    expect(api.addCalls).toBe(0);
    expect(store.transitionFields.at(-1)?.["errorCode"]).toBe("WECHAT_COVER_ASSET_LOOKUP_FAILED");
    expect(store.transitionFields.at(-1)?.["errorMessage"]).toBe(
      "查询可复用封面回执失败；尚未向微信上传图片或创建草稿。",
    );
  });

  it("distinguishes a confirmed cover upload from a cover cache write failure", async () => {
    const { api, engine, store } = await engineFixture();
    store.coverStoreError = true;

    await expect(engine.processNext()).resolves.toBe("ASSET_UPLOAD_UNVERIFIED");
    expect(api.uploadCalls).toBe(1);
    expect(api.addCalls).toBe(0);
    expect(store.transitionFields.at(-1)).toMatchObject({
      coverMediaId: "cover-media-id",
      errorCode: "WECHAT_COVER_ASSET_STORE_FAILED",
      errorMessage:
        "微信已返回封面上传成功，但 DxC 保存封面回执失败；尚未创建草稿，也没有重复上传封面。",
    });
  });
});
