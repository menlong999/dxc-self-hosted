import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
  contentKnowledgeModelSchema,
} from "@dxc/contracts";
import { describe, expect, it } from "vitest";

import { chunkHistoricalArticle, KnowledgeCli } from "../src/knowledge.js";
import type { KnowledgeEmbedder } from "../src/knowledge-embedding.js";
import { ProjectCli } from "../src/project.js";
import { WorkflowCli } from "../src/workflow.js";

function unitVector(index: number): Float32Array {
  const vector = new Float32Array(CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS);
  vector[index] = 1;
  return vector;
}

class FakeChineseEmbedder implements KnowledgeEmbedder {
  readonly documentBatchSizes: number[] = [];

  readonly model = contentKnowledgeModelSchema.parse({
    dimensions: 512,
    id: "Xenova/bge-small-zh-v1.5",
    quantization: "q8",
    revision: "75c43b069aac4d136ba6bc1122f995fedcfd2781",
  });

  embedDocuments(texts: readonly string[]): Promise<readonly Float32Array[]> {
    this.documentBatchSizes.push(texts.length);
    return Promise.resolve(
      texts.map((text) =>
        text.includes("现金流") || text.includes("克制扩张") ? unitVector(0) : unitVector(1),
      ),
    );
  }

  embedQuery(query: string): Promise<Float32Array> {
    return Promise.resolve(query.includes("创业低谷") ? unitVector(0) : unitVector(2));
  }
}

class UnavailableEmbedder extends FakeChineseEmbedder {
  override embedDocuments(): Promise<readonly Float32Array[]> {
    return Promise.reject(new Error("model unavailable"));
  }

  override embedQuery(): Promise<Float32Array> {
    return Promise.reject(new Error("model unavailable"));
  }
}

