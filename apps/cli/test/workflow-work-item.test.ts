import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  CONTENT_ANTI_AI_CHECK_IDS,
  CONTENT_ANTI_AI_REVIEW_VERSION,
  contentMemoryStoreSchema,
  contentWorkflowNextActionSchema,
  contentProfileSchema,
} from "@dxc/contracts";
import { describe, expect, it } from "vitest";

import { ProjectCli } from "../src/project.js";
import { ContentMemoryCli } from "../src/profile.js";
import { KnowledgeCli } from "../src/knowledge.js";
import { WorkflowCli } from "../src/workflow.js";

async function setupArticle(root: string) {
  const homeDirectory = path.join(root, "home");
  const projectDirectory = path.join(root, "article");
  await mkdir(homeDirectory, { recursive: true });
  const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory });
  const initial = await workflow.start({
    directory: projectDirectory,
    from: "article",
    title: "工作项测试",
  });
  await writeFile(path.join(projectDirectory, "artifacts/01-research.md"), "# 研究\n");
  await writeFile(path.join(projectDirectory, "artifacts/02-brief.md"), "# Brief\n");
  await writeFile(path.join(projectDirectory, "artifacts/03-outline.md"), "# 大纲\n");
  const started = await workflow.next({ projectId: initial.data.project.projectId });
  return { homeDirectory, projectDirectory, started, workflow };
}

async function writeArticleOutput(projectDirectory: string, suffix = "初稿") {
  await writeFile(
    path.join(projectDirectory, "artifacts/04-article.md"),
    `---\ntitle: 工作项测试\nauthor: DxC\ndigest: 工作项摘要\n---\n\n# 正文\n\n${suffix}。\n`,
  );
}

async function passArticleReview(
  workflow: WorkflowCli,
  review: Awaited<ReturnType<WorkflowCli["complete"]>>,
) {
  if (review.data.workItem.nextAction.type !== "review-article") {
    throw new Error("expected article review");
  }
  const contract = review.data.workItem.nextAction.reviewContract;
  await writeFile(
    contract.receipt.path,
    `${JSON.stringify({
      checklistVersion: CONTENT_ANTI_AI_REVIEW_VERSION,
      checks: CONTENT_ANTI_AI_CHECK_IDS.map((checkId) => ({
        checkId,
        finding: "已核对当前正文，未发现该项问题。",
        location: "全文或对应章节",
        status: "pass",
      })),
      reviewedArticleSha256: contract.articleSha256,
      verdict: "pass",
    })}\n`,
  );
  return workflow.complete(review.data.workItem.workItemId);
}

