import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";

import { InMemoryObjectStorage } from "@dxc/object-storage";
import {
  publishingDraftAttentionDiagnosticsSchema,
  publishingPreviewLinkSchema,
  type PublishingPreviewSelectionState,
} from "@dxc/contracts";
import {
  createDeviceProofMessage,
  createLogger,
  generateDeviceKeyPair,
  signDeviceProof,
} from "@dxc/security";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { IdentityService } from "../src/identity/service.js";
import { InMemoryPublishingStore } from "../src/publishing/in-memory-store.js";
import type {
  StoredPublishingDraftIntent,
  StoredPublishingSnapshot,
} from "../src/publishing/model.js";
import { PublishingStoreConflictError } from "../src/publishing/model.js";
import { registerPublishingRoutes } from "../src/publishing/routes.js";
import {
  PublishingService,
  PublishingError,
  publishingDraftProgress,
  publishingDraftRetryIsSafe,
} from "../src/publishing/service.js";
import { hashSecret } from "../src/wechat/crypto.js";
import { InMemoryWechatBindingStore } from "../src/wechat/in-memory-store.js";

const publicBaseUrl = "https://content.example.test";
const accountId = "c75e7247-650c-4854-8be4-343c46121c35";
const coverFixture = resolve(process.cwd(), "assets/logo/DeployX-Content-DxC-icon-v5-1024.png");
const coverCrop1To1 = "0.287234_0_0.712766_1";

function approvalRequest(rootSnapshotHash: string, selection: PublishingPreviewSelectionState) {
  return {
    accountId,
    confirmed: true as const,
    selectedSnapshotHash: selection.selectedSnapshotHash,
    selectedSnapshotId: selection.selectedSnapshotId,
    selectionRevision: selection.selectionRevision,
    snapshotHash: rootSnapshotHash,
    templateId: selection.templateId,
  };
}

async function publishingCover(): Promise<Buffer> {
  const bytes = Buffer.from(await readFile(coverFixture));
  bytes.writeUInt32BE(1_880, 16);
  bytes.writeUInt32BE(800, 20);
  return bytes;
}

