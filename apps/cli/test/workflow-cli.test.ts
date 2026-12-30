import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { withLocalWrites } from "../src/local-state.js";
import { runCli, type CliContext } from "../src/program.js";

function harness(root: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode = 0;
  const context: CliContext = {
    currentDirectory: root,
    homeDirectory: path.join(root, "home"),
    nodeVersion: "v24.0.0",
    setExitCode(code) {
      exitCode = code;
    },
    writeStderr(value) {
      stderr.push(value);
    },
    writeStdout(value) {
      stdout.push(value);
    },
  };
  return {
    context,
    execute: async (arguments_: readonly string[], expectedExitCode = 0) => {
      stdout.length = 0;
      stderr.length = 0;
      exitCode = 0;
      await runCli(["node", "dxc", ...arguments_], context);
      expect(exitCode, [...stderr, ...stdout].join("")).toBe(expectedExitCode);
      return stdout.length === 0
        ? undefined
        : (JSON.parse(stdout.join("")) as Record<string, unknown>);
    },
    stderr,
  };
}

describe("dxc 0.3 workflow command surface", () => {
  it.each([
    [
      "start",
      ["workflow", "start", "--project", "把文章标题误当成项目引用", "--from", "article", "--json"],
    ],
    ["next", ["workflow", "next", "--project", "把文章标题误当成项目引用", "--json"]],
  ])("returns a complete workflow error for an invalid %s project reference", async (_, args) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-project-reference-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute, stderr } = harness(root);
      await expect(execute(args, 1)).resolves.toMatchObject({
        command: `workflow.${args[1]}`,
        error: {
          code: "DXC_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE",
          field: "project",
          message: "无法用当前项目引用进入内容工作流。",
          recovery: "重新读取项目总览，并重新选择其中当前可继续的文章。",
          retryable: false,
        },
        ok: false,
      });
      expect(stderr.join(""), stderr.join("")).not.toContain("DXC_CLI_FAILED");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps invalid project parameter combinations in a complete workflow error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-project-parameters-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute, stderr } = harness(root);
      await expect(
        execute(
          [
            "workflow",
            "start",
            "--project",
            "把文章标题误当成项目引用",
            "--title",
            "冲突标题",
            "--json",
          ],
          1,
        ),
      ).resolves.toMatchObject({
        command: "workflow.start",
        error: {
          code: "DXC_WORKFLOW_PROJECT_REFERENCE_INVALID",
          retryable: false,
        },
        ok: false,
      });
      expect(stderr.join(""), stderr.join("")).not.toContain("DXC_CLI_FAILED");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns an actionable domain error when a real local write cannot acquire state access", async () => {
    if (process.platform === "win32") {
      return;
    }
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-profile-write-permission-"));
    try {
      const homeDirectory = path.join(root, "home");
      const backingDirectory = path.join(root, "read-only-dxc-state");
      await mkdir(homeDirectory, { recursive: true });
      await mkdir(backingDirectory, { recursive: true });
      await symlink(backingDirectory, path.join(homeDirectory, ".dxc-self-hosted"), "dir");
      const { execute } = harness(root);

      await expect(
        execute(
          [
            "memory",
            "add",
            "--content",
            "这条记忆需要真实写入。",
            "--kind",
            "writing-preference",
            "--json",
          ],
          1,
        ),
      ).resolves.toMatchObject({
        command: "memory.add",
        error: {
          code: "DXC_MEMORY_IO_FAILED",
          message: "无法写入本地记忆状态。",
          recovery:
            "请授予当前用户目录写权限后再次执行同一记忆动作；只有用户明确要求时才能再次执行。",
          retryable: false,
        },
        ok: false,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("continues a managed project using only projectId and workItemId", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const started = (await execute(["workflow", "start", "--title", "CLI 工作流", "--json"]))!;
      expect(started).toMatchObject({
        command: "workflow.next",
        data: {
          workItem: {
            nextAction: { type: "run-stage" },
            skill: "dxc-research",
            stage: "research",
          },
        },
        ok: true,
      });
      const startedData = started["data"] as {
        project: { projectId: string };
        workItem: { workItemId: string };
      };
      const projectId = startedData.project.projectId;
      const productionId = startedData.workItem.workItemId;
      const startedContext = started["data"] as {
        workItem: { resources: { output: { path: string; scaffold: string } } };
      };
      expect(startedContext.workItem.resources.output).toMatchObject({ scaffold: "created" });
      await writeFile(startedContext.workItem.resources.output.path, "# 研究\n\n已完成。\n");
      const brief = (await execute([
        "workflow",
        "advance",
        "--work-item",
        productionId,
        "--json",
      ]))!;
      const briefData = brief["data"] as { workItem: { workItemId: string } };
      expect(brief).toMatchObject({ command: "workflow.advance", ok: true });
      expect(briefData.workItem).toMatchObject({
        nextAction: { type: "run-stage" },
        resources: { output: { scaffold: "created" } },
        skill: "dxc-content-brief",
        stage: "brief",
      });
      expect(
        (
          (await execute(["workflow", "next", "--project", projectId, "--json"]))!["data"] as {
            workItem: { workItemId: string };
          }
        ).workItem.workItemId,
      ).toBe(briefData.workItem.workItemId);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps a real concurrent advance internal and non-retryable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-busy-"));
    const project = path.join(root, "article");
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const started = (await execute([
        "workflow",
        "start",
        "--title",
        "并发推进",
        "--directory",
        project,
        "--json",
      ]))!;
      const workItemId = (started["data"] as { workItem: { workItemId: string } }).workItem
        .workItemId;
      await withLocalWrites(
        [path.join(project, ".dxc/workflow.json")],
        async () => {
          await expect(
            execute(["workflow", "advance", "--work-item", workItemId, "--json"], 1),
          ).resolves.toMatchObject({
            command: "workflow.advance",
            error: {
              code: "DXC_WORKFLOW_BUSY",
              details: {
                activeOperation: "generating-preview",
                activeSince: expect.any(String) as unknown,
                invocationId: expect.any(String) as unknown,
              },
              message: "当前文章正在生成或刷新最终预览；原调用已取得执行权，本次没有推进。",
              reason: "active-operation",
              recovery: "保留原调用并停止当前回合；当前调用不得启动新的 CLI 调用。",
              retryAllowed: false,
              retryable: false,
            },
            ok: false,
          });
        },
        { activeOperation: "generating-preview" },
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 10_000);

  it("returns the current work item for a stale public advance without asking the host to recover it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-stale-refresh-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const started = (await execute(["workflow", "start", "--title", "过期工作项", "--json"]))!;
      const workItem = (
        started["data"] as {
          workItem: { resources: { output: { path: string } }; workItemId: string };
        }
      ).workItem;
      await writeFile(workItem.resources.output.path, "# 研究\n\n已完成。\n");
      const advanced = (await execute([
        "workflow",
        "advance",
        "--work-item",
        workItem.workItemId,
        "--json",
      ]))!;
      const currentId = (advanced["data"] as { workItem: { workItemId: string } }).workItem
        .workItemId;

      await expect(
        execute(["workflow", "advance", "--work-item", workItem.workItemId, "--json"]),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        data: { workItem: { workItemId: currentId } },
        ok: true,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns review revision choices and rewinds through the same advance command", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-review-revision-"));
    const project = path.join(root, "article");
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const started = (await execute([
        "workflow",
        "start",
        "--title",
        "审校返修",
        "--directory",
        project,
        "--from",
        "quality-review",
        "--json",
      ]))!;
      const projectId = (started["data"] as { project: { projectId: string } }).project.projectId;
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
      const current = (await execute(["workflow", "next", "--project", projectId, "--json"]))!;
      const review = (
        current["data"] as {
          workItem: { resources: { output: { path: string } }; workItemId: string };
        }
      ).workItem;
      await writeFile(
        review.resources.output.path,
        "---\nverdict: block\n---\n\n# 审校结果\n\n正文需要修改。\n",
      );

      const selection = (await execute([
        "workflow",
        "advance",
        "--work-item",
        review.workItemId,
        "--json",
      ]))!;
      const selectionWorkItem = (
        selection["data"] as {
          workItem: {
            nextAction: {
              choices: Array<{ choiceId: string; label: string }>;
              type: string;
            };
            workItemId: string;
          };
        }
      ).workItem;
      expect(selectionWorkItem.nextAction.type).toBe("select-revision");
      const articleChoice = selectionWorkItem.nextAction.choices.find(
        (choice) => choice.label === "修改正文",
      );
      expect(articleChoice).toBeDefined();

      await expect(
        execute([
          "workflow",
          "advance",
          "--work-item",
          selectionWorkItem.workItemId,
          "--choice",
          articleChoice!.choiceId,
          "--json",
        ]),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        data: {
          workItem: {
            nextAction: { type: "run-stage" },
            skill: "dxc-article-write",
            stage: "article",
          },
        },
        ok: true,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("stops a malformed work item without asking the host to recover or retry", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-invalid-item-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);

      await expect(
        execute(["workflow", "advance", "--work-item", "wi2_bad", "--json"], 1),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        error: {
          code: "DXC_WORK_ITEM_INVALID",
          message: "工作项 ID 格式无效。",
          recovery: "停止当前回合，不执行其他动作。",
          retryable: false,
        },
        ok: false,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not expose the retired knowledge-repair parameter", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-retired-parameter-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      await expect(
        execute(
          ["workflow", "advance", "--work-item", "wi2_bad", "--repair-knowledge", "--json"],
          1,
        ),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        error: { code: "commander.unknownOption" },
        ok: false,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("repairs legacy forbidden project knowledge using only the current workItemId", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-repair-"));
    const project = path.join(root, "article");
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const started = (await execute([
        "workflow",
        "start",
        "--title",
        "修复旧知识",
        "--directory",
        project,
        "--json",
      ]))!;
      const workItemId = (started["data"] as { workItem: { workItemId: string } }).workItem
        .workItemId;
      await writeFile(
        path.join(project, ".dxc/context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: "第三方作者",
              knowledgeRef: `kr1_A.${"7".repeat(32)}`,
              label: "旧禁止项",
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

      const repairPreview = (await execute([
        "workflow",
        "advance",
        "--work-item",
        workItemId,
        "--json",
      ]))!;
      expect(repairPreview).toMatchObject({
        command: "workflow.advance",
        data: {
          project: { title: "修复旧知识" },
          workItem: {
            nextAction: {
              items: [{ label: "旧禁止项" }],
              type: "confirm-knowledge-repair",
            },
          },
        },
        ok: true,
      });
      const repairWorkItemId = (repairPreview["data"] as { workItem: { workItemId: string } })
        .workItem.workItemId;
      await expect(
        execute(["workflow", "advance", "--work-item", repairWorkItemId, "--confirm", "--json"]),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        ok: true,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not expose old project, directory, positional, or account compatibility syntax", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-retired-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute, stderr } = harness(root);
      for (const arguments_ of [
        ["workflow", "next", "旧标题", "--json"],
        ["workflow", "next", "--directory", root, "--json"],
        ["workflow", "next", "--work-item", "wi2_bad", "--json"],
        ["workflow", "complete", "--project", "11111111-1111-4111-8111-111111111111", "--json"],
        ["workflow", "preview", "--project", "11111111-1111-4111-8111-111111111111", "--json"],
        ["workflow", "preview", "--work-item", "wi2_bad", "--account", "old", "--json"],
        ["workflow", "deliver", "--project", "11111111-1111-4111-8111-111111111111", "--json"],
      ]) {
        await execute(arguments_, 1);
        expect(stderr.join(""), arguments_.join(" ")).toMatch(
          /unknown command|unknown option|too many arguments|required option/u,
        );
      }
      await expect(
        execute(
          ["workflow", "advance", "--work-item", "wi2_bad", "--browser", "embedded", "--json"],
          1,
        ),
      ).resolves.toMatchObject({
        error: { code: "DXC_OPTION_INVALID", message: "browser must be agent or system" },
        ok: false,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns the complete public visual field contract in one failure", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-visual-error-"));
    const project = path.join(root, "article");
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const started = (await execute([
        "workflow",
        "start",
        "--title",
        "视觉字段错误",
        "--from",
        "visual-plan",
        "--directory",
        project,
        "--json",
      ]))!;
      const projectId = (started["data"] as { project: { projectId: string } }).project.projectId;
      await writeFile(
        path.join(project, "artifacts/04-article.md"),
        "---\ntitle: 视觉字段错误\nauthor: DxC\ndigest: 测试字段恢复\n---\n\n# 正文\n\n## 第一节\n\n内容。\n",
      );
      await writeFile(
        path.join(project, "artifacts/05-titles.md"),
        "---\nselectedTitle: 视觉字段错误\n---\n",
      );
      const current = (await execute(["workflow", "next", "--project", projectId, "--json"]))!;
      const workItem = (
        current["data"] as {
          workItem: { resources: { output: { path: string } }; workItemId: string };
        }
      ).workItem;
      await writeFile(
        workItem.resources.output.path,
        "---\ncover:\n  purpose: 核心冲突\ninline: []\ncoverAsset: assets/cover.png\n---\n",
      );

      await expect(
        execute(["workflow", "advance", "--work-item", workItem.workItemId, "--json"], 1),
      ).resolves.toMatchObject({
        error: {
          actual: "coverAsset",
          allowed: ["cover", "inline"],
          code: "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
          field: "visual-plan",
          recovery:
            "请删除不允许的字段 coverAsset，只保留 cover 和 inline；完成后再明确要求继续当前阶段。",
          retryable: false,
        },
        ok: false,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not expose retired host-managed long-term asset lifecycles", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-long-term-cli-retired-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute, stderr } = harness(root);
      for (const arguments_ of [
        ["profile", "save", "--input", "profile.json", "--json"],
        ["profile", "update", "--input", "profile.json", "--json"],
        [
          "memory",
          "add",
          "--content",
          "旧输入不得接受",
          "--kind",
          "brand-context",
          "--scope",
          "global",
          "--input",
          "memory.json",
          "--json",
        ],
        ["knowledge", "import-directory", "--directory", root, "--json"],
        ["knowledge", "quotes", "init", "--json"],
        ["knowledge", "quotes", "sync", "--json"],
      ]) {
        await execute(arguments_, 1);
        expect(stderr.join(""), arguments_.join(" ")).toMatch(
          /unknown command|unknown option|required option/u,
        );
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("returns complete machine errors without requiring help or source inspection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-long-term-errors-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const invalidMemory = await execute(
        ["memory", "add", "--content", "测试记忆", "--kind", "invalid", "--json"],
        1,
      );
      expect(invalidMemory).toMatchObject({
        command: "memory.add",
        error: {
          code: "DXC_MEMORY_INPUT_INVALID",
          field: "kind",
          retryable: false,
        },
        ok: false,
      });
      const invalidMemoryError = invalidMemory?.["error"] as Record<string, unknown>;
      expect(invalidMemoryError["candidates"]).toEqual(
        expect.arrayContaining(["writing-preference", "business-context"]),
      );
      expect(typeof invalidMemoryError["recovery"]).toBe("string");

      const invalidSearch = await execute(
        ["knowledge", "search", "测试", "--mode", "invalid", "--json"],
        1,
      );
      expect(invalidSearch).toMatchObject({
        command: "knowledge.search",
        error: {
          candidates: ["hybrid", "lexical", "semantic"],
          code: "DXC_KNOWLEDGE_QUERY_INVALID",
          field: "mode",
        },
        ok: false,
      });
      expect(typeof (invalidSearch?.["error"] as Record<string, unknown>)["recovery"]).toBe(
        "string",
      );

      const invalidQuote = await execute(
        ["knowledge", "quotes", "add", "--text", "来源未知", "--json"],
        1,
      );
      expect(invalidQuote).toMatchObject({
        command: "knowledge.quotes.add",
        error: {
          candidates: ["original", "third-party"],
          code: "DXC_KNOWLEDGE_QUOTE_INVALID",
          field: "origin",
        },
        ok: false,
      });
      expect(typeof (invalidQuote?.["error"] as Record<string, unknown>)["recovery"]).toBe(
        "string",
      );

      const invalidProject = await execute(
        [
          "project",
          "relink",
          "--project",
          "11111111-1111-4111-8111-111111111111",
          "--directory",
          path.join(root, "missing-project"),
          "--json",
        ],
        1,
      );
      expect(invalidProject).toMatchObject({
        command: "project.relink",
        error: {
          code: "DXC_PROJECT_NOT_FOUND",
          retryable: false,
        },
        ok: false,
      });
      expect(typeof (invalidProject?.["error"] as Record<string, unknown>)["recovery"]).toBe(
        "string",
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("infers the action from workItemId and rejects unrelated parameters", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-workflow-cli-stale-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const started = (await execute(["workflow", "start", "--title", "错误动作", "--json"]))!;
      const workItemId = (started["data"] as { workItem: { workItemId: string } }).workItem
        .workItemId;
      await expect(
        execute(
          ["workflow", "advance", "--work-item", workItemId, "--choice", "choice2_bad", "--json"],
          1,
        ),
      ).resolves.toMatchObject({
        command: "workflow.advance",
        error: {
          code: "DXC_WORKFLOW_INPUT_INVALID",
          retryable: false,
        },
        ok: false,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("exposes clear-expiry as a complete memory domain action", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-cli-clear-expiry-"));
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      const { execute } = harness(root);
      const added = (await execute([
        "memory",
        "add",
        "--content",
        "本周临时活动。",
        "--kind",
        "temporary-campaign",
        "--expires-at",
        "2027-01-01T00:00:00.000Z",
        "--json",
      ]))!;
      const memoryId = (added["data"] as { memory: { id: string } }).memory.id;
      const corrected = (await execute([
        "memory",
        "correct",
        "--memory",
        memoryId,
        "--kind",
        "business-context",
        "--clear-expiry",
        "--json",
      ]))!;
      expect(corrected).toMatchObject({
        command: "memory.correct",
        data: { memory: { kind: "business-context" } },
        ok: true,
      });
      const correctedMemory = (corrected["data"] as { memory: Record<string, unknown> }).memory;
      expect(correctedMemory).not.toHaveProperty("expiresAt");

      await expect(
        execute(
          [
            "memory",
            "correct",
            "--memory",
            String(correctedMemory["id"]),
            "--clear-expiry",
            "--expires-at",
            "2027-02-01T00:00:00.000Z",
            "--json",
          ],
          1,
        ),
      ).resolves.toMatchObject({
        command: "memory.correct",
        error: { code: "DXC_MEMORY_INPUT_INVALID", field: "expiresAt", retryable: false },
        ok: false,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
