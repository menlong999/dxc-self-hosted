import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ContentArtifactKind } from "@dxc/contracts";
import {
  contentAntiAiReviewArtifactSchema,
  CONTENT_ANTI_AI_CHECK_IDS,
  CONTENT_ANTI_AI_REVIEW_VERSION,
} from "@dxc/contracts";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { LocalStateError } from "../src/local-state.js";
import { ContentMemoryCli, ProfileCli } from "../src/profile.js";
import { ProjectCli } from "../src/project.js";
import { workflowBusyError, WorkflowCli, WorkflowCliError } from "../src/workflow.js";

const imageFixture = new URL(
  "../../../assets/logo/DeployX-Content-DxC-icon-v5-1024.png",
  import.meta.url,
);

async function writeAssignedImageFixture(asset: {
  readonly path: string;
  readonly role: "cover" | "inline";
}): Promise<void> {
  if (asset.role === "inline") {
    await copyFile(imageFixture, asset.path);
    return;
  }
  await sharp({
    create: {
      background: { alpha: 1, b: 30, g: 20, r: 10 },
      channels: 4,
      height: 383,
      width: 900,
    },
  })
    .png()
    .toFile(asset.path);
}

async function saveConfirmationPolicy(
  home: string,
  confirmationPolicy: "guided" | "review-every-stage" | "auto-until-delivery",
): Promise<void> {
  await mkdir(home, { recursive: true });
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const profile = new ProfileCli({
    currentDirectory: home,
    homeDirectory: home,
    randomUUID: () => ids.shift() ?? "22222222-2222-4222-8222-222222222222",
  });
  const begun = await profile.begin();
  if (begun.data.status !== "question") {
    throw new Error("profile begin did not return a question");
  }
  const sessionId = begun.data.profileSessionId;
  await profile.answer(sessionId, { choices: ["profile_creator.creator"] });
  await profile.answer(sessionId, { choices: [], text: "DxC 作者" });
  await profile.answer(sessionId, { choices: ["profile_domain.technology"] });
  await profile.answer(sessionId, { choices: ["profile_audience.problem-aware"] });
  await profile.answer(sessionId, { choices: ["profile_value.action"] });
  await profile.answer(sessionId, { choices: [`profile_confirmation.${confirmationPolicy}`] });
}

async function stageContext(workflow: WorkflowCli, workItemId: string) {
  return (await workflow.next({ workItemId })).data.workItem;
}

async function writeArticleInputs(project: string): Promise<void> {
  await writeFile(path.join(project, "artifacts/01-research.md"), "# 研究\n\n完成。\n");
  await writeFile(path.join(project, "artifacts/02-brief.md"), "# Brief\n\n完成。\n");
  await writeFile(path.join(project, "artifacts/03-outline.md"), "# 大纲\n\n完成。\n");
}

async function completeValidStageInputs(project: string): Promise<void> {
  await writeArticleInputs(project);
  await writeArticleOutputForMatrix(project);
  await writeFile(
    path.join(project, "artifacts/05-titles.md"),
    "---\nselectedTitle: 阶段矩阵\n---\n\n# 标题候选\n",
  );
}

async function writeArticleOutputForMatrix(project: string): Promise<void> {
  await writeFile(
    path.join(project, "artifacts/04-article.md"),
    "---\ntitle: 阶段矩阵\nauthor: DxC\ndigest: 阶段矩阵摘要\n---\n\n# 正文\n\n## 唯一章节\n\n完成。\n",
  );
}

function articleReviewReceiptSource(
  articleSha256: string,
  verdict: "block" | "pass" = "pass",
): string {
  const checks = CONTENT_ANTI_AI_CHECK_IDS.map((checkId) => ({
    ...(verdict === "block" ? { action: "回到正文阶段修复后重新审校。" } : {}),
    checkId,
    finding: verdict === "pass" ? "已核对当前正文，未发现该项问题。" : "当前正文命中该项问题。",
    location: "全文或对应章节",
    status: verdict,
  }));
  return `${JSON.stringify(
    {
      checklistVersion: CONTENT_ANTI_AI_REVIEW_VERSION,
      checks,
      reviewedArticleSha256: articleSha256,
      verdict,
    },
    null,
    2,
  )}\n`;
}

async function passArticleReview(
  workflow: WorkflowCli,
  review: Awaited<ReturnType<WorkflowCli["complete"]>>,
): Promise<Awaited<ReturnType<WorkflowCli["complete"]>>> {
  if (review.data.workItem.nextAction.type !== "review-article") {
    throw new Error("expected independent article review");
  }
  const contract = review.data.workItem.nextAction.reviewContract;
  await writeFile(contract.receipt.path, articleReviewReceiptSource(contract.articleSha256));
  return workflow.complete(review.data.workItem.workItemId);
}

async function completeValidStage(
  workflow: WorkflowCli,
  project: string,
  projectId: string,
  stage: Exclude<ContentArtifactKind, "delivery">,
): Promise<{
  readonly completedWorkItemId: string;
  readonly result: Awaited<ReturnType<WorkflowCli["complete"]>>;
}> {
  await writeFile(path.join(project, "artifacts/01-research.md"), "# 研究\n\n完成。\n");
  await writeFile(path.join(project, "artifacts/02-brief.md"), "# Brief\n\n完成。\n");
  await writeFile(path.join(project, "artifacts/03-outline.md"), "# 大纲\n\n完成。\n");
  await writeFile(
    path.join(project, "artifacts/04-article.md"),
    "---\ntitle: 确认矩阵\nauthor: DxC\ndigest: 确认矩阵摘要\n---\n\n# 正文\n\n## 唯一章节\n\n完成。\n",
  );
  await writeFile(
    path.join(project, "artifacts/05-titles.md"),
    "---\nselectedTitle: 确认矩阵\n---\n\n# 标题候选\n",
  );
  await writeFile(
    path.join(project, "artifacts/07-quality-review.md"),
    "---\nverdict: pass\n---\n\n# 审校通过\n",
  );
  const current = await workflow.next({ projectId });
  if (stage === "visual-plan") {
    const context = await workflow.next({ workItemId: current.data.workItem.workItemId });
    const sectionId = context.data.workItem.sections![0]!.sectionId;
    await writeFile(
      context.data.workItem.resources!.output.path,
      `---\ncover:\n  purpose: 核心冲突\ninline:\n  - sectionId: ${sectionId}\n    purpose: 解释唯一章节\n---\n`,
    );
    const generation = await workflow.complete(current.data.workItem.workItemId);
    if (generation.data.workItem.nextAction.type !== "generate-assets") {
      throw new Error("expected visual asset generation");
    }
    for (const asset of generation.data.workItem.nextAction.assets) {
      await writeAssignedImageFixture(asset);
    }
    return {
      completedWorkItemId: generation.data.workItem.workItemId,
      result: await workflow.complete(generation.data.workItem.workItemId),
    };
  }
  if (stage === "article") {
    const review = await workflow.complete(current.data.workItem.workItemId);
    return {
      completedWorkItemId: review.data.workItem.workItemId,
      result: await passArticleReview(workflow, review),
    };
  }
  return {
    completedWorkItemId: current.data.workItem.workItemId,
    result: await workflow.complete(current.data.workItem.workItemId),
  };
}

