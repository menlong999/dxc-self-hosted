import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { CONTENT_MEMORY_KINDS } from "@dxc/contracts";

import { runCli, type CliContext } from "../src/program.js";
import { runDoctor } from "../src/doctor.js";
import { SkillInstaller } from "../src/skills.js";

const temporaryRoots: string[] = [];
const cliPackage = JSON.parse(
  await readFile(path.resolve(import.meta.dirname, "../package.json"), "utf8"),
) as { version: string };
const officialSkills = [
  "dxc-content-workflow",
  "dxc-research",
  "dxc-content-brief",
  "dxc-article-outline",
  "dxc-article-write",
  "dxc-title-write",
  "dxc-visual-plan",
  "dxc-content-review",
  "dxc-wechat-publisher",
  "dxc-project-overview",
  "dxc-profile",
  "dxc-memory",
  "dxc-knowledge",
  "dxc-quote-curator",
] as const;
const bannedSkillTerms = [
  ".codex/skills",
  ".workbuddy/skills",
  "WorkBuddy",
  "assetsDirectory",
  "placementAnchor",
  "after-heading:",
  "confirmationPolicy",
  "requiresConfirmation",
  "complete --project",
  "preview --project",
  "deliver --project",
  "pendingSync",
  "questionnaireVersion",
  "selectedOptionIds",
] as const;
const expertReferences = {
  "dxc-research": ["research-method.md"],
  "dxc-content-brief": ["brief-method.md"],
  "dxc-article-outline": ["outline-methods.md", "structure-reference.md"],
  "dxc-article-write": ["writing-methods.md", "expression-methods.md", "author-style-method.md"],
  "dxc-title-write": ["title-methods.md"],
  "dxc-visual-plan": ["visual-methods.md"],
  "dxc-content-review": ["review-checklist.md"],
} as const;
const bannedExpertReferenceTerms = [
  "## 专家方法来源",
  "docs/员工BCDE的skill",
  "员工",
  "[钩子]",
  "[情绪:",
  "[金句位:",
  "[数据位:",
  "[案例位:",
  "[配图:",
  "--cover auto",
  "固定 32 个",
  "超过 32 个",
  "最多 20 张",
  "超过 20 张",
  "已保存的博主画像",
  "PAS：",
  "SCQA：",
  "STEPPS",
  "靶心人",
  "粥佐罗",
  "许荣哲",
] as const;
const expertReferenceCharacterBudget = 18_000;
const inaccessibleReviewTerms = [
  "不可读本地图片",
  "符号链接图片",
  "非 PNG/JPEG",
  "素材文件缺失",
  "实际文件一致",
  "内容封面已经落盘",
  "品牌一致性",
  "本地画像",
] as const;
const longLivedSkillContracts = {
  "dxc-knowledge": [
    "knowledge import --source",
    "knowledge search <用户的写作目标> --source history --json",
    "knowledge adopt --project",
    "knowledge status --json",
    "knowledge reindex --project",
    "knowledge remove <用户选定结果> --json",
  ],
  "dxc-memory": [
    "memory list --json",
    "memory search <当前创作主题或目标> --json",
    "memory add --content",
    "memory correct --memory",
    "memory archive --memory",
    "memory learning enable --confirm-local-only --json",
    "memory learning status --json",
    "memory learning disable --json",
    "memory reindex --prepare-model --json",
    "memory signals record",
    "memory signals candidates --json",
    "memory signals promote --signal",
    "memory signals discard --signal",
  ],
  "dxc-profile": [
    "profile status --json",
    "profile begin --field all --json",
    "profile answer --session",
    "profile begin --field <字段> --json",
  ],
  "dxc-project-overview": ["project list --json", "project relink --project"],
  "dxc-quote-curator": [
    "knowledge quotes list --json",
    "knowledge quotes add --text",
    "knowledge quotes update <用户选定金句>",
    "knowledge quotes archive <用户选定金句>",
    "knowledge search <用户的写作目标> --source quotes --json",
    "knowledge adopt --project",
  ],
} as const;