describe("dxc local knowledge CLI", () => {
  it("merges short neighbouring sections into a useful contextual chunk", () => {
    const chunks = chunkHistoricalArticle(`
# 长任务不失控

## 目标

正在完成什么。

## 正在进行

当前停在哪一步。

## 下一步

恢复任务后先做什么。
`);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      body: "正在完成什么。\n\n当前停在哪一步。\n\n恢复任务后先做什么。",
      heading: "目标 / 正在进行 / 下一步",
    });
  });

  it("does not interpret headings inside fenced code as article sections", () => {
    const chunks = chunkHistoricalArticle(`
## 外部记忆

状态文件可以帮助恢复任务：

\`\`\`markdown
## 目标
正在完成什么。

## 下一步
恢复任务后先做什么。
\`\`\`
`);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      heading: "外部记忆",
    });
    expect(chunks[0]?.body).toContain("目标");
    expect(chunks[0]?.body).toContain("下一步");
  });

  it("combines local semantic and lexical recall without exposing absolute source paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-"));
    const currentDirectory = path.join(root, "articles");
    const homeDirectory = path.join(root, "home");
    await Promise.all([
      mkdir(currentDirectory, { recursive: true }),
      mkdir(homeDirectory, { recursive: true }),
    ]);
    const hardLessonPath = path.join(currentDirectory, "hard-lesson.md");
    const travelPath = path.join(currentDirectory, "summer-travel.md");
    await Promise.all([
      writeFile(
        hardLessonPath,
        "# 一次差点失败的扩张\n\n## 真实经历\n\n那段现金流快断了的日子教会我克制扩张，也让我开始把生存周期放在增长速度之前。",
      ),
      writeFile(travelPath, "# 夏日旅行清单\n\n去海边需要准备遮阳伞、防晒霜和足够的饮用水。"),
    ]);

    const databasePath = path.join(homeDirectory, ".dxc-self-hosted", "content-memory.sqlite");
    const cli = new KnowledgeCli({
      currentDirectory,
      databasePath,
      embedder: new FakeChineseEmbedder(),
      homeDirectory,
      isModelCached: () => Promise.resolve(true),
      now: () => new Date("2026-07-26T03:04:05.000Z"),
    });

    try {
      const imported = await cli.importArticles({
        files: ["hard-lesson.md", "summer-travel.md"],
        lexicalOnly: false,
      });
      expect(imported.data.imported.map((item) => item.status)).toEqual(["created", "created"]);
      expect(imported.data.skipped).toEqual([]);
      expect(JSON.stringify(imported)).not.toContain(root);
      if (process.platform !== "win32") {
        expect((await stat(databasePath)).mode & 0o777).toBe(0o600);
      }

      const semantic = await cli.search("创业低谷", "hybrid", 4);
      const semanticHistory = semantic.data.results.find(
        (result) => result.sourceType === "history-article",
      );
      expect(semanticHistory?.title).toBe("一次差点失败的扩张");
      expect(semanticHistory?.snippet).toContain("现金流快断了");
      expect(semanticHistory?.lanes).toContain("semantic");

      const lexical = await cli.search("遮阳伞", "lexical", 4);
      const lexicalHistory = lexical.data.results.find(
        (result) => result.sourceType === "history-article",
      );
      expect(lexicalHistory?.title).toBe("夏日旅行清单");
      expect(lexicalHistory?.lanes).toEqual(["lexical"]);

      expect((await cli.search("量子物理", "semantic", 4)).data.results).toEqual([]);

      const duplicate = await cli.importArticles({
        files: ["hard-lesson.md"],
        lexicalOnly: false,
      });
      expect(duplicate.data.imported[0]?.status).toBe("unchanged");
      expect(duplicate.data.skipped).toEqual([]);

      const status = await cli.status();
      expect(status.data.articleCount).toBe(2);
      expect(status.data.chunkCount).toBeGreaterThanOrEqual(2);
      expect(status.data.semanticIndexedChunkCount).toBe(status.data.chunkCount);
      expect(status.data.modelCached).toBe(true);

      const hardLessonRef = semanticHistory?.knowledgeRef;
      expect(hardLessonRef).toBeDefined();
      if (hardLessonRef !== undefined) {
        await writeFile(
          hardLessonPath,
          "# 一次差点失败的扩张\n\n## 真实经历\n\n更新后的文章要求删除前重新检索并确认当前内容。",
        );
        await cli.importArticles({ files: ["hard-lesson.md"], lexicalOnly: false });
        await expect(cli.remove(hardLessonRef)).rejects.toMatchObject({
          code: "DXC_KNOWLEDGE_REFERENCE_STALE",
        });
        const currentResult = (await cli.search("删除前重新检索", "lexical", 4)).data.results.find(
          (result) => result.sourceType === "history-article",
        );
        expect(currentResult).toBeDefined();
        if (currentResult !== undefined) {
          expect((await cli.remove(currentResult.knowledgeRef)).data.removed).toBe(true);
        }
      }
      expect((await cli.status()).data.articleCount).toBe(1);
      await expect(cli.remove("not-an-article-id")).rejects.toMatchObject({
        code: "DXC_KNOWLEDGE_REFERENCE_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not silently downgrade hybrid search when semantic vectors are absent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-"));
    const articlePath = path.join(root, "article.md");
    await writeFile(
      articlePath,
      "# 一篇文章\n\n这是一个只建立关键词索引的历史片段，用于验证离线查询行为。",
    );
    const cli = new KnowledgeCli({
      currentDirectory: root,
      databasePath: path.join(root, "content-memory.sqlite"),
      embedder: new FakeChineseEmbedder(),
      homeDirectory: root,
      isModelCached: () => Promise.resolve(false),
    });

    try {
      await cli.importArticles({ files: ["article.md"], lexicalOnly: true });
      const failure = await cli.search("历史片段", "hybrid", 4).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        code: "DXC_KNOWLEDGE_SEMANTIC_NOT_READY",
        details: {
          nextAction: {
            choices: [{ label: "重试本地语义模型" }, { label: "本次仅使用关键词" }],
            purpose: "knowledge-model-unavailable",
            type: "select-choice",
          },
        },
      });
      const choices = (
        failure as {
          details: { nextAction: { choices: Array<{ choiceId: string; label: string }> } };
        }
      ).details.nextAction.choices;
      const lexicalChoice = choices.find((choice) => choice.label === "本次仅使用关键词")!;
      expect(
        (await cli.search("历史片段", "hybrid", 4, lexicalChoice.choiceId)).data.results,
      ).not.toHaveLength(0);
      await expect(
        cli.search("另一个查询", "hybrid", 4, lexicalChoice.choiceId),
      ).rejects.toMatchObject({ code: "DXC_KNOWLEDGE_QUERY_INVALID" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("filters sources and adopts opaque knowledge references into workflow context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-adopt-"));
    const homeDirectory = path.join(root, "home");
    const articlePath = path.join(root, "history.md");
    await writeFile(
      articlePath,
      "# 长期写作\n\n真正重要的是持续校验读者承诺，而不是追逐短期热度。",
    );
    const cli = new KnowledgeCli({
      currentDirectory: root,
      databasePath: path.join(homeDirectory, ".dxc-self-hosted", "content-memory.sqlite"),
      embedder: new FakeChineseEmbedder(),
      homeDirectory,
      isModelCached: () => Promise.resolve(true),
    });
    const projects = new ProjectCli({ currentDirectory: root, homeDirectory });
    try {
      await cli.importSource(articlePath, false);
      await cli.addQuote({
        origin: "original",
        text: "稳定不是不变化，而是每次变化都有依据。",
      });
      await cli.addQuote({
        attribution: "待核验作者",
        origin: "third-party",
        source: "许可待核验",
        text: "这是一段用于解释安全边界的背景说明，不能直接用于文章。任何进入文章的原句都必须先确认许可边界。",
      });
      const history = await cli.search("读者承诺", "hybrid", 8, undefined, "history");
      expect(history.data.sourceFilter).toBe("history");
      expect(history.data.results.every((item) => item.sourceType === "history-article")).toBe(
        true,
      );
      const quotes = await cli.search(
        "稳定不是不变化，而是每次变化都有依据。",
        "hybrid",
        8,
        undefined,
        "quotes",
      );
      expect(quotes.data.results.every((item) => item.sourceType === "quote")).toBe(true);
      const unverifiedQuotes = await cli.search(
        "任何进入文章的原句都必须先确认许可边界",
        "lexical",
        8,
        undefined,
        "quotes",
      );

      const initialized = await projects.initialize(path.join(root, "project"), "采用知识");
      const historyItem = history.data.results[0]!;
      const quoteItem = quotes.data.results[0]!;
      const unverifiedQuoteItem = unverifiedQuotes.data.results.find(
        (item) => item.sourceType === "quote" && item.verbatimUse === "needs-verification",
      )!;
      expect(JSON.stringify([...history.data.results, ...quotes.data.results])).not.toMatch(
        /chunkId|quoteId|contentSha256|chunkSha256|databasePath|sourceSha256/u,
      );
      await cli.adopt(initialized.data.manifest.projectId, historyItem.knowledgeRef);
      await cli.adopt(initialized.data.manifest.projectId, quoteItem.knowledgeRef);
      await cli.adopt(initialized.data.manifest.projectId, unverifiedQuoteItem.knowledgeRef);

      const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory, projects });
      const started = await workflow.start({
        from: "article",
        projectId: initialized.data.manifest.projectId,
      });
      const context = await workflow.next({ workItemId: started.data.workItem.workItemId });
      expect(context.data.workItem.context?.adoptedKnowledge).toHaveLength(3);
      expect(context.data.workItem.context?.adoptedKnowledge).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sourceType: "history-article" }),
          expect.objectContaining({ sourceType: "quote" }),
        ]),
      );
      expect(JSON.stringify(context.data.workItem.context)).not.toContain(root);

      await Promise.all([
        writeFile(path.join(root, "project", "artifacts", "01-research.md"), "# 研究\n\n完成。\n"),
        writeFile(path.join(root, "project", "artifacts", "02-brief.md"), "# Brief\n\n完成。\n"),
        writeFile(path.join(root, "project", "artifacts", "03-outline.md"), "# 大纲\n\n完成。\n"),
        writeFile(
          path.join(root, "project", "artifacts", "04-article.md"),
          "---\ntitle: 引语保护\nauthor: DxC\ndigest: 真实采用边界\n---\n\n任何进入文章的原句都必须先确\u200B认许可边界。\n",
        ),
      ]);
      const current = await workflow.next({ projectId: initialized.data.manifest.projectId });
      await expect(workflow.complete(current.data.workItem.workItemId)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("replaces a legacy forbidden adoption when the same quote is re-adopted with a current allowed reference", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-recover-forbidden-"));
    const homeDirectory = path.join(root, "home");
    const cli = new KnowledgeCli({
      currentDirectory: root,
      databasePath: path.join(homeDirectory, ".dxc-self-hosted", "content-memory.sqlite"),
      embedder: new FakeChineseEmbedder(),
      homeDirectory,
      isModelCached: () => Promise.resolve(true),
    });
    const projects = new ProjectCli({ currentDirectory: root, homeDirectory });
    try {
      await mkdir(homeDirectory, { recursive: true });
      const forbidden = await cli.addQuote({
        attribution: "第三方作者",
        origin: "third-party",
        text: "这条历史金句最初禁止采用。",
        verbatimUse: "do-not-use-verbatim",
      });
      const initialSearch = await cli.search("历史金句最初禁止", "lexical", 8, undefined, "quotes");
      const legacy = initialSearch.data.results.find(
        (item) => item.sourceType === "quote" && item.verbatimUse === "do-not-use-verbatim",
      );
      if (legacy?.sourceType !== "quote") {
        throw new Error("expected forbidden quote search result");
      }
      const initialized = await projects.initialize(path.join(root, "project"), "恢复旧采用项");
      await mkdir(path.join(root, "project", ".dxc"), { recursive: true });
      await writeFile(
        path.join(root, "project", ".dxc", "context.json"),
        `${JSON.stringify({
          adoptedKnowledge: [
            {
              attribution: legacy.attribution,
              knowledgeRef: legacy.knowledgeRef,
              label: legacy.attribution ?? legacy.sourceLabel ?? "历史禁止项",
              snippet: legacy.snippet,
              sourceType: "quote",
              verbatimUse: "do-not-use-verbatim",
            },
          ],
          quoteVerbatimGuards: [],
          schemaVersion: "1",
        })}\n`,
        { mode: 0o600 },
      );

      await cli.updateQuote(forbidden.data.quote.quoteId, { verbatimUse: "permitted" });
      const currentSearch = await cli.search("历史金句最初禁止", "lexical", 8, undefined, "quotes");
      const current = currentSearch.data.results.find(
        (item) => item.sourceType === "quote" && item.verbatimUse === "permitted",
      );
      if (current === undefined) {
        throw new Error("expected permitted quote search result");
      }
      await cli.adopt(initialized.data.manifest.projectId, current.knowledgeRef);

      const stored = JSON.parse(
        await readFile(path.join(root, "project", ".dxc", "context.json"), "utf8"),
      ) as { adoptedKnowledge: Array<{ verbatimUse?: string }> };
      expect(stored.adoptedKnowledge).toHaveLength(1);
      expect(stored.adoptedKnowledge[0]?.verbatimUse).toBe("permitted");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("serializes concurrent quote writes without losing records", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-quotes-concurrent-"));
    let sequence = 0;
    const cli = new KnowledgeCli({
      currentDirectory: root,
      databasePath: path.join(root, ".dxc-self-hosted", "content-memory.sqlite"),
      embedder: new FakeChineseEmbedder(),
      homeDirectory: root,
      randomUUID: () => `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, "0")}`,
    });
    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          cli.addQuote({ origin: "original", text: `并发金句 ${index}` }),
        ),
      );
      expect((await cli.listQuotes()).data.quotes).toHaveLength(10);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("replays an unavailable semantic import through a bound lexical choice", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-choice-"));
    await writeFile(
      path.join(root, "article.md"),
      "# 模型不可用\n\n这是用户明确选择的历史文章，足够建立关键词索引。",
    );
    const cli = new KnowledgeCli({
      currentDirectory: root,
      databasePath: path.join(root, "content-memory.sqlite"),
      embedder: new UnavailableEmbedder(),
      homeDirectory: root,
    });
    try {
      const failure = await cli.importSource("article.md", false).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        code: "DXC_KNOWLEDGE_MODEL_FAILED",
        details: { nextAction: { type: "select-choice" } },
      });
      const choices = (
        failure as {
          details: { nextAction: { choices: Array<{ choiceId: string; label: string }> } };
        }
      ).details.nextAction.choices;
      const lexicalChoice = choices.find((choice) => choice.label === "本次仅使用关键词")!;
      await expect(
        cli.importSource("article.md", false, lexicalChoice.choiceId),
      ).resolves.toMatchObject({ data: { imported: [{ semanticIndexed: false }] } });
      await expect(
        cli.importSource(path.join(root, "other.md"), false, lexicalChoice.choiceId),
      ).rejects.toMatchObject({ code: "DXC_KNOWLEDGE_INPUT_NOT_FOUND" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("imports valid directory articles, reports invalid files, and is safe to repeat", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-"));
    const historyDirectory = path.join(root, "history");
    await mkdir(path.join(historyDirectory, "2025"), { recursive: true });
    await Promise.all([
      writeFile(
        path.join(historyDirectory, "first.md"),
        "# 第一篇\n\n这是第一篇完整的历史文章，用于验证目录导入结果。",
      ),
      writeFile(
        path.join(historyDirectory, "2025", "second.txt"),
        "这是第二篇完整的历史文章，用于验证递归目录导入结果。",
      ),
      writeFile(path.join(historyDirectory, "empty.md"), ""),
      writeFile(path.join(historyDirectory, "frontmatter-only.md"), "---\ntags: [公众号]\n---\n"),
      writeFile(path.join(historyDirectory, "tag-only.md"), "#公众号"),
      writeFile(path.join(historyDirectory, "ignore.pdf"), "not an article"),
    ]);
    const cli = new KnowledgeCli({
      currentDirectory: root,
      databasePath: path.join(root, "content-memory.sqlite"),
      embedder: new FakeChineseEmbedder(),
      homeDirectory: root,
      isModelCached: () => Promise.resolve(true),
    });

    try {
      const result = await cli.importSource("history", false);
      expect(result.data.imported.map((item) => item.article.sourceLabel).sort()).toEqual([
        "first.md",
        "second.txt",
      ]);
      expect(result.data.skipped).toEqual([
        {
          code: "DXC_KNOWLEDGE_ARTICLE_INVALID",
          message: "Article content is invalid",
          sourceLabel: "empty.md",
        },
        {
          code: "DXC_KNOWLEDGE_ARTICLE_INVALID",
          message: "Article has too little indexable content",
          sourceLabel: "frontmatter-only.md",
        },
        {
          code: "DXC_KNOWLEDGE_ARTICLE_INVALID",
          message: "Article has too little indexable content",
          sourceLabel: "tag-only.md",
        },
      ]);
      expect(JSON.stringify(result)).not.toContain(root);
      expect((await cli.status()).data.articleCount).toBe(2);

      const repeated = await cli.importSource("history", false);
      expect(repeated.data.imported.map((item) => item.status)).toEqual(["unchanged", "unchanged"]);
      expect(repeated.data.skipped).toEqual(result.data.skipped);
      expect((await cli.status()).data.articleCount).toBe(2);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("automatically distinguishes an explicitly selected file from a directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-source-"));
    const homeDirectory = path.join(root, "home");
    const history = path.join(root, "selected-history");
    const cli = new KnowledgeCli({ currentDirectory: root, homeDirectory });
    try {
      await mkdir(history, { recursive: true });
      await writeFile(
        path.join(history, "one.md"),
        "# 单篇来源\n\n这是用户明确选择的单篇历史文章，正文足够用于建立索引。",
      );
      const file = await cli.importSource(path.join(history, "one.md"), true);
      expect(file.data.imported).toHaveLength(1);
      expect(file.data.imported[0]?.status).toBe("created");
      const directory = await cli.importSource(history, true);
      expect(directory.data.imported).toHaveLength(1);
      expect(directory.data.imported[0]?.status).toBe("unchanged");
      expect((await cli.status()).data.articleCount).toBe(1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("migrates history-only databases and synchronizes an editable quote collection idempotently", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-knowledge-quotes-"));
    const homeDirectory = path.join(root, "home");
    const databasePath = path.join(homeDirectory, ".dxc-self-hosted", "content-memory.sqlite");
    const embedder = new FakeChineseEmbedder();
    const cli = new KnowledgeCli({
      currentDirectory: root,
      databasePath,
      embedder,
      homeDirectory,
      isModelCached: () => Promise.resolve(true),
      now: () => new Date("2026-08-03T07:08:09.000Z"),
    });
    await mkdir(homeDirectory, { recursive: true });
    await writeFile(
      path.join(root, "history.md"),
      "# 历史文章\n\n历史观点应该继续可检索，并保留足够上下文用于迁移验证。",
    );

    try {
      await cli.importArticles({ files: ["history.md"], lexicalOnly: true });
      const v1 = new DatabaseSync(databasePath);
      try {
        v1.exec(
          "DROP TABLE quote_search; DROP TABLE quotes; DROP TABLE quote_sources; PRAGMA user_version = 1;",
        );
      } finally {
        v1.close();
      }
      await writeFile(
        path.join(homeDirectory, ".dxc-self-hosted", "quotes.json"),
        JSON.stringify({
          schemaVersion: "1",
          quotes: [
            {
              quoteId: "11111111-1111-4111-8111-111111111111",
              status: "active",
              text: "这是从旧 JSON 迁入的金句。",
              tags: ["迁移"],
              source: "个人原创",
              origin: "original",
              attribution: null,
              verbatimUse: "original",
            },
          ],
        }),
      );

      const initialized = await cli.listQuotes();
      expect(initialized.data.quotes).toHaveLength(1);
      const quotePath = path.join(homeDirectory, "Documents", "DxC", "金句库.md");
      if (process.platform !== "win32") {
        expect((await stat(quotePath)).mode & 0o777).toBe(0o600);
      }
      expect(await readFile(quotePath, "utf8")).toContain("这是从旧 JSON 迁入的金句。");
      expect((await cli.status()).data).toMatchObject({
        articleCount: 1,
        quotes: { activeCount: 1, archivedCount: 0, sourceInitialized: true },
      });
      expect((await cli.quoteStatus()).data).toEqual({
        activeCount: 1,
        archivedCount: 0,
        sourceInitialized: true,
      });
      const expressionStore = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          expressionStore
            .prepare(
              "SELECT kind, application_mode, source, status FROM memory_entries WHERE promotion_source_id = ?",
            )
            .get("quote:11111111-1111-4111-8111-111111111111"),
        ).toEqual({
          application_mode: "suggest",
          kind: "expression",
          source: "quote-migrated",
          status: "active",
        });
      } finally {
        expressionStore.close();
      }

      const interruptedDatabase = new DatabaseSync(databasePath);
      try {
        interruptedDatabase.exec(
          "DELETE FROM quote_search; DELETE FROM quotes; DELETE FROM quote_sources;",
        );
      } finally {
        interruptedDatabase.close();
      }
      expect((await cli.listQuotes()).data.quotes).toHaveLength(1);
      expect((await cli.quoteStatus()).data).toEqual({
        activeCount: 1,
        archivedCount: 0,
        sourceInitialized: true,
      });

      await expect(
        cli.addQuote({
          origin: "original",
          tags: ["长期,主义"],
          text: "不应接受会破坏 Markdown 标签分隔的输入。",
        }),
      ).rejects.toMatchObject({ code: "DXC_KNOWLEDGE_QUOTE_INVALID" });
      await expect(
        cli.addQuote({
          origin: "original",
          source: "第一行\n## 金句 55555555-5555-4555-8555-555555555555",
          text: "不应接受会伪造 Markdown 分段的输入。",
        }),
      ).rejects.toMatchObject({ code: "DXC_KNOWLEDGE_QUOTE_INVALID" });
      expect((await cli.listQuotes()).data.quotes).toHaveLength(1);

      const original = await cli.addQuote({
        origin: "original",
        source: "个人原创",
        tags: ["耐心", "创作"],
        text: "真正的耐心，是在无人鼓掌时继续打磨。",
      });
      const thirdParty = await cli.addQuote({
        attribution: "待核验作者",
        origin: "third-party",
        source: "来源待核验",
        tags: ["耐心"],
        text: "耐心让长期主义不只是口号。",
      });
      expect(original.data.synced).toBe(true);
      expect((await cli.listQuotes()).data.quotes).toHaveLength(3);
      expect(await readFile(quotePath, "utf8")).toContain("真正的耐心，是在无人鼓掌时继续打磨。");
      expect((await cli.quoteStatus()).data).toMatchObject({
        activeCount: 3,
        archivedCount: 0,
      });
      expect(embedder.documentBatchSizes).toEqual([2, 1]);

      const duplicate = await cli.addQuote({
        origin: "original",
        text: "真正的耐心，是在无人鼓掌时继续打磨。",
      });
      expect(duplicate.data.quote.quoteId).toBe(original.data.quote.quoteId);
      expect((await cli.listQuotes()).data.quotes).toHaveLength(3);

      await cli.updateQuote(original.data.quote.quoteId, {
        text: "真正的耐心，是在无人鼓掌时继续精进。",
      });
      expect(embedder.documentBatchSizes).toEqual([2, 1, 1]);

      const quotes = await cli.search("真正的耐心", "lexical", 8);
      expect(quotes.data.results.filter((result) => result.sourceType === "quote")).toHaveLength(1);
      const thirdPartyQuotes = await cli.search("耐心让长期", "lexical", 8);
      const searchedThirdParty = thirdPartyQuotes.data.results.find(
        (result) => result.sourceType === "quote" && result.origin === "third-party",
      );
      expect(searchedThirdParty).toMatchObject({
        attribution: "待核验作者",
        verbatimUse: "needs-verification",
      });
      expect((await cli.search("历史观点", "lexical", 8)).data.results[0]).toMatchObject({
        sourceType: "history-article",
        title: "历史文章",
      });

      await cli.archiveQuote(thirdParty.data.quote.quoteId);
      expect((await cli.quoteStatus()).data).toMatchObject({
        activeCount: 2,
        archivedCount: 1,
      });
      expect(
        (await cli.search("耐心让长期", "lexical", 8)).data.results.some(
          (result) => result.sourceType === "quote" && result.snippet.includes("耐心让长期"),
        ),
      ).toBe(false);

      await writeFile(
        quotePath,
        "# 我的金句库\n\n## 金句 44444444-4444-4444-8444-444444444444\n\n- 状态: active\n- 标签: （无）\n- 归属: third-party\n- 来源: （无）\n- 署名: （无）\n- 逐字使用: needs-verification\n\n> 错误署名测试。\n",
      );
      await expect(cli.listQuotes()).rejects.toMatchObject({
        code: "DXC_KNOWLEDGE_QUOTE_INVALID",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
