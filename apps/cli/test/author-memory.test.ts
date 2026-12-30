import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
  contentKnowledgeModelSchema,
  contentProfileSchema,
} from "@dxc/contracts";
import { describe, expect, it } from "vitest";

import type { KnowledgeEmbedder } from "../src/knowledge-embedding.js";
import { AuthorLearningLifecycle } from "../src/author-learning.js";
import { AuthorSignalsCli } from "../src/author-signals.js";
import { KnowledgeCli } from "../src/knowledge.js";
import { ContentMemoryCli, ProfileCli } from "../src/profile.js";
import { ProjectCli } from "../src/project.js";
import { WorkflowCli } from "../src/workflow.js";

function unitVector(index: number): Float32Array {
  const vector = new Float32Array(CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS);
  vector[index] = 1;
  return vector;
}

class MemoryEmbedder implements KnowledgeEmbedder {
  readonly model = contentKnowledgeModelSchema.parse({
    dimensions: 512,
    id: "Xenova/bge-small-zh-v1.5",
    quantization: "q8",
    revision: "75c43b069aac4d136ba6bc1122f995fedcfd2781",
  });

  embedDocuments(texts: readonly string[]): Promise<readonly Float32Array[]> {
    return Promise.resolve(
      texts.map((text) => (text.includes("读者增量") ? unitVector(0) : unitVector(1))),
    );
  }

  embedQuery(query: string): Promise<Float32Array> {
    return Promise.resolve(query.includes("价值") ? unitVector(0) : unitVector(2));
  }
}

class UnavailableMemoryEmbedder extends MemoryEmbedder {
  override embedDocuments(): Promise<readonly Float32Array[]> {
    return Promise.reject(new Error("model unavailable"));
  }

  override embedQuery(): Promise<Float32Array> {
    return Promise.reject(new Error("model unavailable"));
  }
}

class BroadSemanticEmbedder extends MemoryEmbedder {
  override embedDocuments(texts: readonly string[]): Promise<readonly Float32Array[]> {
    return Promise.resolve(texts.map(() => unitVector(0)));
  }

  override embedQuery(): Promise<Float32Array> {
    return Promise.resolve(unitVector(0));
  }
}

