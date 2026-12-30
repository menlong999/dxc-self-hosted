import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveNpmExecutable,
  resolveGlobalInstallInvocation,
  resolveNpmInvocation,
} from "./npm-executable.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPackage = JSON.parse(
  await readFile(path.join(repositoryRoot, "apps", "cli", "package.json"), "utf8"),
);
const pinnedDxcPackage = `@deployxai/dxc-self-hosted@${cliPackage.version}`;
const publishedDxcPackage = "@deployxai/dxc-self-hosted";

describe("npm executable resolution", () => {
  it.each([
    ["win32", "npm.cmd"],
    ["darwin", "npm"],
    ["linux", "npm"],
  ])("resolves npm executable for %s", (platform, expected) => {
    expect(resolveNpmExecutable(platform)).toBe(expected);
  });

  it("uses cmd.exe only for the Windows npm.cmd shim", () => {
    expect(resolveNpmInvocation("win32")).toEqual({ executable: "npm.cmd", shell: true });
    expect(resolveNpmInvocation("darwin")).toEqual({ executable: "npm", shell: false });
    expect(resolveNpmInvocation("linux")).toEqual({ executable: "npm", shell: false });
  });

  it("installs one exact global CLI package before normal PATH-based use", () => {
    expect(resolveGlobalInstallInvocation("win32", pinnedDxcPackage)).toEqual({
      executable: "npm.cmd",
      shell: true,
      arguments: [
        "install",
        "--global",
        "--registry=https://registry.npmjs.org/",
        pinnedDxcPackage,
      ],
    });
  });

  it("uses one generated cross-platform invocation template for every official Skill", async () => {
    const skillsRoot = path.join(repositoryRoot, "skills");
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
      "dxc-knowledge",
      "dxc-memory",
      "dxc-profile",
      "dxc-quote-curator",
    ];

    expect(officialSkills).toHaveLength(14);
    for (const skillName of officialSkills) {
      const skill = await readFile(path.join(skillsRoot, skillName, "SKILL.md"), "utf8");
      expect(skill, skillName).toContain("{{DXC_CLI_INVOCATION}}");
      expect(skill, skillName).not.toContain(pinnedDxcPackage);
    }
    const invocationTemplate = await readFile(
      path.join(skillsRoot, ".dxc-cli-invocation.template.md"),
      "utf8",
    );
    expect(invocationTemplate).toContain("PATH 中的全局入口：`dxc-self-hosted <参数>`");
    expect(invocationTemplate).toContain("本 Skill 的版本是 `{{VERSION}}`");
    expect(invocationTemplate).toContain("正常任务不得通过 npm");
    for (const requiredContract of [
      "每次只直接执行当前 Skill 明确写出的一个 DxC 命令",
      "字段传递不得经过模型重新生成或自然语言转录",
      "禁止手工复制、拼接、改写、截取、解码、重建、落盘",
      "禁止用 Python、Shell、PowerShell 临时脚本",
      "禁止调用 CLI help",
      "禁止再次调用、轮询、跳阶段、重新进入阶段或创建替代项目",
      "只转述其中面向用户的 `message` 和唯一 `recovery`",
    ]) {
      expect(invocationTemplate).toContain(requiredContract);
    }

    const build = await readFile(
      path.join(repositoryRoot, "scripts/build-cli-package.mjs"),
      "utf8",
    );
    expect(build).toContain(publishedDxcPackage);
    expect(build).toContain('"dxc-self-hosted": "dist/index.js"');
    expect(build).toContain('license: "AGPL-3.0-only"');
    expect(build).not.toContain("postinstall");
  });
  it("keeps the Brief contract and downstream writing decisions in the expert references", async () => {
    const skillsRoot = path.join(repositoryRoot, "skills");
    const references = {
      brief: await readFile(
        path.join(skillsRoot, "dxc-content-brief", "references", "brief-method.md"),
        "utf8",
      ),
      outline: await readFile(
        path.join(skillsRoot, "dxc-article-outline", "references", "outline-methods.md"),
        "utf8",
      ),
      structure: await readFile(
        path.join(skillsRoot, "dxc-article-outline", "references", "structure-reference.md"),
        "utf8",
      ),
      writing: await readFile(
        path.join(skillsRoot, "dxc-article-write", "references", "writing-methods.md"),
        "utf8",
      ),
      authorStyle: await readFile(
        path.join(skillsRoot, "dxc-article-write", "references", "author-style-method.md"),
        "utf8",
      ),
      antiAi: await readFile(
        path.join(skillsRoot, "dxc-article-write", "references", "anti-ai-checklist.md"),
        "utf8",
      ),
      visual: await readFile(
        path.join(skillsRoot, "dxc-visual-plan", "references", "visual-methods.md"),
        "utf8",
      ),
      review: await readFile(
        path.join(skillsRoot, "dxc-content-review", "references", "review-checklist.md"),
        "utf8",
      ),
    };

    for (const requiredBriefDecision of ["核心表达", "证据骨架", "语气与红线"]) {
      expect(references.brief).toContain(requiredBriefDecision);
    }
    expect(references.outline).toContain("消费 Brief");
    expect(references.structure).toContain("实践复盘：发生 → 约束 → 处理 → 验证 → 可借用边界");
    expect(references.outline).toContain("不默认实践复盘");
    expect(references.structure).toContain("不能删除核心问题、主张、必要证据与限制");
    expect(references.writing).toContain("第一遍：只改结构关系");
    expect(references.writing).toContain("第二遍：只改语言节奏");
    expect(references.writing).toContain("单独阅读最后三段并执行删除测试");
    expect(references.writing).toContain("Wikipedia “Signs of AI writing”");
    expect(references.writing).toContain("`blader/humanizer` 2.11.2");
    expect(references.writing).toContain("最新模型部分仍可能滞后");
    expect(references.writing).toContain("每个实质段落末尾一到三句都做删除测试");
    expect(references.writing).toContain("不编第一人称、经历、情绪或幽默");
    expect(references.writing).toContain("正文服从大纲选定的主结构，不自行切换");
    expect(references.writing).toContain("不把未验证处理写成可借用方法");
    expect(references.authorStyle).toContain("至少三篇不同文章");
    expect(references.authorStyle).toContain("工作 DNA 是本次写作的临时判断");
    expect(references.authorStyle).toContain("不得直接搬入新文章");
    expect(references.antiAi).toContain("## C. 本轮新增的 12 项");
    expect(references.antiAi).toContain("## D. 整体文章回归门");
    expect(references.antiAi.match(/^### N(?:0[1-9]|1[0-2]) /gmu)).toHaveLength(12);
    expect(references.review).toContain("两遍去 AI 味");
    expect(references.review).toContain("隔离最后三段执行逐段删除测试");
    expect(references.visual).toContain("生命周期：列出正文和各来源出现的全部阶段");
    expect(references.visual).toContain("由另一材料延伸");
  });

  it("keeps third-party method attribution in the package contract", async () => {
    const notice = await readFile(path.join(repositoryRoot, "THIRD_PARTY_NOTICES.md"), "utf8");
    const buildScript = await readFile(
      path.join(repositoryRoot, "scripts/build-cli-package.mjs"),
      "utf8",
    );
    expect(notice).toContain("Copyright (c) 2025 Siqi Chen");
    expect(notice).toContain("Wikipedia:Signs of AI writing");
    expect(notice).toContain("CC BY-SA 4.0");
    expect(notice).toContain("源自该页面的改编部分按 CC BY-SA 4.0 提供");
    expect(notice).toContain("KKKKhazix/human-writing");
    expect(notice).toContain("larashero3-dotcom/lieflat-less-ai-tone");
    expect(notice).toContain("larashero3-dotcom/writing-dna-skill");
    expect(buildScript).toContain('"THIRD_PARTY_NOTICES.md"');
    expect(buildScript).toContain("Refusing to overwrite existing release candidate");
  });
});
