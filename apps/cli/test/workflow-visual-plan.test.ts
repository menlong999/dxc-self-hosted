import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import sharp from "sharp";

import { WechatCliError } from "../src/wechat-error.js";
import { parseWorkflowArticleSections } from "../src/publishing-assets.js";
import { WorkflowCli, WorkflowCliError } from "../src/workflow.js";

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

async function visualProject(root: string) {
  const homeDirectory = path.join(root, "home");
  const projectDirectory = path.join(root, "article");
  await mkdir(homeDirectory, { recursive: true });
  const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory });
  const initial = await workflow.start({
    directory: projectDirectory,
    from: "visual-plan",
    title: "视觉工作项",
  });
  await writeFile(
    path.join(projectDirectory, "artifacts/04-article.md"),
    `---
title: 视觉工作项
author: DxC
digest: 验证章节和素材身份
---

# 视觉工作项

## 第一层：它真正规范的是包装层

正文一。

## 重复标题

正文二。

## 重复标题

正文三。
`,
  );
  await writeFile(
    path.join(projectDirectory, "artifacts/05-titles.md"),
    "---\nselectedTitle: 视觉工作项\n---\n",
  );
  return {
    projectDirectory,
    projectId: initial.data.project.projectId,
    workflow,
    workItem: (await workflow.next({ projectId: initial.data.project.projectId })).data.workItem,
  };
}