describe("dxc author memory storage", () => {
  it.each([21, 100])(
    "preserves all %i enforce memories in fallback and fixed context round trips",
    async (count) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "dxc-all-enforce-"));
      const memory = new ContentMemoryCli({
        currentDirectory: root,
        homeDirectory: root,
        embedder: new UnavailableMemoryEmbedder(),
      });
      try {
        const ids: string[] = [];
        for (let index = 0; index < count; index += 1) {
          const added = await memory.add({
            applicationMode: "enforce",
            content: `${index}：${"必守原则".repeat(120)}`,
            kind: "principle",
            scope: "global",
          });
          ids.push(added.data.memory.id);
        }
        const fallback = await new ProfileCli({
          currentDirectory: root,
          homeDirectory: root,
        }).workflowContext();
        expect(fallback.memories.map((item) => item.id).sort()).toEqual([...ids].sort());
        const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: root });
        const started = await workflow.start({ title: "完全无关的选题" });
        const current = await workflow.next({ workItemId: started.data.workItem.workItemId });
        expect(current.data.workItem.context?.memories.map((item) => item.id).sort()).toEqual(
          [...ids].sort(),
        );
        await memory.archive(ids[0]!);
        const repeated = await workflow.next({ workItemId: current.data.workItem.workItemId });
        expect(repeated.data.workItem.context).toEqual(current.data.workItem.context);
        expect(repeated.data.workItem.workItemId).toBe(current.data.workItem.workItemId);
        if (count === 100) {
          await writeFile(
            path.join(root, "history.md"),
            "# 独立证据\n\n独立证据帮助作者分清观察与判断，明确哪些材料已经核实，哪些部分仍然无法确认。\n",
          );
          const knowledge = new KnowledgeCli({ currentDirectory: root, homeDirectory: root });
          await knowledge.importArticles({ files: ["history.md"], lexicalOnly: true });
          const recalled = await knowledge.search("独立证据", "lexical", 1, undefined, "history");
          await knowledge.adopt(
            started.data.project.projectId,
            recalled.data.results[0]!.knowledgeRef,
          );
          const adoptedNext = await workflow.next({ projectId: started.data.project.projectId });
          const adopted = await workflow.next({ workItemId: adoptedNext.data.workItem.workItemId });
          expect(adopted.data.workItem.context?.memories).toHaveLength(100);
          expect(adopted.data.workItem.context?.adoptedKnowledge).toHaveLength(1);
        }
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
    30_000,
  );

  it("keeps enforce memories when newer guide memories fill ordinary recall", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-mixed-memory-"));
    let timestamp = Date.parse("2026-09-01T00:00:00.000Z");
    const now = () => new Date(timestamp);
    const memory = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory: root,
      now,
      embedder: new UnavailableMemoryEmbedder(),
    });
    try {
      const enforced = await memory.add({
        applicationMode: "enforce",
        content: "必须保留事实边界",
        kind: "principle",
        scope: "global",
      });
      for (let index = 0; index < 25; index += 1) {
        timestamp += 1_000;
        await memory.add({
          applicationMode: "guide",
          content: `写作指导 ${index}`,
          kind: "writing-preference",
          scope: "global",
        });
      }
      const fallback = await new ProfileCli({
        currentDirectory: root,
        homeDirectory: root,
        now,
      }).workflowContext();
      expect(fallback.memories).toContainEqual(
        expect.objectContaining({ id: enforced.data.memory.id }),
      );
      expect(
        fallback.memories.filter((item) => item.applicationMode !== "enforce").length,
      ).toBeLessThanOrEqual(20);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("enables local-only learning by default after profile setup and respects explicit disable", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-learning-consent-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    await mkdir(stateDirectory, { mode: 0o700 });
    await writeFile(
      path.join(stateDirectory, "content-profile.json"),
      `${JSON.stringify(
        contentProfileSchema.parse({
          answers: [],
          createdAt: "2026-09-01T00:00:00.000Z",
          profileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          questionnaireVersion: "dxc-onboarding@1",
          schemaVersion: "1",
          updatedAt: "2026-09-01T00:00:00.000Z",
          user: {
            confirmationPolicy: "guided",
            contentValuePromise: "给读者增量",
            creatorRole: "技术作者",
            displayName: "DxC 作者",
            primaryDomains: ["技术与 AI"],
            primaryPlatform: "wechat-official-account",
            targetAudience: "正在比较方案的读者",
          },
        }),
      )}\n`,
      { mode: 0o600 },
    );
    const profile = new ProfileCli({
      currentDirectory: root,
      homeDirectory: root,
      now: () => new Date("2026-09-02T01:02:03.000Z"),
    });
    const signals = new AuthorSignalsCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });
    try {
      await expect(profile.learningStatus()).resolves.toMatchObject({
        data: {
          enabledAt: "2026-09-01T00:00:00.000Z",
          localOnly: true,
          status: "enabled",
        },
      });
      await expect(profile.setLearning(true)).resolves.toMatchObject({
        data: { status: "enabled" },
      });
      await expect(
        signals.record({
          action: "user-feedback",
          automatic: true,
          projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          summary: "用户要求保留事实边界。",
        }),
      ).resolves.toMatchObject({ data: { recorded: true } });
      await expect(
        readFile(path.join(stateDirectory, "author-signals.md"), "utf8"),
      ).resolves.toContain("用户要求保留事实边界。");

      await expect(
        signals.record({
          action: "user-feedback",
          automatic: true,
          projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          summary: "用户要求保留事实边界。",
        }),
      ).resolves.toMatchObject({ data: { recorded: true } });
      await expect(profile.setLearning(false)).resolves.toMatchObject({
        command: "memory.learning.disable",
        data: { status: "disabled" },
      });
      await expect(
        signals.record({
          action: "user-edit",
          automatic: true,
          projectId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          summary: "用户再次要求保留事实边界。",
        }),
      ).resolves.toMatchObject({ data: { reason: "learning-disabled", recorded: false } });
      expect((await signals.list()).data.signals).toHaveLength(1);
      await expect(profile.setLearning(true)).rejects.toMatchObject({
        code: "DXC_MEMORY_INPUT_INVALID",
      });
      const stored = contentProfileSchema.parse(
        JSON.parse(await readFile(path.join(stateDirectory, "content-profile.json"), "utf8")),
      );
      expect(stored.authorLearning).toMatchObject({ enabled: false });
      await expect(profile.setLearning(true, true)).resolves.toMatchObject({
        command: "memory.learning.enable",
        data: { localOnly: true, status: "enabled" },
      });
      await expect(readFile(path.join(stateDirectory, "USER.md"), "utf8")).resolves.toContain(
        "DxC 作者",
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("migrates legacy JSON into the shared SQLite store once and keeps a recoverable backup", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-migration-"));
    const homeDirectory = path.join(root, "home");
    const stateDirectory = path.join(homeDirectory, ".dxc-self-hosted");
    const memoryId = "11111111-1111-4111-8111-111111111111";
    await mkdir(stateDirectory, { mode: 0o700, recursive: true });
    await writeFile(
      path.join(stateDirectory, "content-memory.json"),
      JSON.stringify({
        memories: [
          {
            content: "旧版明确保存的写作偏好。",
            createdAt: "2026-08-01T00:00:00.000Z",
            id: memoryId,
            kind: "writing-preference",
            scope: "global",
            source: "user-stated",
            status: "active",
            updatedAt: "2026-08-01T00:00:00.000Z",
          },
        ],
        schemaVersion: "1",
      }),
      { mode: 0o600 },
    );
    const cli = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory,
      now: () => new Date("2026-09-02T00:00:00.000Z"),
    });

    try {
      const first = await cli.list();
      expect(first.data.memories).toEqual([
        expect.objectContaining({
          applicationMode: "guide",
          content: "旧版明确保存的写作偏好。",
          id: memoryId,
          semanticIndexed: false,
        }),
      ]);
      await expect(stat(path.join(stateDirectory, "content-memory.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        readFile(path.join(stateDirectory, "content-memory.v1.migrated.json"), "utf8"),
      ).resolves.toContain("旧版明确保存的写作偏好");

      const database = new DatabaseSync(path.join(stateDirectory, "content-memory.sqlite"), {
        readOnly: true,
      });
      try {
        expect(
          database.prepare("SELECT source FROM memory_entries WHERE memory_id = ?").get(memoryId),
        ).toEqual({ source: "legacy-migrated" });
      } finally {
        database.close();
      }
      await expect(cli.list()).resolves.toEqual(first);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("serializes legacy migration before project context opens parallel SQLite readers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-memory-workflow-migration-"));
    const homeDirectory = path.join(root, "home");
    const stateDirectory = path.join(homeDirectory, ".dxc-self-hosted");
    const memoryId = "11111111-1111-4111-8111-111111111111";
    await mkdir(stateDirectory, { mode: 0o700, recursive: true });
    await writeFile(
      path.join(stateDirectory, "content-memory.json"),
      JSON.stringify({
        memories: [
          {
            content: "创建项目时必须迁入固定上下文。",
            createdAt: "2026-08-01T00:00:00.000Z",
            id: memoryId,
            kind: "writing-preference",
            scope: "global",
            source: "user-stated",
            status: "active",
            updatedAt: "2026-08-01T00:00:00.000Z",
          },
        ],
        schemaVersion: "1",
      }),
      { mode: 0o600 },
    );

    try {
      const started = await new WorkflowCli({ currentDirectory: root, homeDirectory }).start({
        title: "创建项目时必须迁入固定上下文",
      });
      const current = await new WorkflowCli({ currentDirectory: root, homeDirectory }).next({
        workItemId: started.data.workItem.workItemId,
      });
      expect(current.data.workItem.context?.memories).toEqual([
        expect.objectContaining({
          applicationMode: "guide",
          content: "创建项目时必须迁入固定上下文。",
          id: memoryId,
          kind: "writing-preference",
        }),
      ]);
      await expect(
        readFile(path.join(stateDirectory, "content-memory.v1.migrated.json"), "utf8"),
      ).resolves.toContain("创建项目时必须迁入固定上下文");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps author signals inactive until an idempotent promotion commits memory and cleans Markdown", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-author-signals-"));
    const ids = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    const projectOne = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const projectTwo = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const cli = new AuthorSignalsCli({
      homeDirectory: root,
      now: () => new Date("2026-09-02T01:02:03.000Z"),
      randomUUID: () => ids.shift()!,
    });
    try {
      const first = await cli.record({
        action: "user-edit",
        projectId: projectOne,
        summary: "用户删除了制造焦虑的标题表达。",
      });
      const duplicate = await cli.record({
        action: "user-edit",
        projectId: projectOne,
        summary: "用户删除了制造焦虑的标题表达。",
      });
      expect(first.data.recorded).toBe(true);
      expect(duplicate.data.recorded).toBe(true);
      if (!first.data.recorded || !duplicate.data.recorded) {
        throw new Error("manual author signals must be recorded");
      }
      expect(duplicate.data.signal.signalId).toBe(first.data.signal.signalId);
      const second = await cli.record({
        action: "user-rejection",
        projectId: projectTwo,
        summary: "用户再次拒绝用焦虑驱动点击。",
      });
      expect((await cli.list()).data.signals).toHaveLength(2);
      expect(
        await readFile(path.join(root, ".dxc-self-hosted", "author-signals.md"), "utf8"),
      ).toContain("不是写作指令");

      if (!second.data.recorded) {
        throw new Error("manual author signal must be recorded");
      }
      const signalIds = [first.data.signal.signalId, second.data.signal.signalId];
      const promoted = await cli.promote({
        applicationMode: "enforce",
        content: "标题不得通过制造焦虑驱动点击。",
        kind: "principle",
        signalIds,
        target: "memory",
      });
      expect(promoted.data).toMatchObject({
        consumedSignalIds: signalIds,
        memory: {
          applicationMode: "enforce",
          content: "标题不得通过制造焦虑驱动点击。",
          semanticIndexed: false,
        },
        target: "memory",
      });
      expect((await cli.list()).data.signals).toEqual([]);

      const retried = await cli.promote({
        applicationMode: "enforce",
        content: "标题不得通过制造焦虑驱动点击。",
        kind: "principle",
        signalIds,
        target: "memory",
      });
      expect(retried.data).toMatchObject({ target: "memory" });
      const database = new DatabaseSync(
        path.join(root, ".dxc-self-hosted", "content-memory.sqlite"),
        {
          readOnly: true,
        },
      );
      try {
        expect(database.prepare("SELECT COUNT(*) AS count FROM memory_entries").get()).toEqual({
          count: 1,
        });
      } finally {
        database.close();
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("promotes a confirmed signal into an existing profile without replaying onboarding", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-author-profile-signal-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    await mkdir(stateDirectory, { mode: 0o700 });
    await writeFile(
      path.join(stateDirectory, "content-profile.json"),
      `${JSON.stringify(
        contentProfileSchema.parse({
          answers: [],
          createdAt: "2026-09-01T00:00:00.000Z",
          profileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          questionnaireVersion: "dxc-onboarding@1",
          schemaVersion: "1",
          updatedAt: "2026-09-01T00:00:00.000Z",
          user: {
            confirmationPolicy: "guided",
            contentValuePromise: "帮助读者做出更好的决定",
            creatorRole: "技术作者",
            displayName: "DxC 作者",
            primaryDomains: ["技术与 AI"],
            primaryPlatform: "wechat-official-account",
            targetAudience: "正在比较方案的读者",
          },
        }),
      )}\n`,
      { mode: 0o600 },
    );
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const cli = new AuthorSignalsCli({ homeDirectory: root, randomUUID: () => ids.shift()! });
    try {
      const signal = await cli.record({
        action: "user-feedback",
        projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        summary: "用户明确要求表达直接、具体，不使用纠偏式脚手架。",
      });
      if (!signal.data.recorded) {
        throw new Error("manual author signal must be recorded");
      }
      const promoted = await cli.promote({
        content: "直接、具体，不使用纠偏式表达脚手架。",
        field: "writing-voice",
        signalIds: [signal.data.signal.signalId],
        target: "profile",
      });
      expect(promoted.data).toMatchObject({
        profile: { writingVoice: "直接、具体，不使用纠偏式表达脚手架。" },
        target: "profile",
      });
      const stored = contentProfileSchema.parse(
        JSON.parse(await readFile(path.join(stateDirectory, "content-profile.json"), "utf8")),
      );
      expect(stored.user.writingVoice).toBe("直接、具体，不使用纠偏式表达脚手架。");
      expect(stored.answers).toHaveLength(1);
      expect(stored.answers[0]?.questionId).toMatch(/^signal\./u);
      expect((await cli.list()).data.signals).toEqual([]);
      await expect(readFile(path.join(stateDirectory, "USER.md"), "utf8")).resolves.toContain(
        "直接、具体，不使用纠偏式表达脚手架。",
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("discovers one semantic cross-project candidate with supporting Knowledge evidence", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-author-candidate-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    await mkdir(stateDirectory, { mode: 0o700 });
    await writeFile(
      path.join(stateDirectory, "content-profile.json"),
      `${JSON.stringify(
        contentProfileSchema.parse({
          answers: [],
          authorLearning: {
            enabled: true,
            enabledAt: "2026-09-01T00:00:00.000Z",
            updatedAt: "2026-09-01T00:00:00.000Z",
          },
          createdAt: "2026-09-01T00:00:00.000Z",
          profileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          questionnaireVersion: "dxc-onboarding@1",
          schemaVersion: "1",
          updatedAt: "2026-09-01T00:00:00.000Z",
          user: {
            confirmationPolicy: "guided",
            contentValuePromise: "给读者增量",
            creatorRole: "技术作者",
            displayName: "DxC 作者",
            primaryDomains: ["技术与 AI"],
            primaryPlatform: "wechat-official-account",
            targetAudience: "正在比较方案的读者",
          },
        }),
      )}\n`,
      { mode: 0o600 },
    );
    await writeFile(
      path.join(root, "history.md"),
      "# 读者价值\n\n文章必须给读者提供可验证的增量。不能只重复读者已经知道的结论，还要说明判断依据、适用边界和可以采取的下一步。\n\n所谓读者增量，可以是新的事实、新的比较框架，也可以是帮助读者减少选择的具体方法。作者在写作时应检查每一节是否真正推进了理解。\n",
    );
    await new KnowledgeCli({ currentDirectory: root, homeDirectory: root }).importArticles({
      files: ["history.md"],
      lexicalOnly: true,
    });
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const cli = new AuthorSignalsCli({
      currentDirectory: root,
      embedder: new MemoryEmbedder(),
      homeDirectory: root,
      isModelCached: () => Promise.resolve(true),
      randomUUID: () => ids.shift()!,
    });
    try {
      await cli.record({
        action: "user-feedback",
        automatic: true,
        projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        summary: "用户要求每篇文章都明确提供读者增量。",
      });
      await cli.record({
        action: "user-edit",
        automatic: true,
        projectId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        summary: "用户再次删除没有读者增量的泛泛结论。",
      });
      await expect(cli.candidates()).resolves.toMatchObject({
        data: {
          candidate: {
            knowledgeEvidence: [{ title: "读者价值" }],
            projectIds: [
              "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            ],
            semanticStatus: "ready",
            signalIds: [
              "11111111-1111-4111-8111-111111111111",
              "22222222-2222-4222-8222-222222222222",
            ],
          },
          learningStatus: "enabled",
          pendingSignalCount: 2,
        },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("omits unrelated semantic-only Knowledge results from an author-signal evidence package", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-author-candidate-relevance-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    await mkdir(stateDirectory, { mode: 0o700 });
    await writeFile(
      path.join(stateDirectory, "content-profile.json"),
      `${JSON.stringify(
        contentProfileSchema.parse({
          answers: [],
          createdAt: "2026-09-01T00:00:00.000Z",
          profileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          questionnaireVersion: "dxc-onboarding@1",
          schemaVersion: "1",
          updatedAt: "2026-09-01T00:00:00.000Z",
          user: {
            confirmationPolicy: "guided",
            contentValuePromise: "给读者增量",
            creatorRole: "技术作者",
            displayName: "DxC 作者",
            primaryDomains: ["技术与 AI"],
            primaryPlatform: "wechat-official-account",
            targetAudience: "正在比较方案的读者",
          },
        }),
      )}\n`,
      { mode: 0o600 },
    );
    await writeFile(
      path.join(root, "history.md"),
      "# AI Agent 热度\n\n这篇文章讨论开源项目的星标增长、工具调用和多智能体框架。\n",
    );
    const embedder = new BroadSemanticEmbedder();
    await new KnowledgeCli({
      currentDirectory: root,
      embedder,
      homeDirectory: root,
      isModelCached: () => Promise.resolve(true),
    }).importArticles({ files: ["history.md"], lexicalOnly: false });
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const cli = new AuthorSignalsCli({
      currentDirectory: root,
      embedder,
      homeDirectory: root,
      isModelCached: () => Promise.resolve(true),
      randomUUID: () => ids.shift()!,
    });
    try {
      for (const projectId of [
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      ]) {
        await cli.record({
          action: "user-feedback",
          automatic: true,
          projectId,
          summary:
            "[DXC-0317-ACCEPTANCE-20260902-STABLE] 这篇文章结尾不要总结全文，停在一个可执行问题上。",
        });
      }
      await expect(cli.candidates()).resolves.toMatchObject({
        data: { candidate: { knowledgeEvidence: [] } },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps enforce memories active when vector indexing is unavailable and reports limited recall", async () => {
    const root = path.join(os.tmpdir(), `dxc-memory-limited-${crypto.randomUUID()}`);
    await mkdir(root, { recursive: true });
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const cli = new ContentMemoryCli({
      currentDirectory: root,
      embedder: new UnavailableMemoryEmbedder(),
      homeDirectory: root,
      isModelCached: () => Promise.resolve(true),
      randomUUID: () => ids.shift()!,
    });
    try {
      const enforced = await cli.add({
        applicationMode: "enforce",
        content: "不得制造焦虑。",
        kind: "principle",
        scope: "global",
      });
      expect(enforced.data.memory.semanticIndexed).toBe(false);
      await cli.add({
        applicationMode: "guide",
        content: "文章需要给读者增量。",
        kind: "writing-preference",
        scope: "global",
      });

      const recalled = await cli.search("读者增量", 8);
      expect(recalled.data.semanticStatus).toBe("limited");
      expect(recalled.data.enforced).toEqual([
        expect.objectContaining({ content: "不得制造焦虑。", applicationMode: "enforce" }),
      ]);
      expect(recalled.data.results).toEqual([
        expect.objectContaining({ content: "文章需要给读者增量。", lanes: ["lexical"] }),
      ]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("recalls guide and suggest memories semantically while expressions default to suggest", async () => {
    const root = path.join(os.tmpdir(), `dxc-memory-semantic-${crypto.randomUUID()}`);
    await mkdir(root, { recursive: true });
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const cli = new ContentMemoryCli({
      currentDirectory: root,
      embedder: new MemoryEmbedder(),
      homeDirectory: root,
      randomUUID: () => ids.shift()!,
    });
    try {
      const guide = await cli.add({
        applicationMode: "guide",
        content: "每篇文章都要给读者增量。",
        kind: "writing-preference",
        scope: "global",
      });
      expect(guide.data.memory.semanticIndexed).toBe(true);
      const expression = await cli.add({
        content: "工具真正的价值，是让选择变得更少。",
        kind: "expression",
        scope: "global",
      });
      expect(expression.data.memory.applicationMode).toBe("suggest");

      const recalled = await cli.search("这篇文章应该提供什么价值", 8);
      expect(recalled.data.semanticStatus).toBe("ready");
      expect(recalled.data.results).toEqual([
        expect.objectContaining({ content: "每篇文章都要给读者增量。", lanes: ["semantic"] }),
      ]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("repairs pending Memory and completed-article semantic indexes explicitly", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-author-reindex-"));
    const memoryId = "11111111-1111-4111-8111-111111111111";
    const unavailable = new ContentMemoryCli({
      currentDirectory: root,
      embedder: new UnavailableMemoryEmbedder(),
      homeDirectory: root,
      isModelCached: () => Promise.resolve(true),
      randomUUID: () => memoryId,
    });
    try {
      await unavailable.add({
        applicationMode: "guide",
        content: "每篇文章都要给读者增量。",
        kind: "writing-preference",
        scope: "global",
      });
      const repairedMemory = new ContentMemoryCli({
        currentDirectory: root,
        embedder: new MemoryEmbedder(),
        homeDirectory: root,
        isModelCached: () => Promise.resolve(true),
      });
      await expect(repairedMemory.reindex()).resolves.toMatchObject({
        data: { indexed: 1, modelStatus: "ready", pending: 0 },
      });
      expect((await repairedMemory.list()).data.memories[0]?.semanticIndexed).toBe(true);

      await writeFile(
        path.join(root, "completed.md"),
        "# 完成稿\n\n这篇文章讨论如何持续给读者增量。真正有效的内容不能只重复常识，而要提供事实、判断依据、适用边界和下一步行动。\n\n作者可以逐节检查：这一节是否回答了读者尚未解决的问题，是否减少了模糊选择，是否提供了能够核对的案例。只有这些内容都成立，文章才形成了可复用的长期价值。\n",
      );
      const knowledge = new KnowledgeCli({
        currentDirectory: root,
        embedder: new MemoryEmbedder(),
        homeDirectory: root,
        isModelCached: () => Promise.resolve(false),
      });
      const captured = await knowledge.captureCompletedArticle("completed.md");
      expect(captured.data).toMatchObject({
        imported: [{ semanticIndexed: false }],
        skipped: [],
      });
      const repairedKnowledge = await knowledge.reindexCompletedArticle("completed.md", true);
      expect(repairedKnowledge.data.imported[0]).toMatchObject({ semanticIndexed: true });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("freezes profile, recalled memory, and knowledge when a project is created", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-author-context-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    await mkdir(stateDirectory, { mode: 0o700 });
    const profile = contentProfileSchema.parse({
      answers: [],
      createdAt: "2026-09-01T00:00:00.000Z",
      profileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      questionnaireVersion: "dxc-onboarding@1",
      schemaVersion: "1",
      updatedAt: "2026-09-01T00:00:00.000Z",
      user: {
        confirmationPolicy: "guided",
        contentValuePromise: "帮助读者做出更好的决定",
        creatorRole: "技术作者",
        displayName: "创建项目时的作者",
        primaryDomains: ["技术与 AI"],
        primaryPlatform: "wechat-official-account",
        targetAudience: "正在比较方案的读者",
      },
    });
    await writeFile(
      path.join(stateDirectory, "content-profile.json"),
      `${JSON.stringify(profile)}\n`,
      { mode: 0o600 },
    );
    const memory = new ContentMemoryCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });
    await memory.add({
      applicationMode: "enforce",
      content: "讨论现金流时必须写清风险边界。",
      kind: "principle",
      scope: "global",
    });
    await writeFile(
      path.join(root, "history.md"),
      "# 现金流纪律\n\n现金流不足时，生存周期应优先于扩张速度。",
    );
    await new KnowledgeCli({ currentDirectory: root, homeDirectory: root }).importArticles({
      files: ["history.md"],
      lexicalOnly: true,
    });
    const projects = new ProjectCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => "22222222-2222-4222-8222-222222222222",
    });
    const initialized = await projects.initialize(undefined, "现金流");
    const location = {
      directory: initialized.data.directory,
      manifest: initialized.data.manifest,
    };
    const lifecycle = new AuthorLearningLifecycle({ currentDirectory: root, homeDirectory: root });
    try {
      const created = await lifecycle.createProjectContextSnapshot(location, "现金流");
      expect(created).toMatchObject({
        knowledgeRecallStatus: "limited",
        memories: [
          {
            applicationMode: "enforce",
            content: "讨论现金流时必须写清风险边界。",
            kind: "principle",
          },
        ],
        profile: { displayName: "创建项目时的作者" },
        recalledKnowledge: [{ title: "现金流纪律" }],
      });

      await writeFile(
        path.join(stateDirectory, "content-profile.json"),
        `${JSON.stringify({
          ...profile,
          updatedAt: "2026-09-02T00:00:00.000Z",
          user: { ...profile.user, displayName: "后来修改的作者" },
        })}\n`,
        { mode: 0o600 },
      );
      const fixed = await lifecycle.fixedProjectContext(location);
      expect(fixed).toMatchObject({ profile: { displayName: "创建项目时的作者" } });
      const envelope = JSON.parse(
        await readFile(path.join(location.directory, ".dxc", "context.json"), "utf8"),
      ) as { authorContext?: { globalRevision?: string }; schemaVersion?: string };
      expect(envelope.schemaVersion).toBe("3");
      expect(envelope.authorContext?.globalRevision).toMatch(/^[a-f0-9]{64}$/u);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("captures diverse historical style evidence in the fixed project context", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-author-style-evidence-"));
    const files = Array.from({ length: 12 }, (_, index) => `history-${index + 1}.md`);
    const observations = [
      "固定支出上升后，先暂停扩张，再按周核对回款。",
      "客户延迟付款时，团队先重排账期，没有用新增收入掩盖缺口。",
      "采购成本波动后，负责人保留了三个月现金缓冲。",
      "收入增长最快的月份，回款周期反而暴露了风险。",
      "团队逐笔检查应收款，把利润和可用现金分开讨论。",
      "预算会上先看最坏月份，再决定哪些投入可以推迟。",
      "续费收入稳定以后，仍然按真实到账时间安排支出。",
      "一次大额采购前，团队先算清固定成本和退出边界。",
      "业务进入淡季后，负责人缩短预测周期，每周重新核对。",
      "回款出现集中风险时，团队没有把未签合同计入收入。",
      "新项目启动前，负责人先确认现有现金能覆盖试错周期。",
      "成本下降以后，团队仍保留原来的风险缓冲，没有立刻扩编。",
    ];
    await Promise.all(
      files.map((file, index) =>
        writeFile(
          path.join(root, file),
          [
            `# 经营现金流样本 ${index + 1}`,
            "经营现金流不能只看账面收入。每次判断都要核对实际回款周期、固定支出和风险边界，再决定下一步动作。",
            observations[index],
            "这份记录保留当时的数字和选择：先确认钱何时到账，再讨论增长；先处理现金缺口，再解释经营结果。",
          ].join("\n\n"),
        ),
      ),
    );
    await new KnowledgeCli({ currentDirectory: root, homeDirectory: root }).importArticles({
      files,
      lexicalOnly: true,
    });
    const projects = new ProjectCli({
      currentDirectory: root,
      homeDirectory: root,
    });
    const initialized = await projects.initialize(undefined, "经营现金流");
    const location = {
      directory: initialized.data.directory,
      manifest: initialized.data.manifest,
    };
    const lifecycle = new AuthorLearningLifecycle({ currentDirectory: root, homeDirectory: root });
    try {
      const created = await lifecycle.createProjectContextSnapshot(location, "经营现金流");
      const evidence = created.recalledKnowledge ?? [];
      expect(evidence).toHaveLength(10);
      expect(new Set(evidence.map((item) => item.title)).size).toBe(10);
      await expect(lifecycle.fixedProjectContext(location)).resolves.toMatchObject({
        recalledKnowledge: evidence,
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("captures a completed project article idempotently without waiting for delivery", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-completed-knowledge-"));
    const projects = new ProjectCli({
      currentDirectory: root,
      homeDirectory: root,
      randomUUID: () => "11111111-1111-4111-8111-111111111111",
    });
    const initialized = await projects.initialize(undefined, "完成稿自动入库");
    const location = {
      directory: initialized.data.directory,
      manifest: initialized.data.manifest,
    };
    const articleFile = path.join(location.directory, location.manifest.artifacts.article);
    await writeFile(
      articleFile,
      "# 完成稿自动入库\n\n质量审校通过后的当前正文应进入本地知识库，不等待微信公众号草稿。",
    );
    const lifecycle = new AuthorLearningLifecycle({ currentDirectory: root, homeDirectory: root });
    try {
      await expect(lifecycle.completeArticle(location, articleFile)).resolves.toEqual({
        authorSignals: "disabled",
        candidate: null,
        knowledge: "indexed",
        semantic: "pending",
      });
      await expect(lifecycle.reindexCompletedProject(location.manifest.projectId)).resolves.toEqual(
        {
          command: "knowledge.reindex",
          data: {
            knowledge: "unchanged",
            modelStatus: "required",
            projectId: location.manifest.projectId,
            semantic: "pending",
          },
          ok: true,
        },
      );
      await expect(lifecycle.completeArticle(location, articleFile)).resolves.toEqual({
        authorSignals: "disabled",
        candidate: null,
        knowledge: "unchanged",
        semantic: "pending",
      });
      expect(
        (await new KnowledgeCli({ currentDirectory: root, homeDirectory: root }).status()).data,
      ).toMatchObject({ articleCount: 1 });
      expect(
        JSON.parse(
          await readFile(path.join(location.directory, ".dxc", "author-learning.json"), "utf8"),
        ),
      ).toMatchObject({
        knowledge: "unchanged",
        projectId: location.manifest.projectId,
        semantic: "pending",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refreshes a project context only after confirmation and rewinds validation without deleting artifacts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-context-refresh-"));
    const stateDirectory = path.join(root, ".dxc-self-hosted");
    await mkdir(stateDirectory, { mode: 0o700 });
    const profile = contentProfileSchema.parse({
      answers: [],
      createdAt: "2026-09-01T00:00:00.000Z",
      profileId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      questionnaireVersion: "dxc-onboarding@1",
      schemaVersion: "1",
      updatedAt: "2026-09-01T00:00:00.000Z",
      user: {
        confirmationPolicy: "guided",
        contentValuePromise: "帮助读者做决定",
        creatorRole: "技术作者",
        displayName: "刷新前作者",
        primaryDomains: ["技术与 AI"],
        primaryPlatform: "wechat-official-account",
        targetAudience: "正在比较方案的读者",
      },
    });
    await writeFile(
      path.join(stateDirectory, "content-profile.json"),
      `${JSON.stringify(profile)}\n`,
      { mode: 0o600 },
    );
    const workflow = new WorkflowCli({ currentDirectory: root, homeDirectory: root });
    try {
      const started = await workflow.start({ title: "上下文刷新" });
      const projectId = started.data.project.projectId;
      const location = await new ProjectCli({
        currentDirectory: root,
        homeDirectory: root,
      }).locateByProjectId(projectId);
      const articleFile = path.join(location.directory, location.manifest.artifacts.article);
      await writeFile(articleFile, "# 已有正文\n\n刷新上下文不能删除它。\n");
      await writeFile(
        path.join(stateDirectory, "content-profile.json"),
        `${JSON.stringify({
          ...profile,
          updatedAt: "2026-09-02T00:00:00.000Z",
          user: { ...profile.user, displayName: "刷新后作者" },
        })}\n`,
        { mode: 0o600 },
      );
      await expect(workflow.refreshAuthorContext(projectId, false)).rejects.toMatchObject({
        code: "DXC_WORKFLOW_INPUT_INVALID",
      });
      const refreshed = await workflow.refreshAuthorContext(projectId, true);
      expect(refreshed.data.workItem.stage).toBe("research");
      expect(refreshed.data.workItem.context?.profile?.displayName).toBe("刷新后作者");
      await expect(readFile(articleFile, "utf8")).resolves.toContain("刷新上下文不能删除它");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
