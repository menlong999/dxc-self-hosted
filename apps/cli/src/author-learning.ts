import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  contentKnowledgeReindexResultSchema,
  contentWorkflowContextSchema,
  type ContentAuthorSignalCandidate,
  type ContentKnowledgeReindexResult,
  type ContentWorkflowContext,
} from "@dxc/contracts";

import { KnowledgeCli, KnowledgeCliError } from "./knowledge.js";
import { AuthorSignalsCli } from "./author-signals.js";
import { LocalStateError, readPrivateFile, writePrivateJson } from "./local-state.js";
import { ContentMemoryCli, ProfileCli } from "./profile.js";
import { ProjectCli, type ContentProjectLocation } from "./project.js";
import { PROJECT_CONTEXT_MAXIMUM_BYTES, writeProjectContext } from "./project-context.js";

const PROJECT_CONTEXT_FILE = ".dxc/context.json";
const LEARNING_STATUS_FILE = ".dxc/author-learning.json";
const LEARNING_STATUS_MAXIMUM_BYTES = 16 * 1024;

const authorLearningReceiptSchema = z
  .object({
    articleSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    authorSignals: z.enum(["disabled", "not-due", "review-due"]),
    knowledge: z.enum(["indexed", "pending", "unchanged"]),
    projectId: z.uuid(),
    semantic: z.enum(["pending", "ready"]),
    updatedAt: z.iso.datetime(),
    version: z.literal(1),
  })
  .strict();

const fixedAuthorContextSchema = contentWorkflowContextSchema
  .pick({
    knowledgeRecallStatus: true,
    memories: true,
    profile: true,
    recalledKnowledge: true,
  })
  .extend({
    createdAt: z.iso.datetime(),
    globalRevision: z.string().regex(/^[a-f0-9]{64}$/u),
    knowledgeRecallStatus: z.enum(["limited", "ready"]),
    recalledKnowledge: contentWorkflowContextSchema.shape.recalledKnowledge.unwrap(),
  })
  .strict();

const projectContextEnvelopeSchema = z
  .object({
    adoptedKnowledge: z.array(z.unknown()).max(20).default([]),
    authorContext: fixedAuthorContextSchema.optional(),
    quoteVerbatimGuards: z.array(z.unknown()).max(20).default([]),
    schemaVersion: z.enum(["1", "2", "3"]),
  })
  .strict();

export type AuthorLearningCompletion = Readonly<{
  authorSignals: "disabled" | "not-due" | "review-due";
  candidate: ContentAuthorSignalCandidate | null;
  knowledge: "indexed" | "pending" | "unchanged";
  semantic: "pending" | "ready";
}>;

export interface AuthorLearningDependencies {
  readonly currentDirectory: string;
  readonly homeDirectory: string;
  readonly now?: () => Date;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function readEnvelope(location: ContentProjectLocation) {
  try {
    return projectContextEnvelopeSchema.parse(
      JSON.parse(
        await readPrivateFile(
          path.join(location.directory, PROJECT_CONTEXT_FILE),
          PROJECT_CONTEXT_MAXIMUM_BYTES,
        ),
      ),
    );
  } catch (error) {
    if (error instanceof LocalStateError && error.failure === "missing") {
      return projectContextEnvelopeSchema.parse({
        adoptedKnowledge: [],
        quoteVerbatimGuards: [],
        schemaVersion: "1",
      });
    }
    throw error;
  }
}

export class AuthorLearningLifecycle {
  readonly #homeDirectory: string;
  readonly #knowledge: KnowledgeCli;
  readonly #memory: ContentMemoryCli;
  readonly #now: () => Date;
  readonly #profile: ProfileCli;
  readonly #projects: ProjectCli;