function hash(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("publishing route validation boundary", () => {
  it("returns the actual approval failure and recovery through the API", async () => {
    const message =
      "当前模板「莫兰迪森林」不能创建草稿：渲染正文为 21295/19999 个字符。草稿尚未创建。";
    const recovery = "请在预览页选择其他模板并查看新预览，再明确确认创建草稿。";
    const createApproval = vi
      .fn()
      .mockRejectedValue(
        new PublishingError("PUBLISHING_SNAPSHOT_NOT_APPROVABLE", 409, false, message, recovery),
      );
    const server = Fastify({ logger: false });
    registerPublishingRoutes(server, { createApproval } as unknown as PublishingService);
    try {
      const id = randomUUID();
      const response = await server.inject({
        method: "POST",
        url: `/api/v1/render-snapshots/${id}/approvals`,
        headers: { authorization: `Bearer ${"a".repeat(32)}` },
        payload: {
          accountId,
          confirmed: true,
          snapshotHash: "a".repeat(64),
          selectedSnapshotId: id,
          selectedSnapshotHash: "b".repeat(64),
          selectionRevision: 1,
          templateId: "wechat-morandi-forest@1",
        },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: {
          code: "PUBLISHING_SNAPSHOT_NOT_APPROVABLE",
          message,
          recovery,
          retryable: false,
        },
      });
    } finally {
      await server.close();
    }
  });

  it("keeps request and store conflicts distinct from internal response validation errors", async () => {
    const sensitiveValue = "sensitive-response-value";
    const createArticle = vi
      .fn()
      .mockRejectedValueOnce(new PublishingStoreConflictError("PUBLISHING_ARTICLE_CONFLICT"))
      .mockImplementationOnce(() =>
        z
          .string()
          .refine(() => false, sensitiveValue)
          .parse("invalid-response"),
      );
    const server = Fastify({ logger: false });
    registerPublishingRoutes(server, { createArticle } as unknown as PublishingService);
    try {
      const invalidRequest = await server.inject({
        headers: { authorization: `Bearer ${"a".repeat(32)}` },
        method: "POST",
        payload: {},
        url: "/api/v1/articles",
      });
      expect(invalidRequest.statusCode).toBe(400);
      expect(invalidRequest.json()).toMatchObject({
        error: { code: "PUBLISHING_REQUEST_INVALID" },
      });
      expect(createArticle).not.toHaveBeenCalled();

      const validPayload = {
        coverCrop1To1,
        coverCrop235To1: "0_0_1_1",
        coverUploadId: randomUUID(),
        sourceUploadId: randomUUID(),
      };
      const storeConflict = await server.inject({
        headers: { authorization: `Bearer ${"a".repeat(32)}` },
        method: "POST",
        payload: validPayload,
        url: "/api/v1/articles",
      });
      expect(storeConflict.statusCode).toBe(409);
      expect(storeConflict.json()).toMatchObject({
        error: { code: "PUBLISHING_ARTICLE_CONFLICT" },
      });

      const internalResponseError = await server.inject({
        headers: { authorization: `Bearer ${"a".repeat(32)}` },
        method: "POST",
        payload: validPayload,
        url: "/api/v1/articles",
      });
      expect(internalResponseError.statusCode).toBe(500);
      expect(internalResponseError.json()).toEqual({
        error: {
          code: "PUBLISHING_RESPONSE_INVALID",
          message: "DxC 发布服务暂时不可用",
          retryable: false,
        },
      });
      expect(internalResponseError.body).not.toContain(sensitiveValue);
    } finally {
      await server.close();
    }
  });
});

async function createOwner(identity: IdentityService): Promise<string> {
  const keyPair = generateDeviceKeyPair();
  const installationId = randomUUID();
  const deviceToken = randomBytes(32).toString("base64url");
  const refreshToken = randomBytes(32).toString("base64url");
  const binding = await identity.createBindingSession({
    deviceName: "首位用户的 Mac",
    installationId,
    publicKeyPem: keyPair.publicKeyPem,
  });
  const proof = await identity.proveBindingSession(binding.id, {
    challenge: binding.challenge,
    deviceRefreshTokenHash: hashSecret(refreshToken),
    deviceSessionTokenHash: hashSecret(deviceToken),
    signature: signDeviceProof(
      keyPair.privateKeyPem,
      createDeviceProofMessage({
        bindingSessionId: binding.id,
        challenge: binding.challenge,
        deviceRefreshTokenHash: hashSecret(refreshToken),
        deviceSessionTokenHash: hashSecret(deviceToken),
        installationId,
        publicKeyFingerprint: keyPair.publicKeyFingerprint,
      }),
    ),
  });
  await identity.resolveAuthorizationPrincipal(
    proof.bindingToken,
    randomUUID(),
    new Date(Date.now() + 10 * 60 * 1000),
  );
  await identity.bindAuthenticatedDevice({
    bindingSessionId: binding.id,
    tenantId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
  });
  return deviceToken;
}

describe("generic publishing service", () => {
  it("keeps rejection reasons private and reopens the same saved snapshot after its link expires", async () => {
    const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
    const device = await createOwner(identity);
    const { tenantId, userId } = await identity.resolveDeviceSession(device);
    let now = Date.now();
    const store = new InMemoryPublishingStore();
    const objects = new InMemoryObjectStorage();
    const service = new PublishingService({
      accounts: { listAccounts: () => Promise.resolve([]) },
      identity,
      objects,
      publicBaseUrl,
      store,
      now: () => new Date(now),
    });
    const html = "<p>私有测试文章</p>";
    const snapshot = await store.createSnapshot({
      articleId: randomUUID(),
      assetManifestHash: hash("assets"),
      author: "DxC",
      commentsEnabled: false,
      coverCrop1To1,
      coverCrop235To1: "0_0_1_1",
      coverHash: hash("cover"),
      coverMediaType: "image/png",
      coverObjectKey: "private-cover",
      createdAt: new Date(now - 7 * 86_400_000),
      digest: "摘要",
      htmlHash: hash(html),
      htmlObjectKey: "private-html",
      id: randomUUID(),
      inlineAssets: [],
      preflight: {
        errors: [],
        warnings: [],
        ok: true,
        metrics: {
          digestCharacters: 2,
          externalLinkCount: 0,
          htmlCharacters: html.length,
          imageCount: 0,
          tableCount: 0,
        },
      },
      rendererVersion: "prior-version",
      snapshotHash: hash("stored-snapshot"),
      sourceHash: hash("source"),
      templateId: "wechat-minimal@1",
      tenantId,
      title: "测试文章",
      userId,
    });
    await objects.putObject({
      key: snapshot.htmlObjectKey,
      bytes: Buffer.from(html),
      contentType: "text/html; charset=utf-8",
    });
    const lines: string[] = [];
    const server = Fastify({
      loggerInstance: createLogger({
        name: "preview-test",
        level: "warn",
        destination: {
          write(line) {
            lines.push(line);
          },
        },
      }),
    });
    registerPublishingRoutes(server, service);
    const snapshotWrite = vi.spyOn(store, "createSnapshot");
    const intentWrite = vi.spyOn(store, "createOrGetDraftIntent");
    const viewed = vi.spyOn(store, "markPreviewViewed");
    const requestLink = (auth?: string) =>
      server.inject({
        method: "POST",
        url: `/api/v1/render-snapshots/${snapshot.id}/preview-links`,
        headers: auth === undefined ? {} : { authorization: `Bearer ${auth}` },
        payload: { snapshotHash: snapshot.snapshotHash },
      });
    const token = () => tenantId + "." + randomBytes(32).toString("base64url");
    async function seedLink(snapshotId: string, owner: string) {
      const value = token();
      await store.createPreview({
        id: randomUUID(),
        expiresAt: new Date(now + 60_000),
        rootSnapshotId: snapshot.id,
        snapshotId,
        tenantId,
        tokenHash: hashSecret(value),
        userId: owner,
      });
      return "/previews/" + value;
    }
    try {
      const first = publishingPreviewLinkSchema.parse((await requestLink(device)).json());
      const originalPath = new URL(first.url).pathname;
      now = Date.parse(first.expiresAt);
      const cases = [
        ["/previews/private-invalid-link", "Invalid preview link format"],
        ["/previews/" + token(), "No matching preview link record"],
        [originalPath, "Preview link expired"],
        [await seedLink(randomUUID(), userId), "Preview snapshot missing"],
        [await seedLink(snapshot.id, randomUUID()), "Preview snapshot owner mismatch"],
      ] as const;
      let browserBody: string | undefined;
      for (const [url, reason] of cases) {
        const before = lines.length;
        const rejected = await server.inject({
          url,
          headers: { accept: "text/html,application/xhtml+xml" },
        });
        expect(rejected.statusCode).toBe(404);
        expect(rejected.headers["content-type"]).toContain("text/html");
        expect(rejected.headers["cache-control"]).toBe("private, no-store");
        expect(rejected.headers["referrer-policy"]).toBe("no-referrer");
        expect(rejected.body).toContain("重新打开这篇文章的最终预览");
        expect(rejected.body).not.toContain(reason);
        expect(rejected.body).not.toContain(snapshot.title);
        expect(rejected.body).not.toContain(url);
        browserBody ??= rejected.body;
        expect(rejected.body).toBe(browserBody);
        expect(lines).toHaveLength(before + 1);
        expect(JSON.parse(lines[before]!)).toMatchObject({
          event: "http.request.failed",
          reqId: expect.any(String) as unknown,
          route: "/previews/:token",
          httpStatus: 404,
          stage: "handler",
          errors: [
            { type: "PublishingError", code: "PUBLISHING_PREVIEW_NOT_FOUND", message: reason },
          ],
        });
        expect(lines[before]).not.toContain(url);
      }
      const form = await server.inject({
        method: "POST",
        url: originalPath + "/template",
        headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded" },
        payload: "selectionRevision=0&templateId=wechat-minimal%401",
      });
      expect(form.statusCode).toBe(404);
      expect(form.body).toBe(browserBody);
      for (const suffix of ["", "/cover", "/assets/0"]) {
        const api = await server.inject({
          url: originalPath + suffix,
          headers: { accept: "application/json" },
        });
        expect(api.statusCode).toBe(404);
        expect(api.json()).toMatchObject({
          error: {
            code: "PUBLISHING_PREVIEW_NOT_FOUND",
            recovery: "回到制作这篇文章的原对话，发送“重新打开这篇文章的最终预览”。",
          },
        });
        expect(api.body).not.toContain("Preview link expired");
      }
      expect(viewed).not.toHaveBeenCalled();
      expect((await requestLink()).statusCode).toBe(401);
      const fresh = await requestLink(device);
      expect(fresh.statusCode).toBe(201);
      const reopened = publishingPreviewLinkSchema.parse(fresh.json());
      expect(reopened.snapshotHash).toBe(snapshot.snapshotHash);
      expect(reopened.url).not.toBe(first.url);
      const page = await server.inject(new URL(reopened.url).pathname);
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain(html);
      expect(viewed).toHaveBeenCalledOnce();
      expect((await server.inject(originalPath)).statusCode).toBe(404);
      expect(snapshotWrite).not.toHaveBeenCalled();
      expect(intentWrite).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("queues only a read-back re-verification for an existing unverified draft", async () => {
    const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
    const deviceToken = await createOwner(identity);
    const context = await identity.resolveDeviceSession(deviceToken);
    const store = new InMemoryPublishingStore();
    const intentId = "de460f5b-f170-4c1d-b216-9d93802bf155";
    const intent: StoredPublishingDraftIntent = {
      accountId,
      approvalId: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
      createdAt: new Date("2026-08-11T00:00:00.000Z"),
      id: intentId,
      idempotencyKeyHash: "a".repeat(64),
      mediaId: "existing-media-id",
      operation: "CREATE",
      requestHash: "b".repeat(64),
      snapshotHash: "c".repeat(64),
      snapshotId: "f5401b48-913f-5e06-8004-65440cb9b5ab",
      status: "CREATED_UNVERIFIED",
      tenantId: context.tenantId,
      updatedAt: new Date("2026-08-11T00:00:01.000Z"),
      userId: context.userId,
      verification: {
        authorMatched: true,
        contentComparisonMode: "wechat-canonical-v1",
        contentMatched: false,
        digestMatched: true,
        expectedContentHash: "d".repeat(64),
        firstDifference: "image-order",
        titleMatched: true,
      },
    };
    let requested = false;
    store.findDraftIntent = () => Promise.resolve(intent);
    store.requestDraftIntentReverification = (_tenantId, _userId, id, requestedAt) => {
      requested = id === intentId;
      return Promise.resolve({
        ...intent,
        reverifyRequestedAt: requestedAt,
        updatedAt: requestedAt,
      });
    };
    let bindingVersion: string = accountId;
    const service = new PublishingService({
      accounts: {
        listAccounts: () =>
          Promise.resolve([
            {
              accountType: "service-account",
              id: accountId,
              bindingVersion,
              displayName: "测试",
              draftCapability: "available",
              permissions: [3, 11],
              status: "ACTIVE",
            },
          ]),
      },
      identity,
      objects: new InMemoryObjectStorage(),
      publicBaseUrl,
      store,
    });

    await expect(
      service.requestDraftIntentReverification(deviceToken, intentId),
    ).resolves.toMatchObject({
      intent: {
        id: intentId,
        mediaId: "existing-media-id",
        progress: {
          label: "等待重新核验",
          pollAfterSeconds: 2,
          terminal: false,
        },
        status: "CREATED_UNVERIFIED",
      },
    });
    expect(requested).toBe(true);
    requested = false;
    bindingVersion = intentId;
    await expect(
      service.requestDraftIntentReverification(deviceToken, intentId),
    ).rejects.toMatchObject({ code: "WECHAT_BINDING_STALE" });
    expect(requested).toBe(false);
  });

  it("allows explicit retry only for failures proven to occur before external side effects", () => {
    expect(
      publishingDraftRetryIsSafe({ errorCode: "SNAPSHOT_OBJECT_INVALID", status: "FAILED" }),
    ).toBe(true);
    expect(
      publishingDraftRetryIsSafe({
        errorCode: "WECHAT_COVER_ASSET_LOOKUP_FAILED",
        status: "FAILED",
      }),
    ).toBe(true);
    expect(
      publishingDraftRetryIsSafe({
        errorCode: "WECHAT_INLINE_IMAGE_UPLOAD_REJECTED",
        status: "FAILED",
      }),
    ).toBe(false);
    expect(
      publishingDraftRetryIsSafe({ errorCode: "WECHAT_DRAFT_CREATE_REJECTED", status: "FAILED" }),
    ).toBe(false);
    expect(publishingDraftRetryIsSafe({ status: "FAILED" })).toBe(false);
  });

  it("returns sanitized cover and asset-level diagnostics for needs-attention", async () => {
    const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
    const deviceToken = await createOwner(identity);
    const context = await identity.resolveDeviceSession(deviceToken);
    const store = new InMemoryPublishingStore();
    const intentId = "de460f5b-f170-4c1d-b216-9d93802bf155";
    const intent: StoredPublishingDraftIntent = {
      accountId,
      approvalId: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
      createdAt: new Date("2026-08-11T00:00:00.000Z"),
      errorCode: "WECHAT_DRAFT_VERIFICATION_COVER_MISMATCH",
      id: intentId,
      idempotencyKeyHash: "a".repeat(64),
      mediaId: "secret-media-id",
      operation: "CREATE",
      requestHash: "b".repeat(64),
      snapshotHash: "c".repeat(64),
      snapshotId: "f5401b48-913f-5e06-8004-65440cb9b5ab",
      status: "CREATED_UNVERIFIED",
      tenantId: context.tenantId,
      updatedAt: new Date("2026-08-11T00:00:01.000Z"),
      userId: context.userId,
      verification: {
        actualContentHash: "d".repeat(64),
        authorMatched: true,
        contentMatched: false,
        coverMatched: false,
        digestMatched: true,
        firstDifference: "image-identity",
        titleMatched: true,
      },
    };
    store.findDraftIntent = () => Promise.resolve(intent);
    const legacySnapshot: StoredPublishingSnapshot = {
      articleId: "95ee9f5a-2a32-4387-ae6a-1bb9a971229e",
      assetManifestHash: "e".repeat(64),
      author: "DxC",
      commentsEnabled: false,
      coverCrop1To1,
      coverCrop235To1: "0_0_1_1",
      coverHash: "f".repeat(64),
      coverMediaType: "image/png",
      coverObjectKey: "tenants/example/cover.png",
      createdAt: new Date("2026-08-11T00:00:00.000Z"),
      digest: "摘要",
      htmlHash: "1".repeat(64),
      htmlObjectKey: "tenants/example/article.html",
      id: intent.snapshotId,
      inlineAssets: [
        {
          logicalPath: "assets/body.png",
          mediaType: "image/png",
          objectKey: "tenants/example/body.png",
          sha256: "2".repeat(64),
        },
      ],
      preflight: {
        errors: [],
        metrics: {
          digestCharacters: 2,
          externalLinkCount: 0,
          htmlCharacters: 10,
          imageCount: 1,
          tableCount: 0,
        },
        ok: true,
        warnings: [],
      },
      rendererVersion: "test",
      snapshotHash: intent.snapshotHash,
      sourceHash: "3".repeat(64),
      templateId: "wechat-minimal@1",
      tenantId: context.tenantId,
      title: "标题",
      userId: context.userId,
    };
    store.findSnapshot = () => Promise.resolve(legacySnapshot);
    const service = new PublishingService({
      accounts: { listAccounts: () => Promise.resolve([]) },
      identity,
      objects: new InMemoryObjectStorage(),
      publicBaseUrl,
      store,
    });

    const diagnostics = await service.getDraftIntentDiagnostics(deviceToken, intentId);
    expect(diagnostics).toMatchObject({
      intentId,
      reason: { phase: "verification", retryAllowed: false },
      verification: {
        coverMatched: false,
        imageMismatches: [
          { kind: "identity", role: "cover" },
          {
            expectedIndex: 0,
            kind: "identity",
            logicalPath: "assets/body.png",
            role: "inline-image",
          },
        ],
      },
    });
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("secret-media-id");
    expect(serialized).not.toContain("d".repeat(64));

    const server = Fastify();
    registerPublishingRoutes(server, service);
    try {
      const response = await server.inject({
        headers: { authorization: `Bearer ${deviceToken}` },
        method: "GET",
        url: `/api/v1/draft-intents/${intentId}/diagnostics`,
      });
      expect(response.statusCode).toBe(200);
      const routeDiagnostics = publishingDraftAttentionDiagnosticsSchema.parse(
        response.json<unknown>(),
      );
      expect(routeDiagnostics.intentId).toBe(intentId);
      expect(
        routeDiagnostics.verification?.imageMismatches.some(
          (mismatch) => mismatch.role === "cover",
        ),
      ).toBe(true);
    } finally {
      await server.close();
    }
  });

  it.each([
    [
      "FAILED",
      "WECHAT_INLINE_IMAGE_UPLOAD_FAILED_40007",
      "上传正文图片失败（素材：assets/body.png，序号：1，格式：image/png，错误类型：WECHAT_INLINE_IMAGE_UPLOAD_FAILED，微信 errorCode：40007）。",
    ],
    [
      "ASSET_UPLOAD_UNVERIFIED",
      "WECHAT_UPLOAD_DEADLINE_EXCEEDED",
      "上传封面结果无法确认（上传超过本地等待时限）。",
    ],
  ] as const)(
    "returns %s worker context through status and diagnostics",
    async (status, errorCode, errorMessage) => {
      const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
      const deviceToken = await createOwner(identity);
      const context = await identity.resolveDeviceSession(deviceToken);
      const store = new InMemoryPublishingStore();
      const intent: StoredPublishingDraftIntent = {
        accountId,
        approvalId: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
        createdAt: new Date("2026-08-11T00:00:00.000Z"),
        errorCode,
        errorMessage,
        id: "de460f5b-f170-4c1d-b216-9d93802bf155",
        idempotencyKeyHash: "a".repeat(64),
        operation: "CREATE",
        requestHash: "b".repeat(64),
        snapshotHash: "c".repeat(64),
        snapshotId: "f5401b48-913f-5e06-8004-65440cb9b5ab",
        status,
        tenantId: context.tenantId,
        updatedAt: new Date("2026-08-11T00:00:01.000Z"),
        userId: context.userId,
      };
      store.findDraftIntent = () => Promise.resolve(intent);
      const service = new PublishingService({
        accounts: { listAccounts: () => Promise.resolve([]) },
        identity,
        objects: new InMemoryObjectStorage(),
        publicBaseUrl,
        store,
      });

      await expect(service.getDraftIntent(deviceToken, intent.id)).resolves.toMatchObject({
        intent: { progress: { message: errorMessage } },
      });
      await expect(
        service.getDraftIntentDiagnostics(deviceToken, intent.id),
      ).resolves.toMatchObject({
        errorCode,
        reason: {
          message: errorMessage,
          phase: "asset-upload",
          ...(status === "ASSET_UPLOAD_UNVERIFIED"
            ? { draftEffect: "not-created", retryAllowed: false, recoveryKind: "stop" }
            : {}),
        },
      });
    },
  );

  it("classifies WeChat 45110 as a revisable rejection with no created draft", async () => {
    const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
    const deviceToken = await createOwner(identity);
    const context = await identity.resolveDeviceSession(deviceToken);
    const store = new InMemoryPublishingStore();
    const intent: StoredPublishingDraftIntent = {
      accountId,
      approvalId: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
      createdAt: new Date("2026-08-11T00:00:00.000Z"),
      errorCode: "WECHAT_API_REJECTED_45110",
      id: "de460f5b-f170-4c1d-b216-9d93802bf155",
      idempotencyKeyHash: "a".repeat(64),
      operation: "CREATE",
      requestHash: "b".repeat(64),
      snapshotHash: "c".repeat(64),
      snapshotId: "f5401b48-913f-5e06-8004-65440cb9b5ab",
      status: "FAILED",
      tenantId: context.tenantId,
      updatedAt: new Date("2026-08-11T00:00:01.000Z"),
      userId: context.userId,
    };
    store.findDraftIntent = () => Promise.resolve(intent);
    const service = new PublishingService({
      accounts: { listAccounts: () => Promise.resolve([]) },
      identity,
      objects: new InMemoryObjectStorage(),
      publicBaseUrl,
      store,
    });

    await expect(service.getDraftIntentDiagnostics(deviceToken, intent.id)).resolves.toMatchObject({
      reason: {
        draftEffect: "not-created",
        phase: "draft-create",
        recoveryKind: "revise-input",
        retryAllowed: false,
      },
    });
  });

  it("classifies final delivery HTML overflow as preparation failure with no draft request", async () => {
    const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
    const deviceToken = await createOwner(identity);
    const context = await identity.resolveDeviceSession(deviceToken);
    const store = new InMemoryPublishingStore();
    const errorMessage =
      "正文图片替换后的最终正文为 20042/19999 个字符，渲染正文为 19803 个字符，共替换 3 张正文图片；超过微信正文少于 2 万字符的限制，已在调用 draft/add 前停止。";
    const intent: StoredPublishingDraftIntent = {
      accountId,
      approvalId: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
      createdAt: new Date("2026-08-11T00:00:00.000Z"),
      errorCode: "WECHAT_DELIVERY_HTML_CHARACTER_LIMIT_EXCEEDED",
      errorMessage,
      id: "de460f5b-f170-4c1d-b216-9d93802bf155",
      idempotencyKeyHash: "a".repeat(64),
      operation: "CREATE",
      requestHash: "b".repeat(64),
      snapshotHash: "c".repeat(64),
      snapshotId: "f5401b48-913f-5e06-8004-65440cb9b5ab",
      status: "FAILED",
      tenantId: context.tenantId,
      updatedAt: new Date("2026-08-11T00:00:01.000Z"),
      userId: context.userId,
    };
    store.findDraftIntent = () => Promise.resolve(intent);
    const service = new PublishingService({
      accounts: { listAccounts: () => Promise.resolve([]) },
      identity,
      objects: new InMemoryObjectStorage(),
      publicBaseUrl,
      store,
    });

    await expect(service.getDraftIntent(deviceToken, intent.id)).resolves.toMatchObject({
      intent: { progress: { message: errorMessage } },
    });
    await expect(service.getDraftIntentDiagnostics(deviceToken, intent.id)).resolves.toMatchObject({
      reason: {
        draftEffect: "not-created",
        message: errorMessage,
        phase: "preparation",
        recoveryKind: "revise-input",
        retryAllowed: false,
      },
    });
  });

  it.each([
    ["QUEUED", false, 2, "等待处理"],
    ["PREPARING", false, 2, "准备中"],
    ["UPLOADING_ASSETS", false, 3, "正在上传图片"],
    ["CREATING_DRAFT", false, 3, "正在创建草稿"],
    ["VERIFYING", false, 2, "正在核验草稿"],
    ["SUCCEEDED", true, null, "已完成"],
    ["ASSET_UPLOAD_UNVERIFIED", true, null, "需要人工核对"],
    ["CREATED_UNVERIFIED", true, null, "草稿待核验"],
    ["FAILED", true, null, "未完成"],
  ] as const)(
    "maps internal draft status %s to stable user progress",
    (status, terminal, pollAfterSeconds, label) => {
      expect(publishingDraftProgress(status)).toMatchObject({
        label,
        pollAfterSeconds,
        terminal,
      });
    },
  );

  it("gives an image identity mismatch its own user-facing progress", () => {
    expect(
      publishingDraftProgress(
        "CREATED_UNVERIFIED",
        "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH",
      ),
    ).toMatchObject({
      label: "草稿图片待核验",
      message: "微信草稿已创建，但正文图片的回读引用与提交素材不一致；系统未自动重新创建草稿。",
    });
  });

  it("uses the worker operation context as the user-facing failure message", () => {
    const errorMessage =
      "上传正文图片失败（素材：assets/body.png，序号：1，格式：image/png，微信 errorCode：40007）。";
    expect(
      publishingDraftProgress(
        "FAILED",
        "WECHAT_INLINE_IMAGE_UPLOAD_FAILED_40007",
        undefined,
        errorMessage,
      ),
    ).toMatchObject({ message: errorMessage });
  });

  it("names the mismatched logical asset in stable user progress", () => {
    const progress = publishingDraftProgress(
      "CREATED_UNVERIFIED",
      "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH",
      {
        authorMatched: true,
        contentMatched: false,
        coverMatched: true,
        digestMatched: true,
        imageMismatches: [{ kind: "identity", logicalPath: "assets/body.png" }],
        titleMatched: true,
      },
    );
    expect(progress.message).toContain("assets/body.png");
  });

  it("keeps title and body-structure verification failures distinct", () => {
    expect(
      publishingDraftProgress("CREATED_UNVERIFIED", "WECHAT_DRAFT_VERIFICATION_TITLE_MISMATCH"),
    ).toMatchObject({ label: "草稿标题待核验" });
    expect(
      publishingDraftProgress(
        "CREATED_UNVERIFIED",
        "WECHAT_DRAFT_VERIFICATION_CONTENT_STRUCTURE_MISMATCH",
      ),
    ).toMatchObject({ label: "草稿正文结构待核验" });
  });

  it("keeps upload, authoritative render, preview, approval, and draft intent immutable", async () => {
    const identityStore = new InMemoryWechatBindingStore();
    const identity = new IdentityService({ store: identityStore });
    const deviceToken = await createOwner(identity);
    const objects = new InMemoryObjectStorage();
    const store = new InMemoryPublishingStore();
    const findDraftIntent = store.findDraftIntent.bind(store);
    let forcedRetryFailureCode: string | undefined;
    let bindingVersion: string = accountId;
    let forcedTargetSucceeded = false;
    store.findDraftIntent = async (tenantId, id) => {
      const intent = await findDraftIntent(tenantId, id);
      if (intent !== undefined && forcedTargetSucceeded) {
        return { ...intent, mediaId: "server-internal-media-id", status: "SUCCEEDED" };
      }
      return intent === undefined || forcedRetryFailureCode === undefined
        ? intent
        : { ...intent, errorCode: forcedRetryFailureCode, status: "FAILED" };
    };
    const service = new PublishingService({
      accounts: {
        listAccounts() {
          return Promise.resolve([
            {
              accountType: "service-account",
              displayName: "首位用户的公众号",
              draftCapability: "available",
              bindingVersion,
              id: accountId,
              permissions: [3, 11],
              status: "ACTIVE",
            },
          ]);
        },
      },
      identity,
      objects,
      publicBaseUrl,
      store,
    });
    const source = Buffer.from(`---
title: 原始标题
author: DxC
digest: ${"摘".repeat(119)}𠀀
commentsEnabled: false
coverImage: assets/cover.png
tags: [DxC]
---

# 原始标题

这是一篇用于验证 **云端权威渲染** 和微信公众号草稿交付的文章。
`);
    const cover = await publishingCover();

    const sourceUpload = await service.createUpload(deviceToken, {
      fileName: "article.md",
      kind: "article-source",
      mediaType: "text/markdown",
      sha256: hash(source),
      size: source.byteLength,
    });
    const coverUpload = await service.createUpload(deviceToken, {
      fileName: "cover.png",
      kind: "cover-image",
      mediaType: "image/png",
      sha256: hash(cover),
      size: cover.byteLength,
    });
    await service.completeUpload(
      deviceToken,
      sourceUpload.id,
      new URL(sourceUpload.uploadUrl).searchParams.get("token") ?? "",
      source,
    );
    await service.completeUpload(
      deviceToken,
      coverUpload.id,
      new URL(coverUpload.uploadUrl).searchParams.get("token") ?? "",
      cover,
    );

    await expect(
      service.createArticle(deviceToken, {
        coverCrop1To1: "0_0_1_1",
        coverCrop235To1: "0_0_1_1",
        coverUploadId: coverUpload.id,
        sourceUploadId: sourceUpload.id,
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_COVER_CROP_INVALID" });
    const otherId = randomUUID();
    const candidates = [accountId, otherId].map((id) => ({
      id,
      bindingVersion: id,
      displayName: id === accountId ? "甲" : "乙",
      accountType: "service-account",
      draftCapability: "available" as const,
      permissions: [3 as const, 11 as const],
      status: "ACTIVE" as const,
    }));
    const legacy = new PublishingService({
      accounts: { listAccounts: () => Promise.resolve(candidates) },
      identity,
      objects,
      publicBaseUrl,
      store,
    });
    const leftCropArticle = await service.createArticle(deviceToken, {
      coverCrop1To1: "0_0_0.425532_1",
      coverCrop235To1: "0_0_1_1",
      coverUploadId: coverUpload.id,
      sourceUploadId: sourceUpload.id,
    });
    const article = await service.createArticle(deviceToken, {
      coverCrop1To1,
      coverCrop235To1: "0_0_1_1",
      coverUploadId: coverUpload.id,
      sourceUploadId: sourceUpload.id,
    });
    const old = await legacy.createRenderSnapshot(deviceToken, article.id, {
      templateId: "wechat-minimal@1",
    });
    const oldLink = await legacy.createPreviewLink(deviceToken, old.id, {
      snapshotHash: old.snapshotHash,
    });
    const legacyPreviewToken = new URL(oldLink.url).pathname.split("/").at(-1)!;
    expect(await legacy.getPreview(legacyPreviewToken)).toContain("原对话核对所选公众号");
    const selection = await legacy.getPreviewSelectionState(deviceToken, old.id, old.snapshotHash);
    const request = approvalRequest(old.snapshotHash, selection);
    candidates[0]!.bindingVersion = randomUUID();
    await expect(legacy.createApproval(deviceToken, old.id, request)).rejects.toMatchObject({
      code: "WECHAT_BINDING_STALE",
    });
    const newId = randomUUID();
    candidates.push({ ...candidates[0]!, id: newId, displayName: "丙" });
    await expect(
      legacy.createApproval(deviceToken, old.id, { ...request, accountId: newId }),
    ).rejects.toMatchObject({ code: "WECHAT_BINDING_STALE" });
    const accepted = await legacy.createApproval(deviceToken, old.id, {
      ...request,
      accountId: otherId,
    });
    candidates[0]!.bindingVersion = accountId;
    await expect(legacy.createApproval(deviceToken, old.id, request)).rejects.toBeInstanceOf(
      PublishingStoreConflictError,
    );
    candidates[1]!.bindingVersion = randomUUID();
    await expect(
      legacy.createDraftIntent(deviceToken, "legacy-approval-rebound", { approvalId: accepted.id }),
    ).rejects.toMatchObject({ code: "WECHAT_BINDING_STALE" });
    candidates[1]!.displayName = candidates[0]!.displayName;
    await expect(
      legacy.createRenderSnapshot(deviceToken, article.id, { templateId: "wechat-minimal@1" }),
    ).rejects.toMatchObject({ code: "PUBLISHING_ACCOUNT_UNAVAILABLE" });
    expect(article.cover.width).toBeGreaterThanOrEqual(300);
    expect(article.coverCrop1To1).toBe(coverCrop1To1);
    expect(article.id).not.toBe(leftCropArticle.id);
    expect(article.sourceHash).toBe(hash(source));

    const snapshot = await service.createRenderSnapshot(deviceToken, article.id, {
      accountId,
      title: "人工确认后的标题",
    });
    expect(snapshot).toMatchObject({
      articleId: article.id,
      digest: "摘".repeat(119) + "𠀀",
      coverCrop1To1,
      coverCrop235To1: "0_0_1_1",
      preflight: { ok: true },
      templateId: "wechat-minimal@1",
      title: "人工确认后的标题",
    });
    const differentTitle = await service.createRenderSnapshot(deviceToken, article.id, {
      accountId,
      title: "另一个已选择的标题",
    });
    expect(differentTitle.snapshotHash).not.toBe(snapshot.snapshotHash);
    expect(differentTitle.sourceHash).not.toBe(snapshot.sourceHash);
    await expect(
      service.createPreviewLink(deviceToken, differentTitle.id, {
        snapshotHash: snapshot.snapshotHash,
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_SNAPSHOT_NOT_FOUND" });

    const preview = await service.createPreviewLink(deviceToken, snapshot.id, {
      snapshotHash: snapshot.snapshotHash,
    });
    expect(preview).toMatchObject({
      expiresInSeconds: 1_800,
      snapshotHash: snapshot.snapshotHash,
    });
    const previewToken = new URL(preview.url).pathname.split("/").at(-1) ?? "";
    let currentSelection = await service.getPreviewSelectionState(
      deviceToken,
      snapshot.id,
      snapshot.snapshotHash,
    );
    await expect(
      service.createApproval(
        deviceToken,
        snapshot.id,
        approvalRequest(snapshot.snapshotHash, currentSelection),
      ),
    ).rejects.toMatchObject({ code: "PUBLISHING_PREVIEW_REQUIRED" });
    await expect(service.getPreview(previewToken)).resolves.toContain("人工确认后的标题");
    await expect(service.getPreview(previewToken)).resolves.not.toContain("原始标题");
    currentSelection = await service.getPreviewSelectionState(
      deviceToken,
      snapshot.id,
      snapshot.snapshotHash,
    );
    const rootApproval = await service.createApproval(
      deviceToken,
      snapshot.id,
      approvalRequest(snapshot.snapshotHash, currentSelection),
    );
    await expect(service.getPreviewCover(previewToken)).resolves.toMatchObject({
      contentType: "image/png",
    });
    const previewSecret = previewToken.split(".").at(-1) ?? "";
    await expect(service.getPreview(`${randomUUID()}.${previewSecret}`)).rejects.toMatchObject({
      code: "PUBLISHING_PREVIEW_NOT_FOUND",
    });
    const previewServer = Fastify({ logger: false });
    registerPublishingRoutes(previewServer, service);
    const draftIntentSpy = vi.spyOn(service, "createDraftIntent");
    const previewPage = await previewServer.inject({
      method: "GET",
      url: new URL(preview.url).pathname,
    });
    expect(previewPage.statusCode).toBe(200);
    expect(previewPage.headers["cache-control"]).toBe("private, no-store");
    expect(previewPage.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(previewPage.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(previewPage.body).toContain("人工确认后的标题");
    expect(previewPage.body).toContain("选择文章排版");
    expect(previewPage.body).toContain("当前只在预览");
    expect(previewPage.body).toContain("1:1 分享裁切预览");
    expect(previewPage.body).toContain("transform: translateX(-");
    expect(previewPage.body).toContain("data-preview-only");
    expect(previewPage.body).toContain("请返回发起本次预览的 Agent 对话，明确确认创建草稿");
    expect(previewPage.body).not.toContain("WorkBuddy");
    expect(previewPage.body).toContain("此页面不会创建草稿");
    expect(previewPage.body).not.toContain("data-create-draft");
    expect(previewPage.body).toContain('name="templateId" data-template-select');
    expect(previewPage.body).toContain("极简 — DxC 原有的轻量公众号排版。");
    expect(previewPage.body).toContain("data-template-select");
    expect(previewPage.body).not.toContain('type="radio"');
    expect(previewPage.body).toContain("form.requestSubmit()");
    const previewScript = /<script>([\s\S]*?)<\/script>/u.exec(previewPage.body)?.[1] ?? "";
    const previewScriptCspSource = `'sha256-${createHash("sha256")
      .update(previewScript, "utf8")
      .digest("base64")}'`;
    expect(previewPage.headers["content-security-policy"]).toContain(
      `script-src ${previewScriptCspSource}`,
    );
    let changeHandler: (() => void) | undefined;
    let submitCalls = 0;
    let submittedTemplateId: string | undefined;
    const fakeSelect = {
      addEventListener: (_event: string, handler: () => void) => {
        changeHandler = handler;
      },
      disabled: false,
      form: {
        requestSubmit: () => {
          submitCalls += 1;
          submittedTemplateId = fakeSelect.disabled ? undefined : fakeSelect.value;
        },
        setAttribute: () => undefined,
      },
      setAttribute: () => undefined,
      value: "wechat-knowledge-base@1",
    };
    runInNewContext(previewScript, {
      document: {
        querySelector: (selector: string) =>
          selector === "[data-template-select]" ? fakeSelect : { removeAttribute: () => undefined },
      },
    });
    expect(changeHandler).toBeTypeOf("function");
    changeHandler?.();
    changeHandler?.();
    expect(submitCalls).toBe(1);
    expect(submittedTemplateId).toBe("wechat-knowledge-base@1");
    const templateSelection = await previewServer.inject({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      payload: "selectionRevision=0&templateId=wechat-knowledge-base%401",
      url: `${new URL(preview.url).pathname}/template`,
    });
    expect(templateSelection.statusCode).toBe(303);
    expect(templateSelection.headers.location).toMatch(/^\/previews\//u);
    await expect(service.getPreview(previewToken)).rejects.toMatchObject({
      code: "PUBLISHING_PREVIEW_STALE",
    });
    currentSelection = await service.getPreviewSelectionState(
      deviceToken,
      snapshot.id,
      snapshot.snapshotHash,
    );
    await expect(
      service.createApproval(
        deviceToken,
        snapshot.id,
        approvalRequest(snapshot.snapshotHash, currentSelection),
      ),
    ).rejects.toMatchObject({ code: "PUBLISHING_PREVIEW_REQUIRED" });
    const selectedPreviewPage = await previewServer.inject({
      method: "GET",
      url: templateSelection.headers.location ?? "",
    });
    expect(selectedPreviewPage.statusCode).toBe(200);
    expect(selectedPreviewPage.body).toContain('value="wechat-knowledge-base@1" selected');
    expect(selectedPreviewPage.body).toContain("已应用：知识库");
    expect(selectedPreviewPage.body).toContain("选择修订 1");
    await expect(
      service.getPreviewSelectionState(deviceToken, snapshot.id, snapshot.snapshotHash),
    ).resolves.toMatchObject({
      rootSnapshotId: snapshot.id,
      selectionRevision: 1,
      templateId: "wechat-knowledge-base@1",
      viewed: true,
    });
    const staleTemplateSelection = await previewServer.inject({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      payload: "selectionRevision=0&templateId=wechat-minimal%401",
      url: `${new URL(preview.url).pathname}/template`,
    });
    expect(staleTemplateSelection.statusCode).toBe(409);
    expect(staleTemplateSelection.json()).toMatchObject({
      error: { code: "PUBLISHING_PREVIEW_STALE" },
    });
    const staleBrowser = await previewServer.inject({
      headers: { accept: "text/html" },
      method: "GET",
      url: new URL(preview.url).pathname,
    });
    expect(staleBrowser.statusCode).toBe(409);
    expect(staleBrowser.body).toContain("重新打开这篇文章的最终预览");
    expect(staleBrowser.body).not.toContain("Opened snapshot is no longer");
    const backToMinimal = await previewServer.inject({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      payload: "selectionRevision=1&templateId=wechat-minimal%401",
      url: `${templateSelection.headers.location ?? ""}/template`,
    });
    expect(backToMinimal.statusCode).toBe(303);
    const minimalPreviewPage = await previewServer.inject({
      method: "GET",
      url: backToMinimal.headers.location ?? "",
    });
    expect(minimalPreviewPage.body).toContain('value="wechat-minimal@1" selected');
    const finalKnowledgeSelection = await previewServer.inject({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      payload: "selectionRevision=2&templateId=wechat-knowledge-base%401",
      url: `${backToMinimal.headers.location ?? ""}/template`,
    });
    expect(finalKnowledgeSelection.statusCode).toBe(303);
    const finalKnowledgePage = await previewServer.inject({
      method: "GET",
      url: finalKnowledgeSelection.headers.location ?? "",
    });
    expect(finalKnowledgePage.body).toContain('value="wechat-knowledge-base@1" selected');
    await expect(
      service.getPreviewSelectionState(deviceToken, snapshot.id, snapshot.snapshotHash),
    ).resolves.toMatchObject({
      selectionRevision: 3,
      templateId: "wechat-knowledge-base@1",
      viewed: true,
    });
    const refreshedSelectedPreview = await service.createPreviewLink(deviceToken, snapshot.id, {
      snapshotHash: snapshot.snapshotHash,
    });
    expect(refreshedSelectedPreview.snapshotHash).not.toBe(snapshot.snapshotHash);
    const refreshedSelectedPage = await previewServer.inject({
      method: "GET",
      url: new URL(refreshedSelectedPreview.url).pathname,
    });
    expect(refreshedSelectedPage.statusCode).toBe(200);
    expect(refreshedSelectedPage.body).toContain('name="templateId" data-template-select');
    expect(refreshedSelectedPage.body).toContain('value="wechat-knowledge-base@1" selected');
    const selectionAfterRefresh = await previewServer.inject({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      payload: "selectionRevision=3&templateId=wechat-academic-paper%401",
      url: `${new URL(refreshedSelectedPreview.url).pathname}/template`,
    });
    expect(selectionAfterRefresh.statusCode).toBe(303);
    const selectionAfterRefreshPage = await previewServer.inject({
      method: "GET",
      url: selectionAfterRefresh.headers.location ?? "",
    });
    expect(selectionAfterRefreshPage.statusCode).toBe(200);
    expect(selectionAfterRefreshPage.body).toContain('value="wechat-academic-paper@1" selected');
    await expect(
      service.getPreviewSelectionState(deviceToken, snapshot.id, snapshot.snapshotHash),
    ).resolves.toMatchObject({
      selectionRevision: 4,
      templateId: "wechat-academic-paper@1",
      viewed: true,
    });
    expect(draftIntentSpy).not.toHaveBeenCalled();
    const latestSelectedPreview = await service.createPreviewLink(deviceToken, snapshot.id, {
      snapshotHash: snapshot.snapshotHash,
    });
    const previewCoverResponse = await previewServer.inject({
      method: "GET",
      url: `${new URL(preview.url).pathname}/cover`,
    });
    expect(previewCoverResponse.statusCode).toBe(200);
    expect(previewCoverResponse.headers["content-type"]).toContain("image/png");
    await previewServer.close();

    await expect(
      service.createDraftIntent(deviceToken, "stale-preview-approval-0001", {
        approvalId: rootApproval.id,
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_APPROVAL_STALE" });

    const latestSelection = await service.getPreviewSelectionState(
      deviceToken,
      snapshot.id,
      snapshot.snapshotHash,
    );
    await expect(
      service.createApproval(deviceToken, snapshot.id, {
        ...approvalRequest(snapshot.snapshotHash, latestSelection),
        selectionRevision: latestSelection.selectionRevision - 1,
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_APPROVAL_STALE" });
    await expect(
      service.createApproval(deviceToken, snapshot.id, {
        ...approvalRequest(snapshot.snapshotHash, latestSelection),
        selectedSnapshotId: "b0d23780-b86c-450d-8f51-e77fe8e673cf",
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_APPROVAL_STALE" });
    await expect(
      service.createApproval(deviceToken, snapshot.id, {
        ...approvalRequest(snapshot.snapshotHash, latestSelection),
        selectedSnapshotHash: "f".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_APPROVAL_STALE" });
    await expect(
      service.createApproval(deviceToken, snapshot.id, {
        ...approvalRequest(snapshot.snapshotHash, latestSelection),
        templateId: "wechat-knowledge-base@1",
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_APPROVAL_STALE" });
    const approval = await service.createApproval(
      deviceToken,
      snapshot.id,
      approvalRequest(snapshot.snapshotHash, latestSelection),
    );
    expect(approval).toMatchObject({
      rootSnapshotHash: snapshot.snapshotHash,
      rootSnapshotId: snapshot.id,
      selectedSnapshotHash: latestSelectedPreview.snapshotHash,
      templateId: "wechat-academic-paper@1",
    });
    expect(approval.selectedSnapshotId).not.toBe(snapshot.id);
    const firstIntent = await service.createDraftIntent(deviceToken, "first-user-draft-0001", {
      approvalId: approval.id,
    });
    const repeatedIntent = await service.createDraftIntent(deviceToken, "first-user-draft-0001", {
      approvalId: approval.id,
    });
    expect(repeatedIntent.intent.id).toBe(firstIntent.intent.id);
    await expect(
      service.createDraftIntent(deviceToken, "unsafe-retry-draft-0001", {
        approvalId: approval.id,
        previousIntentId: firstIntent.intent.id,
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_RETRY_NOT_SAFE" });
    forcedRetryFailureCode = "WECHAT_INLINE_IMAGE_UPLOAD_REJECTED";
    await expect(
      service.createDraftIntent(deviceToken, "unsafe-retry-after-upload-0001", {
        approvalId: approval.id,
        previousIntentId: firstIntent.intent.id,
      }),
    ).rejects.toMatchObject({ code: "PUBLISHING_RETRY_NOT_SAFE" });
    forcedRetryFailureCode = "SNAPSHOT_OBJECT_INVALID";
    await expect(
      service.createDraftIntent(deviceToken, "safe-retry-before-upload-0001", {
        approvalId: approval.id,
        previousIntentId: firstIntent.intent.id,
      }),
    ).resolves.toMatchObject({ intent: { status: "QUEUED" } });
    forcedRetryFailureCode = undefined;
    forcedTargetSucceeded = true;
    const updateIntent = await service.createDraftIntent(deviceToken, "update-user-draft-0001", {
      approvalId: approval.id,
      operation: "UPDATE",
      targetIntentId: firstIntent.intent.id,
    });
    await expect(
      service.createDraftIntent(deviceToken, "update-user-draft-0001", {
        approvalId: approval.id,
        operation: "UPDATE",
        targetIntentId: firstIntent.intent.id,
      }),
    ).resolves.toMatchObject({ intent: { id: updateIntent.intent.id } });
    expect(updateIntent.intent).toMatchObject({
      operation: "UPDATE",
      targetIntentId: firstIntent.intent.id,
    });
    const deleteIntent = await service.createDraftIntent(deviceToken, "delete-user-draft-0001", {
      deleteBindingVersion: bindingVersion,
      operation: "DELETE",
      targetIntentId: firstIntent.intent.id,
    });
    await expect(
      service.createDraftIntent(deviceToken, "delete-user-draft-0001", {
        deleteBindingVersion: bindingVersion,
        operation: "DELETE",
        targetIntentId: firstIntent.intent.id,
      }),
    ).resolves.toMatchObject({ intent: { id: deleteIntent.intent.id } });
    expect(deleteIntent.intent).toMatchObject({
      operation: "DELETE",
      progress: { message: "草稿删除请求已收到，系统会按顺序处理，请勿重复提交。" },
      targetIntentId: firstIntent.intent.id,
    });
    expect(firstIntent.intent).toMatchObject({
      accountId,
      approvalId: approval.id,
      progress: {
        label: "等待处理",
        message: "草稿创建请求已收到，系统会按顺序处理，请勿重复提交。",
        nextAction: "请稍候，系统会继续处理。",
        pollAfterSeconds: 2,
        terminal: false,
      },
      snapshotHash: approval.selectedSnapshotHash,
    });
    bindingVersion = randomUUID();
    await expect(
      service.createApproval(
        deviceToken,
        snapshot.id,
        approvalRequest(snapshot.snapshotHash, latestSelection),
      ),
    ).rejects.toMatchObject({ code: "WECHAT_BINDING_STALE" });
    await expect(
      service.createDraftIntent(deviceToken, "new-request-after-rebind", {
        approvalId: approval.id,
      }),
    ).rejects.toMatchObject({ code: "WECHAT_BINDING_STALE" });
    await expect(
      service.createDraftIntent(deviceToken, "delete-after-rebind", {
        deleteBindingVersion: accountId,
        operation: "DELETE",
        targetIntentId: firstIntent.intent.id,
      }),
    ).rejects.toMatchObject({ code: "WECHAT_BINDING_STALE" });
    await expect(
      service.createDraftIntent(deviceToken, "fresh-confirm-after-rebind", {
        deleteBindingVersion: bindingVersion,
        operation: "DELETE",
        targetIntentId: firstIntent.intent.id,
      }),
    ).resolves.toMatchObject({ intent: { operation: "DELETE" } });
    const replacement = await service.createRenderSnapshot(deviceToken, article.id, {
      accountId,
      templateId: snapshot.templateId,
      title: snapshot.title,
    });
    expect(replacement.snapshotHash).not.toBe(snapshot.snapshotHash);
    const link = await service.createPreviewLink(deviceToken, replacement.id, {
      snapshotHash: replacement.snapshotHash,
    });
    await service.getPreview(new URL(link.url).pathname.split("/").at(-1)!);
    const selected = await service.getPreviewSelectionState(
      deviceToken,
      replacement.id,
      replacement.snapshotHash,
    );
    const fresh = await service.createApproval(
      deviceToken,
      replacement.id,
      approvalRequest(replacement.snapshotHash, selected),
    );
    await expect(
      service.createDraftIntent(deviceToken, "update-after-rebind", {
        approvalId: fresh.id,
        operation: "UPDATE",
        targetIntentId: firstIntent.intent.id,
      }),
    ).resolves.toMatchObject({
      intent: { operation: "UPDATE", targetIntentId: firstIntent.intent.id },
    });
    expect(
      (
        await findDraftIntent(
          (await identity.resolveDeviceSession(deviceToken)).tenantId,
          firstIntent.intent.id,
        )
      )?.bindingVersion,
    ).toBe(accountId);
  });

  it("approves a long article once after switching from minimal to Morandi", async () => {
    const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
    const deviceToken = await createOwner(identity);
    const store = new InMemoryPublishingStore();
    const createIntent = vi.spyOn(store, "createOrGetDraftIntent");
    const service = new PublishingService({
      accounts: {
        listAccounts: () =>
          Promise.resolve([
            {
              accountType: "service-account",
              displayName: "模板测试",
              draftCapability: "available",
              bindingVersion: accountId,
              id: accountId,
              permissions: [3, 11],
              status: "ACTIVE",
            },
          ]),
      },
      identity,
      objects: new InMemoryObjectStorage(),
      publicBaseUrl,
      store,
    });
    const source = Buffer.from(
      `---\ntitle: 模板测试\nauthor: DxC\ndigest: 摘要\ntags: []\n---\n\n${Array.from({ length: 66 }, (_, i) => `第${i + 1}段：**重点**，${"正文".repeat(100)}。`).join("\n\n")}`,
    );
    const uploads = [];
    for (const [kind, fileName, mediaType, bytes] of [
      ["article-source", "article.md", "text/markdown", source],
      ["cover-image", "cover.png", "image/png", await publishingCover()],
    ] as const) {
      const upload = await service.createUpload(deviceToken, {
        fileName,
        kind,
        mediaType,
        sha256: hash(bytes),
        size: bytes.length,
      });
      await service.completeUpload(
        deviceToken,
        upload.id,
        new URL(upload.uploadUrl).searchParams.get("token") ?? "",
        bytes,
      );
      uploads.push(upload.id);
    }
    const article = await service.createArticle(deviceToken, {
      coverCrop1To1,
      coverCrop235To1: "0_0_1_1",
      sourceUploadId: uploads[0]!,
      coverUploadId: uploads[1]!,
    });
    const root = await service.createRenderSnapshot(deviceToken, article.id, {
      accountId,
      templateId: "wechat-minimal@1",
    });
    const preview = await service.createPreviewLink(deviceToken, root.id, {
      snapshotHash: root.snapshotHash,
    });
    const tokenOf = (url: string) => new URL(url).pathname.split("/").at(-1) ?? "";
    await service.getPreview(tokenOf(preview.url));
    const selected = await service.selectPreviewTemplate(
      tokenOf(preview.url),
      "wechat-morandi-forest@1",
      0,
    );
    await service.getPreview(tokenOf(selected.url));
    const selection = await service.getPreviewSelectionState(
      deviceToken,
      root.id,
      root.snapshotHash,
    );
    expect(selection).toMatchObject({
      viewed: true,
      selectionRevision: 1,
      templateId: "wechat-morandi-forest@1",
    });
    expect(createIntent).not.toHaveBeenCalled();
    const approval = await service.createApproval(
      deviceToken,
      root.id,
      approvalRequest(root.snapshotHash, selection),
    );
    expect(approval.templateId).toBe("wechat-morandi-forest@1");
    const first = await service.createDraftIntent(deviceToken, "dxc:morandi-long-article", {
      approvalId: approval.id,
    });
    const repeated = await service.createDraftIntent(deviceToken, "dxc:morandi-long-article", {
      approvalId: approval.id,
    });
    expect(first.intent.status).toBe("QUEUED");
    expect(repeated.intent.id).toBe(first.intent.id);
    expect(first.intent.snapshotHash).toBe(selection.selectedSnapshotHash);
  });

  it("recovers capacity-only snapshots through explicit template selection without draft effects", async () => {
    const identity = new IdentityService({ store: new InMemoryWechatBindingStore() });
    const deviceToken = await createOwner(identity);
    const store = new InMemoryPublishingStore();
    const createIntent = vi.spyOn(store, "createOrGetDraftIntent");
    const service = new PublishingService({
      accounts: {
        listAccounts: () =>
          Promise.resolve([
            {
              accountType: "service-account",
              displayName: "容量测试",
              draftCapability: "available",
              bindingVersion: accountId,
              id: accountId,
              permissions: [3, 11],
              status: "ACTIVE",
            },
          ]),
      },
      identity,
      objects: new InMemoryObjectStorage(),
      publicBaseUrl,
      store,
    });
    const source = Buffer.from(
      `---\ntitle: 容量测试\nauthor: DxC\ndigest: 容量\ntags: []\n---\n\n${("## 标题\n\n" + "正文".repeat(230) + "\n\n").repeat(28)}`,
    );
    const cover = await publishingCover();
    const sourceUpload = await service.createUpload(deviceToken, {
      fileName: "article.md",
      kind: "article-source",
      mediaType: "text/markdown",
      sha256: hash(source),
      size: source.length,
    });
    const coverUpload = await service.createUpload(deviceToken, {
      fileName: "cover.png",
      kind: "cover-image",
      mediaType: "image/png",
      sha256: hash(cover),
      size: cover.length,
    });
    for (const [upload, bytes] of [
      [sourceUpload, source],
      [coverUpload, cover],
    ] as const) {
      await service.completeUpload(
        deviceToken,
        upload.id,
        new URL(upload.uploadUrl).searchParams.get("token") ?? "",
        bytes,
      );
    }
    const article = await service.createArticle(deviceToken, {
      coverCrop1To1,
      coverCrop235To1: "0_0_1_1",
      coverUploadId: coverUpload.id,
      sourceUploadId: sourceUpload.id,
    });
    const root = await service.createRenderSnapshot(deviceToken, article.id, {
      accountId,
      templateId: "wechat-morandi-forest@1",
    });
    expect(root.preflight.ok).toBe(false);
    expect(root.preflight.errors.map(({ code }) => code)).toEqual([
      "HTML_CHARACTER_LIMIT_EXCEEDED",
    ]);
    const preview = await service.createPreviewLink(deviceToken, root.id, {
      snapshotHash: root.snapshotHash,
    });
    const tokenOf = (url: string) => new URL(url).pathname.split("/").at(-1) ?? "";
    const rootToken = tokenOf(preview.url);
    const html = await service.getPreview(rootToken);
    expect(html).toContain("当前模板容量超限，不能创建草稿");
    expect(html).toContain(root.preflight.errors[0]?.message);
    let selection = await service.getPreviewSelectionState(deviceToken, root.id, root.snapshotHash);
    await expect(
      service.createApproval(deviceToken, root.id, approvalRequest(root.snapshotHash, selection)),
    ).rejects.toMatchObject({
      code: "PUBLISHING_SNAPSHOT_NOT_APPROVABLE",
      guidance: expect.stringContaining("21295/19999") as unknown,
      recovery: expect.stringContaining("预览页选择其他模板") as unknown,
    });
    const light = await service.selectPreviewTemplate(rootToken, "wechat-minimal@1", 0);
    selection = await service.getPreviewSelectionState(deviceToken, root.id, root.snapshotHash);
    expect(selection.viewed).toBe(false);
    await expect(
      service.createApproval(deviceToken, root.id, approvalRequest(root.snapshotHash, selection)),
    ).rejects.toMatchObject({ code: "PUBLISHING_PREVIEW_REQUIRED" });
    await service.getPreview(tokenOf(light.url));
    selection = await service.getPreviewSelectionState(deviceToken, root.id, root.snapshotHash);
    await expect(
      service.createApproval(deviceToken, root.id, approvalRequest(root.snapshotHash, selection)),
    ).resolves.toMatchObject({ templateId: "wechat-minimal@1" });
    const heavy = await service.selectPreviewTemplate(
      tokenOf(light.url),
      "wechat-morandi-forest@1",
      1,
    );
    await service.getPreview(tokenOf(heavy.url));
    const heavySelection = await service.getPreviewSelectionState(
      deviceToken,
      root.id,
      root.snapshotHash,
    );
    await expect(
      service.createApproval(
        deviceToken,
        root.id,
        approvalRequest(root.snapshotHash, heavySelection),
      ),
    ).rejects.toMatchObject({ code: "PUBLISHING_SNAPSHOT_NOT_APPROVABLE" });
    await expect(
      service.createApproval(deviceToken, root.id, approvalRequest(root.snapshotHash, selection)),
    ).rejects.toMatchObject({ code: "PUBLISHING_APPROVAL_STALE" });
    expect(createIntent).not.toHaveBeenCalled();
  });

  it("binds uploaded inline images into previewable and approvable snapshots", async () => {
    const identityStore = new InMemoryWechatBindingStore();
    const identity = new IdentityService({ store: identityStore });
    const deviceToken = await createOwner(identity);
    const objects = new InMemoryObjectStorage();
    const service = new PublishingService({
      accounts: {
        listAccounts() {
          return Promise.resolve([
            {
              accountType: "service-account",
              displayName: "正文配图测试公众号",
              draftCapability: "available",
              bindingVersion: accountId,
              id: accountId,
              permissions: [3, 11],
              status: "ACTIVE",
            },
          ]);
        },
      },
      identity,
      objects,
      publicBaseUrl,
      store: new InMemoryPublishingStore(),
    });
    const source = Buffer.from(`---
title: 带图文章
author: DxC
digest: 跨平台正文图片进入不可变快照
commentsEnabled: false
coverImage: assets/cover.png
tags: []
---

# 带图文章

![跨平台正文图片](assets\\body%20image.png)
`);
    const cover = await publishingCover();
    const sourceUpload = await service.createUpload(deviceToken, {
      fileName: "article.md",
      kind: "article-source",
      mediaType: "text/markdown",
      sha256: hash(source),
      size: source.byteLength,
    });
    const coverUpload = await service.createUpload(deviceToken, {
      fileName: "cover.png",
      kind: "cover-image",
      mediaType: "image/png",
      sha256: hash(cover),
      size: cover.byteLength,
    });
    const inlineUpload = await service.createUpload(deviceToken, {
      fileName: "body image.png",
      kind: "inline-image",
      mediaType: "image/png",
      sha256: hash(cover),
      size: cover.byteLength,
    });
    await service.completeUpload(
      deviceToken,
      sourceUpload.id,
      new URL(sourceUpload.uploadUrl).searchParams.get("token") ?? "",
      source,
    );
    await service.completeUpload(
      deviceToken,
      coverUpload.id,
      new URL(coverUpload.uploadUrl).searchParams.get("token") ?? "",
      cover,
    );
    await service.completeUpload(
      deviceToken,
      inlineUpload.id,
      new URL(inlineUpload.uploadUrl).searchParams.get("token") ?? "",
      cover,
    );
    const article = await service.createArticle(deviceToken, {
      coverCrop1To1,
      coverCrop235To1: "0_0_1_1",
      coverUploadId: coverUpload.id,
      inlineAssets: [
        {
          logicalPath: "assets/body image.png",
          uploadId: inlineUpload.id,
        },
      ],
      sourceUploadId: sourceUpload.id,
    });
    const snapshot = await service.createRenderSnapshot(deviceToken, article.id, { accountId });
    expect(snapshot).toMatchObject({
      inlineAssets: [
        {
          logicalPath: "assets/body image.png",
          mediaType: "image/png",
          sha256: hash(cover),
        },
      ],
      preflight: {
        ok: true,
      },
    });
    const preview = await service.createPreviewLink(deviceToken, snapshot.id, {
      snapshotHash: snapshot.snapshotHash,
    });
    const token = new URL(preview.url).pathname.split("/").at(-1) ?? "";
    await expect(service.getPreview(token)).resolves.toContain(
      `/previews/${encodeURIComponent(token)}/assets/0`,
    );
    await expect(service.getPreviewInlineAsset(token, 0)).resolves.toMatchObject({
      contentType: "image/png",
    });
    const selection = await service.getPreviewSelectionState(
      deviceToken,
      snapshot.id,
      snapshot.snapshotHash,
    );
    await expect(
      service.createApproval(
        deviceToken,
        snapshot.id,
        approvalRequest(snapshot.snapshotHash, selection),
      ),
    ).resolves.toMatchObject({ selectedSnapshotId: snapshot.id });
  });
});