describe("visual-plan work item protocol", () => {
  it("keeps section identities stable across author and body edits", () => {
    const before = `---\ntitle: 稳定章节\nauthor: Adrop\ndigest: 摘要\n---\n\n## 第一节\n\n修改前。\n\n## 第二节\n\n保持。\n`;
    const after = `---\ntitle: 稳定章节\nauthor: 兰军\ndigest: 摘要\n---\n\n## 第一节\n\n修改后并补充来源。\n\n## 第二节\n\n保持。\n`;

    expect(parseWorkflowArticleSections(after)).toEqual(parseWorkflowArticleSections(before));
  });

  it("blocks unverified quote text used as final inline image alt text", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-quote-alt-"));
    try {
      const { projectDirectory, projectId, workflow } = await visualProject(root);
      const quote = "图片替代文字同样属于最终读者可见字段";
      const knowledgeRef = `kr1_A.${"4".repeat(32)}`;
      await writeFile(
        path.join(projectDirectory, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "图片替代文字待核验句",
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
      const current = await workflow.next({ projectId });
      const context = await workflow.next({ workItemId: current.data.workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        `---\ncover:\n  purpose: 安全封面\ninline:\n  - sectionId: ${context.data.workItem.sections![0]!.sectionId}\n    purpose: ${quote}\n---\n`,
      );

      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reports malformed YAML with a distinct code and source position", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-yaml-"));
    try {
      const { workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        '---\ncover:\n  purpose: "未转义的"双引号"\ninline: []\n---\n',
      );

      let failure: unknown;
      try {
        await workflow.complete(workItem.workItemId);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(WechatCliError);
      if (!(failure instanceof WechatCliError)) {
        throw new Error("expected WechatCliError");
      }
      expect(failure.code).toBe("DXC_PUBLISHING_VISUAL_PLAN_YAML_INVALID");
      expect(typeof failure.fields?.["column"]).toBe("number");
      expect(typeof failure.fields?.["line"]).toBe("number");
      expect(failure.fields).not.toHaveProperty("yamlCode");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("maps Chinese and repeated headings to stable sectionId and private asset metadata", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-work-item-"));
    try {
      const { projectDirectory, workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      const sections = context.data.workItem.sections!;
      expect(sections.map((section) => section.heading)).toEqual([
        "第一层：它真正规范的是包装层",
        "重复标题",
        "重复标题",
      ]);
      expect(new Set(sections.map((section) => section.sectionId)).size).toBe(3);
      expect(sections[0]?.sectionId).toMatch(/^sec2_[a-f0-9]{12}$/u);

      await writeFile(
        context.data.workItem.resources!.output.path,
        `---
cover:
  purpose: 表达文章核心冲突
inline:
  - sectionId: ${sections[0]!.sectionId}
    purpose: 解释包装层和能力层的关系
  - sectionId: ${sections[2]!.sectionId}
    purpose: 区分第二个同名章节
---
`,
      );
      const generation = await workflow.complete(workItem.workItemId);
      expect(generation.data.workItem.nextAction).toMatchObject({
        assets: [
          {
            assetId: "cover",
            crop1To1: { fallback: "center", mode: "auto", strategy: "attention" },
            outputMediaType: "image/png",
            recommendedDimensions: { height: 800, width: 1880 },
            requiredAspectRatio: "2.35:1",
            role: "cover",
          },
          {
            assetId: "inline-01",
            outputMediaType: "image/png",
            role: "inline",
            sectionId: sections[0]!.sectionId,
          },
          {
            assetId: "inline-02",
            outputMediaType: "image/png",
            role: "inline",
            sectionId: sections[2]!.sectionId,
          },
        ],
        type: "generate-assets",
      });
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      for (const asset of generation.data.workItem.nextAction.assets) {
        await writeAssignedImageFixture(asset);
      }
      const confirmation = await workflow.complete(generation.data.workItem.workItemId);
      expect(confirmation.data.workItem.nextAction).toMatchObject({
        preview: {
          type: "local-preview",
        },
        type: "confirm-stage",
      });

      const sidecar = JSON.parse(
        await readFile(path.join(projectDirectory, ".dxc/visual-assets.json"), "utf8"),
      ) as { assets: Array<Record<string, unknown>>; version: number };
      expect(sidecar).toMatchObject({
        assets: [
          { assetId: "cover", role: "cover" },
          { assetId: "inline-01", sectionId: sections[0]!.sectionId },
          { assetId: "inline-02", sectionId: sections[2]!.sectionId },
        ],
        version: 3,
      });
      const publicPlan = await readFile(
        path.join(projectDirectory, "artifacts/06-visual-plan.md"),
        "utf8",
      );
      expect(publicPlan).not.toContain("assetsDirectory");
      expect(publicPlan).not.toContain("placementAnchor");
      expect(publicPlan).not.toContain("after-heading:");
      if (confirmation.data.workItem.nextAction.type !== "confirm-stage") {
        throw new Error("expected confirm-stage action");
      }
      const previewPath = confirmation.data.workItem.nextAction.preview?.path;
      if (previewPath === undefined) {
        throw new Error("expected local preview path");
      }
      expect(path.basename(path.dirname(previewPath))).toBe("previews");
      expect(path.basename(path.dirname(path.dirname(previewPath)))).toBe(".dxc");
      expect(path.basename(previewPath)).toMatch(/^preview-[a-f0-9]{64}\.html$/u);
      const previewBytes = await readFile(previewPath);
      expect(previewBytes.toString("utf8")).toContain("data:image/png;base64,");
      expect(path.basename(previewPath)).toBe(
        `preview-${createHash("sha256").update(previewBytes).digest("hex")}.html`,
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("rejects old or unknown fields even when semantic fields are also present", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-unknown-fields-"));
    try {
      const { workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 核心冲突\ninline: []\ncoverAsset: assets/cover.png\n---\n",
      );
      await expect(workflow.complete(workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        fields: {
          actual: "coverAsset",
          allowed: ["cover", "inline"],
          field: "visual-plan",
          recovery:
            "请删除不允许的字段 coverAsset，只保留 cover 和 inline；完成后再明确要求继续当前阶段。",
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("identifies a missing cover purpose without making the host guess the field", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-missing-purpose-"));
    try {
      const { workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  crop1To1:\n    mode: preset\n    preset: left\ninline: []\n---\n",
      );

      await expect(workflow.complete(workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        fields: {
          actual: "missing-or-invalid",
          allowed: ["purpose", "crop1To1"],
          expected: "non-empty string",
          field: "cover.purpose",
          recovery: "请在 cover.purpose 填写封面的内容目的；完成后再明确要求继续当前阶段。",
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each(["composition", "title"])(
    "reuses unchanged inline assets when only the cover %s changes",
    async (change) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-incremental-cover-"));
      try {
        const { projectDirectory, projectId, workflow, workItem } = await visualProject(root);
        const context = await workflow.next({ workItemId: workItem.workItemId });
        const sectionId = context.data.workItem.sections![0]!.sectionId;
        await writeFile(
          context.data.workItem.resources!.output.path,
          `---\ncover:\n  purpose: 第一版封面\n  crop1To1:\n    mode: preset\n    preset: center\ninline:\n  - sectionId: ${sectionId}\n    purpose: 保持不变的关系图\n---\n`,
        );
        const firstGeneration = await workflow.complete(workItem.workItemId);
        if (firstGeneration.data.workItem.nextAction.type !== "generate-assets") {
          throw new Error("expected first generate-assets action");
        }
        for (const asset of firstGeneration.data.workItem.nextAction.assets) {
          await writeAssignedImageFixture(asset);
        }
        await workflow.complete(firstGeneration.data.workItem.workItemId);
        const inlinePath = path.join(projectDirectory, "assets/visuals/inline-01.png");
        const inlineBefore = await readFile(inlinePath);

        if (change === "title") {
          await writeFile(
            path.join(projectDirectory, "artifacts/05-titles.md"),
            "---\nselectedTitle: 新的发布标题\n---\n",
          );
        }
        const reentered = await workflow.start({ from: "visual-plan", projectId });
        const secondContext = await workflow.next({
          workItemId: reentered.data.workItem.workItemId,
        });
        if (change === "composition")
          await writeFile(
            secondContext.data.workItem.resources!.output.path,
            `---\ncover:\n  purpose: 第二版封面\n  crop1To1:\n    mode: preset\n    preset: left\ninline:\n  - sectionId: ${sectionId}\n    purpose: 保持不变的关系图\n---\n`,
          );
        const secondGeneration = await workflow.complete(reentered.data.workItem.workItemId);
        expect(secondGeneration.data.workItem.nextAction).toMatchObject({
          assets: [
            {
              assetId: "cover",
              crop1To1: {
                mode: "preset",
                preset: change === "composition" ? "left" : "center",
              },
            },
          ],
          type: "generate-assets",
        });
        if (secondGeneration.data.workItem.nextAction.type !== "generate-assets") {
          throw new Error("expected second generate-assets action");
        }
        expect(secondGeneration.data.workItem.nextAction.assets).toHaveLength(1);
        await writeAssignedImageFixture(secondGeneration.data.workItem.nextAction.assets[0]!);
        const finalized = await workflow.complete(secondGeneration.data.workItem.workItemId);
        if (change === "title") {
          const action = finalized.data.workItem.nextAction;
          if (action.type !== "confirm-stage" || action.preview === undefined)
            throw new Error("expected local preview");
          const preview = await readFile(action.preview.path, "utf8");
          expect(preview).toContain("新的发布标题");
          expect(preview).not.toContain("视觉工作项");
          await writeFile(
            path.join(projectDirectory, "artifacts/07-quality-review.md"),
            "---\nverdict: pass\n---\n当前标题和内容一致。\n",
          );
          const delivery = await workflow.start({ from: "delivery", projectId });
          await expect(
            workflow.deliveryInputs(delivery.data.workItem.workItemId),
          ).resolves.toMatchObject({ title: "新的发布标题" });
        }

        expect(await readFile(inlinePath)).toEqual(inlineBefore);
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
    30_000,
  );

  it("makes the asset work item stale after the article changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-article-stale-"));
    try {
      const { projectDirectory, workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      const sectionId = context.data.workItem.sections![0]!.sectionId;
      await writeFile(
        context.data.workItem.resources!.output.path,
        `---\ncover:\n  purpose: 核心冲突\ninline:\n  - sectionId: ${sectionId}\n    purpose: 关系图\n---\n`,
      );
      const generation = await workflow.complete(workItem.workItemId);
      await writeFile(
        path.join(projectDirectory, "artifacts/04-article.md"),
        `${await readFile(path.join(projectDirectory, "artifacts/04-article.md"), "utf8")}\n文章变化。\n`,
      );
      await expect(
        workflow.next({ workItemId: generation.data.workItem.workItemId }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects a symlink at a CLI-assigned asset path", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-symlink-"));
    try {
      const { workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 核心冲突\ninline: []\n---\n",
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      const cover = generation.data.workItem.nextAction.assets[0]!;
      await symlink(new URL(imageFixture), cover.path);
      await expect(workflow.complete(generation.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects a square cover before creating a local preview", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-cover-ratio-"));
    try {
      const { workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 需要公众号横版封面\n  crop1To1:\n    mode: preset\n    preset: left\ninline: []\n---\n",
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      await writeFile(
        generation.data.workItem.nextAction.assets[0]!.path,
        await sharp({
          create: {
            background: { alpha: 1, b: 30, g: 20, r: 10 },
            channels: 4,
            height: 1200,
            width: 1200,
          },
        })
          .png()
          .toBuffer(),
      );

      await expect(workflow.complete(generation.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
        fields: {
          actual: "1200:1200",
          expected: "2.35:1",
          field: "cover.aspectRatio",
        },
        message: "封面必须接近 2.35:1，并保留所选水平位置的 1:1 主体裁切区。",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("identifies the missing assetId and remains at visual-plan", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-missing-asset-"));
    try {
      const { projectId, workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      const sectionId = context.data.workItem.sections![0]!.sectionId;
      await writeFile(
        context.data.workItem.resources!.output.path,
        `---\ncover:\n  purpose: 核心冲突\ninline:\n  - sectionId: ${sectionId}\n    purpose: 解释关系\n---\n`,
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      await writeAssignedImageFixture(generation.data.workItem.nextAction.assets[0]!);

      const failure = await workflow
        .complete(generation.data.workItem.workItemId)
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(WorkflowCliError);
      if (!(failure instanceof WorkflowCliError)) {
        throw new Error("expected WorkflowCliError");
      }
      expect(failure).toMatchObject({
        code: "DXC_PUBLISHING_VISUAL_ASSET_MISSING",
        details: { assetId: "inline-01", role: "inline", stage: "visual-plan" },
      });
      expect(failure.message).toContain("inline-01");
      await expect(workflow.next({ projectId })).resolves.toMatchObject({
        data: { workItem: { stage: "visual-plan" } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("makes delivery stale and blocks preview when a confirmed asset changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-delivery-stale-"));
    try {
      const { projectDirectory, projectId, workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 核心冲突\ninline: []\n---\n",
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      const cover = generation.data.workItem.nextAction.assets[0]!;
      await writeAssignedImageFixture(cover);
      await workflow.complete(generation.data.workItem.workItemId);
      await writeFile(
        path.join(projectDirectory, "artifacts/07-quality-review.md"),
        "---\nverdict: pass\n---\n\n# 审校通过\n",
      );
      const delivery = await workflow.start({ from: "delivery", projectId });

      await writeFile(cover.path, "not an image");
      await expect(
        workflow.next({ workItemId: delivery.data.workItem.workItemId }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
      const current = await workflow.next({ projectId });
      await expect(workflow.deliveryInputs(current.data.workItem.workItemId)).rejects.toMatchObject(
        { code: "DXC_WORKFLOW_ARTIFACT_INVALID" },
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("rejects a publishing visual plan whose asset identity or purpose diverges from the confirmed plan", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-publishing-plan-binding-"));
    try {
      const { projectDirectory, projectId, workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      const sectionId = context.data.workItem.sections![0]!.sectionId;
      await writeFile(
        context.data.workItem.resources!.output.path,
        `---\ncover:\n  purpose: 安全封面\ninline:\n  - sectionId: ${sectionId}\n    purpose: 安全图解\n---\n`,
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      for (const asset of generation.data.workItem.nextAction.assets) {
        await writeAssignedImageFixture(asset);
      }
      await workflow.complete(generation.data.workItem.workItemId);
      await writeFile(
        path.join(projectDirectory, "artifacts/07-quality-review.md"),
        "---\nverdict: pass\n---\n\n# 审校通过\n",
      );
      const delivery = await workflow.start({ from: "delivery", projectId });
      const publishingPlanPath = path.join(projectDirectory, ".dxc/publishing-visual-plan.md");
      const publishingPlan = await readFile(publishingPlanPath, "utf8");
      const replacementCover = path.join(projectDirectory, "assets/visuals/replacement-cover.png");
      await writeAssignedImageFixture({ path: replacementCover, role: "cover" });
      await writeFile(
        publishingPlanPath,
        publishingPlan.replace(
          /coverAsset: .*$/mu,
          "coverAsset: assets/visuals/replacement-cover.png",
        ),
      );
      await expect(
        workflow.deliveryInputs(delivery.data.workItem.workItemId),
      ).rejects.toMatchObject({ code: "DXC_PUBLISHING_VISUAL_PLAN_INVALID" });

      await writeFile(
        publishingPlanPath,
        publishingPlan.replace("purpose: 安全图解", "purpose: 未经确认的替代文字"),
      );

      await expect(
        workflow.deliveryInputs(delivery.data.workItem.workItemId),
      ).rejects.toMatchObject({ code: "DXC_PUBLISHING_VISUAL_PLAN_INVALID" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("makes a delivery work item stale when project knowledge context changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-delivery-context-stale-"));
    try {
      const { projectDirectory, projectId, workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 安全封面\ninline: []\n---\n",
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      await writeAssignedImageFixture(generation.data.workItem.nextAction.assets[0]!);
      await workflow.complete(generation.data.workItem.workItemId);
      await writeFile(
        path.join(projectDirectory, "artifacts/07-quality-review.md"),
        "---\nverdict: pass\n---\n\n# 审校通过\n",
      );
      const delivery = await workflow.start({ from: "delivery", projectId });
      const knowledgeRef = `kr1_A.${"8".repeat(32)}`;
      await writeFile(
        path.join(projectDirectory, ".dxc/context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "新增待核验金句",
              snippet: "新增知识会使交付工作项过期",
              sourceType: "quote",
              verbatimUse: "needs-verification",
            },
          ],
          quoteVerbatimGuards: [{ knowledgeRef, text: "新增知识会使交付工作项过期" }],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );

      await expect(
        workflow.next({ workItemId: delivery.data.workItem.workItemId }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("revalidates final reader fields before returning fixed delivery bytes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-delivery-quote-guard-"));
    try {
      const { projectDirectory, projectId, workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 核心冲突\ninline: []\n---\n",
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      await writeAssignedImageFixture(generation.data.workItem.nextAction.assets[0]!);
      await workflow.complete(generation.data.workItem.workItemId);

      const quote = "最终交付必须重验所有读者可见字段";
      const knowledgeRef = `kr1_A.${"3".repeat(32)}`;
      await writeFile(
        path.join(projectDirectory, ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef,
              label: "交付前待核验句",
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
        path.join(projectDirectory, "artifacts/05-titles.md"),
        `---\nselectedTitle: ${quote}\n---\n`,
      );
      await writeFile(
        path.join(projectDirectory, "artifacts/07-quality-review.md"),
        "---\nverdict: pass\n---\n\n# 审校通过\n",
      );
      const delivery = await workflow.start({ from: "delivery", projectId });

      await expect(
        workflow.deliveryInputs(delivery.data.workItem.workItemId),
      ).rejects.toMatchObject({ code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it("makes a pending visual confirmation stale when an asset changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-visual-confirmation-stale-"));
    try {
      const { workflow, workItem } = await visualProject(root);
      const context = await workflow.next({ workItemId: workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 核心冲突\ninline: []\n---\n",
      );
      const generation = await workflow.complete(workItem.workItemId);
      if (generation.data.workItem.nextAction.type !== "generate-assets") {
        throw new Error("expected generate-assets action");
      }
      const cover = generation.data.workItem.nextAction.assets[0]!;
      await writeAssignedImageFixture(cover);
      const confirmation = await workflow.complete(generation.data.workItem.workItemId);
      expect(confirmation.data.workItem.nextAction.type).toBe("confirm-stage");

      await writeFile(cover.path, "changed after confirmation");
      await expect(
        workflow.complete(confirmation.data.workItem.workItemId, true),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);
});
