import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import {
  CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
  contentAuthorSignalsCandidatesResultSchema,
  contentAuthorSignalSchema,
  contentAuthorSignalsDiscardResultSchema,
  contentAuthorSignalsListResultSchema,
  contentAuthorSignalsPromoteInputSchema,
  contentAuthorSignalsPromoteResultSchema,
  contentAuthorSignalsRecordResultSchema,
  contentMemoryRecordSchema,
  contentMemoryViewSchema,
  contentProfileSchema,
  contentProfileViewSchema,
  type ContentAuthorSignal,
  type ContentAuthorSignalAction,
  type ContentAuthorSignalsDiscardResult,
  type ContentAuthorSignalsCandidatesResult,
  type ContentAuthorSignalsListResult,
  type ContentAuthorSignalsPromoteInput,
  type ContentAuthorSignalsPromoteResult,
  type ContentAuthorSignalsRecordResult,
  type ContentProfile,
  type ContentProfileUserMemory,
} from "@dxc/contracts";

import {
  isKnowledgeModelCached,
  type KnowledgeEmbedder,
  LocalBgeKnowledgeEmbedder,
} from "./knowledge-embedding.js";
import { KnowledgeCli, openContentDatabase } from "./knowledge.js";
import {
  LocalStateError,
  readPrivateFile,
  withLocalWrites,
  writePrivateBuffer,
  writePrivateJson,
} from "./local-state.js";
import { ContentMemoryCliError, ProfileCli } from "./profile.js";

const SIGNALS_MAXIMUM_BYTES = 512 * 1024;
const SIGNALS_MAXIMUM_COUNT = 500;
const SIGNALS_HEADER = `# DxC 待确认作者信号

> 这里只保存尚未生效的观察。它不是写作指令，也不会进入文章上下文。
`;

export interface AuthorSignalsCliDependencies {
  readonly currentDirectory?: string;
  readonly databasePath?: string;
  readonly embedder?: KnowledgeEmbedder;
  readonly homeDirectory: string;
  readonly isModelCached?: () => Promise<boolean>;
  readonly modelCacheDirectory?: string;
  readonly now?: () => Date;
  readonly randomUUID?: () => string;
}

function signalsPath(homeDirectory: string): string {
  return path.join(homeDirectory, ".dxc-self-hosted", "author-signals.md");
}

function profilePath(homeDirectory: string): string {
  return path.join(homeDirectory, ".dxc-self-hosted", "content-profile.json");
}

