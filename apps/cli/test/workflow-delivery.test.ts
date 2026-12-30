import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import type { ContentWorkflowNextResult, PublishingDraftIntentResponse } from "@dxc/contracts";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { withLocalWrites } from "../src/local-state.js";
import { WechatCliError, type WechatCli } from "../src/wechat.js";
import { WorkflowCli, WorkflowCliError } from "../src/workflow.js";
import { WorkflowDeliveryCli } from "../src/workflow-delivery.js";

const projectId = "23e8a089-7b52-49fc-9312-63b89ca0dc30";
const intentId = "de460f5b-f170-4c1d-b216-9d93802bf155";
const snapshotId = "f5401b48-913f-5e06-8004-65440cb9b5ab";
const snapshotHash = "a".repeat(64);
const selectedSnapshotId = "9b8f4e57-3b72-4f92-a541-d0c1f5e89a67";
const selectedSnapshotHash = "b".repeat(64);
const imageFixture = new URL(
  "../../../assets/logo/DeployX-Content-DxC-icon-v5-1024.png",
  import.meta.url,
);

async function writeCoverFixture(target: string): Promise<void> {
  await sharp(await readFile(imageFixture))
    .resize({ fit: "cover", height: 383, width: 900 })
    .png()
    .toFile(target);
}

function intent(
  status: "ASSET_UPLOAD_UNVERIFIED" | "CREATED_UNVERIFIED" | "FAILED" | "SUCCEEDED" | "VERIFYING",
  details: Pick<PublishingDraftIntentResponse["intent"], "errorCode" | "verification"> = {},
): PublishingDraftIntentResponse {
  const terminal = status !== "VERIFYING";
  return {
    intent: {
      accountId: "c75e7247-650c-4854-8be4-343c46121c35",
      approvalId: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
      createdAt: "2026-08-11T00:00:00.000Z",
      ...details,
      id: intentId,
      mediaId: "existing-media-id",
      operation: "CREATE",
      progress: {
        label: status,
        message: "测试状态",
        nextAction: "无需操作",
        pollAfterSeconds: terminal ? null : 1,
        terminal,
      },
      snapshotHash: selectedSnapshotHash,
      status,
      updatedAt: "2026-08-11T00:00:01.000Z",
    },
  };
}

function deliveryInputs(root: string, title: string) {
  const articleSource = `---\ntitle: ${title}\nauthor: DxC\ndigest: 固定正文快照\n---\n\n安全正文。\n`;
  const visualPlanSource =
    "---\nassetsDirectory: assets\ncoverAsset: assets/cover.png\ninlineAssets: []\n---\n";
  return {
    articleFile: path.join(root, "artifacts/04-article.md"),
    articleSha256: createHash("sha256").update(articleSource, "utf8").digest("hex"),
    articleSource,
    assetsDirectory: path.join(root, "assets"),
    project: { projectId, title },
    projectDirectory: root,
    title,
    visualPlanFile: path.join(root, "artifacts/06-visual-plan.md"),
    visualPlanSha256: createHash("sha256").update(visualPlanSource, "utf8").digest("hex"),
    visualPlanSource,
  };
}

function completedWorkflowResult(title: string): ContentWorkflowNextResult {
  return {
    command: "workflow.next",
    data: {
      project: { projectId, title },
      workItem: {
        nextAction: { type: "completed" },
        skill: "dxc-wechat-publisher",
        stage: "delivery",
        workItemId: `wi2_dGVzdA.${"c".repeat(32)}`,
      },
    },
    ok: true,
  };
}

