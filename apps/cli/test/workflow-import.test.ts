import { access, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import sharp from "sharp";

import { describe, expect, it } from "vitest";

import { preparePublishingDraft } from "../src/publishing-assets.js";
import { WorkflowCli } from "../src/workflow.js";

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-import-")));
  const source = path.join(root, "article.md");
  const original =
    "# 用户已经写好的文章\n\n## 真实材料\n\n保留作者现有判断，不虚构此前已经做过研究。\n";
  await writeFile(source, original);
  const workflow = new WorkflowCli({
    currentDirectory: root,
    homeDirectory: path.join(root, "home"),
  });
  return { root, source, original, workflow, directory: path.join(root, "project") };
}

describe("existing article entry", () => {
  it("inspects without creating a project and exposes missing author and entry choices", async () => {
    const f = await fixture();
    try {
      const result = await f.workflow.inspect({ source: f.source });
      expect(result.data).toMatchObject({
        title: "用户已经写好的文章",
        missingFields: ["author"],
        format: "markdown",
      });
      expect(result.data.content).toContain("保留作者现有判断");
      expect(result.data.entryOptions.map((option) => option.value)).toContain("prepare-draft");
      expect(await readdir(f.root)).toEqual(["article.md"]);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it.each(["article", "titles", "visual-plan", "quality-review"])(
    "adopts an article at %s without manufacturing prior stages",
    async (from) => {
      const f = await fixture();
      try {
        const inspected = await f.workflow.inspect({ source: f.source });
        const result = await f.workflow.start({
          source: f.source,
          sourceSha256: inspected.data.sourceSha256,
          author: "作者",
          from,
          directory: f.directory,
        });
        expect(result.data.workItem.stage).toBe(from);
        expect(await readFile(f.source, "utf8")).toBe(f.original);
        const current = await f.workflow.next({ projectId: result.data.project.projectId });
        const rich = await f.workflow.next({ workItemId: current.data.workItem.workItemId });
        expect(rich.data.workItem.resources).toBeDefined();
        for (const file of ["01-research.md", "02-brief.md", "03-outline.md"]) {
          await expect(access(path.join(f.directory, "artifacts", file))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        if (from === "article") {
          const review = await f.workflow.complete(rich.data.workItem.workItemId);
          expect(review.data.workItem.nextAction.type).toBe("review-article");
          if (review.data.workItem.nextAction.type === "review-article") {
            expect(
              review.data.workItem.nextAction.reviewContract.materials.resources.inputs["research"],
            ).toEqual({ availability: "missing" });
          }
        }
        if (from === "titles") {
          expect(
            (await f.workflow.complete(rich.data.workItem.workItemId)).data.workItem.nextAction
              .type,
          ).toBe("confirm-stage");
        }
        if (from === "quality-review") {
          await writeFile(
            rich.data.workItem.resources!.output.path,
            "---\nverdict: pass\n---\n核对真实稿件和已采用标题。\n",
          );
          const confirmed = await f.workflow.complete(rich.data.workItem.workItemId);
          expect(confirmed.data.workItem.nextAction.type).toBe("confirm-stage");
          const visual = await f.workflow.complete(confirmed.data.workItem.workItemId, true);
          expect(visual.data.workItem.stage).toBe("visual-plan");
          const context = await f.workflow.next({ workItemId: visual.data.workItem.workItemId });
          expect(context.data.workItem.resources?.output.path).toContain("06-visual-plan.md");
        }
      } finally {
        await rm(f.root, { recursive: true, force: true });
      }
    },
  );

  it("prepares a draft through visuals and review without stage confirmations, retaining the final preview gate", async () => {
    const f = await fixture();
    try {
      const inlineImage = await sharp({
        create: { width: 64, height: 64, channels: 4, background: "#abcdef" },
      })
        .png()
        .toBuffer();
      await writeFile(path.join(f.root, "original.png"), inlineImage);
      await writeFile(f.source, `${f.original}\n![原稿配图](original.png)\n`);
      const inspected = await f.workflow.inspect({ source: f.source });
      expect(inspected.data.imageCount).toBe(1);
      const started = await f.workflow.start({
        source: f.source,
        sourceSha256: inspected.data.sourceSha256,
        author: "作者",
        prepareDraft: true,
        directory: f.directory,
      });
      expect(started.data.workItem.stage).toBe("visual-plan");
      const resumed = new WorkflowCli({
        currentDirectory: f.root,
        homeDirectory: path.join(f.root, "home"),
      });
      const next = await resumed.next({ projectId: started.data.project.projectId });
      const visual = await resumed.next({ workItemId: next.data.workItem.workItemId });
      await writeFile(
        visual.data.workItem.resources!.output.path,
        "---\ncover:\n  purpose: 原稿主题\ninline: []\n---\n",
      );
      const generate = await resumed.complete(visual.data.workItem.workItemId);
      expect(generate.data.workItem.nextAction.type).toBe("generate-assets");
      if (generate.data.workItem.nextAction.type !== "generate-assets")
        throw new Error("expected assets");
      for (const asset of generate.data.workItem.nextAction.assets) {
        await sharp({ create: { width: 900, height: 383, channels: 4, background: "#123456" } })
          .png()
          .toFile(asset.path);
      }
      const review = await resumed.complete(generate.data.workItem.workItemId);
      expect(review.data.workItem.stage).toBe("quality-review");
      expect(review.data.workItem.nextAction.type).toBe("run-stage");
      const context = await resumed.next({ workItemId: review.data.workItem.workItemId });
      await writeFile(
        context.data.workItem.resources!.output.path,
        "---\nverdict: pass\n---\n按原稿核对事实、标题和图片。\n",
      );
      const delivery = await resumed.complete(context.data.workItem.workItemId);
      expect(delivery.data.workItem.stage).toBe("delivery");
      expect(delivery.data.workItem.nextAction.type).toBe("preview");
      const inputs = await resumed.deliveryInputs(delivery.data.workItem.workItemId);
      const prepared = await preparePublishingDraft(inputs);
      expect(prepared.inlineAssets).toHaveLength(1);
      expect(prepared.inlineAssets[0]?.bytes).toEqual(inlineImage);
      expect(await readFile(path.join(f.directory, "artifacts/04-article.md"), "utf8")).toContain(
        "assets/imported/",
      );
      const images = await readdir(path.join(f.directory, "assets/imported"));
      expect(await readFile(path.join(f.directory, "assets/imported", images[0]!))).toEqual(
        inlineImage,
      );
      await expect(resumed.complete(delivery.data.workItem.workItemId, true)).rejects.toBeDefined();
      expect(await readdir(path.join(f.directory, "artifacts"))).not.toContain("01-research.md");
      const reentered = await resumed.start({
        projectId: started.data.project.projectId,
        from: "titles",
      });
      expect(
        (await resumed.complete(reentered.data.workItem.workItemId)).data.workItem.nextAction.type,
      ).toBe("confirm-stage");
      expect(
        JSON.parse(await readFile(path.join(f.directory, ".dxc/workflow.json"), "utf8")),
      ).not.toHaveProperty("confirmationPolicy");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects invalid confirmation overrides and cross-project state while accepting old records without the field", async () => {
    const f = await fixture();
    try {
      const inspected = await f.workflow.inspect({ source: f.source });
      const started = await f.workflow.start({
        source: f.source,
        sourceSha256: inspected.data.sourceSha256,
        author: "作者",
        prepareDraft: true,
        directory: f.directory,
      });
      const statePath = path.join(f.directory, ".dxc/workflow.json");
      const original = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
      for (const changed of [
        { ...original, confirmationPolicy: "unknown" },
        { ...original, projectId: "11111111-1111-4111-8111-111111111111" },
      ]) {
        await writeFile(statePath, JSON.stringify(changed));
        await expect(
          f.workflow.next({ projectId: started.data.project.projectId }),
        ).rejects.toMatchObject({ code: "DXC_WORKFLOW_STATE_INVALID" });
      }
      delete original["confirmationPolicy"];
      await writeFile(statePath, JSON.stringify(original));
      expect(
        (await f.workflow.next({ projectId: started.data.project.projectId })).data.workItem.stage,
      ).toBe("visual-plan");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("invalidates current work when adopted source material changes", async () => {
    const f = await fixture();
    try {
      const inspected = await f.workflow.inspect({ source: f.source });
      const started = await f.workflow.start({
        source: f.source,
        sourceSha256: inspected.data.sourceSha256,
        author: "作者",
        from: "titles",
        directory: f.directory,
      });
      const context = await f.workflow.next({ workItemId: started.data.workItem.workItemId });
      const sourceResource = context.data.workItem.resources!.inputs["source-article"];
      if (sourceResource?.availability !== "present") throw new Error("expected adopted source");
      await writeFile(sourceResource.path, "新材料");
      await expect(f.workflow.complete(context.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_STALE",
      });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects a changed source before creating project state", async () => {
    const f = await fixture();
    try {
      const inspected = await f.workflow.inspect({ source: f.source });
      await writeFile(f.source, `${f.original}\n用户修改了文章。\n`);
      await expect(
        f.workflow.start({
          source: f.source,
          sourceSha256: inspected.data.sourceSha256,
          author: "作者",
          from: "titles",
          directory: f.directory,
        }),
      ).rejects.toMatchObject({
        code: "DXC_WORKFLOW_INPUT_INVALID",
        fields: { actual: "source-changed" },
      });
      await expect(access(f.directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("requires author and an explicit entry before adoption", async () => {
    const f = await fixture();
    try {
      const inspected = await f.workflow.inspect({ source: f.source });
      await expect(
        f.workflow.start({
          source: f.source,
          sourceSha256: inspected.data.sourceSha256,
          from: "titles",
          directory: f.directory,
        }),
      ).rejects.toMatchObject({ code: "DXC_WORKFLOW_INPUT_INVALID" });
      await expect(
        f.workflow.start({
          source: f.source,
          sourceSha256: inspected.data.sourceSha256,
          author: "作者",
          directory: f.directory,
        }),
      ).rejects.toMatchObject({ code: "DXC_WORKFLOW_INPUT_INVALID" });
      await expect(access(f.directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});