async function skillTreeText(directory: string): Promise<string> {
  const parts: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      parts.push(await skillTreeText(target));
    } else if (entry.isFile()) {
      parts.push(await readFile(target, "utf8"));
    }
  }
  return parts.join("\n");
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

function context(root: string, stdout: string[], stderr: string[]): CliContext {
  return {
    currentDirectory: root,
    homeDirectory: root,
    nodeVersion: "v24.0.0",
    setExitCode: () => undefined,
    writeStderr: (value) => stderr.push(value),
    writeStdout: (value) => stdout.push(value),
  };
}

describe("dxc skills install", () => {
  it("requires an explicit host target or directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skills-target-required-"));
    temporaryRoots.push(root);
    const stdout: string[] = [];
    const stderr: string[] = [];

    await runCli(["node", "dxc", "skills", "install", "--json"], context(root, stdout, stderr));

    expect(JSON.parse(stdout.join(""))).toMatchObject({
      error: {
        code: "DXC_SKILL_TARGET_REQUIRED",
        retryable: false,
      },
      ok: false,
    });
    expect(stderr).toEqual([]);
    await expect(readdir(root)).resolves.toEqual([]);
  });

  it("rejects an ambiguous target and custom directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skills-target-conflict-"));
    temporaryRoots.push(root);
    const stdout: string[] = [];

    await runCli(
      [
        "node",
        "dxc",
        "skills",
        "install",
        "--target",
        "codex",
        "--directory",
        "custom-skills",
        "--json",
      ],
      context(root, stdout, []),
    );

    expect(JSON.parse(stdout.join(""))).toMatchObject({
      error: { code: "DXC_SKILL_TARGET_CONFLICT", retryable: false },
      ok: false,
    });
    await expect(readdir(root)).resolves.toEqual([]);
  });

  it.each([
    { hostDirectory: ".agents", target: "agents" as const },
    { hostDirectory: ".codex", target: "codex" as const },
    { hostDirectory: ".workbuddy", target: "workbuddy" as const },
    { hostDirectory: ".gemini/config", target: "antigravity" as const },
    { hostDirectory: ".gemini/antigravity-cli", target: "antigravity-cli" as const },
    { hostDirectory: ".claude", target: "claude" as const },
  ])("resolves the $target native target without scanning other host directories", async (item) => {
    const root = await mkdtemp(path.join(os.tmpdir(), `dxc-skills-${item.target}-`));
    temporaryRoots.push(root);

    const result = await new SkillInstaller(root, root).install({
      force: false,
      target: item.target,
    });

    expect(result.directory).toBe(path.join(root, item.hostDirectory, "skills"));
    expect(result.installed).toEqual(
      expect.arrayContaining(["dxc-content-workflow", "dxc-wechat-publisher"]),
    );
    expect(result.target).toBe(item.target);
    const publisher = await readFile(
      path.join(result.directory, "dxc-wechat-publisher", "SKILL.md"),
      "utf8",
    );
    expect(publisher).toContain("DXC_BROWSER_EVENT");
    expect(publisher).toContain("才把这一个链接作为可点击的最终降级展示给用户");
    expect(publisher).not.toContain("{{DXC_HOST_PREVIEW}}");
    expect(publisher).toContain("仅在宿主已提供并验证右侧内置浏览器能力时");
  });

  it("keeps all source Skills on one versioned invocation template", async () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../../../skills");
    const sourceEntries = await readdir(sourceRoot, { withFileTypes: true });
    expect(
      sourceEntries.filter((entry) => entry.isDirectory() && entry.name.startsWith("dxc-")),
    ).toHaveLength(14);
    expect(
      await readFile(path.join(sourceRoot, ".dxc-cli-invocation.template.md"), "utf8"),
    ).toContain("本 Skill 的版本是 `{{VERSION}}`");
    const invocationTemplate = await readFile(
      path.join(sourceRoot, ".dxc-cli-invocation.template.md"),
      "utf8",
    );
    expect(invocationTemplate).toContain("每次只直接执行当前 Skill 明确写出的一个 DxC 命令");
    expect(invocationTemplate).toContain("字段传递不得经过模型重新生成或自然语言转录");
    expect(invocationTemplate).toContain("禁止手工复制、拼接、改写、截取、解码、重建、落盘");
    expect(invocationTemplate).toContain("禁止用 Python、Shell、PowerShell 临时脚本");
    expect(invocationTemplate).toContain("禁止调用 CLI help");
    expect(invocationTemplate).toContain("禁止再次调用、轮询、跳阶段、重新进入阶段或创建替代项目");
    expect(invocationTemplate).toContain("DXC_RESULT");
    expect(invocationTemplate).toContain("可点击选项");
    expect(invocationTemplate).toContain("等待用户实际提交结果");
    expect(invocationTemplate).toContain("均不代表同意");
    expect(invocationTemplate).toContain("不能拿来做权限确认");
    expect(invocationTemplate).toContain("先把其中完整结构化结果作为当前事实保存");
    expect(invocationTemplate).toContain("只转述其中面向用户的 `message` 和唯一 `recovery`");
    expect(invocationTemplate).toContain("没有明确的下一步时，停在这里");
    for (const skill of officialSkills) {
      const content = await readFile(path.join(sourceRoot, skill, "SKILL.md"), "utf8");
      const tree = await skillTreeText(path.join(sourceRoot, skill));
      expect(content.match(/\{\{DXC_CLI_INVOCATION\}\}/g)).toHaveLength(1);
      expect(tree).not.toMatch(/heredoc|变量赋值|临时脚本|DXC_WORKFLOW_|retryAfterMs/u);
      expect(content).not.toMatch(/@deployxai\/dxc@\d/);
      for (const banned of bannedSkillTerms) {
        expect(tree).not.toContain(banned);
      }
    }
  });

  it("makes every long-lived Skill a complete host interface without local implementation details", async () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../../../skills");
    for (const [skillName, commands] of Object.entries(longLivedSkillContracts)) {
      const content = await readFile(path.join(sourceRoot, skillName, "SKILL.md"), "utf8");
      for (const command of commands) {
        expect(content, `${skillName}:${command}`).toContain(command);
      }
      for (const detail of [
        "~/.dxc",
        "contentSha256",
        "chunkSha256",
        "sourceSha256",
        "databasePath",
        "profilePath",
        "memoryPath",
        "--scope",
        "recovery",
        "retryable",
        "nextAction",
        "不透明",
      ]) {
        expect(content, `${skillName}:${detail}`).not.toContain(detail);
      }
    }
  });

  it("keeps every dxc-memory kind explicit in the Skill and executable by the CLI", async () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../../../skills");
    const content = await readFile(path.join(sourceRoot, "dxc-memory", "SKILL.md"), "utf8");
    expect(content).not.toContain("<适合类型>");
    for (const kind of CONTENT_MEMORY_KINDS) {
      expect(content, kind).toContain(`\`${kind}\``);
    }

    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-kind-contract-"));
    temporaryRoots.push(root);
    for (const kind of CONTENT_MEMORY_KINDS) {
      const stdout: string[] = [];
      await runCli(
        [
          "node",
          "dxc",
          "memory",
          "add",
          "--content",
          `契约测试：${kind}`,
          "--kind",
          kind,
          ...(kind === "temporary-campaign" ? ["--expires-at", "2027-01-01T00:00:00.000Z"] : []),
          "--json",
        ],
        context(root, stdout, []),
      );
      expect(JSON.parse(stdout.join("")), kind).toMatchObject({
        data: { memory: { kind } },
        ok: true,
      });
    }
  });

  it("tells every semantic stage how to apply workflow memory modes", async () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../../../skills");
    for (const skillName of [
      "dxc-research",
      "dxc-content-brief",
      "dxc-article-outline",
      "dxc-article-write",
      "dxc-title-write",
      "dxc-visual-plan",
      "dxc-content-review",
    ]) {
      const content = await readFile(path.join(sourceRoot, skillName, "SKILL.md"), "utf8");
      expect(content, skillName).toContain("`enforce`");
      expect(content, skillName).toContain("`guide`");
      expect(content, skillName).toContain("`suggest`");
      expect(content, skillName).toContain("`expression`");
    }
  });

  it("keeps expert methods reachable and aligned with current work-item inputs", async () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../../../skills");
    let referenceCharacters = 0;
    for (const [skillName, referenceNames] of Object.entries(expertReferences)) {
      const skill = await readFile(path.join(sourceRoot, skillName, "SKILL.md"), "utf8");
      for (const referenceName of referenceNames) {
        const reference = await readFile(
          path.join(sourceRoot, skillName, "references", referenceName),
          "utf8",
        );
        referenceCharacters += reference.replaceAll("\r\n", "\n").length;
        expect(skill, skillName).toContain(`(references/${referenceName})`);
        for (const banned of bannedExpertReferenceTerms) {
          expect(reference, `${skillName}:${referenceName}:${banned}`).not.toContain(banned);
        }
      }
    }
    expect(referenceCharacters).toBeLessThanOrEqual(expertReferenceCharacterBudget);

    const writingMethods = await readFile(
      path.join(sourceRoot, "dxc-article-write", "references", "writing-methods.md"),
      "utf8",
    );
    const antiAiChecklist = await readFile(
      path.join(sourceRoot, "dxc-article-write", "references", "anti-ai-checklist.md"),
      "utf8",
    );
    const articleSkill = await readFile(
      path.join(sourceRoot, "dxc-article-write", "SKILL.md"),
      "utf8",
    );
    expect(articleSkill).toContain("chmod 600");
    const outlineMethods = await readFile(
      path.join(sourceRoot, "dxc-article-outline", "references", "structure-reference.md"),
      "utf8",
    );
    expect(outlineMethods).toContain("实践复盘：发生 → 约束 → 处理 → 验证 → 可借用边界");
    expect(
      await readFile(
        path.join(sourceRoot, "dxc-article-outline", "references", "outline-methods.md"),
        "utf8",
      ),
    ).toContain("不默认实践复盘");
    expect(outlineMethods).toContain("不能删除核心问题、主张、必要证据与限制");
    expect(writingMethods).toContain("Wikipedia “Signs of AI writing”");
    expect(writingMethods).toContain("`blader/humanizer` 2.11.2");
    expect(writingMethods).toContain("描述性线索，不是判定作者身份的规则");
    expect(writingMethods).toContain("最新模型部分仍可能滞后");
    expect(writingMethods).toContain("每个实质段落末尾一到三句都做删除测试");
    expect(writingMethods).toContain("单个词、破折号、列表或格式不能证明 AI 味");
    expect(writingMethods).toContain("没有素材时保持自然直接，不编第一人称、经历、情绪或幽默");
    expect(writingMethods).toContain("正文服从大纲选定的主结构，不自行切换");
    expect(writingMethods).toContain("不把未验证处理写成可借用方法");
    expect(antiAiChecklist).toContain("## C. 本轮新增的 12 项");
    expect(antiAiChecklist).toContain("## D. 整体文章回归门");
    expect(articleSkill).toContain("每一轮校验必须使用新 subagent");
    expect(articleSkill).toContain("才第一次向用户展示完整稿");

    const reviewTree = await skillTreeText(path.join(sourceRoot, "dxc-content-review"));
    for (const inaccessible of inaccessibleReviewTerms) {
      expect(reviewTree, inaccessible).not.toContain(inaccessible);
    }
  });

  it("keeps controller, content stages, and delivery within their command boundaries", async () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../../../skills");
    const controller = await readFile(
      path.join(sourceRoot, "dxc-content-workflow", "SKILL.md"),
      "utf8",
    );
    expect(
      new Set(
        [
          ...controller.matchAll(
            /workflow (start|next|advance|complete|preview|deliver|repair-knowledge)/gu,
          ),
        ].map((match) => match[1]),
      ),
    ).toEqual(new Set(["start", "next"]));
    for (const stageSkill of officialSkills.slice(1, 9)) {
      expect(controller).not.toContain(stageSkill);
    }
    for (const stageSkill of officialSkills.slice(1, 8)) {
      const content = await readFile(path.join(sourceRoot, stageSkill, "SKILL.md"), "utf8");
      const commands = new Set(
        [
          ...content.matchAll(
            /workflow (start|next|advance|complete|preview|deliver|repair-knowledge)/gu,
          ),
        ].map((match) => match[1]),
      );
      expect(
        [...commands].every((command) => ["start", "advance"].includes(command!)),
        stageSkill,
      ).toBe(true);
      expect(commands.has("start"), stageSkill).toBe(true);
      expect(commands.has("advance"), stageSkill).toBe(true);
      expect(content, stageSkill).toContain("再执行一次不带确认的推进");
      expect(content, stageSkill).toContain("不采用则停下");
    }
    const publisher = await readFile(
      path.join(sourceRoot, "dxc-wechat-publisher", "SKILL.md"),
      "utf8",
    );
    expect(
      new Set(
        [
          ...publisher.matchAll(
            /workflow (start|next|advance|complete|preview|deliver|repair-knowledge)/gu,
          ),
        ].map((match) => match[1]),
      ),
    ).toEqual(new Set(["advance"]));

    expect(controller).not.toMatch(/研究=`|Brief=`|大纲=`|正文=`/u);
    expect(controller).toContain("workflow refresh-context --project");
    for (const stageSkill of officialSkills.slice(1, 8)) {
      const content = await readFile(path.join(sourceRoot, stageSkill, "SKILL.md"), "utf8");
      expect(content, stageSkill).toContain("memory signals record --automatic --project");
    }

    const quoteCurator = await readFile(
      path.join(sourceRoot, "dxc-quote-curator", "SKILL.md"),
      "utf8",
    );
    expect(quoteCurator).toContain("本人明确原创");
    expect(quoteCurator).toContain("第三方必须附 `--attribution <署名>`");
    expect(publisher).not.toContain("--browser");
    expect(publisher).toContain("最终预览");
    for (const stageSkill of officialSkills.slice(1, 9)) {
      const content = await readFile(path.join(sourceRoot, stageSkill, "SKILL.md"), "utf8");
      for (const otherStageSkill of officialSkills.slice(1, 9)) {
        if (otherStageSkill !== stageSkill) {
          expect(content, `${stageSkill}:${otherStageSkill}`).not.toContain(otherStageSkill);
        }
      }
    }
  });

  it("keeps workflow Skills as user-facing instructions rather than CLI protocol interpreters", async () => {
    const sourceRoot = path.resolve(import.meta.dirname, "../../../skills");
    const prohibited = [
      "DXC_WORKFLOW_",
      "DXC_WORK_ITEM_",
      "retryable",
      "retryAfterMs",
      "recovery",
      "nextAction",
      "dxcScaffold",
      "frontmatter",
      "presentation",
      "--repair-knowledge",
      "--browser",
      "错误顶层",
      "不透明",
    ];
    for (const skillName of officialSkills) {
      const content = await readFile(path.join(sourceRoot, skillName, "SKILL.md"), "utf8");
      const tree = await skillTreeText(path.join(sourceRoot, skillName));
      for (const term of prohibited) {
        expect(tree, `${skillName}:${term}`).not.toContain(term);
      }
      expect(content, skillName).not.toContain("自动重试");
    }

    for (const skillName of officialSkills.slice(1, 8)) {
      const content = await readFile(path.join(sourceRoot, skillName, "SKILL.md"), "utf8");
      expect(content, skillName).toContain(
        "dxc-self-hosted workflow advance --work-item <当前工作项> --json",
      );
      expect(content, skillName).toContain("--confirm --json");
      expect(content, skillName).toMatch(/(?:当前阶段资料|文章资料).+写作区/u);
    }
    const independentEntries = {
      "dxc-article-outline": "outline",
      "dxc-article-write": "article",
      "dxc-content-brief": "brief",
      "dxc-content-review": "quality-review",
      "dxc-research": "research",
      "dxc-title-write": "titles",
      "dxc-visual-plan": "visual-plan",
    } as const;
    for (const [skillName, stage] of Object.entries(independentEntries)) {
      const content = await readFile(path.join(sourceRoot, skillName, "SKILL.md"), "utf8");
      expect(content, skillName).toContain(
        `dxc-self-hosted workflow start --project <项目总览返回的 projectId> --from ${stage} --json`,
      );
      expect(content, skillName).toContain("把项目总览结构化结果中的 `projectId` 原样传递");
      expect(content, skillName).toContain("上下文丢失时，重新读取项目总览");
      expect(content, skillName).toContain("不得从文章标题猜测或重建");
    }

    const workflow = await readFile(
      path.join(sourceRoot, "dxc-content-workflow", "SKILL.md"),
      "utf8",
    );
    const projectOverview = await readFile(
      path.join(sourceRoot, "dxc-project-overview", "SKILL.md"),
      "utf8",
    );
    for (const [skillName, content] of [
      ["dxc-content-workflow", workflow],
      ["dxc-project-overview", projectOverview],
    ] as const) {
      expect(content, skillName).toContain("把项目总览结构化结果中的 `projectId` 原样传递");
      expect(content, skillName).toContain("上下文丢失时，重新读取项目总览");
      expect(content, skillName).toContain("不得从文章标题");
    }

    const publisher = await readFile(
      path.join(sourceRoot, "dxc-wechat-publisher", "SKILL.md"),
      "utf8",
    );
    expect(publisher).toContain("只展示它给出的名称");
    expect(publisher).toContain("已经实际查看");
    expect(publisher).toContain("不要重复创建草稿");
  });

  it("does not report a failed install when only temporary cleanup is blocked", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skills-cleanup-"));
    temporaryRoots.push(root);
    const result = await new SkillInstaller(root, root, async (target, options) => {
      if (String(target).includes(".dxc-skill-transactions")) {
        throw new Error("simulated host delete shim failure");
      }
      await rm(target, options);
    }).install({
      directory: path.join(root, "host-skills"),
      force: false,
    });

    expect(result.installed).toHaveLength(14);
    expect(result.cleanupWarnings).toHaveLength(14);
    expect(result.cleanupWarnings).toEqual(
      expect.arrayContaining(["dxc-profile:transaction", "dxc-memory:transaction"]),
    );
    expect(
      (await readdir(path.join(root, "host-skills"))).filter(
        (name) => name.startsWith(".dxc-install-") || name.startsWith(".dxc-backup-"),
      ),
    ).toEqual([]);
    expect(
      await readFile(path.join(root, "host-skills", "dxc-profile", "SKILL.md"), "utf8"),
    ).toContain("name: dxc-profile");
  });

  it("reports legacy and unofficial DxC skills without deleting them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skills-conflicts-"));
    temporaryRoots.push(root);
    const target = path.join(root, "host-skills");
    const legacy = path.join(target, "dx-content-delivery-ops");
    const unofficial = path.join(target, "dxc-workflow-friction");
    await mkdir(legacy, { recursive: true });
    await mkdir(unofficial, { recursive: true });
    await writeFile(path.join(legacy, "SKILL.md"), "legacy");
    await writeFile(path.join(unofficial, "SKILL.md"), "unofficial");

    const stdout: string[] = [];
    await runCli(
      ["node", "dxc", "skills", "install", "--directory", target, "--json"],
      context(root, stdout, []),
    );

    const result = JSON.parse(stdout.join("")) as {
      data: {
        conflicts: Array<{ name: string; reason: string; recovery: string }>;
      };
    };
    expect(result.data.conflicts.map(({ name, reason }) => ({ name, reason }))).toEqual([
      { name: "dx-content-delivery-ops", reason: "legacy-dxc-skill" },
      { name: "dxc-workflow-friction", reason: "unofficial-dxc-skill" },
    ]);
    for (const conflict of result.data.conflicts) {
      expect(conflict.recovery).toContain("移出启用目录");
    }
    await expect(readFile(path.join(legacy, "SKILL.md"), "utf8")).resolves.toBe("legacy");
    await expect(readFile(path.join(unofficial, "SKILL.md"), "utf8")).resolves.toBe("unofficial");
  });

  it("installs all official Skills and preserves an existing copy without --force", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skills-"));
    temporaryRoots.push(root);
    const target = path.join(root, "host-skills");
    const stdout: string[] = [];
    const stderr: string[] = [];

    await runCli(
      ["node", "dxc", "skills", "install", "--directory", target, "--json"],
      context(root, stdout, stderr),
    );
    const result = JSON.parse(stdout.join("")) as {
      data: {
        cliVersion: string;
        installed: string[];
        skipped: string[];
        skillSetVersion: string;
      };
      ok: boolean;
    };
    expect(result.ok).toBe(true);
    expect(result.data.cliVersion).toBe(cliPackage.version);
    expect(result.data.skillSetVersion).toBe(cliPackage.version);
    expect(result.data.installed).toEqual([
      "dxc-content-workflow",
      "dxc-research",
      "dxc-content-brief",
      "dxc-article-outline",
      "dxc-article-write",
      "dxc-title-write",
      "dxc-visual-plan",
      "dxc-content-review",
      "dxc-wechat-publisher",
      "dxc-project-overview",
      "dxc-profile",
      "dxc-memory",
      "dxc-knowledge",
      "dxc-quote-curator",
    ]);
    const installationManifest = JSON.parse(
      await readFile(path.join(target, ".dxc-self-hosted-installation.json"), "utf8"),
    ) as {
      aggregateHash: string;
      installerCliVersion: string;
      officialSkillCount: number;
      skillSetVersion: string;
      skills: Array<{ contentHash: string; name: string; skillSetVersion: string }>;
    };
    expect(installationManifest).toMatchObject({
      installerCliVersion: cliPackage.version,
      officialSkillCount: 14,
      skillSetVersion: cliPackage.version,
    });
    expect(installationManifest.aggregateHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(installationManifest.skills).toHaveLength(14);
    expect(JSON.stringify(installationManifest)).not.toContain(root);

    const healthyDoctor = await runDoctor({
      currentDirectory: root,
      nodeVersion: "v24.0.0",
      skillDirectory: target,
      sqliteFts5Available: true,
    });
    expect(healthyDoctor.data.checks).toContainEqual({
      message: "Official DxC Skills match this CLI",
      name: "official-skills",
      status: "ok",
    });
    expect(healthyDoctor.data.checks).toContainEqual({
      message: "No stale DxC installer directories are visible to the host Skill scanner",
      name: "skill-install-residue",
      status: "ok",
    });
    const staleBackup = path.join(target, ".dxc-backup-dxc-memory-old");
    await mkdir(staleBackup);
    await writeFile(path.join(staleBackup, "SKILL.md"), "stale backup");
    const residueDoctor = await runDoctor({
      currentDirectory: root,
      nodeVersion: "v24.0.0",
      skillDirectory: target,
      sqliteFts5Available: true,
    });
    expect(residueDoctor.ok).toBe(false);
    expect(residueDoctor.data.checks).toContainEqual({
      message:
        "Stale DxC installer directories are visible to the host Skill scanner; move them outside the Skill directory and reload the host",
      name: "skill-install-residue",
      status: "error",
    });
    await rm(staleBackup, { force: true, recursive: true });
    expect(await readFile(path.join(target, "dxc-profile", "SKILL.md"), "utf8")).toContain(
      "name: dxc-profile",
    );
    for (const skill of officialSkills) {
      const installed = await readFile(path.join(target, skill, "SKILL.md"), "utf8");
      const installedTree = await skillTreeText(path.join(target, skill));
      expect(installed).toContain(`本 Skill 的版本是 \`${cliPackage.version}\``);
      expect(installed).toContain("PATH 中的全局入口：`dxc-self-hosted <参数>`");
      expect(installed).not.toContain("npm exec");
      expect(installed).not.toContain("npm.cmd exec");
      expect(installed).not.toContain("npx dxc");
      expect(installed).not.toContain("{{DXC_CLI_INVOCATION}}");
      expect(installed).not.toContain("{{DXC_HOST_PREVIEW}}");
      expect(installed).not.toContain("{{VERSION}}");
      for (const banned of bannedSkillTerms) {
        expect(installedTree).not.toContain(banned);
      }
      if (skill === "dxc-wechat-publisher") {
        expect(installed).toContain("才把这一个链接作为可点击的最终降级展示给用户");
        expect(installed).toContain("提供公众号模板下拉列表");
        expect(installed).toContain("宿主不得解析、猜测或传递模板 ID");
        expect(installed).toContain("不会创建、更新或删除公众号草稿");
        expect(installed).toContain("不要要求重复预览或第二次确认");
        expect(installed).toContain("CLI 同时返回当前 DxC 项目的返修候选");
        expect(installed).toContain("宿主不得调用 `start --from`");
        expect(installed).not.toContain("revisionChoice");
        expect(installed).not.toContain("wechat-minimal@1");
      }
    }
    for (const [skillName, referenceNames] of Object.entries(expertReferences)) {
      const installedSkill = await readFile(path.join(target, skillName, "SKILL.md"), "utf8");
      for (const referenceName of referenceNames) {
        const installedReference = await readFile(
          path.join(target, skillName, "references", referenceName),
          "utf8",
        );
        const sourceReference = await readFile(
          path.resolve(
            import.meta.dirname,
            "../../../skills",
            skillName,
            "references",
            referenceName,
          ),
          "utf8",
        );
        expect(installedReference, `${skillName}:${referenceName}`).toBe(sourceReference);
        expect(installedSkill, skillName).toContain(`(references/${referenceName})`);
        for (const banned of bannedExpertReferenceTerms) {
          expect(installedReference, `${skillName}:${referenceName}:${banned}`).not.toContain(
            banned,
          );
        }
      }
    }

    await writeFile(path.join(target, "dxc-profile", "local-note.txt"), "preserve me");
    stdout.length = 0;
    await runCli(
      ["node", "dxc", "skills", "install", "--directory", target, "--json"],
      context(root, stdout, stderr),
    );
    const second = JSON.parse(stdout.join("")) as {
      data: { installed: string[]; skipped: string[] };
    };
    expect(second.data.installed).toEqual([]);
    expect(second.data.skipped).toHaveLength(14);
    expect(await readFile(path.join(target, "dxc-profile", "local-note.txt"), "utf8")).toBe(
      "preserve me",
    );

    await writeFile(
      path.join(target, "dxc-profile", "SKILL.md"),
      `${await readFile(path.join(target, "dxc-profile", "SKILL.md"), "utf8")}\nchanged\n`,
    );
    const tamperedDoctor = await runDoctor({
      currentDirectory: root,
      nodeVersion: "v24.0.0",
      skillDirectory: target,
      sqliteFts5Available: true,
    });
    expect(tamperedDoctor.data.checks).toContainEqual({
      message:
        "Official DxC Skills are missing, modified, conflicting, or from another CLI version",
      name: "official-skills",
      status: "error",
    });

    stdout.length = 0;
    await runCli(
      ["node", "dxc", "skills", "install", "--directory", target, "--force", "--json"],
      context(root, stdout, stderr),
    );
    const forced = JSON.parse(stdout.join("")) as {
      data: { installed: string[]; skipped: string[] };
    };
    expect(forced.data.installed).toHaveLength(14);
    expect(forced.data.skipped).toEqual([]);
    await expect(
      readFile(path.join(target, "dxc-profile", "local-note.txt"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });

    expect(
      await readFile(path.join(target, "dxc-content-workflow", "agents/openai.yaml"), "utf8"),
    ).toContain("allow_implicit_invocation: true");
    for (const skill of [
      "dxc-project-overview",
      "dxc-profile",
      "dxc-memory",
      "dxc-knowledge",
      "dxc-quote-curator",
    ]) {
      expect(await readFile(path.join(target, skill, "agents/openai.yaml"), "utf8")).toContain(
        "allow_implicit_invocation: true",
      );
    }
    expect(await readFile(path.join(target, "dxc-content-workflow", "SKILL.md"), "utf8")).toContain(
      "dxc-self-hosted workflow next",
    );
    for (const skill of [
      "dxc-research",
      "dxc-content-brief",
      "dxc-article-outline",
      "dxc-article-write",
      "dxc-title-write",
      "dxc-visual-plan",
      "dxc-content-review",
      "dxc-wechat-publisher",
    ]) {
      expect(await readFile(path.join(target, skill, "agents/openai.yaml"), "utf8")).toContain(
        "allow_implicit_invocation: false",
      );
      expect(await readFile(path.join(target, skill, "SKILL.md"), "utf8")).not.toContain(
        "project checkpoint",
      );
    }
  });
});