describe("dxc workflow", () => {
  it("returns the versioned article review contract and prefilled current article hash", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-review-contract-"));
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    try {
      const initial = await workflow.start({
        directory: project,
        from: "article",
        title: "正文审校合同",
      });
      await writeArticleInputs(project);
      await writeArticleOutputForMatrix(project);
      const current = await workflow.next({ projectId: initial.data.project.projectId });
      const review = await workflow.complete(current.data.workItem.workItemId);
      expect(review.data.workItem.nextAction.type).toBe("review-article");
      if (review.data.workItem.nextAction.type !== "review-article") {
        throw new Error("expected article review");
      }
      const contract = review.data.workItem.nextAction.reviewContract;
      expect(contract.checklistVersion).toBe(CONTENT_ANTI_AI_REVIEW_VERSION);
      expect(contract.requiredReviewerMode).toBe("independent-clean-context");
      expect(contract.groups.map((group) => group.groupId)).toEqual([
        "existing-structure-pass",
        "existing-language-pass",
        "reported-twelve",
        "whole-article-regression",
      ]);
      expect(contract.groups[2]?.checkIds).toHaveLength(12);
      expect(contract.articleSha256).toMatch(/^[a-f0-9]{64}$/u);
      const scaffold = JSON.parse(await readFile(contract.receipt.path, "utf8")) as {
        checks: Array<{
          action?: string;
          checkId: string;
          finding: string;
          location: string;
          status: string;
        }>;
        reviewedArticleSha256: string;
        verdict: string;
      };
      expect(scaffold.reviewedArticleSha256).toBe(contract.articleSha256);
      for (const checkId of CONTENT_ANTI_AI_CHECK_IDS) {
        expect(scaffold.checks).toContainEqual(expect.objectContaining({ checkId }));
      }
      expect(scaffold.checks.every((check) => check.action === undefined)).toBe(true);
      await writeFile(
        contract.receipt.path,
        `${JSON.stringify({
          ...scaffold,
          checks: scaffold.checks.map((check) => ({
            checkId: check.checkId,
            finding: "已直接核对当前正文，未发现该项问题。",
            location: "全文或对应章节",
            status: "pass",
          })),
          verdict: "pass",
        })}\n`,
      );
      await expect(workflow.complete(review.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "confirm-stage" } } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects incomplete, blocked, or stale article review receipts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-review-receipt-"));
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    try {
      const initial = await workflow.start({
        directory: project,
        from: "article",
        title: "正文审校回执",
      });
      await writeArticleInputs(project);
      await writeArticleOutputForMatrix(project);
      const current = await workflow.next({ projectId: initial.data.project.projectId });
      const review = await workflow.complete(current.data.workItem.workItemId);
      if (review.data.workItem.nextAction.type !== "review-article") {
        throw new Error("expected article review");
      }
      const contract = review.data.workItem.nextAction.reviewContract;
      await writeFile(contract.receipt.path, '{"verdict":"pass"}\n');
      await expect(workflow.complete(review.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTICLE_REVIEW_INVALID",
        fields: { retryable: false },
      });
      const validReceipt = contentAntiAiReviewArtifactSchema.parse(
        JSON.parse(articleReviewReceiptSource(contract.articleSha256)),
      );
      for (const extra of [
        { reviewerMode: "independent-clean-context" },
        { reviewerMode: "independent-clean-context", other: true },
      ]) {
        await writeFile(contract.receipt.path, JSON.stringify({ ...validReceipt, ...extra }));
        await expect(workflow.complete(review.data.workItem.workItemId)).rejects.toMatchObject({
          code: "DXC_WORKFLOW_ARTICLE_REVIEW_INVALID",
          fields: {
            field: "reviewerMode",
            recovery: expect.stringContaining("执行要求") as unknown,
            retryable: false,
          },
        });
      }
      await writeFile(
        contract.receipt.path,
        JSON.stringify({
          ...validReceipt,
          checks: [
            { ...validReceipt.checks[0], status: "invalid" },
            ...validReceipt.checks.slice(1),
          ],
        }),
      );
      await expect(workflow.complete(review.data.workItem.workItemId)).rejects.toMatchObject({
        fields: { field: "checks.0.status" },
      });
      await writeFile(contract.receipt.path, articleReviewReceiptSource("0".repeat(64)));
      await expect(workflow.complete(review.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTICLE_REVIEW_STALE",
        fields: {
          field: "reviewedArticleSha256",
          retryable: false,
        },
      });
      await writeFile(
        contract.receipt.path,
        articleReviewReceiptSource(contract.articleSha256, "block"),
      );
      await expect(workflow.complete(review.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTICLE_REVIEW_BLOCKED",
        fields: { field: "checks", retryable: false },
      });
      await writeFile(
        path.join(project, "artifacts/04-article.md"),
        "---\ntitle: 阶段矩阵\nauthor: DxC\ndigest: 阶段矩阵摘要\n---\n\n# 正文\n\n## 唯一章节\n\n完成，并修复独立审校指出的问题。\n",
      );
      await expect(workflow.complete(review.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_STALE",
      });
      const rereview = await workflow.complete(current.data.workItem.workItemId);
      if (rereview.data.workItem.nextAction.type !== "review-article") {
        throw new Error("expected a new full review for the revised article");
      }
      expect(rereview.data.workItem.workItemId).not.toBe(review.data.workItem.workItemId);
      expect(rereview.data.workItem.nextAction.reviewContract.articleSha256).not.toBe(
        contract.articleSha256,
      );
      await writeFile(
        rereview.data.workItem.nextAction.reviewContract.receipt.path,
        articleReviewReceiptSource(rereview.data.workItem.nextAction.reviewContract.articleSha256),
      );
      await expect(workflow.complete(rereview.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "confirm-stage" } } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("repairs an owned article review receipt whose private file mode was widened", async () => {
    if (process.platform === "win32") {
      return;
    }
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-review-mode-"));
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    try {
      const initial = await workflow.start({
        directory: project,
        from: "article",
        title: "正文审校权限",
      });
      await writeArticleInputs(project);
      await writeArticleOutputForMatrix(project);
      const current = await workflow.next({ projectId: initial.data.project.projectId });
      const review = await workflow.complete(current.data.workItem.workItemId);
      if (review.data.workItem.nextAction.type !== "review-article") {
        throw new Error("expected article review");
      }
      const contract = review.data.workItem.nextAction.reviewContract;
      await writeFile(contract.receipt.path, articleReviewReceiptSource(contract.articleSha256));
      await chmod(contract.receipt.path, 0o644);

      await expect(workflow.complete(review.data.workItem.workItemId)).resolves.toMatchObject({
        ok: true,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each(["titles", "visual-plan", "quality-review", "delivery"] as const)(
    "rewinds a changed reviewed article from %s through a fresh full review",
    async (laterStage) => {
      const root = await mkdtemp(
        path.join(os.tmpdir(), `dxc-workflow-article-drift-${laterStage}-`),
      );
      const home = path.join(root, "home");
      const project = path.join(root, "article");
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
      try {
        await saveConfirmationPolicy(home, "review-every-stage");
        const initial = await workflow.start({
          directory: project,
          from: "article",
          title: `正文漂移-${laterStage}`,
        });
        await writeArticleInputs(project);
        await writeArticleOutputForMatrix(project);
        const production = await workflow.next({ projectId: initial.data.project.projectId });
        const firstReview = await workflow.complete(production.data.workItem.workItemId);
        const confirmation = await passArticleReview(workflow, firstReview);
        await workflow.complete(confirmation.data.workItem.workItemId, true);

        const later = await workflow.start({
          from: laterStage,
          projectId: initial.data.project.projectId,
        });
        expect(later.data.workItem.stage).toBe(laterStage);
        await writeFile(
          path.join(project, "artifacts/04-article.md"),
          `---\ntitle: 阶段矩阵\nauthor: DxC\ndigest: 阶段矩阵摘要\n---\n\n# 正文\n\n## 唯一章节\n\n在 ${laterStage} 阶段之后修改正文。\n`,
        );

        await expect(
          workflow.next({ workItemId: later.data.workItem.workItemId }),
        ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
        const rereview = await workflow.next({ projectId: initial.data.project.projectId });
        expect(rereview.data.workItem).toMatchObject({
          nextAction: { type: "review-article" },
          skill: "dxc-article-write",
          stage: "article",
        });
        const afterReview = await passArticleReview(workflow, rereview);
        expect(afterReview.data.workItem).toMatchObject({
          nextAction: { type: "run-stage" },
          stage: "titles",
        });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it("binds the returned stage context to the same work item snapshot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-context-binding-"));
    const home = path.join(root, "home");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await saveConfirmationPolicy(home, "review-every-stage");
      const started = await workflow.start({ title: "上下文绑定" });
      const result = await workflow.next({ workItemId: started.data.workItem.workItemId });
      const workItem = result.data.workItem;
      const encoded = workItem.workItemId.slice(4).split(".")[0]!;
      const payload = Buffer.from(encoded, "base64url");
      const hash = (value: string) => createHash("sha256").update(value).digest("hex");
      expect(payload.subarray(52, 84).toString("hex")).toBe(
        hash(JSON.stringify({ "long-lived-context": hash(JSON.stringify(workItem.context)) })),
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    ["guided", "confirm-stage"],
    ["review-every-stage", "confirm-stage"],
    ["auto-until-delivery", "run-stage"],
  ] as const)("applies the %s policy inside complete", async (policy, expectedAction) => {
    const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-policy-${policy}-`));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });

    try {
      await saveConfirmationPolicy(home, policy);
      const initial = await workflow.start({ directory: project, from: "article", title: policy });
      await writeArticleInputs(project);
      const started = await workflow.next({ projectId: initial.data.project.projectId });
      const context = await stageContext(workflow, started.data.workItem.workItemId);
      await writeFile(
        context.resources!.output.path,
        `---\ntitle: ${policy}\nauthor: DxC\ndigest: 确认策略测试\n---\n\n# 正文\n\n完成。\n`,
      );
      const review = await workflow.complete(started.data.workItem.workItemId);
      expect(review.data.workItem.nextAction.type).toBe("review-article");
      const completed = await passArticleReview(workflow, review);
      expect(completed.data.workItem.nextAction.type).toBe(expectedAction);
      expect(completed.data.workItem).not.toHaveProperty("confirmationPolicy");
      expect(completed.data.workItem).not.toHaveProperty("requiresConfirmation");
      if (expectedAction === "confirm-stage") {
        await expect(
          workflow.complete(completed.data.workItem.workItemId, true),
        ).resolves.toMatchObject({ data: { workItem: { stage: "titles" } } });
      } else {
        expect(completed.data.workItem.stage).toBe("titles");
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    ["guided", ["article", "titles", "visual-plan", "quality-review"]],
    [
      "review-every-stage",
      ["research", "brief", "outline", "article", "titles", "visual-plan", "quality-review"],
    ],
    ["auto-until-delivery", []],
  ] as const)(
    "applies the complete seven-stage %s confirmation matrix",
    async (policy, confirmed) => {
      const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-policy-matrix-${policy}-`));
      const home = path.join(root, "home");
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
      try {
        await saveConfirmationPolicy(home, policy);
        const confirmedStages = new Set<string>(confirmed);
        for (const stage of [
          "research",
          "brief",
          "outline",
          "article",
          "titles",
          "visual-plan",
          "quality-review",
        ] as const) {
          const project = path.join(root, stage);
          const started = await workflow.start({ directory: project, from: stage, title: stage });
          const completed = await completeValidStage(
            workflow,
            project,
            started.data.project.projectId,
            stage,
          );
          expect(completed.result.data.workItem.nextAction.type, `${policy}:${stage}`).toBe(
            confirmedStages.has(stage) ? "confirm-stage" : "run-stage",
          );
        }
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
    60_000,
  );

  it("revalidates a modified artifact from the same current confirmation work item", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-confirm-modify-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await saveConfirmationPolicy(home, "review-every-stage");
      const initial = await workflow.start({ directory: project, from: "article", title: "修改" });
      await writeArticleInputs(project);
      const current = await workflow.next({ projectId: initial.data.project.projectId });
      const production = await workflow.next({ workItemId: current.data.workItem.workItemId });
      await writeFile(
        production.data.workItem.resources!.output.path,
        "---\ntitle: 初稿\nauthor: DxC\ndigest: 修改前摘要\n---\n\n# 正文\n\n修改前。\n",
      );
      const firstReview = await workflow.complete(production.data.workItem.workItemId);
      const confirmation = await passArticleReview(workflow, firstReview);
      expect(confirmation.data.workItem.nextAction.type).toBe("confirm-stage");

      await writeFile(
        production.data.workItem.resources!.output.path,
        "---\ntitle: 修订稿\nauthor: DxC\ndigest: 修改后摘要\n---\n\n# 正文\n\n修改后。\n",
      );
      const revisedReview = await workflow.complete(confirmation.data.workItem.workItemId);
      expect(revisedReview.data.workItem.nextAction.type).toBe("review-article");
      expect(revisedReview.data.workItem.workItemId).not.toBe(
        confirmation.data.workItem.workItemId,
      );
      const revised = await passArticleReview(workflow, revisedReview);
      expect(revised.data.workItem.nextAction.type).toBe("confirm-stage");
      await expect(
        workflow.complete(revised.data.workItem.workItemId, true),
      ).resolves.toMatchObject({ data: { workItem: { stage: "titles" } } });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns a controlled revision choice for a blocked review and resumes linearly", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-review-revision-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await saveConfirmationPolicy(home, "review-every-stage");
      const initial = await workflow.start({
        directory: project,
        from: "quality-review",
        title: "审校返修",
      });
      await writeFile(path.join(project, "artifacts/01-research.md"), "# 研究\n\n完成。\n");
      await writeFile(path.join(project, "artifacts/02-brief.md"), "# Brief\n\n完成。\n");
      await writeFile(path.join(project, "artifacts/03-outline.md"), "# 大纲\n\n完成。\n");
      await writeFile(
        path.join(project, "artifacts/04-article.md"),
        "---\ntitle: 审校返修\nauthor: DxC\ndigest: 审校返修摘要\n---\n\n# 正文\n\n## 唯一章节\n\n待修改。\n",
      );
      await writeFile(
        path.join(project, "artifacts/05-titles.md"),
        "---\nselectedTitle: 审校返修\n---\n\n# 标题候选\n",
      );
      const current = await workflow.next({ projectId: initial.data.project.projectId });
      const production = await workflow.next({ workItemId: current.data.workItem.workItemId });
      await writeFile(
        production.data.workItem.resources!.output.path,
        "---\nverdict: block\n---\n\n# 审校结果\n\n正文论证需要修改。\n",
      );

      const selection = await workflow.complete(production.data.workItem.workItemId);
      expect(selection.data.workItem.nextAction).toMatchObject({
        purpose: "revision-stage",
        type: "select-revision",
      });
      if (selection.data.workItem.nextAction.type !== "select-revision") {
        throw new Error("expected select-revision action");
      }
      expect(selection.data.workItem.nextAction.choices.map((choice) => choice.label)).toEqual([
        "修改研究结果",
        "修改 Brief",
        "修改大纲",
        "修改正文",
        "修改标题",
        "修改图片和视觉结果",
      ]);
      const articleChoice = selection.data.workItem.nextAction.choices[3]!;
      expect(articleChoice.choiceId).toMatch(/^choice2_/u);
      expect(articleChoice.choiceId.length).toBeLessThan(120);
      const damagedWorkItemId = `${selection.data.workItem.workItemId.slice(0, -1)}${
        selection.data.workItem.workItemId.endsWith("0") ? "1" : "0"
      }`;
      await expect(
        workflow.revise(damagedWorkItemId, articleChoice.choiceId),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_INVALID" });
      await expect(
        workflow.revise(selection.data.workItem.workItemId, "choice2_bad"),
      ).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
        fields: { field: "choiceId", retryable: false },
      });
      await expect(
        workflow.revise(
          selection.data.workItem.workItemId,
          `choice2_${"A".repeat(97)}.${"a".repeat(32)}`,
        ),
      ).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
        fields: { field: "choiceId", retryable: false },
      });
      const [, encodedChoice = ""] =
        /^choice2_([^.]+)\.[a-f0-9]{32}$/u.exec(articleChoice.choiceId) ?? [];
      const invalidChoicePayload = Buffer.from(encodedChoice, "base64url");
      invalidChoicePayload[0] = 7;
      const invalidChoiceEncoded = invalidChoicePayload.toString("base64url");
      const invalidChoice = `choice2_${invalidChoiceEncoded}.${createHash("sha256")
        .update(invalidChoiceEncoded)
        .digest("hex")
        .slice(0, 32)}`;
      await expect(
        workflow.revise(selection.data.workItem.workItemId, invalidChoice),
      ).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
        fields: { field: "choiceId", retryable: false },
      });
      const revised = await workflow.revise(
        selection.data.workItem.workItemId,
        articleChoice.choiceId,
      );
      expect(revised.data.workItem).toMatchObject({
        nextAction: { type: "run-stage" },
        skill: "dxc-article-write",
        stage: "article",
      });

      await writeFile(
        revised.data.workItem.resources!.output.path,
        "---\ntitle: 审校返修\nauthor: DxC\ndigest: 审校返修摘要\n---\n\n# 正文\n\n## 唯一章节\n\n已经修改。\n",
      );
      const articleReview = await workflow.complete(revised.data.workItem.workItemId);
      const articleConfirmation = await passArticleReview(workflow, articleReview);
      await expect(
        workflow.complete(articleConfirmation.data.workItem.workItemId, true),
      ).resolves.toMatchObject({ data: { workItem: { stage: "titles" } } });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns opaque project revision choices after delivery completes and invalidates old work items", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-completed-revision-"));
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    try {
      const delivery = await workflow.start({
        directory: project,
        from: "delivery",
        title: "删除后返修",
      });
      const bindingFingerprint = "a".repeat(64);
      const confirmation = await workflow.issueDeliveryConfirmation(
        delivery.data.workItem.workItemId,
        bindingFingerprint,
        "2099-01-01T00:00:00.000Z",
      );
      const completed = await workflow.completeDelivery(
        confirmation.data.workItem.workItemId,
        bindingFingerprint,
        {
          intentId: "11111111-1111-4111-8111-111111111111",
          mediaId: "test-media-id",
        },
      );

      const selection = await workflow.completedRevision(completed.data.workItem.workItemId);
      expect(selection.data.workItem.nextAction).toMatchObject({
        purpose: "revision-stage",
        type: "select-revision",
      });
      if (selection.data.workItem.nextAction.type !== "select-revision") {
        throw new Error("expected completed project revision selection");
      }
      expect(selection.data.workItem.nextAction.choices.map((choice) => choice.label)).toEqual([
        "修改研究结果",
        "修改 Brief",
        "修改大纲",
        "修改正文",
        "修改标题",
        "修改图片和视觉结果",
      ]);
      expect(
        selection.data.workItem.nextAction.choices.every(
          (choice) => /^choice2_/u.test(choice.choiceId) && !choice.choiceId.includes("article"),
        ),
      ).toBe(true);

      const titleChoice = selection.data.workItem.nextAction.choices.find(
        (choice) => choice.label === "修改标题",
      );
      const revised = await workflow.revise(
        selection.data.workItem.workItemId,
        titleChoice!.choiceId,
      );
      expect(revised.data.workItem).toMatchObject({
        nextAction: { type: "run-stage" },
        skill: "dxc-title-write",
        stage: "titles",
      });
      await expect(
        workflow.next({ workItemId: completed.data.workItem.workItemId }),
      ).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_STALE",
      });
      await expect(
        workflow.revise(selection.data.workItem.workItemId, titleChoice!.choiceId),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects a revision choice after the review artifact changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-review-choice-stale-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const initial = await workflow.start({
        directory: project,
        from: "quality-review",
        title: "过期返修选项",
      });
      await writeFile(path.join(project, "artifacts/01-research.md"), "# 研究\n\n完成。\n");
      await writeFile(
        path.join(project, "artifacts/04-article.md"),
        "---\ntitle: 过期返修选项\nauthor: DxC\ndigest: 过期返修摘要\n---\n\n# 正文\n\n完成。\n",
      );
      await writeFile(
        path.join(project, "artifacts/05-titles.md"),
        "---\nselectedTitle: 过期返修选项\n---\n\n# 标题候选\n",
      );
      const current = await workflow.next({ projectId: initial.data.project.projectId });
      const production = await workflow.next({ workItemId: current.data.workItem.workItemId });
      const reviewPath = production.data.workItem.resources!.output.path;
      await writeFile(reviewPath, "---\nverdict: block\n---\n\n# 审校结果\n\n第一次审校。\n");
      const selection = await workflow.complete(production.data.workItem.workItemId);
      if (selection.data.workItem.nextAction.type !== "select-revision") {
        throw new Error("expected select-revision action");
      }
      const oldChoice = selection.data.workItem.nextAction.choices[0]!;
      await writeFile(reviewPath, "---\nverdict: block\n---\n\n# 审校结果\n\n第二次审校。\n");

      await expect(
        workflow.revise(selection.data.workItem.workItemId, oldChoice.choiceId),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps visual section bindings stable when article body text changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-review-stale-visual-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const initial = await workflow.start({
        directory: project,
        from: "visual-plan",
        title: "正文修改后的返修",
      });
      await writeFile(path.join(project, "artifacts/01-research.md"), "# 研究\n\n完成。\n");
      await writeFile(path.join(project, "artifacts/02-brief.md"), "# Brief\n\n完成。\n");
      await writeFile(path.join(project, "artifacts/03-outline.md"), "# 大纲\n\n完成。\n");
      const articlePath = path.join(project, "artifacts/04-article.md");
      await writeFile(
        articlePath,
        "---\ntitle: 正文修改后的返修\nauthor: DxC\ndigest: 返修摘要\n---\n\n# 正文\n\n## 唯一章节\n\n修改前。\n",
      );
      await writeFile(
        path.join(project, "artifacts/05-titles.md"),
        "---\nselectedTitle: 正文修改后的返修\n---\n\n# 标题候选\n",
      );
      const visualCurrent = await workflow.next({ projectId: initial.data.project.projectId });
      const visualProduction = await workflow.next({
        workItemId: visualCurrent.data.workItem.workItemId,
      });
      const oldSectionId = visualProduction.data.workItem.sections![0]!.sectionId;
      await writeFile(
        visualProduction.data.workItem.resources!.output.path,
        `---\ncover:\n  purpose: 核心冲突\ninline:\n  - sectionId: ${oldSectionId}\n    purpose: 解释唯一章节\n---\n`,
      );

      await workflow.start({
        from: "quality-review",
        projectId: initial.data.project.projectId,
      });
      await writeFile(
        articlePath,
        "---\ntitle: 正文修改后的返修\nauthor: DxC\ndigest: 返修摘要\n---\n\n# 正文\n\n## 唯一章节\n\n修改后，章节绑定应变化。\n",
      );
      const reviewCurrent = await workflow.next({ projectId: initial.data.project.projectId });
      const reviewProduction = await workflow.next({
        workItemId: reviewCurrent.data.workItem.workItemId,
      });
      await writeFile(
        reviewProduction.data.workItem.resources!.output.path,
        "---\nverdict: block\n---\n\n# 审校结果\n\n视觉方案需要随正文更新。\n",
      );

      await expect(
        workflow.complete(reviewProduction.data.workItem.workItemId),
      ).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "select-revision" } } },
      });

      await writeFile(
        reviewProduction.data.workItem.resources!.output.path,
        "---\nverdict: pass\n---\n\n# 审校结果\n\n错误地标记通过。\n",
      );
      const passAttempt = await workflow.next({ projectId: initial.data.project.projectId });
      await expect(workflow.complete(passAttempt.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "confirm-stage" } } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not let a production work item skip the CLI-issued confirmation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-confirmation-binding-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const initial = await workflow.start({ directory: project, from: "article", title: "确认" });
      await writeArticleInputs(project);
      const started = await workflow.next({ projectId: initial.data.project.projectId });
      const context = await stageContext(workflow, started.data.workItem.workItemId);
      await writeFile(
        context.resources!.output.path,
        "---\ntitle: 确认\nauthor: DxC\ndigest: 确认摘要\n---\n\n# 正文\n\n完成。\n",
      );
      await expect(workflow.complete(started.data.workItem.workItemId, true)).rejects.toMatchObject(
        { code: "DXC_WORKFLOW_CONFIRMATION_REQUIRED" },
      );
      expect(
        (await workflow.next({ projectId: started.data.project.projectId })).data.workItem.stage,
      ).toBe("article");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    ["title", "题".repeat(33), "标题为 33/32"],
    ["author", "作".repeat(9), "作者为 9/8"],
    ["digest", "摘".repeat(121), "摘要为 121/120"],
  ] as const)("rejects an overlong WeChat %s", async (field, value, message) => {
    const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-article-${field}-`));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const initial = await workflow.start({ directory: project, from: "article", title: "边界" });
      await writeArticleInputs(project);
      const started = await workflow.next({ projectId: initial.data.project.projectId });
      const context = await stageContext(workflow, started.data.workItem.workItemId);
      const metadata = {
        title: field === "title" ? value : "字段边界",
        author: field === "author" ? value : "DxC",
        digest: field === "digest" ? value : "字段边界摘要",
      };
      await writeFile(
        context.resources!.output.path,
        `---\ntitle: ${metadata.title}\nauthor: ${metadata.author}\ndigest: ${metadata.digest}\n---\n\n# 正文\n\n可发布正文。\n`,
      );
      const failure = await workflow
        .complete(started.data.workItem.workItemId)
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "DXC_WORKFLOW_ARTICLE_FIELD_INVALID" });
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error) {
        expect(failure.message).toContain(message);
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("starts a new or existing project at any requested domain stage", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-from-stage-"));
    const home = path.join(root, "home");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      for (const stage of [
        "research",
        "brief",
        "outline",
        "article",
        "titles",
        "visual-plan",
        "quality-review",
        "delivery",
      ] as const) {
        const started = await workflow.start({
          directory: path.join(root, stage),
          from: stage,
          title: `从 ${stage} 开始`,
        });
        expect(started.data.workItem).toMatchObject({ stage });
      }
      const project = path.join(root, "existing-article");
      const first = await workflow.start({ directory: project, from: "article", title: "已有" });
      await writeFile(path.join(project, "artifacts/03-outline.md"), "# 已有大纲\n");
      const visual = await workflow.start({
        from: "visual-plan",
        projectId: first.data.project.projectId,
      });
      expect(visual.data.workItem.stage).toBe("visual-plan");
      expect(await readFile(path.join(project, "artifacts/03-outline.md"), "utf8")).toBe(
        "# 已有大纲\n",
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("lists registered projects with their current domain stage", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-list-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      await workflow.start({ directory: project, from: "titles", title: "标题阶段" });
      await expect(workflow.listProjects()).resolves.toMatchObject({
        data: {
          projects: [
            {
              availability: { available: true },
              done: false,
              step: "titles",
              title: "标题阶段",
            },
          ],
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("serializes concurrent project registration without losing index entries", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-project-concurrent-"));
    const home = path.join(root, "home");
    let sequence = 0;
    const projects = new ProjectCli({
      currentDirectory: root,
      homeDirectory: home,
      randomUUID: () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, "0")}`,
    });
    try {
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          projects.initialize(path.join(root, `project-${index}`), `项目 ${index}`),
        ),
      );
      expect(await projects.list()).toHaveLength(20);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("allows only one overlapping confirmation to advance the workflow", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-confirm-concurrent-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await saveConfirmationPolicy(home, "review-every-stage");
      const started = await workflow.start({ directory: project, from: "article", title: "并发" });
      await writeArticleInputs(project);
      await writeArticleOutputForMatrix(project);
      const current = await workflow.next({ projectId: started.data.project.projectId });
      const review = await workflow.complete(current.data.workItem.workItemId);
      const production = await passArticleReview(workflow, review);
      expect(production.data.workItem.nextAction.type).toBe("confirm-stage");

      const outcomes = await Promise.allSettled([
        workflow.complete(production.data.workItem.workItemId, true),
        workflow.complete(production.data.workItem.workItemId, true),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const rejected = outcomes.find((outcome) => outcome.status === "rejected");
      expect(rejected).toBeDefined();
      if (rejected?.status !== "rejected") {
        throw new Error("expected one rejected confirmation");
      }
      expect(rejected.reason).toMatchObject({
        code: "DXC_WORKFLOW_BUSY",
        details: { activeOperation: "confirming-stage" },
        fields: { retryAllowed: false, retryable: false },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not expose an unrecognized lock operation to the host", () => {
    const error = workflowBusyError(
      new LocalStateError("busy", {
        activeOperation: "unlink-lock-file",
        activeSince: "2026-08-30T02:20:31.000Z",
        invocationId: "152720fb-927c-48af-a22e-a8abac88de7c",
      }),
    );

    expect(error).toMatchObject({
      code: "DXC_WORKFLOW_BUSY",
      details: {
        activeOperation: "workflow-operation",
        activeSince: "2026-08-30T02:20:31.000Z",
      },
      fields: { retryAllowed: false, retryable: false },
    });
    expect(error.message).not.toContain("unlink-lock-file");
  });

  it("isolates a corrupted workflow state in project overview", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-project-corrupt-"));
    const home = path.join(root, "home");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const healthy = await workflow.start({
        directory: path.join(root, "healthy"),
        title: "正常项目",
      });
      const broken = await workflow.start({
        directory: path.join(root, "broken"),
        title: "损坏项目",
      });
      await writeFile(path.join(root, "broken", ".dxc", "workflow.json"), "{bad json");
      const result = await workflow.listProjects();
      expect(
        result.data.projects.find(
          (project) => project.projectId === healthy.data.project.projectId,
        ),
      ).toMatchObject({ availability: { available: true } });
      expect(
        result.data.projects.find((project) => project.projectId === broken.data.project.projectId),
      ).toMatchObject({ availability: { available: false, reason: "project-invalid" } });
      expect(JSON.stringify(result)).not.toContain(root);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps project overview read-only when an indexed project has no workflow state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-list-read-only-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const indexedAt = new Date("2026-08-10T01:00:00.000Z");
    const projects = new ProjectCli({
      currentDirectory: root,
      homeDirectory: home,
      now: () => indexedAt,
    });
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: home,
      now: () => new Date("2026-08-10T02:00:00.000Z"),
      projects,
    });
    try {
      await mkdir(home, { recursive: true });
      await projects.initialize(project, "只读总览");
      await expect(workflow.listProjects()).resolves.toMatchObject({
        data: { projects: [{ step: "research", updatedAt: indexedAt.toISOString() }] },
      });
      await expect(
        readFile(path.join(project, ".dxc/workflow.json"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps a single cursor and trusts completed upstream stages", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-simple-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const research = await workflow.start({ directory: project, title: "简单工作流" });
      const researchContext = await stageContext(workflow, research.data.workItem.workItemId);
      await writeFile(researchContext.resources!.output.path, "# 研究\n\n完成。\n");
      const brief = await workflow.complete(research.data.workItem.workItemId);
      expect(brief.data.workItem.stage).toBe("brief");
      await unlink(path.join(project, "artifacts/01-research.md"));
      const currentBrief = await workflow.next({ projectId: brief.data.project.projectId });
      const briefContext = await stageContext(workflow, currentBrief.data.workItem.workItemId);
      expect(briefContext.resources!.inputs["research"]).toEqual({ availability: "missing" });
      expect(
        JSON.parse(await readFile(path.join(project, ".dxc/workflow.json"), "utf8")),
      ).toMatchObject({ lastCompletedStep: "research", version: 1 });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps long-term asset changes outside the article cursor and pending confirmation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-long-term-isolation-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await saveConfirmationPolicy(home, "guided");
      const started = await workflow.start({ directory: project, from: "article", title: "隔离" });
      await writeArticleInputs(project);
      const current = await workflow.next({ projectId: started.data.project.projectId });
      await writeArticleOutputForMatrix(project);
      const review = await workflow.complete(current.data.workItem.workItemId);
      const confirmation = await passArticleReview(workflow, review);
      expect(confirmation.data.workItem.nextAction.type).toBe("confirm-stage");
      const statePath = path.join(project, ".dxc", "workflow.json");
      const before = await readFile(statePath, "utf8");

      await new ContentMemoryCli({
        currentDirectory: root,
        homeDirectory: home,
        randomUUID: () => "33333333-3333-4333-8333-333333333333",
      }).add({
        content: "这条全局写作偏好不应推进文章游标。",
        kind: "writing-preference",
        scope: "global",
      });

      expect(await readFile(statePath, "utf8")).toBe(before);
      await expect(
        workflow.next({ workItemId: confirmation.data.workItem.workItemId }),
      ).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "confirm-stage" }, stage: "article" } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reports missing named required inputs before advancing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-required-input-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const started = await workflow.start({ directory: project, from: "titles", title: "缺输入" });
      const context = await stageContext(workflow, started.data.workItem.workItemId);
      await writeFile(context.resources!.output.path, "---\nselectedTitle: 缺输入\n---\n");
      await expect(workflow.complete(started.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_INPUT_MISSING",
        details: { input: "article", stage: "titles" },
        fields: {
          actual: "missing",
          expected: "当前 titles 阶段所需的 article 输入",
          field: "article",
          recovery: "请先补齐 article；完成后再由用户明确要求继续当前阶段。",
          retryable: false,
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    "research",
    "brief",
    "outline",
    "article",
    "titles",
    "visual-plan",
    "quality-review",
  ] as const)("keeps %s at the current stage for invalid or missing output", async (stage) => {
    const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-invalid-${stage}-`));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const started = await workflow.start({ directory: project, from: stage, title: stage });
      await completeValidStageInputs(project);
      const current = await workflow.next({ projectId: started.data.project.projectId });
      const context = await stageContext(workflow, current.data.workItem.workItemId);
      await writeFile(context.resources!.output.path, "---\ndxcScaffold: true\n---\n");
      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTIFACT_INVALID",
      });
      await unlink(context.resources!.output.path);
      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTIFACT_MISSING",
      });
      expect(
        (await workflow.next({ projectId: started.data.project.projectId })).data.workItem.stage,
      ).toBe(stage);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reports the exact unknown article frontmatter field and keeps the production work item reusable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-article-frontmatter-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const started = await workflow.start({ directory: project, from: "article", title: "字段" });
      await writeArticleInputs(project);
      const current = await workflow.next({ projectId: started.data.project.projectId });
      const context = await stageContext(workflow, current.data.workItem.workItemId);
      await writeFile(
        context.resources!.output.path,
        "---\ntitle: 字段\nauthor: DxC\ndxcScaffold: false\n---\n\n正文。\n",
      );

      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTICLE_FRONTMATTER_INVALID",
        fields: {
          actual: "dxcScaffold",
          field: "frontmatter",
          retryable: false,
        },
      });

      await writeFile(
        context.resources!.output.path,
        "---\ntitle: 字段\nauthor: DxC\ndigest: 字段诊断回归\n---\n\n正文。\n",
      );
      await expect(workflow.complete(current.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "review-article" } } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reports the actual selected title length and limit", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-title-length-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const started = await workflow.start({ directory: project, from: "titles", title: "标题" });
      await completeValidStageInputs(project);
      const current = await workflow.next({ projectId: started.data.project.projectId });
      const context = await stageContext(workflow, current.data.workItem.workItemId);
      await writeFile(
        context.resources!.output.path,
        `---\nselectedTitle: ${"题".repeat(33)}\n---\n\n# 标题候选\n`,
      );

      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_TITLE_FIELD_INVALID",
        fields: {
          actual: "33",
          expected: "不超过 32 个 Unicode 字符",
          field: "selectedTitle",
          retryable: false,
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not tell the host to delete a missing required article field", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-article-required-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const started = await workflow.start({ directory: project, from: "article", title: "必填" });
      await writeArticleInputs(project);
      const current = await workflow.next({ projectId: started.data.project.projectId });
      const context = await stageContext(workflow, current.data.workItem.workItemId);
      await writeFile(
        context.resources!.output.path,
        "---\ntitle: 必填\ndigest: 字段诊断回归\n---\n\n正文。\n",
      );

      let failure: unknown;
      try {
        await workflow.complete(current.data.workItem.workItemId);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(WorkflowCliError);
      if (!(failure instanceof WorkflowCliError)) {
        throw new Error("expected WorkflowCliError");
      }
      expect(failure.code).toBe("DXC_WORKFLOW_ARTICLE_FRONTMATTER_INVALID");
      expect(failure.fields?.["actual"]).toBe("author");
      expect(failure.fields?.["recovery"]).toContain("补齐或修正");
      expect(failure.fields?.["recovery"]).not.toContain("删除");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("blocks unverified adopted quote text at the article boundary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-boundary-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const quote = "这句话尚未取得逐字使用许可。".repeat(45);
      const knowledgeRef = `kr1_A.${"a".repeat(32)}`;
      await mkdir(home, { recursive: true });
      const started = await workflow.start({ directory: project, from: "article", title: "引语" });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "待核验金句",
              snippet: `${[...quote].slice(0, 359).join("")}…`,
              sourceType: "quote",
              verbatimUse: "needs-verification",
            },
          ],
          quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      const reentered = await workflow.start({
        from: "article",
        projectId: started.data.project.projectId,
      });
      await writeFile(
        path.join(project, "artifacts", "04-article.md"),
        `---\ntitle: 引语\nauthor: DxC\ndigest: 引语边界\n---\n\n${quote}\n`,
      );
      await expect(workflow.complete(reentered.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("fails closed when legacy project context contains a forbidden adopted quote", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-forbidden-quote-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await mkdir(home, { recursive: true });
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "禁止采用",
      });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc/context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef: `kr1_A.${"9".repeat(32)}`,
              label: "历史禁止项",
              snippet: "该项只允许人工查看",
              sourceType: "quote",
              verbatimUse: "do-not-use-verbatim",
            },
          ],
          quoteVerbatimGuards: [],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );

      await expect(
        workflow.start({ from: "article", projectId: started.data.project.projectId }),
      ).rejects.toMatchObject({
        code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
        fields: {
          actual: "do-not-use-verbatim",
          field: "adoptedKnowledge.verbatimUse",
          retryable: false,
        },
      });
      const repairPreview = await workflow.repairForbiddenKnowledge(
        started.data.workItem.workItemId,
        false,
      );
      expect(repairPreview.data.workItem.nextAction).toMatchObject({
        items: [{ label: "历史禁止项" }],
        type: "confirm-knowledge-repair",
      });
      const contextPath = path.join(project, ".dxc/context.json");
      const changedContext = JSON.parse(await readFile(contextPath, "utf8")) as {
        adoptedKnowledge: unknown[];
      };
      changedContext.adoptedKnowledge.push({
        attribution: "另一位作者",
        knowledgeRef: `kr1_A.${"6".repeat(32)}`,
        label: "后来新增的禁止项",
        snippet: "同样只供人工查看",
        sourceType: "quote",
        verbatimUse: "do-not-use-verbatim",
      });
      await writeFile(contextPath, `${JSON.stringify(changedContext)}\n`, { mode: 0o600 });
      await expect(
        workflow.repairForbiddenKnowledge(repairPreview.data.workItem.workItemId, true),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE", fields: { retryable: false } });
      expect(
        (JSON.parse(await readFile(contextPath, "utf8")) as { adoptedKnowledge: unknown[] })
          .adoptedKnowledge,
      ).toHaveLength(2);
      const refreshedRepair = await workflow.repairForbiddenKnowledge(
        repairPreview.data.workItem.workItemId,
        false,
      );
      expect(refreshedRepair.data.workItem.nextAction).toMatchObject({
        items: [{ label: "历史禁止项" }, { label: "后来新增的禁止项" }],
        type: "confirm-knowledge-repair",
      });
      const repaired = await workflow.repairForbiddenKnowledge(
        refreshedRepair.data.workItem.workItemId,
        true,
      );
      expect(repaired.data.workItem.stage).toBe("article");
      expect(JSON.parse(await readFile(contextPath, "utf8"))).toMatchObject({
        adoptedKnowledge: [],
        quoteVerbatimGuards: [],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refuses a partial forbidden-knowledge repair when quote guards are independently damaged", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-repair-damaged-"));
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    try {
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "拒绝部分修复",
      });
      const contextPath = path.join(project, ".dxc/context.json");
      const damaged = `${JSON.stringify({
        adoptedKnowledge: [
          {
            attribution: "第三方作者",
            knowledgeRef: `kr1_A.${"5".repeat(32)}`,
            label: "禁止项",
            snippet: "只供人工查看",
            sourceType: "quote",
            verbatimUse: "do-not-use-verbatim",
          },
        ],
        quoteVerbatimGuards: { damaged: true },
        schemaVersion: "1",
      })}\n`;
      await writeFile(contextPath, damaged, { mode: 0o600 });

      await expect(
        workflow.repairForbiddenKnowledge(started.data.workItem.workItemId, false),
      ).rejects.toMatchObject({ code: "DXC_WORKFLOW_STATE_INVALID" });
      expect(await readFile(contextPath, "utf8")).toBe(damaged);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns the normal current work item when a confirmed repair no longer has forbidden items", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-repair-empty-"));
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    try {
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "修复范围已归零",
      });
      const contextPath = path.join(project, ".dxc/context.json");
      await writeFile(
        contextPath,
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef: `kr1_A.${"7".repeat(32)}`,
              label: "已被其他动作移除的禁止项",
              snippet: "只供人工查看",
              sourceType: "quote",
              verbatimUse: "do-not-use-verbatim",
            },
          ],
          quoteVerbatimGuards: [],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      const preview = await workflow.repairForbiddenKnowledge(
        started.data.workItem.workItemId,
        false,
      );
      const currentContext = `${JSON.stringify({
        adoptedKnowledge: [],
        quoteVerbatimGuards: [],
        schemaVersion: "1",
      })}\n`;
      await writeFile(contextPath, currentContext, { mode: 0o600 });

      let stale: unknown;
      try {
        await workflow.repairForbiddenKnowledge(preview.data.workItem.workItemId, true);
      } catch (error) {
        stale = error;
      }
      expect(stale).toBeInstanceOf(WorkflowCliError);
      if (!(stale instanceof WorkflowCliError)) {
        throw new Error("expected stale repair work item");
      }
      expect(stale).toMatchObject({
        code: "DXC_WORK_ITEM_STALE",
        fields: { retryable: false },
      });
      expect(await readFile(contextPath, "utf8")).toBe(currentContext);
      const expected = stale.fields?.["expected"];
      expect(expected).toMatch(/^wi2_/u);
      if (typeof expected !== "string") {
        throw new Error("expected current work item");
      }
      const current = await workflow.next({ workItemId: expected });
      expect(current.data.workItem).toMatchObject({
        stage: "article",
        nextAction: { type: "run-stage" },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    [1, "\u034f"],
    [7, "\u17b4"],
    [9, "\u3164"],
  ] as const)(
    "blocks an unaligned 24-character quote fragment at offset %s despite an invisible character",
    async (offset, invisible) => {
      const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-quote-window-${offset}-`));
      const home = path.join(root, "home");
      const project = path.join(root, "article");
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
      try {
        const quote = Array.from({ length: 64 }, (_, index) =>
          String.fromCodePoint(0x4e00 + index),
        ).join("");
        const knowledgeRef = `kr1_A.${String(offset).repeat(32)}`;
        await mkdir(home, { recursive: true });
        const started = await workflow.start({
          directory: project,
          from: "article",
          title: "片段保护",
        });
        await writeArticleInputs(project);
        await writeFile(
          path.join(project, ".dxc", "context.json"),
          `${JSON.stringify({
            adoptedKnowledge: [
              {
                attribution: "第三方作者",
                knowledgeRef,
                label: "待核验长句",
                snippet: quote,
                sourceType: "quote",
                verbatimUse: "needs-verification",
              },
            ],
            quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
            schemaVersion: "1",
          })}\n`,
          { mode: 0o600 },
        );
        const copied = [...quote].slice(offset, offset + 24);
        copied.splice(6, 0, invisible);
        await writeFile(
          path.join(project, "artifacts", "04-article.md"),
          `---\ntitle: 片段保护\nauthor: DxC\ndigest: 不可见字符回归\n---\n\n${copied.join("")}\n`,
        );
        const current = await workflow.next({ projectId: started.data.project.projectId });
        await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
          code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
        });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    [24, 0],
    [40, 8],
    [41, 9],
  ] as const)(
    "blocks a 24-character window at offset %s/%s for boundary-sized quotes",
    async (length, offset) => {
      const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-quote-${length}-`));
      const home = path.join(root, "home");
      const project = path.join(root, "article");
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
      try {
        const quote = Array.from({ length }, (_, index) =>
          String.fromCodePoint(0x7000 + index),
        ).join("");
        const knowledgeRef = `kr1_A.${String(length % 10).repeat(32)}`;
        await mkdir(home, { recursive: true });
        const started = await workflow.start({
          directory: project,
          from: "article",
          title: "窗口边界",
        });
        await writeArticleInputs(project);
        await writeFile(
          path.join(project, ".dxc", "context.json"),
          `${JSON.stringify({
            adoptedKnowledge: [
              {
                attribution: "第三方作者",
                knowledgeRef,
                label: `${length} 字待核验句`,
                snippet: quote,
                sourceType: "quote",
                verbatimUse: "needs-verification",
              },
            ],
            quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
            schemaVersion: "1",
          })}\n`,
          { mode: 0o600 },
        );
        await writeFile(
          path.join(project, "artifacts", "04-article.md"),
          `---\ntitle: 窗口边界\nauthor: DxC\ndigest: 窗口边界回归\n---\n\n${[...quote]
            .slice(offset, offset + 24)
            .join("")}\n`,
        );
        const current = await workflow.next({ projectId: started.data.project.projectId });
        await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
          code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
        });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    "任何进入文章的**原句**都必须先经过来源核验",
    "任何进入文章的[原句](https://example.com)都必须先经过来源核验",
    "任何进入文章的`原句`都必须先经过来源核验",
  ])("blocks reader-visible unverified quote text across Markdown syntax: %s", async (body) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-markdown-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const quote = "任何进入文章的原句都必须先经过来源核验";
      const knowledgeRef = `kr1_A.${"d".repeat(32)}`;
      await mkdir(home, { recursive: true });
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "格式保护",
      });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "格式化待核验句",
              snippet: quote,
              sourceType: "quote",
              verbatimUse: "needs-verification",
            },
          ],
          quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      await writeFile(
        path.join(project, "artifacts", "04-article.md"),
        `---\ntitle: 格式保护\nauthor: DxC\ndigest: Markdown 格式回归\n---\n\n${body}\n`,
      );
      const current = await workflow.next({ projectId: started.data.project.projectId });
      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    "任何进入文章的原&#x53E5;都必须先经过来源核验",
    "任何进入文章的<em>原句</em>都必须先经过来源核验",
  ])("does not decode or remove reader-visible literal syntax: %s", async (body) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-literal-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const quote = "任何进入文章的原句都必须先经过来源核验";
      const knowledgeRef = `kr1_A.${"e".repeat(32)}`;
      await mkdir(home, { recursive: true });
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "字面语法",
      });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "字面语法待核验句",
              snippet: quote,
              sourceType: "quote",
              verbatimUse: "needs-verification",
            },
          ],
          quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      await writeFile(
        path.join(project, "artifacts", "04-article.md"),
        `---\ntitle: 字面语法\nauthor: DxC\ndigest: 字面语法负例\n---\n\n${body}\n`,
      );
      const current = await workflow.next({ projectId: started.data.project.projectId });
      await expect(workflow.complete(current.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "review-article" } } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    ["ABCDEFGHIJKLMNOPQRSTUVWX", "[参考](https://example.com/ABCDEFGHIJKLMNOPQRSTUVWX)"],
    ["内容：等待人工核验", "| 项目 | 内容 |\n| --- | --- |\n| 状态 | 等待人工核验 |"],
    ["☐等待人工核验", "- [ ] 等待人工核验"],
  ] as const)(
    "blocks unverified text introduced by the final renderer: %s",
    async (quote, body) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-rendered-"));
      const home = path.join(root, "home");
      const project = path.join(root, "article");
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
      try {
        const knowledgeRef = `kr1_A.${"f".repeat(32)}`;
        await mkdir(home, { recursive: true });
        const started = await workflow.start({
          directory: project,
          from: "article",
          title: "渲染可见文本",
        });
        await writeArticleInputs(project);
        await writeFile(
          path.join(project, ".dxc", "context.json"),
          `${JSON.stringify({
            adoptedKnowledge: [
              {
                attribution: "第三方作者",
                knowledgeRef,
                label: "渲染后待核验句",
                snippet: quote,
                sourceType: "quote",
                verbatimUse: "needs-verification",
              },
            ],
            quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
            schemaVersion: "1",
          })}\n`,
          { mode: 0o600 },
        );
        await writeFile(
          path.join(project, "artifacts", "04-article.md"),
          `---\ntitle: 渲染可见文本\nauthor: DxC\ndigest: 最终渲染边界\n---\n\n${body}\n`,
        );
        const current = await workflow.next({ projectId: started.data.project.projectId });
        await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
          code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
        });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it("blocks a long partial copy assembled from short sentences", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-short-sentences-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const sentences = [
        "甲乙丙丁戊己庚",
        "辛壬癸甲乙丙丁",
        "戊己庚辛壬癸甲",
        "乙丙丁戊己庚辛",
        "壬癸甲乙丙丁戊",
      ];
      const quote = `${sentences.join("。")}。`;
      const knowledgeRef = `kr1_A.${"1".repeat(32)}`;
      await mkdir(home, { recursive: true });
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "短句拼接",
      });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "多段短句",
              snippet: quote,
              sourceType: "quote",
              verbatimUse: "needs-verification",
            },
          ],
          quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      await writeFile(
        path.join(project, "artifacts", "04-article.md"),
        `---\ntitle: 短句拼接\nauthor: DxC\ndigest: 全局窗口回归\n---\n\n${sentences
          .slice(0, 4)
          .join("。")}。\n`,
      );
      const current = await workflow.next({ projectId: started.data.project.projectId });
      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    ["article", "digest"],
    ["article", "author"],
    ["titles", "title"],
    ["quality-review", "title"],
  ] as const)(
    "blocks unverified quote text in the final %s field at the %s boundary",
    async (stage, field) => {
      const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-quote-field-${stage}-`));
      const home = path.join(root, "home");
      const project = path.join(root, "article");
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
      try {
        const quote = "作者也需核验";
        const knowledgeRef = `kr1_A.${"2".repeat(32)}`;
        await mkdir(home, { recursive: true });
        const started = await workflow.start({
          directory: project,
          from: stage,
          title: "读者字段",
        });
        await writeArticleInputs(project);
        await writeFile(
          path.join(project, ".dxc", "context.json"),
          `${JSON.stringify({
            adoptedKnowledge: [
              {
                attribution: "第三方作者",
                knowledgeRef,
                label: "读者字段待核验句",
                snippet: quote,
                sourceType: "quote",
                verbatimUse: "needs-verification",
              },
            ],
            quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
            schemaVersion: "1",
          })}\n`,
          { mode: 0o600 },
        );
        await writeFile(
          path.join(project, "artifacts", "04-article.md"),
          `---\ntitle: 安全标题\nauthor: ${field === "author" ? quote : "DxC"}\ndigest: ${
            field === "digest" ? quote : "安全摘要"
          }\n---\n\n# 安全正文\n\n不复现待核验原句。\n`,
        );
        await writeFile(
          path.join(project, "artifacts", "05-titles.md"),
          `---\nselectedTitle: ${field === "title" ? quote : "安全标题"}\n---\n\n# 标题候选\n`,
        );
        await writeFile(
          path.join(project, "artifacts", "07-quality-review.md"),
          "---\nverdict: pass\n---\n\n# 审校通过\n",
        );
        const current = await workflow.next({ projectId: started.data.project.projectId });
        await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
          code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
        });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it("keeps maximum legal near-match quote input bounded", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-performance-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      const quotes = Array.from({ length: 20 }, (_, quoteIndex) => {
        let state = quoteIndex + 1;
        return Array.from({ length: 2_000 }, () => {
          state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
          return alphabet[state % alphabet.length]!;
        }).join("");
      });
      const adoptedKnowledge = quotes.map((_, index) => ({
        attribution: "第三方作者",
        knowledgeRef: `kr1_A.${index.toString(16).padStart(32, "0")}`,
        label: `待核验长句 ${index}`,
        snippet: "待核验",
        sourceType: "quote" as const,
        verbatimUse: "needs-verification" as const,
      }));
      await mkdir(home, { recursive: true });
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "最大边界",
      });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge,
          quoteVerbatimGuards: adoptedKnowledge.map((item, index) => ({
            knowledgeRef: item.knowledgeRef,
            text: quotes[index],
          })),
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      const prefix =
        "---\ntitle: 最大边界\nauthor: DxC\ndigest: 最大合法 near-match 性能回归\n---\n\n";
      const unit = `${quotes[0]!.slice(0, 23)}~`;
      const paragraph = `${unit.repeat(170)}\n\n`;
      const repeatCount = Math.floor(
        (5 * 1024 * 1024 - Buffer.byteLength(prefix, "utf8") - 1) /
          Buffer.byteLength(paragraph, "utf8"),
      );
      await writeFile(
        path.join(project, "artifacts", "04-article.md"),
        `${prefix}${paragraph.repeat(repeatCount)}\n`,
      );
      const current = await workflow.next({ projectId: started.data.project.projectId });
      const startedAt = performance.now();
      await expect(workflow.complete(current.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "review-article" } } },
      });
      expect(performance.now() - startedAt).toBeLessThan(8_000);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 15_000);

  it("does not treat a short common fragment as verbatim use of a longer quote", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-short-fragment-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const quote = "AI。任何进入文章的原句都应先核验。";
      const knowledgeRef = `kr1_A.${"c".repeat(32)}`;
      await mkdir(home, { recursive: true });
      const started = await workflow.start({ directory: project, from: "article", title: "短句" });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "包含常用词的待核验金句",
              snippet: quote,
              sourceType: "quote",
              verbatimUse: "needs-verification",
            },
          ],
          quoteVerbatimGuards: [{ knowledgeRef, text: quote }],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      await writeFile(
        path.join(project, "artifacts", "04-article.md"),
        "---\ntitle: 短句\nauthor: DxC\ndigest: 避免误拦截\n---\n\nAI 正在改变软件工作流。\n",
      );
      const current = await workflow.next({ projectId: started.data.project.projectId });
      await expect(workflow.complete(current.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "review-article" } } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("fails closed when a legacy unverified quote has no complete guard", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-quote-legacy-"));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      const knowledgeRef = `kr1_A.${"b".repeat(32)}`;
      await mkdir(home, { recursive: true });
      const started = await workflow.start({
        directory: project,
        from: "article",
        title: "旧采用",
      });
      await writeArticleInputs(project);
      await writeFile(
        path.join(project, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "旧待核验金句",
              snippet: "历史版本只保存了截断片段……",
              sourceType: "quote",
              verbatimUse: "needs-verification",
            },
          ],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );
      await writeFile(
        path.join(project, "artifacts", "04-article.md"),
        "---\ntitle: 旧采用\nauthor: DxC\ndigest: 旧上下文保护\n---\n\n这里只写不相关的新正文。\n",
      );
      const current = await workflow.next({ projectId: started.data.project.projectId });
      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
        fields: { field: "quoteVerbatimGuards" },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each([
    ["research", "brief"],
    ["brief", "outline"],
    ["outline", "article"],
    ["article", "titles"],
    ["titles", "visual-plan"],
    ["visual-plan", "quality-review"],
    ["quality-review", "visual-plan"],
  ] as const)("does not advance %s twice when complete is repeated", async (stage, nextStage) => {
    const root = await mkdtemp(path.join(os.tmpdir(), `dxc-workflow-repeat-${stage}-`));
    const home = path.join(root, "home");
    const project = path.join(root, "article");
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: home });
    try {
      await saveConfirmationPolicy(home, "auto-until-delivery");
      const started = await workflow.start({ directory: project, from: stage, title: stage });
      const completed = await completeValidStage(
        workflow,
        project,
        started.data.project.projectId,
        stage,
      );
      expect(completed.result.data.workItem.stage).toBe(nextStage);
      let stale: unknown;
      try {
        await workflow.complete(completed.completedWorkItemId);
      } catch (error) {
        stale = error;
      }
      expect(stale).toBeInstanceOf(WorkflowCliError);
      if (!(stale instanceof WorkflowCliError)) {
        throw new Error("expected stale work item");
      }
      expect(stale.code).toBe("DXC_WORK_ITEM_STALE");
      expect(stale.fields?.["expected"]).toMatch(/^wi2_/u);
      expect(stale.fields?.["field"]).toBe("workItemId");
      expect(stale.fields?.["recovery"]).toContain("丢弃过期 ID");
      expect(stale.fields?.["retryable"]).toBe(false);
      expect(
        (await workflow.next({ projectId: started.data.project.projectId })).data.workItem.stage,
      ).toBe(nextStage);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects unknown stages without changing a project", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-invalid-stage-"));
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: path.join(root, "home"),
    });
    try {
      await expect(
        workflow.start({ directory: path.join(root, "article"), from: "execute", title: "无效" }),
      ).rejects.toBeInstanceOf(WorkflowCliError);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