  constructor(dependencies: AuthorLearningDependencies) {
    this.#homeDirectory = dependencies.homeDirectory;
    this.#now = dependencies.now ?? (() => new Date());
    this.#knowledge = new KnowledgeCli({
      currentDirectory: dependencies.currentDirectory,
      homeDirectory: dependencies.homeDirectory,
      now: this.#now,
    });
    this.#memory = new ContentMemoryCli({
      currentDirectory: dependencies.currentDirectory,
      homeDirectory: dependencies.homeDirectory,
      now: this.#now,
    });
    this.#profile = new ProfileCli({
      currentDirectory: dependencies.currentDirectory,
      homeDirectory: dependencies.homeDirectory,
      now: this.#now,
    });
    this.#projects = new ProjectCli({
      currentDirectory: dependencies.currentDirectory,
      homeDirectory: dependencies.homeDirectory,
      now: this.#now,
    });
  }

  async createProjectContextSnapshot(
    location: ContentProjectLocation,
    topic: string,
  ): Promise<ContentWorkflowContext> {
    // Profile context opens the shared store and performs the one-time legacy Memory migration.
    // Finish that transaction before the parallel read paths open the same SQLite file.
    const profile = await this.#profile.workflowContext();
    const [recalledMemory, knowledgeStatus] = await Promise.all([
      this.#memory.search(topic, 8),
      this.#knowledge.status(),
    ]);
    const semanticReady =
      knowledgeStatus.data.chunkCount === 0 ||
      (knowledgeStatus.data.modelCached &&
        knowledgeStatus.data.semanticIndexedChunkCount === knowledgeStatus.data.chunkCount);
    const knowledge = await this.#knowledge.search(
      topic,
      semanticReady ? "hybrid" : "lexical",
      10,
      undefined,
      "history",
    );
    const recalledKnowledge = knowledge.data.results.flatMap((item) =>
      item.sourceType === "history-article"
        ? [
            {
              heading: item.heading,
              knowledgeRef: item.knowledgeRef,
              snippet: item.snippet,
              sourceLabel: item.sourceLabel,
              title: item.title,
            },
          ]
        : [],
    );
    const memoryItems = [...recalledMemory.data.enforced, ...recalledMemory.data.results]
      .filter(
        (memory, index, items) =>
          items.findIndex((candidate) => candidate.id === memory.id) === index,
      )
      .map((memory) => ({
        applicationMode: memory.applicationMode,
        content: memory.content,
        ...(memory.expiresAt === undefined ? {} : { expiresAt: memory.expiresAt }),
        id: memory.id,
        kind: memory.kind,
      }));
    const createdAt = this.#now().toISOString();
    const globalRevision = sha256(
      JSON.stringify({
        memories: memoryItems,
        profile: profile.profile,
        recalledKnowledge,
      }),
    );
    const authorContext = fixedAuthorContextSchema.parse({
      createdAt,
      globalRevision,
      knowledgeRecallStatus:
        semanticReady && recalledMemory.data.semanticStatus === "ready" ? "ready" : "limited",
      memories: memoryItems,
      profile: profile.profile,
      recalledKnowledge,
    });
    const envelope = await readEnvelope(location);
    await writeProjectContext(path.join(location.directory, PROJECT_CONTEXT_FILE), {
      ...envelope,
      authorContext,
      schemaVersion: "3",
    });
    return contentWorkflowContextSchema.parse({
      adoptedKnowledge: [],
      knowledgeRecallStatus: authorContext.knowledgeRecallStatus,
      memories: authorContext.memories,
      profile: authorContext.profile,
      recalledKnowledge: authorContext.recalledKnowledge,
    });
  }

  async fixedProjectContext(
    location: ContentProjectLocation,
  ): Promise<Omit<ContentWorkflowContext, "adoptedKnowledge"> | undefined> {
    const envelope = await readEnvelope(location);
    return envelope.authorContext === undefined
      ? undefined
      : {
          knowledgeRecallStatus: envelope.authorContext.knowledgeRecallStatus,
          memories: envelope.authorContext.memories,
          profile: envelope.authorContext.profile,
          recalledKnowledge: envelope.authorContext.recalledKnowledge,
        };
  }

  async completeArticle(
    location: ContentProjectLocation,
    articleFile: string,
  ): Promise<AuthorLearningCompletion> {
    const candidates = await new AuthorSignalsCli({
      currentDirectory: location.directory,
      homeDirectory: this.#homeDirectory,
      now: this.#now,
    })
      .candidates()
      .catch(() => ({
        data: { candidate: null, learningStatus: "not-configured" as const },
      }));
    const authorSignals =
      candidates.data.learningStatus !== "enabled"
        ? "disabled"
        : candidates.data.candidate === null
          ? "not-due"
          : "review-due";
    let completion: AuthorLearningCompletion;
    try {
      const result = await this.#knowledge.captureCompletedArticle(articleFile);
      const item = result.data.imported[0];
      completion = {
        authorSignals,
        candidate: candidates.data.candidate,
        knowledge: item?.status === "unchanged" ? "unchanged" : "indexed",
        semantic: item?.semanticIndexed === true ? "ready" : "pending",
      };
    } catch {
      completion = {
        authorSignals,
        candidate: candidates.data.candidate,
        knowledge: "pending",
        semantic: "pending",
      };
    }
    await writePrivateJson(path.join(location.directory, LEARNING_STATUS_FILE), {
      articleSha256: sha256(await readFile(articleFile, "utf8")),
      authorSignals: completion.authorSignals,
      knowledge: completion.knowledge,
      projectId: location.manifest.projectId,
      semantic: completion.semantic,
      updatedAt: this.#now().toISOString(),
      version: 1,
    }).catch(() => undefined);
    return completion;
  }

  async reindexCompletedProject(
    projectId: string,
    prepareModel = false,
  ): Promise<ContentKnowledgeReindexResult> {
    const location = await this.#projects.locateByProjectId(projectId);
    const articleFile = path.join(location.directory, location.manifest.artifacts.article);
    let receipt: z.infer<typeof authorLearningReceiptSchema>;
    try {
      receipt = authorLearningReceiptSchema.parse(
        JSON.parse(
          await readPrivateFile(
            path.join(location.directory, LEARNING_STATUS_FILE),
            LEARNING_STATUS_MAXIMUM_BYTES,
          ),
        ),
      );
    } catch {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_ARTICLE_INVALID",
        "当前项目还没有通过质量审校的完成稿，不能补建知识索引。",
      );
    }
    if (
      receipt.projectId !== location.manifest.projectId ||
      receipt.articleSha256 !== sha256(await readFile(articleFile, "utf8"))
    ) {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_ARTICLE_INVALID",
        "当前正文已不同于质量审校通过的完成稿，不能沿用旧索引回执。",
      );
    }
    const semanticAvailable = prepareModel || (await this.#knowledge.status()).data.modelCached;
    const result = await this.#knowledge.reindexCompletedArticle(articleFile, prepareModel);
    const item = result.data.imported[0];
    return contentKnowledgeReindexResultSchema.parse({
      command: "knowledge.reindex",
      data: {
        knowledge: item?.status === "unchanged" ? "unchanged" : "indexed",
        modelStatus: semanticAvailable ? "ready" : "required",
        projectId: location.manifest.projectId,
        semantic: item?.semanticIndexed === true ? "ready" : "pending",
      },
      ok: true,
    });
  }
}