function normalizedSummary(value: string): string {
  return value
    .replace(/[\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function renderSignals(signals: readonly ContentAuthorSignal[]): string {
  const body = signals
    .map(
      (signal) => `## 信号 ${signal.signalId}

- 项目：${signal.projectId}
- 时间：${signal.observedAt}
- 动作：${signal.action}

> ${signal.summary}
`,
    )
    .join("\n");
  return `${SIGNALS_HEADER}\n${body}`;
}

function parseSignals(source: string): readonly ContentAuthorSignal[] {
  const sections = source.split(/^## 信号 /gmu).slice(1);
  return sections.map((section) => {
    const lines = section.split("\n");
    const signalId = lines[0]?.trim();
    const value = (label: string): string | undefined =>
      lines
        .find((line) => line.startsWith(`- ${label}：`))
        ?.slice(label.length + 3)
        .trim();
    const summary = lines
      .filter((line) => line.startsWith("> "))
      .map((line) => line.slice(2))
      .join(" ")
      .trim();
    const parsed = contentAuthorSignalSchema.safeParse({
      action: value("动作"),
      observedAt: value("时间"),
      projectId: value("项目"),
      signalId,
      summary,
    });
    if (!parsed.success) {
      throw new ContentMemoryCliError("DXC_MEMORY_INVALID", "作者信号文件已损坏。", {
        recovery: "请修复 author-signals.md 的目标记录后重试，不要覆盖其他信号。",
      });
    }
    return parsed.data;
  });
}

async function readSignals(target: string): Promise<readonly ContentAuthorSignal[]> {
  try {
    return parseSignals(await readPrivateFile(target, SIGNALS_MAXIMUM_BYTES));
  } catch (error) {
    if (error instanceof LocalStateError && error.failure === "missing") {
      return [];
    }
    if (error instanceof ContentMemoryCliError) {
      throw error;
    }
    throw new ContentMemoryCliError("DXC_MEMORY_IO_FAILED", "无法读取作者信号。", {
      recovery: "请修复本机 DxC 私有目录后重试。",
      retryable: true,
    });
  }
}

async function writeSignals(
  target: string,
  signals: readonly ContentAuthorSignal[],
): Promise<void> {
  await writePrivateBuffer(target, Buffer.from(renderSignals(signals), "utf8"));
}

function promotionSourceId(signalIds: readonly string[]): string {
  return `signals:${createHash("sha256")
    .update([...signalIds].sort().join("\n"))
    .digest("hex")}`;
}

function selectedSignals(
  signals: readonly ContentAuthorSignal[],
  signalIds: readonly string[],
): readonly ContentAuthorSignal[] {
  const requested = new Set(signalIds);
  const selected = signals.filter((signal) => requested.has(signal.signalId));
  if (selected.length !== requested.size) {
    throw new ContentMemoryCliError("DXC_MEMORY_NOT_FOUND", "部分作者信号已不存在。", {
      recovery: "请重新读取待确认作者信号，再确认当前候选。",
    });
  }
  return selected;
}

function removeSignals(
  signals: readonly ContentAuthorSignal[],
  signalIds: readonly string[],
): readonly ContentAuthorSignal[] {
  const consumed = new Set(signalIds);
  return signals.filter((signal) => !consumed.has(signal.signalId));
}

function lexicalFeatures(value: string): ReadonlySet<string> {
  const normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
  const characters = [...normalized];
  if (characters.length < 2) {
    return new Set(characters);
  }
  return new Set(
    characters.slice(0, -1).map((character, index) => `${character}${characters[index + 1]}`),
  );
}

function lexicalSimilarity(left: string, right: string): number {
  const leftFeatures = lexicalFeatures(left);
  const rightFeatures = lexicalFeatures(right);
  const intersection = [...leftFeatures].filter((feature) => rightFeatures.has(feature)).length;
  const union = new Set([...leftFeatures, ...rightFeatures]).size;
  return union === 0 ? 0 : intersection / union;
}

function vectorSimilarity(left: Float32Array, right: Float32Array): number {
  let score = 0;
  for (let index = 0; index < left.length; index += 1) {
    score += (left[index] ?? 0) * (right[index] ?? 0);
  }
  return score;
}

function candidateGroups(
  signals: readonly ContentAuthorSignal[],
  vectors: readonly Float32Array[] | undefined,
): readonly (readonly number[])[] {
  const adjacency = signals.map(() => new Set<number>());
  for (let left = 0; left < signals.length; left += 1) {
    for (let right = left + 1; right < signals.length; right += 1) {
      if (signals[left]!.projectId === signals[right]!.projectId) {
        continue;
      }
      const semantic =
        vectors === undefined ? 0 : vectorSimilarity(vectors[left]!, vectors[right]!);
      if (
        semantic >= 0.72 ||
        lexicalSimilarity(signals[left]!.summary, signals[right]!.summary) >= 0.34
      ) {
        adjacency[left]!.add(right);
        adjacency[right]!.add(left);
      }
    }
  }
  const visited = new Set<number>();
  const groups: number[][] = [];
  for (let index = 0; index < signals.length; index += 1) {
    if (visited.has(index)) {
      continue;
    }
    const pending = [index];
    const group: number[] = [];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (visited.has(current)) {
        continue;
      }
      visited.add(current);
      group.push(current);
      pending.push(...adjacency[current]!);
    }
    if (new Set(group.map((item) => signals[item]!.projectId)).size >= 2) {
      groups.push(
        group.sort((left, right) =>
          signals[left]!.observedAt.localeCompare(signals[right]!.observedAt),
        ),
      );
    }
  }
  return groups.sort((left, right) => {
    const projectDifference =
      new Set(right.map((index) => signals[index]!.projectId)).size -
      new Set(left.map((index) => signals[index]!.projectId)).size;
    return projectDifference || right.length - left.length || left[0]! - right[0]!;
  });
}

function sharedCandidateQuery(summaries: readonly string[]): string {
  const seed = [...(summaries[0] ?? "")];
  for (let length = Math.min(24, seed.length); length >= 3; length -= 1) {
    for (let start = 0; start + length <= seed.length; start += 1) {
      const candidate = seed
        .slice(start, start + length)
        .join("")
        .trim();
      if (candidate.length >= 3 && summaries.every((summary) => summary.includes(candidate))) {
        return candidate;
      }
    }
  }
  return summaries.join(" ").slice(0, 500);
}

function normalizedEvidenceText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
}

function isRelevantKnowledgeEvidence(
  query: string,
  item: {
    readonly lanes: readonly ("lexical" | "semantic")[];
    readonly snippet: string;
    readonly title: string;
  },
): boolean {
  const normalizedQuery = normalizedEvidenceText(query);
  return (
    normalizedQuery.length >= 3 &&
    item.lanes.includes("lexical") &&
    normalizedEvidenceText(`${item.title}\n${item.snippet}`).includes(normalizedQuery)
  );
}

function profileView(user: ContentProfileUserMemory) {
  return contentProfileViewSchema.parse({
    confirmation: {
      label:
        user.confirmationPolicy === "review-every-stage"
          ? "每个内容阶段都展示并等待确认"
          : user.confirmationPolicy === "auto-until-delivery"
            ? "自动推进到交付前确认"
            : "关键内容节点确认",
      reviewEveryStage: user.confirmationPolicy === "review-every-stage",
    },
    contentValuePromise: user.contentValuePromise,
    ...(user.coreValues === undefined ? {} : { coreValues: user.coreValues }),
    creatorRole: user.creatorRole,
    displayName: user.displayName,
    ...(user.penName === undefined ? {} : { penName: user.penName }),
    ...(user.pointOfView === undefined ? {} : { pointOfView: user.pointOfView }),
    primaryDomains: user.primaryDomains,
    ...(user.publishingCadence === undefined ? {} : { publishingCadence: user.publishingCadence }),
    ...(user.redLines === undefined ? {} : { redLines: user.redLines }),
    targetAudience: user.targetAudience,
    ...(user.titlePreferences === undefined ? {} : { titlePreferences: user.titlePreferences }),
    ...(user.visualPreferences === undefined ? {} : { visualPreferences: user.visualPreferences }),
    ...(user.writingVoice === undefined ? {} : { writingVoice: user.writingVoice }),
  });
}

function profileFieldPatch(
  field: Extract<ContentAuthorSignalsPromoteInput, { target: "profile" }>["field"],
  content: string,
): Readonly<Record<string, string>> {
  return {
    "core-values": { coreValues: content },
    "point-of-view": { pointOfView: content },
    "publishing-cadence": { publishingCadence: content },
    "red-lines": { redLines: content },
    "title-preferences": { titlePreferences: content },
    "visual-preferences": { visualPreferences: content },
    "writing-voice": { writingVoice: content },
  }[field];
}

export class AuthorSignalsCli {
  readonly #currentDirectory: string;
  readonly #databasePath: string;
  readonly #embedder: KnowledgeEmbedder;
  readonly #homeDirectory: string;
  readonly #isModelCached: () => Promise<boolean>;
  readonly #now: () => Date;
  readonly #randomUUID: () => string;

  constructor(dependencies: AuthorSignalsCliDependencies) {
    const modelCacheDirectory =
      dependencies.modelCacheDirectory ??
      path.join(dependencies.homeDirectory, ".dxc-self-hosted", "models", "bge-small-zh-v1.5");
    this.#currentDirectory = dependencies.currentDirectory ?? dependencies.homeDirectory;
    this.#databasePath =
      dependencies.databasePath ??
      path.join(dependencies.homeDirectory, ".dxc-self-hosted", "content-memory.sqlite");
    this.#homeDirectory = dependencies.homeDirectory;
    this.#embedder =
      dependencies.embedder ?? new LocalBgeKnowledgeEmbedder(modelCacheDirectory, dependencies.now);
    this.#isModelCached =
      dependencies.isModelCached ??
      (dependencies.embedder === undefined
        ? () => isKnowledgeModelCached(modelCacheDirectory)
        : () => Promise.resolve(true));
    this.#now = dependencies.now ?? (() => new Date());
    this.#randomUUID = dependencies.randomUUID ?? randomUUID;
  }

  async record(input: {
    readonly action: ContentAuthorSignalAction;
    readonly automatic?: boolean;
    readonly projectId: string;
    readonly summary: string;
  }): Promise<ContentAuthorSignalsRecordResult> {
    if (input.automatic === true) {
      const learning = await new ProfileCli({
        currentDirectory: this.#currentDirectory,
        homeDirectory: this.#homeDirectory,
        now: this.#now,
      }).learningStatus();
      if (learning.data.status !== "enabled") {
        return contentAuthorSignalsRecordResultSchema.parse({
          command: "memory.signals.record",
          data: { reason: "learning-disabled", recorded: false },
          ok: true,
        });
      }
    }
    const target = signalsPath(this.#homeDirectory);
    return withLocalWrites([target], async () => {
      const signals = await readSignals(target);
      const summary = normalizedSummary(input.summary);
      const duplicate = signals.find(
        (signal) =>
          signal.action === input.action &&
          signal.projectId === input.projectId &&
          signal.summary === summary,
      );
      if (duplicate !== undefined) {
        return contentAuthorSignalsRecordResultSchema.parse({
          command: "memory.signals.record",
          data: { recorded: true, signal: duplicate },
          ok: true,
        });
      }
      if (signals.length >= SIGNALS_MAXIMUM_COUNT) {
        throw new ContentMemoryCliError("DXC_MEMORY_IO_FAILED", "待确认作者信号已达到容量上限。", {
          recovery: "请先审阅、升级或丢弃已有作者信号。",
        });
      }
      const parsed = contentAuthorSignalSchema.safeParse({
        action: input.action,
        observedAt: this.#now().toISOString(),
        projectId: input.projectId,
        signalId: this.#randomUUID(),
        summary,
      });
      if (!parsed.success) {
        throw new ContentMemoryCliError("DXC_MEMORY_INPUT_INVALID", "作者信号输入无效。", {
          field: parsed.error.issues[0]?.path.join(".") || "signal",
          recovery: "只记录用户来源的有效项目、动作和最小证据摘要。",
        });
      }
      const signal = parsed.data;
      await writeSignals(target, [...signals, signal]);
      return contentAuthorSignalsRecordResultSchema.parse({
        command: "memory.signals.record",
        data: { recorded: true, signal },
        ok: true,
      });
    });
  }

  async candidates(): Promise<ContentAuthorSignalsCandidatesResult> {
    const learning = await new ProfileCli({
      currentDirectory: this.#currentDirectory,
      homeDirectory: this.#homeDirectory,
      now: this.#now,
    }).learningStatus();
    const signals = await readSignals(signalsPath(this.#homeDirectory));
    if (learning.data.status !== "enabled" || signals.length < 2) {
      return contentAuthorSignalsCandidatesResultSchema.parse({
        command: "memory.signals.candidates",
        data: {
          candidate: null,
          learningStatus: learning.data.status,
          pendingSignalCount: signals.length,
        },
        ok: true,
      });
    }

    const semanticAvailable = await this.#isModelCached();
    let vectors: readonly Float32Array[] | undefined;
    if (semanticAvailable) {
      try {
        const embedded = await this.#embedder.embedDocuments(
          signals.map((signal) => signal.summary),
        );
        if (
          embedded.length === signals.length &&
          embedded.every((vector) => vector.length === CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS)
        ) {
          vectors = embedded;
        }
      } catch {
        vectors = undefined;
      }
    }
    const groups = candidateGroups(signals, vectors);
    const group = groups[0];
    if (group === undefined) {
      return contentAuthorSignalsCandidatesResultSchema.parse({
        command: "memory.signals.candidates",
        data: {
          candidate: null,
          learningStatus: "enabled",
          pendingSignalCount: signals.length,
        },
        ok: true,
      });
    }
    const semanticStatus = vectors === undefined ? "limited" : "ready";
    const knowledgeEvidence: Array<{ knowledgeRef: string; snippet: string; title: string }> =
      await (async () => {
        try {
          const knowledge = new KnowledgeCli({
            currentDirectory: this.#currentDirectory,
            homeDirectory: this.#homeDirectory,
            now: this.#now,
          });
          const status = await knowledge.status();
          const semanticKnowledgeReady =
            status.data.chunkCount === 0 ||
            (status.data.modelCached &&
              status.data.semanticIndexedChunkCount === status.data.chunkCount);
          const evidenceQuery = sharedCandidateQuery(group.map((index) => signals[index]!.summary));
          const recalled = await knowledge.search(
            evidenceQuery,
            semanticKnowledgeReady ? "hybrid" : "lexical",
            3,
            undefined,
            "history",
          );
          return recalled.data.results.flatMap((item) =>
            item.sourceType === "history-article" &&
            isRelevantKnowledgeEvidence(evidenceQuery, item)
              ? [{ knowledgeRef: item.knowledgeRef, snippet: item.snippet, title: item.title }]
              : [],
          );
        } catch {
          return [];
        }
      })();
    const selected = group.map((index) => signals[index]!);
    const signalIds = selected.map((signal) => signal.signalId).sort();
    return contentAuthorSignalsCandidatesResultSchema.parse({
      command: "memory.signals.candidates",
      data: {
        candidate: {
          candidateId: `asc1_${createHash("sha256").update(signalIds.join("\n")).digest("hex").slice(0, 32)}`,
          knowledgeEvidence,
          projectIds: [...new Set(selected.map((signal) => signal.projectId))].sort(),
          semanticStatus,
          signalIds,
          summaries: selected.map((signal) => signal.summary),
        },
        learningStatus: "enabled",
        pendingSignalCount: signals.length,
      },
      ok: true,
    });
  }

  async list(): Promise<ContentAuthorSignalsListResult> {
    return contentAuthorSignalsListResultSchema.parse({
      command: "memory.signals.list",
      data: { signals: await readSignals(signalsPath(this.#homeDirectory)) },
      ok: true,
    });
  }

  async discard(signalIds: readonly string[]): Promise<ContentAuthorSignalsDiscardResult> {
    const target = signalsPath(this.#homeDirectory);
    return withLocalWrites([target], async () => {
      const signals = await readSignals(target);
      const selected = selectedSignals(signals, signalIds);
      await writeSignals(target, removeSignals(signals, signalIds));
      return contentAuthorSignalsDiscardResultSchema.parse({
        command: "memory.signals.discard",
        data: { discarded: selected.map((signal) => signal.signalId) },
        ok: true,
      });
    });
  }

  async promote(
    inputValue: ContentAuthorSignalsPromoteInput,
  ): Promise<ContentAuthorSignalsPromoteResult> {
    const parsed = contentAuthorSignalsPromoteInputSchema.safeParse(inputValue);
    if (!parsed.success) {
      throw new ContentMemoryCliError("DXC_MEMORY_INPUT_INVALID", "作者信号升级输入无效。", {
        field: parsed.error.issues[0]?.path.join(".") || "promotion",
        recovery: "请按用户确认的目标、内容、类型或画像字段修正后重试。",
      });
    }
    const input = parsed.data;
    return input.target === "memory" ? this.#promoteMemory(input) : this.#promoteProfile(input);
  }

  async #promoteMemory(
    input: Extract<ContentAuthorSignalsPromoteInput, { target: "memory" }>,
  ): Promise<ContentAuthorSignalsPromoteResult> {
    const signalTarget = signalsPath(this.#homeDirectory);
    return withLocalWrites([signalTarget, this.#databasePath], async () => {
      const database = await openContentDatabase(this.#databasePath);
      try {
        const sourceId = promotionSourceId(input.signalIds);
        let row = database
          .prepare("SELECT memory_id FROM memory_entries WHERE promotion_source_id = ? LIMIT 1")
          .get(sourceId) as { memory_id?: unknown } | undefined;
        const signals = await readSignals(signalTarget);
        if (row === undefined) {
          selectedSignals(signals, input.signalIds);
          const timestamp = this.#now().toISOString();
          const memory = contentMemoryRecordSchema.parse({
            applicationMode: input.applicationMode,
            content: input.content,
            createdAt: timestamp,
            ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
            id: this.#randomUUID(),
            kind: input.kind,
            promotionSourceId: sourceId,
            scope: "global",
            source: "signal-promoted",
            status: "active",
            updatedAt: timestamp,
          });
          database.exec("BEGIN IMMEDIATE");
          try {
            database
              .prepare(
                `INSERT INTO memory_entries (
                  memory_id, kind, application_mode, scope, body, expires_at, source,
                  promotion_source_id, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                memory.id,
                memory.kind,
                memory.applicationMode,
                memory.scope,
                memory.content,
                memory.expiresAt ?? null,
                memory.source,
                sourceId,
                memory.status,
                memory.createdAt,
                memory.updatedAt,
              );
            database
              .prepare("INSERT INTO memory_search (memory_id, kind, body) VALUES (?, ?, ?)")
              .run(memory.id, memory.kind, memory.content);
            database.exec("COMMIT");
          } catch (error) {
            database.exec("ROLLBACK");
            throw error;
          }
          row = { memory_id: memory.id };
        }
        const memoryId = row.memory_id;
        if (typeof memoryId !== "string") {
          throw new ContentMemoryCliError("DXC_MEMORY_INVALID", "升级后的创作记忆无效。");
        }
        const stored = database
          .prepare(
            `SELECT memory_id, kind, application_mode, body, expires_at,
              CASE WHEN embedding IS NULL THEN 0 ELSE 1 END AS semantic_indexed
            FROM memory_entries WHERE memory_id = ?`,
          )
          .get(memoryId) as Record<string, unknown>;
        await writeSignals(signalTarget, removeSignals(signals, input.signalIds));
        await new ProfileCli({
          currentDirectory: this.#currentDirectory,
          homeDirectory: this.#homeDirectory,
          now: this.#now,
        }).refreshProjection();
        return contentAuthorSignalsPromoteResultSchema.parse({
          command: "memory.signals.promote",
          data: {
            consumedSignalIds: input.signalIds,
            memory: contentMemoryViewSchema.parse({
              applicationMode: stored["application_mode"],
              content: stored["body"],
              ...(stored["expires_at"] === null ? {} : { expiresAt: stored["expires_at"] }),
              id: stored["memory_id"],
              kind: stored["kind"],
              semanticIndexed: Number(stored["semantic_indexed"]) === 1,
            }),
            target: "memory",
          },
          ok: true,
        });
      } finally {
        database.close();
      }
    });
  }

  async #promoteProfile(
    input: Extract<ContentAuthorSignalsPromoteInput, { target: "profile" }>,
  ): Promise<ContentAuthorSignalsPromoteResult> {
    const signalTarget = signalsPath(this.#homeDirectory);
    const profileTarget = profilePath(this.#homeDirectory);
    return withLocalWrites([signalTarget, profileTarget], async () => {
      const raw = await readPrivateFile(profileTarget, 64 * 1024).catch(() => undefined);
      const profile =
        raw === undefined ? undefined : contentProfileSchema.safeParse(JSON.parse(raw));
      if (profile === undefined || !profile.success) {
        throw new ContentMemoryCliError("DXC_MEMORY_INVALID", "创作画像尚未设置或已损坏。", {
          recovery: "请先完成创作画像，再确认升级当前作者信号。",
        });
      }
      const sourceId = promotionSourceId(input.signalIds);
      const questionId = `signal.${sourceId.slice(-32)}`;
      const alreadyPromoted = profile.data.answers.some(
        (answer) => answer.questionId === questionId,
      );
      const signals = await readSignals(signalTarget);
      let next: ContentProfile = profile.data;
      if (!alreadyPromoted) {
        selectedSignals(signals, input.signalIds);
        const signalAnswers = profile.data.answers.filter((answer) =>
          answer.questionId.startsWith("signal."),
        );
        const retained =
          profile.data.answers.length >= 32 && signalAnswers.length > 0
            ? profile.data.answers.filter((answer) => answer !== signalAnswers[0])
            : profile.data.answers;
        next = contentProfileSchema.parse({
          ...profile.data,
          answers: [...retained, { questionId, selectedOptionIds: [], text: input.content }],
          updatedAt: this.#now().toISOString(),
          user: { ...profile.data.user, ...profileFieldPatch(input.field, input.content) },
        });
        await writePrivateJson(profileTarget, next);
      }
      await writeSignals(signalTarget, removeSignals(signals, input.signalIds));
      await new ProfileCli({
        currentDirectory: this.#currentDirectory,
        homeDirectory: this.#homeDirectory,
        now: this.#now,
      }).refreshProjection();
      return contentAuthorSignalsPromoteResultSchema.parse({
        command: "memory.signals.promote",
        data: {
          consumedSignalIds: input.signalIds,
          profile: profileView(next.user),
          target: "profile",
        },
        ok: true,
      });
    });
  }
}
