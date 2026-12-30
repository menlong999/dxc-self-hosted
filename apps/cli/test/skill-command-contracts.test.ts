import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CONTENT_PROFILE_FIELDS,
  CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
  contentProfileSessionResultSchema,
  contentWorkflowInspectResultSchema,
  contentWorkflowNextResultSchema,
  contentKnowledgeErrorResultSchema,
  contentKnowledgeQuoteMutationResultSchema,
  contentKnowledgeSearchResultSchema,
} from "@dxc/contracts";
import { describe, expect, it, vi } from "vitest";
import { KnowledgeCli } from "../src/knowledge.js";
import { LocalBgeKnowledgeEmbedder } from "../src/knowledge-embedding.js";
import { runCli } from "../src/program.js";
import { SkillInstaller } from "../src/skills.js";

// Execute commands taken from installed public instructions, without filling missing flags
// from CLI implementation knowledge. Placeholder values represent explicit user input/results.
function documentedCommand(
  source: string,
  match: string,
  values: Record<string, string>,
): string[] {
  const command = [...source.matchAll(/`(dxc-self-hosted [^`]+)`/gu)]
    .map((item) => item[1]!)
    .find((item) => item.includes(match));
  if (command === undefined) throw new Error(`Skill has no executable command for ${match}`);
  return (command.match(/<[^>]+>|\S+/gu) ?? []).slice(1).map((part) => {
    if (!part.startsWith("<")) return part;
    const value = values[part];
    if (value === undefined) throw new Error(`No authorized value for ${part}`);
    return value;
  });
}

async function execute(root: string, args: string[]): Promise<unknown> {
  const stdout: string[] = [];
  const frames: string[] = [];
  await runCli(["node", "dxc", ...args], {
    currentDirectory: root,
    homeDirectory: root,
    nodeVersion: "v24.0.0",
    setExitCode: () => undefined,
    writeStdout: (value) => stdout.push(value),
    writeStderr: () => undefined,
    writeMachineFrame: (value) => frames.push(value),
  });
  expect(frames).toEqual([`DXC_RESULT ${stdout.join("").trim()}\n`]);
  return JSON.parse(stdout.join("")) as unknown;
}

async function installedSkill(root: string, name: string): Promise<string> {
  const directory = path.join(root, "installed-skills");
  await new SkillInstaller(root, root).install({ directory, force: false });
  return readFile(path.join(directory, name, "SKILL.md"), "utf8");
}

describe("installed Skill command contracts", () => {
  it("inspects and adopts a user article using installed Skill commands and emits one final result", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "dxc-skill-import-command-")));
    try {
      const skill = await installedSkill(root, "dxc-content-workflow");
      const source = path.join(root, "ready.txt");
      await writeFile(source, "一篇完整文章\n\n从真实问题展开。\n\n给出明确的判断。\n");
      const inspected = contentWorkflowInspectResultSchema.parse(
        await execute(root, documentedCommand(skill, "workflow inspect", { "<用户文件>": source })),
      );
      const adopted = contentWorkflowNextResultSchema.parse(
        await execute(
          root,
          documentedCommand(skill, "workflow start --source", {
            "<同一文件>": source,
            "<inspect 返回的 sourceSha256>": inspected.data.sourceSha256,
            "<所选阶段>": "titles",
            "<缺失时用户提供的署名>": "作者",
          }),
        ),
      );
      expect(adopted.data.workItem.stage).toBe("titles");
      await writeFile(source, "来源已变更");
      expect(
        await execute(root, [
          "workflow",
          "start",
          "--source",
          source,
          "--source-sha256",
          inspected.data.sourceSha256,
          "--from",
          "titles",
          "--author",
          "作者",
          "--json",
        ]),
      ).toMatchObject({
        ok: false,
        error: { code: "DXC_WORKFLOW_INPUT_INVALID", actual: "source-changed" },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("completes real profile questions and updates every documented field using returned question types", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skill-profile-command-"));
    try {
      const skill = await installedSkill(root, "dxc-profile");
      const answerQuestion = async (result: unknown) => {
        const current = contentProfileSessionResultSchema.parse(result);
        if (current.data.status !== "question") throw new Error("expected question");
        const { profileSessionId, question } = current.data;
        const args =
          question.inputType === "text"
            ? documentedCommand(skill, "--text <用户原话>", {
                "<当前 profileSessionId>": profileSessionId,
                "<用户原话>": `用户明确回答 ${question.field}`,
              })
            : documentedCommand(skill, "--choice <所选 choiceId>", {
                "<当前 profileSessionId>": profileSessionId,
                "<所选 choiceId>": question.choices[0]!.choiceId,
              });
        if (question.inputType === "multi-choice")
          args.push("--choice", question.choices[1]!.choiceId);
        return contentProfileSessionResultSchema.parse(await execute(root, args));
      };
      let result = contentProfileSessionResultSchema.parse(
        await execute(root, documentedCommand(skill, "profile begin --field all", {})),
      );
      while (result.data.status === "question") result = await answerQuestion(result);
      expect(result.data.profile.displayName).toBe("用户明确回答 display-name");
      const fields = [...skill.matchAll(/\|[^|\n]+\|\s*`([a-z-]+)`\s*\|/gu)].map(
        (item) => item[1]!,
      );
      expect(fields.sort()).toEqual(
        CONTENT_PROFILE_FIELDS.filter((field) => field !== "all").sort(),
      );
      for (const field of fields) {
        const begun = await execute(
          root,
          documentedCommand(skill, "profile begin --field <字段>", { "<字段>": field }),
        );
        const updated = await answerQuestion(begun);
        expect(updated.data.status).toBe("completed");
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("records the documented quote origin, attribution, source, and verbatim boundary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skill-quote-command-"));
    const embeddings = vi
      .spyOn(LocalBgeKnowledgeEmbedder.prototype, "embedDocuments")
      .mockImplementation((texts) =>
        Promise.resolve(
          texts.map(() => {
            const vector = new Float32Array(CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS);
            vector[0] = 1;
            return vector;
          }),
        ),
      );
    try {
      const skill = await installedSkill(root, "dxc-quote-curator");
      const args = documentedCommand(skill, "knowledge quotes add", {
        "<正文>": "先观察材料，再决定怎么表达。",
        "<original|third-party>": "third-party",
        "<使用边界>": "needs-verification",
      });
      const missingAttribution = contentKnowledgeErrorResultSchema.parse(await execute(root, args));
      expect(missingAttribution.error.code).toBe("DXC_KNOWLEDGE_QUOTE_INVALID");
      for (const [template, value] of [
        ["--attribution <署名>", "测试作者"],
        ["--source <出处>", "作者提供的材料"],
      ]) {
        expect(skill).toContain(`\`${template}\``);
        args.push(template!.split(" ")[0]!, value!);
      }
      const result = await execute(root, args);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      const saved = contentKnowledgeQuoteMutationResultSchema.parse(result);
      expect(saved.data.quote).toMatchObject({
        origin: "third-party",
        attribution: "测试作者",
        source: "作者提供的材料",
        verbatimUse: "needs-verification",
      });
    } finally {
      embeddings.mockRestore();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("continues the same search only with a returned user choice, and rejects a changed query", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-skill-knowledge-command-"));
    try {
      const skill = await installedSkill(root, "dxc-knowledge");
      await writeFile(
        path.join(root, "history.md"),
        "# 现金流复盘\n\n现金流不足时先缩减固定成本，再按周观察现金流变化，不能以收入替代现金流。\n",
      );
      await new KnowledgeCli({ currentDirectory: root, homeDirectory: root }).importArticles({
        files: ["history.md"],
        lexicalOnly: true,
      });
      const failed = contentKnowledgeErrorResultSchema.parse(
        await execute(
          root,
          documentedCommand(skill, "knowledge search <用户的写作目标>", {
            "<用户的写作目标>": "现金流",
          }),
        ),
      );
      const action = failed.error.details?.nextAction;
      if (action?.type !== "select-choice") throw new Error("expected controlled choice");
      const selected = action.choices.find((choice) => choice.label === "本次仅使用关键词")!;
      const continued = documentedCommand(skill, "knowledge search <原写作目标>", {
        "<原写作目标>": "现金流",
        "<所选 choiceId>": selected.choiceId,
      });
      const found = contentKnowledgeSearchResultSchema.parse(await execute(root, continued));
      expect(found.data).toMatchObject({
        mode: "lexical",
        query: "现金流",
        sourceFilter: "history",
      });
      expect(found.data.results).toHaveLength(1);
      const changed = [...continued];
      changed[2] = "其他问题";
      const invalid = contentKnowledgeErrorResultSchema.parse(await execute(root, changed));
      expect(invalid.error.code).toBe("DXC_KNOWLEDGE_QUERY_INVALID");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