describe("workflow workItemId", () => {
  it("hands independent reviewers a complete contract including author evidence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-review-materials-"));
    try {
      const homeDirectory = path.join(root, "home");
      await new ContentMemoryCli({ currentDirectory: root, homeDirectory }).add({
        applicationMode: "enforce",
        content: "不得把其他人的经历写成我的亲历。",
        kind: "principle",
        scope: "global",
      });
      await writeFile(
        path.join(root, "history.md"),
        "# 工作项测试中的作者表达\n\n工作项测试时先记录观察，再说明实际判断；保留尚未确认的部分，不把推断写成已经发生的结果。\n",
      );
      await new KnowledgeCli({ currentDirectory: root, homeDirectory }).importArticles({
        files: ["history.md"],
        lexicalOnly: true,
      });
      const { projectDirectory, started, workflow } = await setupArticle(root);
      await writeArticleOutput(projectDirectory);
      const review = await workflow.complete(started.data.workItem.workItemId);
      const action = review.data.workItem.nextAction;
      expect(action.type).toBe("review-article");
      if (action.type !== "review-article") throw new Error("expected review");
      const raw = action.reviewContract;
      expect(raw.materials.context).toEqual(review.data.workItem.context);
      expect(raw.materials.context.memories).toContainEqual(
        expect.objectContaining({
          applicationMode: "enforce",
          content: "不得把其他人的经历写成我的亲历。",
        }),
      );
      expect(raw.materials.context.recalledKnowledge).toContainEqual(
        expect.objectContaining({ title: "工作项测试中的作者表达" }),
      );
      expect(raw.materials.resources).toEqual(review.data.workItem.resources);
      expect(Object.keys(raw.materials.resources.inputs).sort()).toEqual([
        "brief",
        "outline",
        "research",
      ]);
      expect(
        contentWorkflowNextActionSchema.safeParse({
          ...action,
          reviewContract: {
            ...action.reviewContract,
            materials: { resources: raw.materials.resources },
          },
        }).success,
      ).toBe(false);
      expect(
        contentWorkflowNextActionSchema.safeParse({
          ...action,
          reviewContract: {
            ...action.reviewContract,
            materials: { ...raw.materials, resources: { ...raw.materials.resources, inputs: {} } },
          },
        }).success,
      ).toBe(false);
      await writeFile(
        path.join(projectDirectory, "artifacts/02-brief.md"),
        "# Brief\n作者更改了本篇主张。\n",
      );
      await expect(workflow.complete(review.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_STALE",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("allows quality review with explicitly missing research, brief and outline", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-optional-review-"));
    try {
      const projectDirectory = path.join(root, "article");
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: root });
      const started = await workflow.start({
        directory: projectDirectory,
        from: "quality-review",
        title: "工作项测试",
      });
      await writeArticleOutput(projectDirectory);
      await writeFile(
        path.join(projectDirectory, "artifacts/05-titles.md"),
        "---\nselectedTitle: 工作项测试\n---\n",
      );
      await writeFile(
        path.join(projectDirectory, "artifacts/07-quality-review.md"),
        "---\nverdict: pass\n---\n当前事实和标题承诺可由已提供材料支持。\n",
      );
      const next = await workflow.next({ projectId: started.data.project.projectId });
      const current = await workflow.next({ workItemId: next.data.workItem.workItemId });
      expect(current.data.workItem.resources?.inputs["brief"]).toEqual({ availability: "missing" });
      expect(current.data.workItem.resources?.inputs["research"]).toEqual({
        availability: "missing",
      });
      const reviewed = await workflow.complete(current.data.workItem.workItemId);
      expect(reviewed.data.workItem.nextAction.type).toBe("confirm-stage");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps a passed article review when only the selected publishing title changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-title-no-article-rewrite-"));
    try {
      const { projectDirectory, started, workflow } = await setupArticle(root);
      await writeArticleOutput(projectDirectory);
      const articlePath = path.join(projectDirectory, "artifacts/04-article.md");
      const source = await readFile(articlePath, "utf8");
      const reviewed = await passArticleReview(
        workflow,
        await workflow.complete(started.data.workItem.workItemId),
      );
      const titles = await workflow.complete(reviewed.data.workItem.workItemId, true);
      const titlePath = path.join(projectDirectory, "artifacts/05-titles.md");
      await writeFile(titlePath, "---\nselectedTitle: 第一个发布标题\n---\n");
      const selected = await workflow.complete(titles.data.workItem.workItemId);
      await writeFile(titlePath, "---\nselectedTitle: 第二个发布标题\n---\n");
      await expect(
        workflow.complete(selected.data.workItem.workItemId, true),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
      const current = await workflow.next({ projectId: started.data.project.projectId });
      expect(current.data.workItem.stage).toBe("titles");
      expect(current.data.workItem.nextAction.type).not.toBe("review-article");
      expect(await readFile(articlePath, "utf8")).toBe(source);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps the documented start response fixture generated from the real CLI", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-doc-fixture-"));
    const now = () => new Date("2026-08-13T00:00:00.000Z");
    const projects = new ProjectCli({
      currentDirectory: root,
      homeDirectory: root,
      now,
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });
    const workflow = new WorkflowCli({
      currentDirectory: root,
      homeDirectory: root,
      now,
      projects,
    });
    try {
      const fixture = JSON.parse(
        await readFile(
          new URL("../../../docs/fixtures/v0.3-workflow-start.json", import.meta.url),
          "utf8",
        ),
      ) as unknown;
      await expect(workflow.start({ title: "文章主题" })).resolves.toEqual(fixture);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("issues the same ID for repeated reads of unchanged state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-repeat-"));
    try {
      const { started, workflow } = await setupArticle(root);
      const projectId = started.data.project.projectId;
      const repeated = await workflow.next({ projectId });
      expect(repeated.data.workItem.workItemId).toBe(started.data.workItem.workItemId);
      expect(
        (await workflow.next({ workItemId: repeated.data.workItem.workItemId })).data.workItem,
      ).toMatchObject({
        nextAction: { type: "run-stage" },
        skill: "dxc-article-write",
        stage: "article",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps the project creation snapshot when global profile and memory change later", async () => {
    if (process.platform === "win32") {
      return;
    }
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-read-only-context-"));
    try {
      const { homeDirectory, started, workflow } = await setupArticle(root);
      const stateDirectory = path.join(homeDirectory, ".dxc-self-hosted");
      const timestamp = "2026-08-27T00:00:00.000Z";
      await writeFile(
        path.join(stateDirectory, "content-profile.json"),
        `${JSON.stringify(
          contentProfileSchema.parse({
            answers: [],
            createdAt: timestamp,
            profileId: "11111111-1111-4111-8111-111111111111",
            questionnaireVersion: "dxc-onboarding@1",
            schemaVersion: "1",
            updatedAt: timestamp,
            user: {
              confirmationPolicy: "guided",
              contentValuePromise: "给出可执行结论",
              creatorRole: "技术作者",
              displayName: "只读画像",
              primaryDomains: ["技术与 AI"],
              primaryPlatform: "wechat-official-account",
              targetAudience: "已意识到问题",
            },
          }),
        )}\n`,
        { mode: 0o600 },
      );
      await writeFile(
        path.join(stateDirectory, "content-memory.json"),
        `${JSON.stringify(
          contentMemoryStoreSchema.parse({
            memories: [
              {
                content: "读取恢复不能刷新用户投影。",
                createdAt: timestamp,
                id: "22222222-2222-4222-8222-222222222222",
                kind: "writing-preference",
                scope: "global",
                source: "user-stated",
                status: "active",
                updatedAt: timestamp,
              },
            ],
            schemaVersion: "1",
          }),
        )}\n`,
        { mode: 0o600 },
      );
      const backingDirectory = path.join(homeDirectory, "read-only-dxc-state");
      await rename(stateDirectory, backingDirectory);
      await symlink(backingDirectory, stateDirectory, "dir");

      const resumed = await workflow.next({ projectId: started.data.project.projectId });
      const rich = await workflow.next({ workItemId: resumed.data.workItem.workItemId });

      expect(rich.data.workItem.context).toMatchObject({
        memories: [],
        profile: null,
      });
      await expect(readFile(path.join(backingDirectory, "USER.md"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("lets production output change but binds confirmation to the exact output", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-confirm-"));
    try {
      const { projectDirectory, started, workflow } = await setupArticle(root);
      const productionId = started.data.workItem.workItemId;
      await workflow.next({ workItemId: productionId });
      await writeArticleOutput(projectDirectory, "第一稿");
      await expect(workflow.next({ workItemId: productionId })).resolves.toMatchObject({
        data: { workItem: { stage: "article" } },
      });
      const review = await workflow.complete(productionId);
      const confirmation = await passArticleReview(workflow, review);
      expect(confirmation.data.workItem.nextAction.type).toBe("confirm-stage");
      await writeArticleOutput(projectDirectory, "确认后又修改");
      await expect(
        workflow.complete(confirmation.data.workItem.workItemId, true),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
      expect((await workflow.complete(productionId)).data.workItem.workItemId).not.toBe(
        confirmation.data.workItem.workItemId,
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("makes the old ID stale after complete and explicit start --from", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-lifecycle-"));
    try {
      const { projectDirectory, started, workflow } = await setupArticle(root);
      await writeArticleOutput(projectDirectory);
      const review = await workflow.complete(started.data.workItem.workItemId);
      const confirmation = await passArticleReview(workflow, review);
      await workflow.complete(confirmation.data.workItem.workItemId, true);
      await expect(
        workflow.next({ workItemId: started.data.workItem.workItemId }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });

      const titles = await workflow.start({
        from: "titles",
        projectId: started.data.project.projectId,
      });
      const oldTitlesId = titles.data.workItem.workItemId;
      const restarted = await workflow.start({
        from: "titles",
        projectId: started.data.project.projectId,
      });
      expect(restarted.data.workItem.workItemId).not.toBe(oldTitlesId);
      await expect(workflow.next({ workItemId: oldTitlesId })).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_STALE",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("makes an ID stale when a named input changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-input-"));
    try {
      const { projectDirectory, started, workflow } = await setupArticle(root);
      await writeFile(path.join(projectDirectory, "artifacts/02-brief.md"), "# Brief\n\n变化。\n");
      await expect(
        workflow.next({ workItemId: started.data.workItem.workItemId }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects tampering, unknown versions, and nonexistent projects as invalid", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-invalid-"));
    try {
      const { started, workflow } = await setupArticle(root);
      const id = started.data.workItem.workItemId;
      const tampered = `${id.slice(0, -1)}${id.endsWith("a") ? "b" : "a"}`;
      await expect(workflow.next({ workItemId: tampered })).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
      });
      await expect(
        workflow.next({ workItemId: id.replace(/^wi2_/u, "wi3_") }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_INVALID" });
      await expect(workflow.next({ workItemId: `wi1_${id.slice(4)}` })).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
      });
      await expect(
        workflow.next({ workItemId: `wi2_${"A".repeat(241)}.${"a".repeat(32)}` }),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_INVALID" });

      await rm(path.join(root, "article"), { force: true, recursive: true });
      await expect(workflow.next({ workItemId: id })).rejects.toMatchObject({
        code: "DXC_WORK_ITEM_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns named inputs, explicit missing availability, dynamic constraints, and safe scaffold", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-resources-"));
    try {
      const homeDirectory = path.join(root, "home");
      await mkdir(homeDirectory, { recursive: true });
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory });
      const started = await workflow.start({
        directory: path.join(root, "article"),
        from: "article",
        title: "资源",
      });
      const context = await workflow.next({ workItemId: started.data.workItem.workItemId });
      expect(context.data.workItem.resources).toMatchObject({
        inputs: {
          brief: { availability: "missing" },
          outline: { availability: "missing" },
          research: { availability: "missing" },
        },
        output: { scaffold: "created" },
      });
      expect(context.data.workItem.constraints).toEqual({
        authorMaxCharacters: 8,
        digestMaxCharacters: 120,
        titleMaxCharacters: 32,
      });
      const output = context.data.workItem.resources!.output.path;
      const scaffold = await readFile(output, "utf8");
      expect(scaffold).not.toContain("dxcScaffold");
      await writeFile(output, "用户已有非空产物\n");
      const repeated = await workflow.next({ workItemId: started.data.workItem.workItemId });
      expect(repeated.data.workItem.resources!.output.scaffold).toBe("existing");
      expect(await readFile(output, "utf8")).toBe("用户已有非空产物\n");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects an article with completed frontmatter but no reader body", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-article-placeholder-"));
    try {
      const { projectDirectory, started, workflow } = await setupArticle(root);
      await writeFile(
        path.join(projectDirectory, "artifacts/04-article.md"),
        "---\ntitle: 只有字段\nauthor: DxC\ndigest: 字段已填但正文为空\n---\n\n# 只有字段\n",
      );
      await expect(workflow.complete(started.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTIFACT_INVALID",
        fields: {
          actual: "缺少正文内容或仍有占位行",
          field: "article",
          retryable: false,
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("migrates only the legacy internal marker before exposing a filled artifact", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-legacy-scaffold-"));
    try {
      const { projectDirectory, started, workflow } = await setupArticle(root);
      const output = path.join(projectDirectory, "artifacts/04-article.md");
      const source =
        "---\ntitle: 兼容旧脚手架\nauthor: DxC\ndigest: 已填写真实内容\ntags: []\ndxcScaffold: true\n---\n\n# 正文\n\n真实内容。\n\ndxcScaffold: true\n";
      await writeFile(output, source);
      await workflow.next({ workItemId: started.data.workItem.workItemId });
      const migrated = source.replace("tags: []\ndxcScaffold: true\n", "tags: []\n");
      expect(await readFile(output, "utf8")).toBe(migrated);
      const review = await workflow.complete(started.data.workItem.workItemId);
      const confirmation = await passArticleReview(workflow, review);
      expect(confirmation).toMatchObject({
        data: { workItem: { nextAction: { type: "confirm-stage" } } },
      });
      await writeFile(output, migrated.replace("\n\ndxcScaffold: true\n", "\n"));
      await expect(
        workflow.complete(confirmation.data.workItem.workItemId, true),
      ).rejects.toMatchObject({ code: "DXC_WORK_ITEM_STALE" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("migrates a legacy marker before exposing a completed artifact as a named input", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-legacy-input-"));
    try {
      const homeDirectory = path.join(root, "home");
      const projectDirectory = path.join(root, "article");
      await mkdir(homeDirectory, { recursive: true });
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory });
      const started = await workflow.start({
        directory: projectDirectory,
        from: "titles",
        title: "旧输入迁移",
      });
      const articlePath = path.join(projectDirectory, "artifacts/04-article.md");
      const source =
        "---\ntitle: 旧输入迁移\nauthor: DxC\ndigest: 兼容输入\ndxcScaffold: true\n---\n\n# 正文\n\n真实内容。\n\ndxcScaffold: true\n";
      await writeFile(articlePath, source);

      const current = await workflow.next({ projectId: started.data.project.projectId });
      const rich = await workflow.next({ workItemId: current.data.workItem.workItemId });
      expect(rich.data.workItem.resources?.inputs["article"]).toMatchObject({
        availability: "present",
        path: articlePath,
      });
      expect(await readFile(articlePath, "utf8")).toBe(
        source.replace("digest: 兼容输入\ndxcScaffold: true\n", "digest: 兼容输入\n"),
      );
      expect(rich.data.workItem).toMatchObject({
        stage: "titles",
        workItemId: current.data.workItem.workItemId,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rejects legacy empty scaffolds and partially filled freeform stages", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-placeholder-"));
    try {
      const homeDirectory = path.join(root, "home");
      const projectDirectory = path.join(root, "article");
      await mkdir(homeDirectory, { recursive: true });
      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory });
      const started = await workflow.start({
        directory: projectDirectory,
        from: "research",
        title: "占位守卫",
      });
      const context = await workflow.next({ workItemId: started.data.workItem.workItemId });
      const output = context.data.workItem.resources!.output.path;

      await writeFile(output, "---\ndxcScaffold: true\n---\n\n# 研究结果\n");
      await workflow.next({ workItemId: started.data.workItem.workItemId });
      expect(await readFile(output, "utf8")).toBe("---\n---\n\n# 研究结果\n");
      await expect(workflow.complete(started.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTIFACT_INVALID",
        fields: {
          field: "research",
          recovery:
            "请填写当前 research 阶段产物中的真实内容并移除未完成占位；完成后再明确要求继续当前阶段。",
          retryable: false,
        },
      });

      await writeFile(output, "# 研究结果\n\n已完成背景核对。\n\n证据：待填写\n");
      await expect(workflow.complete(started.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_ARTIFACT_INVALID",
        fields: {
          actual: "缺少正文内容或仍有占位行",
          field: "research",
          recovery:
            "请填写当前 research 阶段产物中的真实内容并移除未完成占位；完成后再明确要求继续当前阶段。",
          retryable: false,
        },
      });

      await writeFile(
        output,
        "# 自定义标题\n\n已完成背景核对。研究材料讨论“示例标记：TODO”，这不是未完成项。\n\n```text\n证据：待填写\n```\n\n> 原始引用：待补充\n",
      );
      await expect(workflow.complete(started.data.workItem.workItemId)).resolves.toMatchObject({
        data: { workItem: { nextAction: { type: "run-stage" }, stage: "brief" } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not expose paths or article text inside the opaque ID", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-work-item-opaque-"));
    try {
      const { projectDirectory, started } = await setupArticle(root);
      const id = started.data.workItem.workItemId;
      expect(id).toMatch(/^wi2_/u);
      expect(id.length).toBeLessThan(260);
      expect(id).not.toContain(projectDirectory);
      expect(id).not.toContain("工作项测试");
      expect(Buffer.from(id.split(/[_.]/u)[1] ?? "", "base64url").toString("utf8")).not.toContain(
        projectDirectory,
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