function wechatAccounts() {
  return [
    {
      accountType: "service-account",
      displayName: "测试公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    },
  ] as const;
}

describe("workflow delivery re-verification", () => {
  it("keeps a real concurrent delivery action internal and non-retryable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-busy-"));
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "交付处理中")),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat: {} as WechatCli,
      workflow,
    });
    try {
      await mkdir(path.join(root, ".dxc"), { recursive: true });
      await withLocalWrites(
        [path.join(root, ".dxc/context.json")],
        async () => {
          await expect(delivery.preview({ workItemId: "wi-preview" })).rejects.toMatchObject({
            code: "DXC_WORKFLOW_BUSY",
            details: {
              activeOperation: "delivering-draft",
              activeSince: expect.any(String) as unknown,
              invocationId: expect.any(String) as unknown,
            },
            fields: {
              reason: "active-operation",
              recovery: "保留原调用并停止当前回合；当前调用不得启动新的 CLI 调用。",
              retryAllowed: false,
              retryable: false,
            },
            message: "当前文章正在创建或更新微信公众号草稿；原调用已取得执行权，本次没有推进。",
          });
        },
        { activeOperation: "delivering-draft" },
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 10_000);

  it("rejects an overlapping preview with active-operation context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-concurrent-preview-"));
    const account = {
      accountType: "service-account",
      displayName: "公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    let active = 0;
    let maximumActive = 0;
    const enter = async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      active -= 1;
    };
    const wechat = {
      accounts: async () => {
        await enter();
        return [account];
      },
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: true,
        }),
      optimizeDraftImages: () => Promise.resolve(undefined),
      previewDraft: () =>
        Promise.resolve({
          preview: { expiresAt: "2099-01-01T00:00:00.000Z" },
          snapshot: { id: snapshotId, snapshotHash },
        }),
      refreshDraftPreview: () => Promise.resolve({ expiresAt: "2099-01-01T00:00:00.000Z" }),
    } as unknown as WechatCli;
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "并发预览")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          command: "workflow.next" as const,
          data: {
            project: { projectId, title: "并发预览" },
            workItem: {
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              skill: "dxc-wechat-publisher" as const,
              stage: "delivery" as const,
              workItemId: "wi-confirm",
            },
          },
          ok: true as const,
        }),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });
    try {
      const results = await Promise.allSettled([
        delivery.preview({ workItemId: "wi-preview" }),
        delivery.preview({ workItemId: "wi-preview" }),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(results.find((result) => result.status === "rejected")).toMatchObject({
        reason: {
          code: "DXC_WORKFLOW_BUSY",
          details: { activeOperation: "generating-preview" },
          fields: { retryAllowed: false, retryable: false },
        },
      });
      expect(maximumActive).toBe(1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("previews the same fixed article and visual-plan bytes validated inside the delivery lock", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-fixed-article-"));
    const inputs = deliveryInputs(root, "固定正文");
    const account = {
      accountType: "service-account",
      displayName: "公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    let deliveryInputCalls = 0;
    let previewedSource: string | undefined;
    let previewedVisualPlanSource: string | undefined;
    let previewStatusCalls = 0;
    const workflow = {
      deliveryInputs: () => {
        deliveryInputCalls += 1;
        return Promise.resolve(inputs);
      },
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          command: "workflow.next" as const,
          data: {
            project: { projectId, title: "固定正文" },
            workItem: {
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              skill: "dxc-wechat-publisher" as const,
              stage: "delivery" as const,
              workItemId: "wi-confirm",
            },
          },
          ok: true as const,
        }),
    } as unknown as WorkflowCli;
    const wechat = {
      accounts: () => Promise.resolve([account]),
      draftPreviewStatus: () => {
        previewStatusCalls += 1;
        return Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: previewStatusCalls > 30,
        });
      },
      optimizeDraftImages: () => Promise.resolve(undefined),
      previewDraft: async (options: {
        readonly articleSha256?: string;
        readonly articleSource?: string;
        readonly visualPlanSha256?: string;
        readonly visualPlanSource?: string;
      }) => {
        previewedSource = options.articleSource;
        previewedVisualPlanSource = options.visualPlanSource;
        expect(options.articleSha256).toBe(
          createHash("sha256").update(inputs.articleSource, "utf8").digest("hex"),
        );
        expect(options.visualPlanSha256).toBe(inputs.visualPlanSha256);
        await expect(access(path.join(root, ".dxc/.context.json.lock"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(
          withLocalWrites(
            [path.join(root, ".dxc/context.json")],
            () => Promise.resolve(undefined),
            {
              failFastOnBusy: true,
            },
          ),
        ).rejects.toMatchObject({ failure: "busy" });
        await expect(access(path.join(root, ".dxc/.workflow.json.lock"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(
          withLocalWrites(
            [path.join(root, ".dxc/workflow.json")],
            () => Promise.resolve(undefined),
            {
              failFastOnBusy: true,
            },
          ),
        ).rejects.toMatchObject({ failure: "busy" });
        await writeFile(inputs.articleFile, "已在校验后替换的正文");
        return {
          preview: { expiresAt: "2099-01-01T00:00:00.000Z" },
          snapshot: { id: snapshotId, snapshotHash },
        };
      },
      refreshDraftPreview: () => Promise.reject(new Error("system fallback must not open")),
    } as unknown as WechatCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });
    try {
      await mkdir(path.dirname(inputs.articleFile), { recursive: true });
      await writeFile(inputs.articleFile, inputs.articleSource);
      await delivery.preview({ workItemId: "wi-preview" });
      expect(deliveryInputCalls).toBe(3);
      expect(previewedSource).toBe(inputs.articleSource);
      expect(previewedVisualPlanSource).toBe(inputs.visualPlanSource);
      expect(previewStatusCalls).toBe(31);
      expect(await readFile(inputs.articleFile, "utf8")).toBe("已在校验后替换的正文");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("starts a new preview round after WeChat definitively rejects an overlong author", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-revise-author-"));
    const stateDirectory = path.join(root, ".dxc");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(
      path.join(stateDirectory, "delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:failed-author",
        intentId,
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        previewWorkItemId: "wi-preview-old",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 1,
        templateId: "wechat-minimal@1",
        templateName: "Minimal",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    let previewCalls = 0;
    const wechat = {
      accounts: () => Promise.resolve(wechatAccounts()),
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          templateName: "Minimal",
          viewed: true,
        }),
      optimizeDraftImages: () => Promise.resolve(undefined),
      previewDraft: () => {
        previewCalls += 1;
        return Promise.resolve({
          preview: { expiresAt: "2099-01-01T00:00:00.000Z" },
          snapshot: { id: snapshotId, snapshotHash },
        });
      },
      publishingDraftDiagnostics: () =>
        Promise.resolve({
          errorCode: "WECHAT_API_REJECTED_45110",
          intentId,
          reason: {
            draftEffect: "not-created" as const,
            message: "微信明确拒绝了当前作者署名，草稿没有创建。",
            nextAction: "缩短或移除作者署名，重新查看并确认新的最终预览。",
            phase: "draft-create" as const,
            recoveryKind: "revise-input" as const,
            retryAllowed: false,
          },
          status: "FAILED" as const,
        }),
      publishingDraftStatus: () =>
        Promise.resolve(intent("FAILED", { errorCode: "WECHAT_API_REJECTED_45110" })),
    } as unknown as WechatCli;
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "作者已修正")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          command: "workflow.next" as const,
          data: {
            project: { projectId, title: "作者已修正" },
            workItem: {
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              skill: "dxc-wechat-publisher" as const,
              stage: "delivery" as const,
              workItemId: "wi-confirm-new",
            },
          },
          ok: true as const,
        }),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      await expect(delivery.preview({ workItemId: "wi-preview-new" })).resolves.toMatchObject({
        data: { status: "ready", workItem: { workItemId: "wi-confirm-new" } },
      });
      expect(previewCalls).toBe(1);
      expect(
        JSON.parse(await readFile(path.join(stateDirectory, "delivery.json"), "utf8")),
      ).not.toHaveProperty("intentId");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("serializes concurrent delivery so a draft is created and completed only once", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-concurrent-create-"));
    await mkdir(path.join(root, ".dxc"));
    await writeFile(
      path.join(root, ".dxc", "delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:concurrent:create",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        previewWorkItemId: "wi-preview",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 1,
        templateId: "wechat-minimal@1",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    let activeCreates = 0;
    let maximumActiveCreates = 0;
    let createCalls = 0;
    let completed = false;
    let completeCalls = 0;
    const wechat = {
      accounts: () => Promise.resolve(wechatAccounts()),
      createDraft: async () => {
        createCalls += 1;
        activeCreates += 1;
        maximumActiveCreates = Math.max(maximumActiveCreates, activeCreates);
        await expect(access(path.join(root, ".dxc/.workflow.json.lock"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(
          withLocalWrites(
            [path.join(root, ".dxc/workflow.json")],
            () => Promise.resolve(undefined),
            {
              failFastOnBusy: true,
            },
          ),
        ).rejects.toMatchObject({ failure: "busy" });
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeCreates -= 1;
        return intent("SUCCEEDED");
      },
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: true,
        }),
      publishingDraftDiagnostics: () =>
        Promise.resolve({
          intentId,
          reason: {
            message: "全部回读通过。",
            nextAction: "可以查看草稿。",
            phase: "unknown" as const,
            retryAllowed: false,
          },
          status: "SUCCEEDED" as const,
          verification: {
            authorMatched: true,
            contentMatched: true,
            coverMatched: true,
            digestMatched: true,
            imageMismatches: [],
            titleMatched: true,
          },
        }),
    } as unknown as WechatCli;
    const workflow = {
      completeDelivery: () => {
        completed = true;
        completeCalls += 1;
        return Promise.resolve(completedWorkflowResult("并发交付"));
      },
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "并发交付")),
      resolveDeliveryConfirmation: () => {
        if (completed) {
          throw new WorkflowCliError("DXC_WORK_ITEM_STALE", "交付已完成。", undefined, {
            expected: `wi2_ZXhhbXBsZQ.${"a".repeat(32)}`,
            field: "workItemId",
            recovery: "使用当前工作项。",
            retryable: false,
          });
        }
        return Promise.resolve(deliveryInputs(root, "并发交付"));
      },
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat,
      workflow,
    });
    try {
      const results = await Promise.allSettled([
        delivery.deliver({ confirmed: true, workItemId: "wi-confirm" }),
        delivery.deliver({ confirmed: true, workItemId: "wi-confirm" }),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(createCalls).toBe(1);
      expect(maximumActiveCreates).toBe(1);
      expect(completeCalls).toBe(1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("serializes a safe failed-intent retry without issuing duplicate retries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-concurrent-retry-"));
    await mkdir(path.join(root, ".dxc"));
    await writeFile(
      path.join(root, ".dxc", "delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:concurrent:retry",
        intentId,
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        previewWorkItemId: "wi-preview",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 1,
        templateId: "wechat-minimal@1",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    let completed = false;
    let diagnosticsCalls = 0;
    let retryCalls = 0;
    let statusCalls = 0;
    const wechat = {
      accounts: () => Promise.resolve(wechatAccounts()),
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: true,
        }),
      publishingDraftDiagnostics: (draftIntentId: string) => {
        diagnosticsCalls += 1;
        return Promise.resolve(
          diagnosticsCalls === 1
            ? {
                intentId: draftIntentId,
                reason: {
                  message: "可安全重试。",
                  nextAction: "使用原 intent 重试。",
                  phase: "draft-add" as const,
                  retryAllowed: true,
                },
                status: "FAILED" as const,
              }
            : {
                intentId: draftIntentId,
                reason: {
                  message: "全部回读通过。",
                  nextAction: "可以查看草稿。",
                  phase: "unknown" as const,
                  retryAllowed: false,
                },
                status: "SUCCEEDED" as const,
                verification: {
                  authorMatched: true,
                  contentMatched: true,
                  coverMatched: true,
                  digestMatched: true,
                  imageMismatches: [],
                  titleMatched: true,
                },
              },
        );
      },
      publishingDraftStatus: () => {
        statusCalls += 1;
        return Promise.resolve(intent("FAILED", { errorCode: "SAFE_RETRY" }));
      },
      retryFailedDraft: async () => {
        retryCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return intent("SUCCEEDED");
      },
    } as unknown as WechatCli;
    const workflow = {
      completeDelivery: () => {
        completed = true;
        return Promise.resolve(completedWorkflowResult("并发重试"));
      },
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "并发重试")),
      resolveDeliveryConfirmation: () => {
        if (completed) {
          throw new WorkflowCliError("DXC_WORK_ITEM_STALE", "交付已完成。", undefined, {
            expected: `wi2_ZXhhbXBsZQ.${"b".repeat(32)}`,
            field: "workItemId",
            recovery: "使用当前工作项。",
            retryable: false,
          });
        }
        return Promise.resolve(deliveryInputs(root, "并发重试"));
      },
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat,
      workflow,
    });
    try {
      const results = await Promise.allSettled([
        delivery.deliver({ confirmed: true, workItemId: "wi-confirm" }),
        delivery.deliver({ confirmed: true, workItemId: "wi-confirm" }),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(statusCalls).toBe(1);
      expect(retryCalls).toBe(1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("accepts only a choiceId issued for the current delivery work item", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-choice-"));
    const accountOne = {
      accountType: "service-account",
      displayName: "公众号一",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    const accountTwo = {
      ...accountOne,
      displayName: "公众号二",
      id: "e3e7c99a-884e-5f8b-86f5-f6c16288bfe5",
    } as const;
    let selectedAccountId: string | undefined;
    let selectedBrowserMode: "agent" | "system" | undefined;
    let version: string = accountTwo.bindingVersion;
    const wechat = {
      accounts: () => Promise.resolve([accountOne, { ...accountTwo, bindingVersion: version }]),
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: true,
        }),
      optimizeDraftImages: () => Promise.resolve(undefined),
      previewDraft: (options: {
        readonly accountId: string;
        readonly browserMode?: "agent" | "system";
      }) => {
        selectedAccountId = options.accountId;
        selectedBrowserMode = options.browserMode;
        return Promise.resolve({
          preview: { expiresAt: "2099-01-01T00:00:00.000Z" },
          snapshot: { id: snapshotId, snapshotHash },
        });
      },
    } as unknown as WechatCli;
    const workflow = {
      currentAction: () => "preview" as const,
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "公众号选择")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          command: "workflow.next" as const,
          data: {
            project: { projectId, title: "公众号选择" },
            workItem: {
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              skill: "dxc-wechat-publisher" as const,
              stage: "delivery" as const,
              workItemId: "wi-confirm",
            },
          },
          ok: true as const,
        }),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat,
      workflow,
    });

    try {
      const selection = await delivery.advance({
        confirmed: false,
        workItemId: "wi-current",
      });
      expect(selection.data).toMatchObject({
        workItem: { nextAction: { purpose: "wechat-account", type: "select-choice" } },
      });
      expect(selection.data).not.toHaveProperty("status");
      if (
        !("workItem" in selection.data) ||
        selection.data.workItem.nextAction.type !== "select-choice"
      ) {
        throw new Error("expected select-choice action");
      }
      const choiceId = selection.data.workItem.nextAction.choices[1]!.choiceId;
      version = "6bd79a65-8827-4376-a48b-909047808958";
      await expect(delivery.preview({ choiceId, workItemId: "wi-current" })).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_STALE",
      });
      expect(selectedAccountId).toBeUndefined();
      version = accountTwo.bindingVersion;
      expect(choiceId.length).toBeLessThanOrEqual(140);
      await expect(
        delivery.preview({ choiceId, workItemId: "wi-new-current" }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
      await expect(
        delivery.preview({ choiceId: "choice2_bad", workItemId: "wi-current" }),
      ).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
        fields: {
          recovery: "停止当前回合，不执行其他动作。",
          retryable: false,
        },
      });
      const [, encodedChoice = ""] = /^choice2_([^.]+)\.[a-f0-9]{32}$/u.exec(choiceId) ?? [];
      const invalidChoicePayload = Buffer.from(encodedChoice, "base64url");
      invalidChoicePayload[0] = 7;
      const invalidChoiceEncoded = invalidChoicePayload.toString("base64url");
      const invalidChoice = `choice2_${invalidChoiceEncoded}.${createHash("sha256")
        .update(invalidChoiceEncoded)
        .digest("hex")
        .slice(0, 32)}`;
      await expect(
        delivery.preview({ choiceId: invalidChoice, workItemId: "wi-current" }),
      ).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
        fields: { field: "choiceId", retryable: false },
      });
      await expect(
        delivery.preview({
          choiceId: `choice2_${"A".repeat(97)}.${"a".repeat(32)}`,
          workItemId: "wi-current",
        }),
      ).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
        fields: { field: "choiceId", retryable: false },
      });
      const previewOptions = {
        browserMode: "system" as const,
        choiceId,
        workItemId: "wi-current",
      };
      await expect(
        delivery.advance({ confirmed: false, ...previewOptions }),
      ).resolves.toMatchObject({
        data: {
          draftCreated: false,
          outcome: "preview-required",
          previewOpened: true,
          template: { id: "wechat-minimal@1" },
          workItem: { nextAction: { type: "confirm-delivery" } },
        },
      });
      expect(selectedAccountId).toBe(accountTwo.id);
      expect(selectedBrowserMode).toBe("system");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refreshes the same immutable snapshot when the host changes browser surface", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-browser-fallback-"));
    const account = {
      accountType: "service-account",
      displayName: "公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    let previewCalls = 0;
    const refreshBrowserModes: Array<"agent" | "system" | undefined> = [];
    const wechat = {
      accounts: () => Promise.resolve([account]),
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: false,
        }),
      optimizeDraftImages: () => Promise.resolve(undefined),
      previewDraft: () => {
        previewCalls += 1;
        return Promise.resolve({
          preview: {
            expiresAt: "2099-01-01T00:00:00.000Z",
            url: "https://content.example.test/previews/initial",
          },
          snapshot: { id: snapshotId, snapshotHash },
        });
      },
      refreshDraftPreview: (options: {
        readonly browserMode?: "agent" | "system";
        readonly snapshotHash: string;
        readonly snapshotId: string;
      }) => {
        expect(options).toMatchObject({ snapshotHash, snapshotId });
        refreshBrowserModes.push(options.browserMode);
        return Promise.resolve({
          expiresAt:
            options.browserMode === "agent"
              ? "2099-01-01T00:05:00.000Z"
              : "2099-01-01T00:10:00.000Z",
          url: "https://content.example.test/previews/fallback",
        });
      },
    } as unknown as WechatCli;
    const confirmation = (workItemId: string, expiresAt: string) =>
      Promise.resolve({
        command: "workflow.next" as const,
        data: {
          project: { projectId, title: "浏览器降级" },
          workItem: {
            nextAction: { expiresAt, type: "confirm-delivery" as const },
            skill: "dxc-wechat-publisher" as const,
            stage: "delivery" as const,
            workItemId,
          },
        },
        ok: true as const,
      });
    const workflow = {
      currentAction: () => "confirm-delivery" as const,
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "浏览器降级")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        confirmation("wi-confirm", expiresAt),
      next: () => confirmation("wi-preview", "2099-01-01T00:05:00.000Z"),
      resolveDeliveryConfirmation: () => Promise.resolve(deliveryInputs(root, "浏览器降级")),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      await delivery.preview({ workItemId: "wi-preview" });
      const repeatedAgent = await delivery.preview({ workItemId: "wi-preview" });
      expect(repeatedAgent.data.workItem.nextAction).toMatchObject({
        expiresAt: "2099-01-01T00:10:00.000Z",
        type: "confirm-delivery",
      });
      await expect(
        delivery.advance({ browserMode: "system", confirmed: false, workItemId: "wi-preview" }),
      ).resolves.toMatchObject({
        data: {
          draftCreated: false,
          outcome: "preview-required",
          previewOpened: false,
          previewUrl: "https://content.example.test/previews/fallback",
        },
      });
      expect(previewCalls).toBe(1);
      expect(refreshBrowserModes).toEqual(["system", "agent", "system", "system"]);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(
          delivery.advance({
            browserMode: "system",
            confirmed: false,
            workItemId: "wi-confirm",
          }),
        ).resolves.toMatchObject({
          data: { workItem: { nextAction: { type: "confirm-delivery" } } },
        });
      }
      expect(previewCalls).toBe(1);
      expect(refreshBrowserModes).toEqual([
        "system",
        "agent",
        "system",
        "system",
        "system",
        "system",
      ]);

      await expect(
        delivery.deliver({
          browserMode: "system",
          confirmed: true,
          workItemId: "wi-confirm",
        }),
      ).resolves.toMatchObject({ data: { status: "preview-required" } });
      expect(previewCalls).toBe(1);
      expect(refreshBrowserModes).toEqual([
        "system",
        "agent",
        "system",
        "system",
        "system",
        "system",
        "system",
      ]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("uses a switched and viewed template in the current explicit confirmation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-template-confirm-"));
    await mkdir(path.join(root, ".dxc"));
    await writeFile(
      path.join(root, ".dxc/delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:old-selection",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash: "c".repeat(64),
        selectedSnapshotId: "f60dc27e-6264-4e51-9e5a-e913cd741cef",
        selectionRevision: 0,
        templateId: "wechat-minimal@1",
        templateName: "Minimal",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    let createOptions:
      | {
          readonly selectedSnapshotHash: string;
          readonly selectedSnapshotId: string;
          readonly selectionRevision: number;
          readonly templateId: string;
        }
      | undefined;
    let completedBinding: string | undefined;
    let completedWorkItemId: string | undefined;
    const wechat = {
      accounts: () => Promise.resolve(wechatAccounts()),
      createDraft(options: NonNullable<typeof createOptions>) {
        createOptions = options;
        return Promise.resolve(intent("SUCCEEDED"));
      },
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-morandi-forest@1",
          templateName: "Morandi Forest",
          viewed: true,
        }),
      publishingDraftDiagnostics: () =>
        Promise.resolve({
          intentId,
          reason: {
            message: "全部回读通过。",
            nextAction: "可以查看草稿。",
            phase: "verification" as const,
            retryAllowed: false,
          },
          status: "SUCCEEDED" as const,
          verification: {
            authorMatched: true,
            contentMatched: true,
            coverMatched: true,
            digestMatched: true,
            imageMismatches: [],
            titleMatched: true,
          },
        }),
    } as unknown as WechatCli;
    const current = {
      command: "workflow.next" as const,
      data: {
        project: { projectId, title: "模板切换" },
        workItem: {
          nextAction: { type: "preview" as const },
          skill: "dxc-wechat-publisher" as const,
          stage: "delivery" as const,
          workItemId: "wi-current",
        },
      },
      ok: true as const,
    };
    const workflow = {
      completeDelivery(workItemId: string, binding: string) {
        completedWorkItemId = workItemId;
        completedBinding = binding;
        return Promise.resolve(completedWorkflowResult("模板切换"));
      },
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "模板切换")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          ...current,
          data: {
            ...current.data,
            workItem: {
              ...current.data.workItem,
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              workItemId: "wi-rebound-confirmation",
            },
          },
        }),
      next: () => Promise.resolve(current),
      resolveDeliveryConfirmation: () => Promise.resolve(deliveryInputs(root, "模板切换")),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      await expect(
        delivery.deliver({ confirmed: true, workItemId: "wi-old-confirmation" }),
      ).resolves.toMatchObject({
        data: {
          status: "completed",
          template: { id: "wechat-morandi-forest@1", selectionRevision: 1 },
        },
      });
      expect(createOptions).toMatchObject({
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 1,
        templateId: "wechat-morandi-forest@1",
      });
      expect(completedWorkItemId).toBe("wi-rebound-confirmation");
      expect(completedBinding).toHaveLength(64);
      expect(
        JSON.parse(await readFile(path.join(root, ".dxc/delivery.json"), "utf8")),
      ).toMatchObject({ confirmedTemplateId: "wechat-morandi-forest@1" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps a switched template blocked until its new preview is viewed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-template-change-"));
    await mkdir(path.join(root, ".dxc"));
    await writeFile(
      path.join(root, ".dxc/delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:old-selection",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash: "c".repeat(64),
        selectedSnapshotId: "f60dc27e-6264-4e51-9e5a-e913cd741cef",
        selectionRevision: 0,
        templateId: "wechat-minimal@1",
        templateName: "Minimal",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    let createCalls = 0;
    let refreshCalls = 0;
    const wechat = {
      createDraft() {
        createCalls += 1;
        return Promise.resolve(intent("SUCCEEDED"));
      },
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-morandi-forest@1",
          templateName: "Morandi Forest",
          viewed: false,
        }),
      refreshDraftPreview() {
        refreshCalls += 1;
        return Promise.resolve({ expiresAt: "2099-01-01T00:05:00.000Z" });
      },
    } as unknown as WechatCli;
    const current = {
      command: "workflow.next" as const,
      data: {
        project: { projectId, title: "模板切换" },
        workItem: {
          nextAction: { type: "preview" as const },
          skill: "dxc-wechat-publisher" as const,
          stage: "delivery" as const,
          workItemId: "wi-current",
        },
      },
      ok: true as const,
    };
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "模板切换")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          ...current,
          data: {
            ...current.data,
            workItem: {
              ...current.data.workItem,
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              workItemId: "wi-new-confirmation",
            },
          },
        }),
      next: () => Promise.resolve(current),
      resolveDeliveryConfirmation: () => Promise.resolve(deliveryInputs(root, "模板切换")),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      await expect(
        delivery.deliver({ confirmed: true, workItemId: "wi-old-confirmation" }),
      ).resolves.toMatchObject({
        data: {
          draftCreated: false,
          message: "已切换模板，旧预览确认失效。正在打开新预览；查看后请重新确认。",
          previewOpened: false,
          status: "preview-required",
          template: { displayName: "Morandi Forest", id: "wechat-morandi-forest@1" },
          workItem: { workItemId: "wi-new-confirmation" },
        },
      });
      expect(createCalls).toBe(0);
      expect(refreshCalls).toBe(2);
      const storedState = JSON.parse(
        await readFile(path.join(root, ".dxc/delivery.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(storedState).toMatchObject({ templateId: "wechat-morandi-forest@1" });
      expect(storedState).not.toHaveProperty("confirmedTemplateId");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("stops safely when the exact template selection changes during approval", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-approval-race-"));
    await mkdir(path.join(root, ".dxc"));
    await writeFile(
      path.join(root, ".dxc/delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:approval-race",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 1,
        templateId: "wechat-morandi-forest@1",
        templateName: "Morandi Forest",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    let statusCalls = 0;
    let createCalls = 0;
    const wechat = {
      createDraft() {
        createCalls += 1;
        return Promise.reject(new WechatCliError("PUBLISHING_APPROVAL_STALE"));
      },
      draftPreviewStatus() {
        statusCalls += 1;
        return Promise.resolve(
          statusCalls === 1
            ? {
                selectionRevision: 1,
                selectedSnapshotHash,
                selectedSnapshotId,
                templateId: "wechat-morandi-forest@1",
                templateName: "Morandi Forest",
                viewed: true,
              }
            : {
                selectionRevision: 2,
                selectedSnapshotHash: "f".repeat(64),
                selectedSnapshotId: "c257458c-18ca-4e58-a655-8da0d09ac250",
                templateId: "wechat-academic-paper@1",
                templateName: "Academic Paper",
                viewed: true,
              },
        );
      },
    } as unknown as WechatCli;
    const current = {
      command: "workflow.next" as const,
      data: {
        project: { projectId, title: "确认竞争" },
        workItem: {
          nextAction: { type: "preview" as const },
          skill: "dxc-wechat-publisher" as const,
          stage: "delivery" as const,
          workItemId: "wi-current",
        },
      },
      ok: true as const,
    };
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "确认竞争")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          ...current,
          data: {
            ...current.data,
            workItem: {
              ...current.data.workItem,
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              workItemId: "wi-current-selection",
            },
          },
        }),
      next: () => Promise.resolve(current),
      resolveDeliveryConfirmation: () => Promise.resolve(deliveryInputs(root, "确认竞争")),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat,
      workflow,
    });

    try {
      await expect(
        delivery.deliver({ confirmed: true, workItemId: "wi-confirm" }),
      ).resolves.toMatchObject({
        data: {
          draftCreated: false,
          previewOpened: true,
          status: "preview-required",
          template: { id: "wechat-academic-paper@1", selectionRevision: 2 },
          workItem: { workItemId: "wi-current-selection" },
        },
      });
      expect(createCalls).toBe(1);
      expect(statusCalls).toBe(2);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns an accurate account-change result without creating a draft", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-account-change-"));
    await mkdir(path.join(root, ".dxc"));
    await writeFile(
      path.join(root, ".dxc/delivery.json"),
      `${JSON.stringify({
        accountId: "f44ed338-a369-4c42-b222-f78da17ae5ec",
        idempotencyKey: "dxc:new-account",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 1,
        templateId: "wechat-minimal@1",
        templateName: "Minimal",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    let createCalls = 0;
    const wechat = {
      createDraft() {
        createCalls += 1;
        return Promise.resolve(intent("SUCCEEDED"));
      },
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          templateName: "Minimal",
          viewed: true,
        }),
    } as unknown as WechatCli;
    const current = {
      command: "workflow.next" as const,
      data: {
        project: { projectId, title: "账号切换" },
        workItem: {
          nextAction: { type: "preview" as const },
          skill: "dxc-wechat-publisher" as const,
          stage: "delivery" as const,
          workItemId: "wi-current",
        },
      },
      ok: true as const,
    };
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "账号切换")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          ...current,
          data: {
            ...current.data,
            workItem: {
              ...current.data.workItem,
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              workItemId: "wi-new-confirmation",
            },
          },
        }),
      next: () => Promise.resolve(current),
      resolveDeliveryConfirmation: () =>
        Promise.resolve({
          ...deliveryInputs(root, "账号切换"),
          confirmationChangeReason: "account" as const,
        }),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat,
      workflow,
    });

    try {
      await expect(
        delivery.deliver({ confirmed: true, workItemId: "wi-old-confirmation" }),
      ).resolves.toMatchObject({
        data: {
          draftCreated: false,
          message: "已切换公众号，旧预览确认失效。新预览已打开，请重新确认。",
          previewOpened: true,
          status: "preview-required",
          workItem: { workItemId: "wi-new-confirmation" },
        },
      });
      expect(createCalls).toBe(0);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects a non-string persisted template name at the local state boundary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-template-name-invalid-"));
    await mkdir(path.join(root, ".dxc"));
    await writeFile(
      path.join(root, ".dxc/delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:invalid-template-name",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 1,
        templateId: "wechat-minimal@1",
        templateName: 42,
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "非法模板名")),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat: {} as WechatCli,
      workflow,
    });

    try {
      await expect(
        delivery.deliver({ confirmed: true, workItemId: "wi-confirm" }),
      ).rejects.toMatchObject({ code: "DXC_WORKFLOW_DELIVERY_STATE_INVALID" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("closes a verified existing draft without creating another draft", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-reverify-"));
    const stateDirectory = path.join(root, ".dxc");
    await mkdir(stateDirectory);
    await writeFile(
      path.join(stateDirectory, "delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:project:snapshot",
        intentId,
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        version: 1,
      })}\n`,
      { mode: 0o600 },
    );
    let createCalls = 0;
    let statusCalls = 0;
    let reverifyCalls = 0;
    let completed = false;
    const wechat = {
      accounts() {
        return Promise.resolve(wechatAccounts());
      },
      createDraft() {
        createCalls += 1;
        return Promise.resolve(intent("CREATED_UNVERIFIED"));
      },
      draftPreviewStatus() {
        return Promise.resolve({
          selectionRevision: 2,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-academic-paper@1",
          viewed: true,
        });
      },
      publishingDraftStatus() {
        statusCalls += 1;
        return Promise.resolve(
          statusCalls === 1 ? intent("CREATED_UNVERIFIED") : intent("SUCCEEDED"),
        );
      },
      reverifyDraft() {
        reverifyCalls += 1;
        const queued = intent("CREATED_UNVERIFIED");
        return Promise.resolve({
          intent: {
            ...queued.intent,
            progress: {
              label: "等待重新核验",
              message: "只读重新核验已排队。",
              nextAction: "无需操作，请稍候。",
              pollAfterSeconds: 1,
              terminal: false,
            },
          },
        });
      },
      publishingDraftDiagnostics() {
        return Promise.resolve({
          intentId,
          reason: {
            message: "全部回读通过。",
            nextAction: "可以查看草稿。",
            phase: "unknown" as const,
            retryAllowed: false,
          },
          status: "SUCCEEDED" as const,
          verification: {
            authorMatched: true,
            contentMatched: true,
            coverMatched: true,
            digestMatched: true,
            imageMismatches: [],
            titleMatched: true,
          },
        });
      },
    } as unknown as WechatCli;
    const workflow = {
      completeDelivery() {
        completed = true;
        return Promise.resolve(completedWorkflowResult("回读核验"));
      },
      deliveryInputs() {
        return Promise.resolve(deliveryInputs(root, "回读核验"));
      },
      currentAction() {
        return "confirm-delivery" as const;
      },
      resolveDeliveryConfirmation() {
        return Promise.resolve(deliveryInputs(root, "回读核验"));
      },
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      await expect(
        delivery.advance({ confirmed: true, workItemId: "wi-confirm" }),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        data: { outcome: "completed" },
      });
      expect(createCalls).toBe(0);
      expect(reverifyCalls).toBe(1);
      expect(statusCalls).toBe(2);
      expect(completed).toBe(true);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps an unresolved verification category in workflow output", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-diagnostic-"));
    const stateDirectory = path.join(root, ".dxc");
    await mkdir(stateDirectory);
    await writeFile(
      path.join(stateDirectory, "delivery.json"),
      `${JSON.stringify({
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:project:snapshot",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        version: 1,
      })}\n`,
      { mode: 0o600 },
    );
    const unresolved = intent("CREATED_UNVERIFIED", {
      errorCode: "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH",
      verification: {
        authorMatched: true,
        contentMatched: false,
        digestMatched: true,
        titleMatched: true,
      },
    });
    let createOptions: { readonly idempotencyKey: string } | undefined;
    const wechat = {
      createDraft: (options: { readonly idempotencyKey: string }) => {
        createOptions = options;
        return Promise.resolve(unresolved);
      },
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 4,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-sunset-film@1",
          viewed: true,
        }),
      reverifyDraft: () => Promise.resolve(unresolved),
      publishingDraftDiagnostics: () =>
        Promise.resolve({
          errorCode: "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH",
          intentId,
          reason: {
            message: "正文图片 assets/body.png 的回读引用不一致。",
            nextAction: "核对这张正文图片。",
            phase: "verification" as const,
            retryAllowed: false,
          },
          status: "CREATED_UNVERIFIED" as const,
          verification: {
            authorMatched: true,
            contentMatched: false,
            coverMatched: true,
            digestMatched: true,
            firstDifference: "image-identity" as const,
            imageMismatches: [
              {
                actualIndex: 0,
                expectedIndex: 0,
                kind: "identity" as const,
                logicalPath: "assets/body.png",
                role: "inline-image" as const,
              },
            ],
            titleMatched: true,
          },
        }),
    } as unknown as WechatCli;
    const workflow = {
      completeDelivery: () => Promise.resolve(completedWorkflowResult("回读核验")),
      currentAction: () => "confirm-delivery" as const,
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "回读核验")),
      resolveDeliveryConfirmation: () => Promise.resolve(deliveryInputs(root, "回读核验")),
    } as unknown as WorkflowCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      await expect(
        delivery.advance({ confirmed: true, workItemId: "wi-confirm" }),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        data: {
          errorCode: "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH",
          outcome: "needs-attention",
          verification: {
            coverMatched: true,
            imageMismatches: [{ logicalPath: "assets/body.png", role: "inline-image" }],
          },
        },
      });
      expect(createOptions?.idempotencyKey).toBe(
        `dxc:${projectId}:${createHash("sha256")
          .update(`${snapshotHash}:${selectedSnapshotHash}:4:CREATE:new`, "utf8")
          .digest("hex")}`,
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    [
      "CREATED_UNVERIFIED",
      "WECHAT_DRAFT_CREATE_RESULT_UNKNOWN",
      "draft-create",
      "创建草稿的外部结果无法确认。",
      "先核对草稿箱；不要重新创建草稿。",
    ],
    [
      "ASSET_UPLOAD_UNVERIFIED",
      "WECHAT_UPLOAD_DEADLINE_EXCEEDED",
      "asset-upload",
      "上传超过本地等待时限。",
      "先核对素材库，不要直接重复上传。",
    ],
  ] as const)(
    "returns %s diagnostics when an unknown result has no mediaId",
    async (status, errorCode, phase, message, nextAction) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-unknown-create-"));
      await mkdir(path.join(root, ".dxc"));
      await writeFile(
        path.join(root, ".dxc/delivery.json"),
        `${JSON.stringify({
          accountId: "c75e7247-650c-4854-8be4-343c46121c35",
          idempotencyKey: "dxc:project:snapshot",
          previewExpiresAt: "2099-01-01T00:00:00.000Z",
          projectId,
          retryAttempt: 0,
          rootSnapshotHash: snapshotHash,
          rootSnapshotId: snapshotId,
          version: 1,
        })}\n`,
        { mode: 0o600 },
      );
      const withMedia = intent(status, {
        errorCode,
      });
      const { mediaId: _mediaId, ...withoutMedia } = withMedia.intent;
      void _mediaId;
      const unknownResult: PublishingDraftIntentResponse = { intent: withoutMedia };
      let reverifyCalls = 0;
      const wechat = {
        createDraft: () => Promise.resolve(unknownResult),
        draftPreviewStatus: () =>
          Promise.resolve({
            selectionRevision: 1,
            selectedSnapshotHash,
            selectedSnapshotId,
            templateId: "wechat-minimal@1",
            viewed: true,
          }),
        publishingDraftDiagnostics: () =>
          Promise.resolve({
            errorCode,
            intentId,
            reason: {
              message,
              nextAction,
              phase,
              retryAllowed: false,
            },
            status,
          }),
        reverifyDraft: () => {
          reverifyCalls += 1;
          return Promise.resolve(unknownResult);
        },
      } as unknown as WechatCli;
      const workflow = {
        deliveryInputs: () => Promise.resolve(deliveryInputs(root, "结果未知")),
        resolveDeliveryConfirmation: () => Promise.resolve(deliveryInputs(root, "结果未知")),
      } as unknown as WorkflowCli;
      const delivery = new WorkflowDeliveryCli({
        output: { writeStderr() {}, writeStdout() {} },
        sleep: () => Promise.resolve(),
        wechat,
        workflow,
      });

      try {
        await expect(
          delivery.deliver({ confirmed: true, workItemId: "wi-confirm" }),
        ).resolves.toMatchObject({
          data: {
            errorCode,
            reason: { phase, retryAllowed: false },
            status: "needs-attention",
          },
        });
        expect(reverifyCalls).toBe(0);
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    ["legacy delivery state", undefined],
    ["a different preview round", "wi-preview-old"],
  ] as const)(
    "does not overwrite an unresolved draft intent from %s",
    async (_case, oldPreviewId) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-preview-guard-"));
      await mkdir(path.join(root, ".dxc"));
      const deliveryStateFile = path.join(root, ".dxc/delivery.json");
      const originalState = {
        accountId: "c75e7247-650c-4854-8be4-343c46121c35",
        idempotencyKey: "dxc:project:snapshot",
        intentId,
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        ...(oldPreviewId === undefined ? {} : { previewWorkItemId: oldPreviewId }),
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        version: 1,
      } as const;
      await writeFile(deliveryStateFile, `${JSON.stringify(originalState)}\n`, { mode: 0o600 });
      let accountCalls = 0;
      const wechat = {
        accounts: () => {
          accountCalls += 1;
          return Promise.resolve([]);
        },
        publishingDraftStatus: () =>
          Promise.resolve(
            intent("CREATED_UNVERIFIED", {
              errorCode: "WECHAT_DRAFT_VERIFICATION_IMAGE_IDENTITY_MISMATCH",
            }),
          ),
        draftPreviewStatus: () =>
          Promise.resolve({
            selectionRevision: 3,
            selectedSnapshotHash,
            selectedSnapshotId,
            templateId: "wechat-minimal@1",
            viewed: true,
          }),
      } as unknown as WechatCli;
      const workflow = {
        deliveryInputs: () => Promise.resolve(deliveryInputs(root, "保留意图")),
        issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
          Promise.resolve({
            command: "workflow.next" as const,
            data: {
              project: { projectId, title: "保留意图" },
              workItem: {
                nextAction: { expiresAt, type: "confirm-delivery" as const },
                skill: "dxc-wechat-publisher" as const,
                stage: "delivery" as const,
                workItemId: "wi-confirm",
              },
            },
            ok: true as const,
          }),
      } as unknown as WorkflowCli;
      const delivery = new WorkflowDeliveryCli({
        output: { writeStderr() {}, writeStdout() {} },
        wechat,
        workflow,
      });

      try {
        await expect(delivery.preview({ workItemId: "wi-preview-new" })).resolves.toMatchObject({
          data: {
            status: "needs-attention",
            workItem: { nextAction: { type: "preview" } },
          },
        });
        expect(accountCalls).toBe(0);
        const storedState = JSON.parse(await readFile(deliveryStateFile, "utf8")) as Record<
          string,
          unknown
        >;
        expect(storedState).toMatchObject({
          intentId,
          ...(oldPreviewId === undefined ? {} : { previewWorkItemId: oldPreviewId }),
          projectId,
          rootSnapshotHash: snapshotHash,
          selectedSnapshotHash,
          version: 2,
        });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it("reopens an expired preview link for the same immutable snapshot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-expired-preview-"));
    const account = {
      accountType: "service-account",
      displayName: "过期预览公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    let refreshCalls = 0;
    const wechat = {
      accounts: () => Promise.resolve([account]),
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 0,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: true,
        }),
      previewDraft: () => Promise.reject(new Error("must reuse immutable snapshot")),
      refreshDraftPreview: () => {
        refreshCalls += 1;
        return Promise.resolve({ expiresAt: "2099-01-01T00:05:00.000Z" });
      },
    } as unknown as WechatCli;
    const workflow = {
      deliveryInputs: () => Promise.resolve(deliveryInputs(root, "过期预览")),
      issueDeliveryConfirmation: (_workItemId: string, _binding: string, expiresAt: string) =>
        Promise.resolve({
          command: "workflow.next" as const,
          data: {
            project: { projectId, title: "过期预览" },
            workItem: {
              nextAction: { expiresAt, type: "confirm-delivery" as const },
              skill: "dxc-wechat-publisher" as const,
              stage: "delivery" as const,
              workItemId: "wi-confirm",
            },
          },
          ok: true as const,
        }),
    } as unknown as WorkflowCli;
    await mkdir(path.join(root, ".dxc"), { recursive: true });
    await writeFile(
      path.join(root, ".dxc/delivery.json"),
      `${JSON.stringify({
        accountId: account.id,
        idempotencyKey: "dxc:existing-preview",
        operation: "CREATE",
        previewExpiresAt: "2020-01-01T00:00:00.000Z",
        previewWorkItemId: "wi-preview",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 0,
        templateId: "wechat-minimal@1",
        templateName: "Minimal",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      await expect(
        delivery.preview({ browserMode: "system", workItemId: "wi-preview" }),
      ).resolves.toMatchObject({
        data: {
          status: "ready",
          workItem: { nextAction: { expiresAt: "2099-01-01T00:05:00.000Z" } },
        },
      });
      expect(refreshCalls).toBe(1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("requires an exact irreversible confirmation and keeps repeated delete idempotent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-delete-"));
    const account = {
      accountType: "service-account",
      displayName: "删除测试公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    const active = intent("SUCCEEDED");
    const verified = {
      intentId,
      status: "SUCCEEDED",
      verification: {
        authorMatched: true,
        contentMatched: true,
        coverMatched: true,
        digestMatched: true,
        titleMatched: true,
        imageMismatches: [],
      },
    };
    const { mediaId: _mediaId, ...deleteBase } = active.intent;
    void _mediaId;
    const deleted: PublishingDraftIntentResponse = {
      intent: {
        ...deleteBase,
        id: "a2ad4a55-d30b-45f6-b9cf-25a2c06058b0",
        operation: "DELETE",
        progress: {
          label: "已完成",
          message: "目标微信草稿已删除，删除不可恢复。",
          nextAction: "无需操作。",
          pollAfterSeconds: null,
          terminal: true,
        },
        status: "SUCCEEDED",
        targetIntentId: active.intent.id,
      },
    };
    let deleteCalls = 0;
    const revisionChoices = [
      { choiceId: "choice2_article", label: "修改正文" },
      { choiceId: "choice2_titles", label: "修改标题" },
    ];
    let currentVersion: string = account.bindingVersion;
    const wechat = {
      accounts: () => Promise.resolve([{ ...account, bindingVersion: currentVersion }]),
      publishingDraftDiagnostics: () => Promise.resolve(verified),
      deleteDraft: (input: { deleteBindingVersion: string; delivery: unknown }) => {
        expect(input.deleteBindingVersion).toBe(currentVersion);
        deleteCalls += 1;
        return Promise.resolve({
          intent: { ...deleted.intent, delivery: input.delivery, bindingVersion: currentVersion },
        });
      },
      publishingDraftStatus: (id: string) =>
        Promise.resolve(id === deleted.intent.id ? deleted : active),
    } as unknown as WechatCli;
    const workflow = {
      completedDeliveryInputs: () =>
        Promise.resolve({
          articleTitle: "删除确认文章",
          project: { projectId, title: "删除确认文章" },
          projectDirectory: root,
        }),
      completedRevision: () =>
        Promise.resolve({
          command: "workflow.next" as const,
          data: {
            project: { projectId, title: "删除确认文章" },
            workItem: {
              nextAction: {
                choices: revisionChoices,
                purpose: "revision-stage" as const,
                type: "select-revision" as const,
              },
              skill: "dxc-wechat-publisher",
              stage: "delivery" as const,
              workItemId: "wi-revise-deleted-project",
            },
          },
          ok: true as const,
        }),
      currentAction: () => "completed" as const,
    } as unknown as WorkflowCli;
    await mkdir(path.join(root, ".dxc"), { recursive: true });
    await writeFile(
      path.join(root, ".dxc/delivery.json"),
      `${JSON.stringify({
        accountId: account.id,
        idempotencyKey: "dxc:completed",
        intentId: active.intent.id,
        operation: "CREATE",
        previewExpiresAt: "2099-01-01T00:00:00.000Z",
        previewWorkItemId: "wi-preview",
        projectId,
        retryAttempt: 0,
        rootSnapshotHash: snapshotHash,
        rootSnapshotId: snapshotId,
        selectedSnapshotHash,
        selectedSnapshotId,
        selectionRevision: 0,
        templateId: "wechat-minimal@1",
        templateName: "Minimal",
        version: 2,
      })}\n`,
      { mode: 0o600 },
    );
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      sleep: () => Promise.resolve(),
      wechat,
      workflow,
    });

    try {
      const management = await delivery.advance({ confirmed: false, workItemId: "wi-completed" });
      expect(management).toMatchObject({
        data: {
          workItem: {
            nextAction: {
              choices: expect.arrayContaining([
                expect.objectContaining({ requiresConfirmation: true }) as unknown,
              ]) as unknown,
              target: {
                accountDisplayName: account.displayName,
                articleTitle: "删除确认文章",
              },
              type: "manage-draft",
            },
          },
        },
      });
      if (
        !("workItem" in management.data) ||
        management.data.workItem.nextAction.type !== "manage-draft"
      ) {
        throw new Error("expected draft management work item");
      }
      expect(management.data.workItem.nextAction.warning).toContain("不可恢复");
      const deleteChoice = management.data.workItem.nextAction.choices[0]!.choiceId;
      await expect(
        delivery.advance({ choiceId: deleteChoice, confirmed: false, workItemId: "wi-completed" }),
      ).rejects.toMatchObject({ code: "DXC_DRAFT_DELETE_CONFIRMATION_REQUIRED" });
      currentVersion = "32ef854b-b78d-4a46-8b54-86d412d04ca9";
      await expect(
        delivery.advance({ choiceId: deleteChoice, confirmed: true, workItemId: "wi-completed" }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
      expect(deleteCalls).toBe(0);
      const renewed = await delivery.advance({ confirmed: false, workItemId: "wi-completed" });
      if (!("workItem" in renewed.data) || renewed.data.workItem.nextAction.type !== "manage-draft")
        throw new Error("expected fresh deletion choice");
      const renewedChoice = renewed.data.workItem.nextAction.choices[0]!.choiceId;
      expect(renewedChoice).not.toBe(deleteChoice);
      const firstDeleted = await delivery.advance({
        choiceId: renewedChoice,
        confirmed: true,
        workItemId: "wi-completed",
      });
      expect(firstDeleted).toMatchObject({
        data: {
          outcome: "draft-deleted",
          project: { projectId, title: "删除确认文章" },
          workItem: {
            nextAction: {
              choices: revisionChoices,
              purpose: "revision-stage",
              type: "select-revision",
            },
          },
        },
      });
      const repeatedDeleted = await delivery.advance({
        choiceId: renewedChoice,
        confirmed: true,
        workItemId: "wi-completed",
      });
      expect(repeatedDeleted).toEqual(firstDeleted);
      expect(deleteCalls).toBe(1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("opens a fresh preview after completed delivery is rewound and reaches delivery again", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-reentry-"));
    const projectDirectory = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    const account = {
      accountType: "service-account",
      displayName: "测试公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    const nextSnapshotId = "406876e7-00db-5d8a-bb2a-b30b6e9ca329";
    const nextSnapshotHash = "c".repeat(64);
    const nextSelectedSnapshotId = "c257458c-18ca-4e58-a655-8da0d09ac250";
    const nextSelectedSnapshotHash = "d".repeat(64);
    const switchedSnapshotId = "4162ea6d-aa56-4c70-98a5-8a509a0b6eb7";
    const switchedSnapshotHash = "e".repeat(64);
    let previewCalls = 0;
    let previewStatusCalls = 0;
    let statusCalls = 0;
    let updateCalls = 0;
    let updateTargetIntentId: string | undefined;
    const previewTemplateIds: Array<string | undefined> = [];
    const updatedId = "bd4536d3-13ca-4978-868c-902da7c2ae50";
    let originalScope: unknown;
    const wechat = {
      accounts: () => Promise.resolve([account]),
      createDraft: (request: { delivery: unknown }) => {
        originalScope = request.delivery;
        return Promise.resolve({
          intent: {
            ...intent("SUCCEEDED").intent,
            snapshotHash: switchedSnapshotHash,
            bindingVersion: account.bindingVersion,
            delivery: request.delivery,
          },
        });
      },
      draftPreviewStatus: () => {
        previewStatusCalls += 1;
        return Promise.resolve(
          previewCalls === 1
            ? previewStatusCalls === 1
              ? {
                  selectionRevision: 0,
                  selectedSnapshotHash,
                  selectedSnapshotId,
                  templateId: "wechat-minimal@1",
                  viewed: true,
                }
              : {
                  selectionRevision: 1,
                  selectedSnapshotHash: switchedSnapshotHash,
                  selectedSnapshotId: switchedSnapshotId,
                  templateId: "wechat-morandi-forest@1",
                  viewed: true,
                }
            : {
                selectionRevision: 0,
                selectedSnapshotHash: nextSelectedSnapshotHash,
                selectedSnapshotId: nextSelectedSnapshotId,
                templateId: "wechat-morandi-forest@1",
                viewed: true,
              },
        );
      },
      previewDraft: (options: { readonly templateId?: string }) => {
        previewCalls += 1;
        previewTemplateIds.push(options.templateId);
        return Promise.resolve({
          preview: { expiresAt: "2099-01-01T00:00:00.000Z" },
          snapshot:
            previewCalls === 1
              ? { id: snapshotId, snapshotHash }
              : { id: nextSnapshotId, snapshotHash: nextSnapshotHash },
        });
      },
      publishingDraftDiagnostics: (id: string) =>
        Promise.resolve({
          intentId: id,
          reason: {
            message: "全部回读通过。",
            nextAction: "可以查看草稿。",
            phase: "verification" as const,
            retryAllowed: false,
          },
          status: "SUCCEEDED" as const,
          verification: {
            authorMatched: true,
            contentMatched: true,
            coverMatched: true,
            digestMatched: true,
            imageMismatches: [],
            titleMatched: true,
          },
        }),
      publishingDraftStatus: () => {
        statusCalls += 1;
        const completed = intent("SUCCEEDED", {
          verification: {
            authorMatched: true,
            contentMatched: true,
            digestMatched: true,
            titleMatched: true,
          },
        });
        return Promise.resolve({
          intent: {
            ...completed.intent,
            delivery: originalScope,
            bindingVersion: account.bindingVersion,
            snapshotHash: switchedSnapshotHash,
          },
        });
      },
      updateDraft: (options: { readonly targetIntentId: string; delivery: unknown }) => {
        updateCalls += 1;
        updateTargetIntentId = options.targetIntentId;
        const updated = intent("SUCCEEDED", {
          verification: {
            authorMatched: true,
            contentMatched: true,
            digestMatched: true,
            titleMatched: true,
          },
        });
        return Promise.resolve({
          intent: {
            ...updated.intent,
            id: updatedId,
            delivery: options.delivery,
            bindingVersion: account.bindingVersion,
            snapshotHash: nextSelectedSnapshotHash,
            operation: "UPDATE" as const,
            targetIntentId: options.targetIntentId,
          },
        });
      },
    } as unknown as WechatCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat,
      workflow,
    });

    try {
      const started = await workflow.start({
        directory: projectDirectory,
        from: "visual-plan",
        title: "交付重入",
      });
      await writeFile(
        path.join(projectDirectory, "artifacts/01-research.md"),
        "# 研究\n\n完成。\n",
      );
      await writeFile(
        path.join(projectDirectory, "artifacts/04-article.md"),
        "---\ntitle: 交付重入\nauthor: DxC\ndigest: 重入测试\n---\n\n# 正文\n\n## 章节\n\n完成。\n",
      );
      await writeFile(
        path.join(projectDirectory, "artifacts/05-titles.md"),
        "---\nselectedTitle: 交付重入\n---\n",
      );
      const visual = await workflow.next({ projectId: started.data.project.projectId });
      const visualContext = await workflow.next({ workItemId: visual.data.workItem.workItemId });
      await writeFile(
        visualContext.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 交付轮次\ninline: []\n---\n",
      );
      const generation = await workflow.complete(visual.data.workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      await writeCoverFixture(generation.data.workItem.nextAction.assets[0]!.path);
      const visualConfirmation = await workflow.complete(generation.data.workItem.workItemId);
      const review = await workflow.complete(visualConfirmation.data.workItem.workItemId, true);
      const reviewContext = await workflow.next({ workItemId: review.data.workItem.workItemId });
      await writeFile(
        reviewContext.data.workItem.resources!.output.path,
        "---\nverdict: pass\n---\n\n# 审校通过\n",
      );
      const reviewConfirmation = await workflow.complete(review.data.workItem.workItemId);
      const firstDelivery = await workflow.complete(
        reviewConfirmation.data.workItem.workItemId,
        true,
      );
      const firstPreview = await delivery.preview({
        browserMode: "system",
        workItemId: firstDelivery.data.workItem.workItemId,
      });
      const firstCompleted = await delivery.deliver({
        confirmed: true,
        workItemId: firstPreview.data.workItem.workItemId,
      });
      expect(firstCompleted).toMatchObject({
        data: {
          status: "completed",
          template: { id: "wechat-morandi-forest@1" },
          workItem: { nextAction: { type: "manage-draft" } },
        },
      });
      expect(firstCompleted.data).not.toHaveProperty("mediaId");
      const deliveryStateFile = path.join(projectDirectory, ".dxc/delivery.json");
      const legacyDeliveryState = JSON.parse(await readFile(deliveryStateFile, "utf8")) as Record<
        string,
        unknown
      >;
      expect(legacyDeliveryState).toMatchObject({
        confirmedTemplateId: "wechat-morandi-forest@1",
      });
      delete legacyDeliveryState["confirmedTemplateId"];
      await writeFile(deliveryStateFile, `${JSON.stringify(legacyDeliveryState)}\n`, {
        mode: 0o600,
      });

      const rewoundReview = await workflow.start({
        from: "quality-review",
        projectId: firstDelivery.data.project.projectId,
      });
      const rewoundConfirmation = await workflow.complete(rewoundReview.data.workItem.workItemId);
      const nextDelivery = await workflow.complete(
        rewoundConfirmation.data.workItem.workItemId,
        true,
      );
      expect(nextDelivery.data.workItem.workItemId).not.toBe(
        firstDelivery.data.workItem.workItemId,
      );

      const operationSelection = await delivery.preview({
        browserMode: "system",
        workItemId: nextDelivery.data.workItem.workItemId,
      });
      expect(operationSelection).toMatchObject({
        data: {
          status: "operation-selection-required",
          workItem: {
            nextAction: { purpose: "wechat-delivery-operation", type: "select-choice" },
          },
        },
      });
      expect(JSON.parse(await readFile(deliveryStateFile, "utf8"))).toMatchObject({
        confirmedTemplateId: "wechat-morandi-forest@1",
      });
      if (operationSelection.data.workItem.nextAction.type !== "select-choice") {
        throw new Error("expected draft operation selection");
      }
      expect(
        operationSelection.data.workItem.nextAction.choices.map((choice) => choice.label),
      ).toEqual([
        expect.stringContaining("覆盖「" + account.displayName),
        expect.stringContaining("另建一份"),
      ]);
      const overwriteChoice = operationSelection.data.workItem.nextAction.choices.find((choice) =>
        choice.label.includes("覆盖"),
      );
      const secondPreview = await delivery.preview({
        browserMode: "system",
        choiceId: overwriteChoice!.choiceId,
        workItemId: nextDelivery.data.workItem.workItemId,
      });
      expect(secondPreview).toMatchObject({ data: { status: "ready" } });
      expect(previewCalls).toBe(2);
      expect(previewTemplateIds).toEqual([undefined, "wechat-morandi-forest@1"]);
      expect(statusCalls).toBe(3);
      const storedState = JSON.parse(await readFile(deliveryStateFile, "utf8")) as Record<
        string,
        unknown
      >;
      expect(storedState).toMatchObject({
        operation: "UPDATE",
        confirmedTemplateId: "wechat-morandi-forest@1",
        previewWorkItemId: nextDelivery.data.workItem.workItemId,
        rootSnapshotHash: nextSnapshotHash,
        rootSnapshotId: nextSnapshotId,
        targetIntentId: intentId,
      });
      expect(storedState).not.toHaveProperty("intentId");
      await expect(
        delivery.deliver({
          confirmed: true,
          workItemId: secondPreview.data.workItem.workItemId,
        }),
      ).resolves.toMatchObject({ data: { status: "completed" } });
      expect(updateCalls).toBe(1);
      expect(updateTargetIntentId).toBe(intentId);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("rejects a forged preview binding before creating a draft", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-forged-binding-"));
    const projectDirectory = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    let createCalls = 0;
    const account = {
      accountType: "service-account",
      displayName: "测试公众号",
      draftCapability: "available",
      id: "c75e7247-650c-4854-8be4-343c46121c35",
      permissions: [3, 11],
      context: "c".repeat(64),
      bindingVersion: "c75e7247-650c-4854-8be4-343c46121c35",
      status: "ACTIVE",
    } as const;
    const wechat = {
      accounts: () => Promise.resolve([account]),
      createDraft: () => {
        createCalls += 1;
        return Promise.resolve(intent("CREATED_UNVERIFIED"));
      },
      draftPreviewStatus: () =>
        Promise.resolve({
          selectionRevision: 1,
          selectedSnapshotHash,
          selectedSnapshotId,
          templateId: "wechat-minimal@1",
          viewed: true,
        }),
      optimizeDraftImages: () => Promise.resolve(undefined),
      previewDraft: () =>
        Promise.resolve({
          preview: { expiresAt: "2099-01-01T00:00:00.000Z" },
          snapshot: { id: snapshotId, snapshotHash },
        }),
    } as unknown as WechatCli;
    const delivery = new WorkflowDeliveryCli({
      output: { writeStderr() {}, writeStdout() {} },
      wechat,
      workflow,
    });

    try {
      const started = await workflow.start({
        directory: projectDirectory,
        from: "visual-plan",
        title: "伪造绑定",
      });
      await writeFile(
        path.join(projectDirectory, "artifacts/01-research.md"),
        "# 研究\n\n完成。\n",
      );
      await writeFile(
        path.join(projectDirectory, "artifacts/04-article.md"),
        "---\ntitle: 伪造绑定\nauthor: DxC\ndigest: 绑定测试\n---\n\n# 正文\n\n## 章节\n\n完成。\n",
      );
      await writeFile(
        path.join(projectDirectory, "artifacts/05-titles.md"),
        "---\nselectedTitle: 伪造绑定\n---\n",
      );
      const visual = await workflow.next({ projectId: started.data.project.projectId });
      const context = await workflow.next({ workItemId: visual.data.workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 核心冲突\ninline: []\n---\n",
      );
      const generation = await workflow.complete(visual.data.workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      await writeCoverFixture(generation.data.workItem.nextAction.assets[0]!.path);
      const visualConfirmation = await workflow.complete(generation.data.workItem.workItemId);
      const review = await workflow.complete(visualConfirmation.data.workItem.workItemId, true);
      const reviewContext = await workflow.next({ workItemId: review.data.workItem.workItemId });
      await writeFile(
        reviewContext.data.workItem.resources!.output.path,
        "---\nverdict: pass\n---\n\n# 审校通过\n",
      );
      const reviewConfirmation = await workflow.complete(review.data.workItem.workItemId);
      const deliveryWork = await workflow.complete(
        reviewConfirmation.data.workItem.workItemId,
        true,
      );
      const preview = await delivery.preview({ workItemId: deliveryWork.data.workItem.workItemId });
      const confirmationId = preview.data.workItem.workItemId;
      expect(confirmationId.length).toBeLessThanOrEqual(280);
      await expect(
        workflow.resolveDeliveryConfirmation(
          confirmationId,
          "f".repeat(64),
          "f44ed338-a369-4c42-b222-f78da17ae5ec",
        ),
      ).resolves.toMatchObject({ confirmationChangeReason: "account" });
      await expect(
        workflow.resolveDeliveryConfirmation(confirmationId, "f".repeat(64), account.id),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
      const [, encoded = ""] = /^wi2_([^.]+)\.[a-f0-9]{32}$/u.exec(confirmationId) ?? [];
      const forgeByte = (index: number): string => {
        const payload = Buffer.from(encoded, "base64url");
        payload[index] = (payload[index] ?? 0) ^ 1;
        const forgedPayload = payload.toString("base64url");
        return `wi2_${forgedPayload}.${createHash("sha256")
          .update(forgedPayload)
          .digest("hex")
          .slice(0, 32)}`;
      };

      for (const forged of [forgeByte(84), forgeByte(131)]) {
        await expect(
          delivery.deliver({ confirmed: true, workItemId: forged }),
        ).rejects.toMatchObject({
          code: "DXC_WORK_ITEM_STALE",
        });
      }
      expect(createCalls).toBe(0);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);
});
