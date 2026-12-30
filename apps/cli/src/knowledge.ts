import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import {
  CONTENT_KNOWLEDGE_CHUNKER_VERSION,
  CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
  CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
  CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
  CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
  CONTENT_KNOWLEDGE_SCHEMA_VERSION,
  contentKnowledgeAdoptResultSchema,
  contentKnowledgeImportResultSchema,
  contentKnowledgeQuoteListResultSchema,
  contentKnowledgeQuoteMutationResultSchema,
  contentKnowledgeQuoteStatusResultSchema,
  contentKnowledgeRefSchema,
  contentKnowledgeRemoveResultSchema,
  contentKnowledgeSearchModeSchema,
  contentKnowledgeSearchResultSchema,
  contentKnowledgeSourceFilterSchema,
  contentKnowledgeStatusResultSchema,
  contentWorkflowAdoptedKnowledgeSchema,
  type ContentKnowledgeAdoptResult,
  type ContentKnowledgeArticleSummary,
  type ContentKnowledgeImportResult,
  type ContentKnowledgeQuoteListResult,
  type ContentKnowledgeQuoteMutationResult,
  type ContentKnowledgeQuoteRecord,
  type ContentKnowledgeQuoteStatusResult,
  type ContentKnowledgeRemoveResult,
  type ContentKnowledgeSearchMode,
  type ContentKnowledgeSearchResult,
  type ContentKnowledgeStatusResult,
} from "@dxc/contracts";

import {
  isKnowledgeModelCached,
  type KnowledgeEmbedder,
  LocalBgeKnowledgeEmbedder,
} from "./knowledge-embedding.js";
import {
  ensurePrivateRegularFile,
  LocalStateError,
  readPrivateFile,
  withLocalWrites,
  writePrivateBuffer,
} from "./local-state.js";
import { ProjectCli } from "./project.js";
import { PROJECT_CONTEXT_MAXIMUM_BYTES, writeProjectContext } from "./project-context.js";
import { resolveUserPath } from "./user-path.js";

const QUOTE_SOURCE_FILE_NAME = "金句库.md";
const LEGACY_QUOTE_SOURCE_FILE_NAME = "quotes.json";
const MAXIMUM_ARTICLE_BYTES = 5 * 1024 * 1024;
const MAXIMUM_CHUNK_CHARACTERS = 420;
const TARGET_CHUNK_CHARACTERS = 280;
const MINIMUM_CONTEXTUAL_CHUNK_CHARACTERS = 80;
const MINIMUM_INDEXABLE_ARTICLE_CHARACTERS = 20;
const MAXIMUM_RESULTS = 20;
const SEARCH_CANDIDATE_LIMIT = 80;
const RRF_CONSTANT = 60;
const SEMANTIC_MINIMUM_SIMILARITY = 0.28;
const SEMANTIC_MAXIMUM_DISTANCE_FROM_BEST = 0.12;
const SUPPORTED_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);
const MAXIMUM_DIRECTORY_ARTICLES = 1_000;
const MAXIMUM_DIRECTORY_DEPTH = 32;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const KNOWLEDGE_REF_PATTERN = /^kr1_([A-Za-z0-9_-]+)\.([a-f0-9]{32})$/u;
const PROJECT_CONTEXT_FILE = ".dxc/context.json";

type KnowledgeErrorCode =
  | "DXC_KNOWLEDGE_ARTICLE_INVALID"
  | "DXC_KNOWLEDGE_BUSY"
  | "DXC_KNOWLEDGE_DIRECTORY_INVALID"
  | "DXC_KNOWLEDGE_DIRECTORY_TOO_LARGE"
  | "DXC_KNOWLEDGE_FILE_TOO_LARGE"
  | "DXC_KNOWLEDGE_INPUT_NOT_FOUND"
  | "DXC_KNOWLEDGE_IO_FAILED"
  | "DXC_KNOWLEDGE_MODEL_FAILED"
  | "DXC_KNOWLEDGE_QUERY_INVALID"
  | "DXC_KNOWLEDGE_REFERENCE_INVALID"
  | "DXC_KNOWLEDGE_REFERENCE_STALE"
  | "DXC_KNOWLEDGE_QUOTE_INVALID"
  | "DXC_KNOWLEDGE_QUOTE_SOURCE_NOT_INITIALIZED"
  | "DXC_KNOWLEDGE_SCHEMA_UNSUPPORTED"
  | "DXC_KNOWLEDGE_SEMANTIC_NOT_READY"
  | "DXC_KNOWLEDGE_STATE_INVALID";

interface KnowledgeControlledChoiceAction {
  readonly choices: readonly { readonly choiceId: string; readonly label: string }[];
  readonly purpose: "knowledge-model-unavailable";
  readonly type: "select-choice";
}

export class KnowledgeCliError extends Error {
  constructor(
    readonly code: KnowledgeErrorCode,
    message: string,
    readonly details?: { readonly nextAction: KnowledgeControlledChoiceAction },
    readonly fields: Readonly<{
      actual?: string;
      candidates?: readonly string[];
      expected?: string;
      field?: string;
      recovery: string;
      retryable?: boolean;
    }> = { recovery: "请按 Skill 返回的恢复动作重试。" },
  ) {
    super(message);
    this.name = "KnowledgeCliError";
  }
}

export interface KnowledgeCliDependencies {
  readonly currentDirectory: string;
  readonly databasePath?: string;
  readonly embedder?: KnowledgeEmbedder;
  readonly homeDirectory: string;
  readonly isModelCached?: () => Promise<boolean>;
  readonly modelCacheDirectory?: string;
  readonly now?: () => Date;
  readonly randomUUID?: () => string;
  readonly writeStderr?: (value: string) => void;
}

export interface KnowledgeImportOptions {
  readonly files: readonly string[];
  readonly lexicalOnly: boolean;
}

export interface KnowledgeQuoteMutationOptions {
  readonly attribution?: string | null;
  readonly origin?: "original" | "third-party";
  readonly source?: string | null;
  readonly tags?: readonly string[];
  readonly text?: string;
  readonly verbatimUse?: "original" | "needs-verification" | "permitted" | "do-not-use-verbatim";
}

interface PreparedChunk {
  readonly body: string;
  readonly heading: string | null;
  readonly ordinal: number;
  readonly sha256: string;
}

interface PreparedArticle {
  readonly chunks: readonly PreparedChunk[];
  readonly contentSha256: string;
  readonly sourceKey: string;
  readonly sourceLabel: string;
  readonly title: string;
}

interface SkippedArticle {
  readonly code: "DXC_KNOWLEDGE_ARTICLE_INVALID" | "DXC_KNOWLEDGE_FILE_TOO_LARGE";
  readonly message: string;
  readonly sourceLabel: string;
}

interface ArticleRow {
  readonly chunkCount: number;
  readonly chunkerVersion: string;
  readonly contentSha256: string;
  readonly id: string;
  readonly importedAt: string;
  readonly sourceLabel: string;
  readonly title: string;
  readonly updatedAt: string;
}

interface ChunkRow {
  readonly articleId: string;
  readonly body: string;
  readonly chunkSha256: string;
  readonly embedding: Float32Array | null;
  readonly heading: string | null;
  readonly id: string;
  readonly ordinal: number;
  readonly sourceLabel: string;
  readonly title: string;
}

const quoteMetadataValueSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((value) => !/[\r\n]/u.test(value) && value !== "（无）", {
    message: "quote metadata must stay on one line",
  });

const quoteTagSchema = quoteMetadataValueSchema.max(80).refine((value) => !/[，,]/u.test(value), {
  message: "quote tags must not contain separators",
});

const quoteSourceItemSchema = z
  .object({
    attribution: quoteMetadataValueSchema.nullable().optional(),
    origin: z.enum(["original", "third-party"]),
    quoteId: z.uuid(),
    source: quoteMetadataValueSchema.nullable().optional(),
    status: z.enum(["active", "archived"]),
    tags: z.array(quoteTagSchema).max(20).default([]),
    text: z.string().trim().min(1).max(2_000),
    verbatimUse: z.enum(["original", "needs-verification", "permitted", "do-not-use-verbatim"]),
  })
  .strict()
  .superRefine((quote, context) => {
    if (quote.origin === "third-party" && quote.attribution == null) {
      context.addIssue({
        code: "custom",
        message: "Third-party quotes require attribution",
        path: ["attribution"],
      });
    }
    if (quote.origin === "original" && quote.verbatimUse !== "original") {
      context.addIssue({
        code: "custom",
        message: "Original quotes must use the original verbatim-use value",
        path: ["verbatimUse"],
      });
    }
  });

const quoteSourceDocumentSchema = z
  .object({
    quotes: z.array(quoteSourceItemSchema).max(5_000),
    schemaVersion: z.literal("1"),
  })
  .strict()
  .superRefine((document, context) => {
    const ids = new Set<string>();
    for (const [index, quote] of document.quotes.entries()) {
      if (ids.has(quote.quoteId)) {
        context.addIssue({
          code: "custom",
          message: "quoteId values must be unique",
          path: ["quotes", index, "quoteId"],
        });
      }
      ids.add(quote.quoteId);
    }
  });

type PreparedQuote = z.infer<typeof quoteSourceItemSchema> & { readonly contentSha256: string };

interface QuoteRow {
  readonly attribution: string | null;
  readonly contentSha256: string;
  readonly embedding: Float32Array | null;
  readonly id: string;
  readonly origin: "original" | "third-party";
  readonly sourceLabel: string | null;
  readonly status: "active" | "archived";
  readonly tags: readonly string[];
  readonly text: string;
  readonly verbatimUse: "original" | "needs-verification" | "permitted" | "do-not-use-verbatim";
}

interface RankedCandidate {
  readonly id: string;
  readonly rank: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

function skippedArticle(error: unknown, inputPath: string): SkippedArticle | undefined {
  if (!(error instanceof KnowledgeCliError)) {
    return undefined;
  }
  const code = error.code;
  if (code !== "DXC_KNOWLEDGE_ARTICLE_INVALID" && code !== "DXC_KNOWLEDGE_FILE_TOO_LARGE") {
    return undefined;
  }
  const sourceLabel = path.basename(inputPath).slice(0, 255).trim();
  return {
    code,
    message: error.message,
    sourceLabel: sourceLabel.length === 0 ? "(unknown)" : sourceLabel,
  };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type KnowledgeRefPayload =
  | {
      readonly articleId: string;
      readonly chunkId: string;
      readonly contentSha256: string;
      readonly sourceType: "history-article";
      readonly version: 1;
    }
  | {
      readonly contentSha256: string;
      readonly quoteId: string;
      readonly sourceType: "quote";
      readonly version: 1;
    };

const projectContextStoreSchema = z
  .object({
    adoptedKnowledge: z
      .array(
        z.union([
          contentWorkflowAdoptedKnowledgeSchema,
          z
            .object({
              attribution: z.string().trim().min(1).max(300).nullable(),
              knowledgeRef: contentKnowledgeRefSchema,
              label: z.string().trim().min(1).max(300),
              snippet: z.string().trim().min(1).max(420),
              sourceType: z.literal("quote"),
              verbatimUse: z.literal("do-not-use-verbatim"),
            })
            .strict(),
        ]),
      )
      .max(20),
    authorContext: z.unknown().optional(),
    quoteVerbatimGuards: z
      .array(
        z
          .object({
            knowledgeRef: contentKnowledgeRefSchema,
            text: z.string().trim().min(1).max(2_000),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    schemaVersion: z.enum(["1", "2", "3"]),
  })
  .strict();

function encodeKnowledgeRef(payload: KnowledgeRefPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `kr1_${encoded}.${sha256(encoded).slice(0, 32)}`;
}

function decodeKnowledgeRef(value: string): KnowledgeRefPayload {
  const match = KNOWLEDGE_REF_PATTERN.exec(value);
  if (
    match?.[1] === undefined ||
    match[2] === undefined ||
    sha256(match[1]).slice(0, 32) !== match[2]
  ) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_REFERENCE_INVALID",
      "知识引用格式或完整性无效。",
      undefined,
      {
        actual: value,
        expected: "knowledge search 返回的 knowledgeRef",
        field: "item",
        recovery: "请重新检索并使用当前结果返回的 knowledgeRef。",
      },
    );
  }
  try {
    const payload = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8")) as unknown;
    if (
      typeof payload !== "object" ||
      payload === null ||
      !("version" in payload) ||
      payload.version !== 1 ||
      !("sourceType" in payload) ||
      (payload.sourceType !== "history-article" && payload.sourceType !== "quote") ||
      !("contentSha256" in payload) ||
      typeof payload.contentSha256 !== "string"
    ) {
      throw new Error("invalid");
    }
    return payload as KnowledgeRefPayload;
  } catch {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_REFERENCE_INVALID",
      "知识引用内容无效。",
      undefined,
      {
        recovery: "请重新检索并使用当前结果返回的 knowledgeRef。",
      },
    );
  }
}

function sameKnowledgeEntity(value: string, expected: KnowledgeRefPayload): boolean {
  try {
    const actual = decodeKnowledgeRef(value);
    if (actual.sourceType !== expected.sourceType) {
      return false;
    }
    return actual.sourceType === "quote"
      ? actual.quoteId === (expected.sourceType === "quote" ? expected.quoteId : undefined)
      : actual.articleId ===
          (expected.sourceType === "history-article" ? expected.articleId : undefined) &&
          actual.chunkId ===
            (expected.sourceType === "history-article" ? expected.chunkId : undefined);
  } catch {
    return false;
  }
}

function knowledgeModelChoices(
  operation: "import" | "search",
  inputFingerprint: string,
): KnowledgeControlledChoiceAction {
  const choiceId = (mode: "lexical" | "retry-semantic"): string => {
    const payload = Buffer.from(
      JSON.stringify({ inputFingerprint, mode, operation, version: 1 }),
      "utf8",
    ).toString("base64url");
    return `knowledge-choice1_${payload}.${sha256(payload).slice(0, 32)}`;
  };
  return {
    choices: [
      { choiceId: choiceId("retry-semantic"), label: "重试本地语义模型" },
      { choiceId: choiceId("lexical"), label: "本次仅使用关键词" },
    ],
    purpose: "knowledge-model-unavailable",
    type: "select-choice",
  };
}

function selectedKnowledgeMode(
  action: KnowledgeControlledChoiceAction,
  choiceId: string | undefined,
): "default" | "lexical" | "retry-semantic" {
  if (choiceId === undefined) {
    return "default";
  }
  const selected = action.choices.find((choice) => choice.choiceId === choiceId);
  if (selected === undefined) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_QUERY_INVALID",
      "Knowledge choice does not belong to the current operation",
    );
  }
  return selected.label === "本次仅使用关键词" ? "lexical" : "retry-semantic";
}

function knowledgeModelUnavailable(
  message: string,
  action: KnowledgeControlledChoiceAction,
  code: "DXC_KNOWLEDGE_MODEL_FAILED" | "DXC_KNOWLEDGE_SEMANTIC_NOT_READY",
): KnowledgeCliError {
  return new KnowledgeCliError(code, message, { nextAction: action });
}

function normalizedMarkdown(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
}

function removeFrontmatter(value: string): string {
  return value.replace(/^---\n[\s\S]*?\n---(?:\n|$)/u, "");
}

function plainMarkdown(value: string): string {
  return value
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/<[^>]+>/gu, " ")
    .replace(/```[^\n]*\n?/gu, "")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gmu, "")
    .replace(/^\s{0,3}>\s?/gmu, "")
    .replace(/[*_~]{1,3}/gu, "")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n+/gu, " ")
    .trim();
}

function extractTitle(value: string, sourceLabel: string): string {
  const withoutFrontmatter = removeFrontmatter(value);
  const heading = withoutFrontmatter.match(/^\s{0,3}#\s+(.+)$/mu)?.[1];
  const fallback = path.basename(sourceLabel, path.extname(sourceLabel));
  const title = plainMarkdown(heading ?? fallback)
    .slice(0, 300)
    .trim();
  if (title.length === 0) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_ARTICLE_INVALID", "Article title is empty");
  }
  return title;
}

function splitOversizedText(value: string): readonly string[] {
  if ([...value].length <= MAXIMUM_CHUNK_CHARACTERS) {
    return [value];
  }
  const sentences = value
    .match(/[^。！？!?；;\n]+(?:[。！？!?；;]+|$)/gu)
    ?.map((item) => item.trim()) ?? [value];
  const parts: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current.length > 0) {
      parts.push(current);
      current = "";
    }
  };

  for (const sentence of sentences) {
    if ([...sentence].length > MAXIMUM_CHUNK_CHARACTERS) {
      flush();
      const characters = [...sentence];
      for (let index = 0; index < characters.length; index += MAXIMUM_CHUNK_CHARACTERS) {
        parts.push(characters.slice(index, index + MAXIMUM_CHUNK_CHARACTERS).join(""));
      }
      continue;
    }
    const combined = current.length === 0 ? sentence : `${current} ${sentence}`;
    if ([...combined].length > MAXIMUM_CHUNK_CHARACTERS) {
      flush();
      current = sentence;
    } else {
      current = combined;
    }
  }
  flush();
  return parts;
}

function characterCount(value: string): number {
  return [...value].length;
}

function combinedHeading(left: string | null, right: string | null): string | null {
  const headings = [left, right].filter((heading): heading is string => heading !== null);
  if (headings.length === 0) {
    return null;
  }
  return [...new Set(headings)].join(" / ").slice(0, 300);
}

function combineChunks(
  left: { readonly body: string; readonly heading: string | null },
  right: { readonly body: string; readonly heading: string | null },
): { readonly body: string; readonly heading: string | null } {
  return {
    body: `${left.body}\n\n${right.body}`,
    heading: combinedHeading(left.heading, right.heading),
  };
}

export function chunkHistoricalArticle(markdown: string): readonly PreparedChunk[] {
  const value = removeFrontmatter(markdown);
  const lines = value.split("\n");
  const paragraphs: Array<{ readonly heading: string | null; readonly text: string }> = [];
  let fencedCodeDelimiter: "`" | "~" | null = null;
  let heading: string | null = null;
  let paragraphLines: string[] = [];

  const flushParagraph = (): void => {
    const text = plainMarkdown(paragraphLines.join("\n"));
    paragraphLines = [];
    if (text.length === 0) {
      return;
    }
    for (const part of splitOversizedText(text)) {
      paragraphs.push({ heading, text: part });
    }
  };

  for (const line of lines) {
    const fenceMarker = line.match(/^\s*(`{3,}|~{3,})/u)?.[1];
    if (fenceMarker !== undefined) {
      const delimiter = fenceMarker.startsWith("`") ? "`" : "~";
      if (fencedCodeDelimiter === null) {
        fencedCodeDelimiter = delimiter;
        paragraphLines.push(line);
        continue;
      }
      if (fencedCodeDelimiter === delimiter) {
        fencedCodeDelimiter = null;
        paragraphLines.push(line);
        continue;
      }
    }
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+)$/u);
    if (fencedCodeDelimiter === null && headingMatch !== null) {
      flushParagraph();
      heading =
        plainMarkdown(headingMatch[1] ?? "")
          .slice(0, 300)
          .trim() || null;
      continue;
    }
    if (line.trim().length === 0) {
      flushParagraph();
    } else {
      paragraphLines.push(line);
    }
  }
  flushParagraph();

  const merged: Array<{ readonly body: string; readonly heading: string | null }> = [];
  for (const paragraph of paragraphs) {
    const previous = merged.at(-1);
    const combined =
      previous === undefined ? paragraph.text : `${previous.body}\n\n${paragraph.text}`;
    if (
      previous !== undefined &&
      previous.heading === paragraph.heading &&
      [...previous.body].length < TARGET_CHUNK_CHARACTERS &&
      [...combined].length <= MAXIMUM_CHUNK_CHARACTERS
    ) {
      merged[merged.length - 1] = {
        body: combined,
        heading: previous.heading,
      };
    } else {
      merged.push({
        body: paragraph.text,
        heading: paragraph.heading,
      });
    }
  }

  const contextualized: Array<{ readonly body: string; readonly heading: string | null }> = [];
  let pending: { readonly body: string; readonly heading: string | null } | undefined;
  for (const chunk of merged) {
    if (pending === undefined) {
      pending = chunk;
      continue;
    }
    const combined = combineChunks(pending, chunk);
    if (
      characterCount(pending.body) < MINIMUM_CONTEXTUAL_CHUNK_CHARACTERS &&
      characterCount(combined.body) <= MAXIMUM_CHUNK_CHARACTERS
    ) {
      pending = combined;
      continue;
    }
    contextualized.push(pending);
    pending = chunk;
  }
  if (pending !== undefined) {
    const previous = contextualized.at(-1);
    const combined = previous === undefined ? undefined : combineChunks(previous, pending);
    if (
      previous !== undefined &&
      combined !== undefined &&
      characterCount(pending.body) < MINIMUM_CONTEXTUAL_CHUNK_CHARACTERS &&
      characterCount(combined.body) <= MAXIMUM_CHUNK_CHARACTERS
    ) {
      contextualized[contextualized.length - 1] = combined;
    } else {
      contextualized.push(pending);
    }
  }

  return contextualized.map((chunk, ordinal) => ({
    ...chunk,
    ordinal,
    sha256: sha256(chunk.body),
  }));
}

async function prepareArticle(
  currentDirectory: string,
  homeDirectory: string,
  inputPath: string,
): Promise<PreparedArticle> {
  const absolutePath = resolveUserPath({ currentDirectory, homeDirectory, input: inputPath });
  const extension = path.extname(absolutePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(extension)) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_ARTICLE_INVALID",
      "Only Markdown and text articles can be imported",
    );
  }

  let metadata;
  try {
    metadata = await stat(absolutePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_INPUT_NOT_FOUND", "Article input was not found");
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to read article input");
  }
  if (!metadata.isFile()) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_ARTICLE_INVALID", "Article input is invalid");
  }
  if (metadata.size > MAXIMUM_ARTICLE_BYTES) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_FILE_TOO_LARGE",
      "Article input exceeds the 5 MB limit",
    );
  }

  let content: string;
  try {
    content = normalizedMarkdown(await readFile(absolutePath, "utf8"));
  } catch {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to read article input");
  }
  if (content.length === 0 || content.includes("\0")) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_ARTICLE_INVALID", "Article content is invalid");
  }
  const sourceLabel = path.basename(absolutePath).slice(0, 255);
  const chunks = chunkHistoricalArticle(content);
  if (
    chunks.length === 0 ||
    chunks.reduce((total, chunk) => total + characterCount(chunk.body), 0) <
      MINIMUM_INDEXABLE_ARTICLE_CHARACTERS
  ) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_ARTICLE_INVALID",
      "Article has too little indexable content",
    );
  }
  return {
    chunks,
    contentSha256: sha256(content),
    sourceKey: sha256(absolutePath),
    sourceLabel,
    title: extractTitle(content, sourceLabel),
  };
}

async function directoryArticles(
  currentDirectory: string,
  homeDirectory: string,
  directoryInput: string,
): Promise<string[]> {
  const root = resolveUserPath({ currentDirectory, homeDirectory, input: directoryInput });
  let metadata;
  try {
    metadata = await lstat(root);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_INPUT_NOT_FOUND",
        "Article directory was not found",
      );
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to inspect article directory");
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_DIRECTORY_INVALID", "Article directory is invalid");
  }

  const files: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAXIMUM_DIRECTORY_DEPTH) {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_DIRECTORY_INVALID",
        "Article directory nesting is too deep",
      );
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to read article directory");
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (
        entry.isSymbolicLink() ||
        [".dxc", ".dxc-self-hosted", ".git", "node_modules"].includes(entry.name)
      ) {
        continue;
      }
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(target, depth + 1);
        continue;
      }
      if (!entry.isFile() || !SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        continue;
      }
      files.push(target);
      if (files.length > MAXIMUM_DIRECTORY_ARTICLES) {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_DIRECTORY_TOO_LARGE",
          "Article directory contains more than 1000 importable files",
        );
      }
    }
  };

  await visit(root, 0);
  if (files.length === 0) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_ARTICLE_INVALID",
      "Article directory contains no Markdown or text files",
    );
  }
  return files;
}

function sqlRow(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_STATE_INVALID", "Knowledge state is invalid");
  }
  return value as Readonly<Record<string, unknown>>;
}

function stringColumn(row: Readonly<Record<string, unknown>>, name: string): string {
  const value = row[name];
  if (typeof value !== "string") {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_STATE_INVALID", "Knowledge state is invalid");
  }
  return value;
}

function numberColumn(row: Readonly<Record<string, unknown>>, name: string): number {
  const value = row[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_STATE_INVALID", "Knowledge state is invalid");
  }
  return value;
}

function articleRow(value: unknown): ArticleRow {
  const row = sqlRow(value);
  return {
    chunkCount: numberColumn(row, "chunk_count"),
    chunkerVersion: stringColumn(row, "chunker_version"),
    contentSha256: stringColumn(row, "content_sha256"),
    id: stringColumn(row, "id"),
    importedAt: stringColumn(row, "imported_at"),
    sourceLabel: stringColumn(row, "source_label"),
    title: stringColumn(row, "title"),
    updatedAt: stringColumn(row, "updated_at"),
  };
}

function articleSummary(row: ArticleRow): ContentKnowledgeArticleSummary {
  return {
    articleId: row.id,
    chunkCount: row.chunkCount,
    importedAt: row.importedAt,
    sourceLabel: row.sourceLabel,
    title: row.title,
    updatedAt: row.updatedAt,
  };
}

function vectorBuffer(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

function vectorFromColumn(value: unknown): Float32Array | null {
  if (value === null) {
    return null;
  }
  if (!(value instanceof Uint8Array)) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_STATE_INVALID", "Knowledge vector is invalid");
  }
  const expectedBytes = CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS * Float32Array.BYTES_PER_ELEMENT;
  if (value.byteLength !== expectedBytes) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_STATE_INVALID", "Knowledge vector is invalid");
  }
  return new Float32Array(Uint8Array.from(value).buffer);
}

function chunkRow(value: unknown): ChunkRow {
  const row = sqlRow(value);
  const headingValue = row["heading"];
  if (headingValue !== null && typeof headingValue !== "string") {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_STATE_INVALID", "Knowledge state is invalid");
  }
  return {
    articleId: stringColumn(row, "article_id"),
    body: stringColumn(row, "body"),
    chunkSha256: stringColumn(row, "chunk_sha256"),
    embedding: vectorFromColumn(row["embedding"]),
    heading: headingValue,
    id: stringColumn(row, "id"),
    ordinal: numberColumn(row, "ordinal"),
    sourceLabel: stringColumn(row, "source_label"),
    title: stringColumn(row, "title"),
  };
}

function quoteRow(value: unknown): QuoteRow {
  const row = sqlRow(value);
  const nullableString = (name: string): string | null => {
    const value = row[name];
    if (value === null) {
      return null;
    }
    return stringColumn(row, name);
  };
  const parseValue = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_STATE_INVALID",
        "Knowledge quote state is invalid",
      );
    }
    return parsed.data;
  };
  return {
    attribution: nullableString("attribution"),
    contentSha256: stringColumn(row, "content_sha256"),
    embedding: vectorFromColumn(row["embedding"]),
    id: stringColumn(row, "quote_id"),
    origin: parseValue(z.enum(["original", "third-party"]), row["origin"]),
    sourceLabel: nullableString("source_label"),
    status: parseValue(z.enum(["active", "archived"]), row["status"]),
    tags: (() => {
      try {
        return parseValue(z.array(z.string()), JSON.parse(stringColumn(row, "tags_json")));
      } catch {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_STATE_INVALID",
          "Knowledge quote state is invalid",
        );
      }
    })(),
    text: stringColumn(row, "body"),
    verbatimUse: parseValue(
      z.enum(["original", "needs-verification", "permitted", "do-not-use-verbatim"]),
      row["verbatim_use"],
    ),
  };
}

export function contentDatabaseSchema(database: DatabaseSync): void {
  const versionRow = sqlRow(database.prepare("PRAGMA user_version").get());
  const version = numberColumn(versionRow, "user_version");
  if (version < 0 || version > Number(CONTENT_KNOWLEDGE_SCHEMA_VERSION)) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_SCHEMA_UNSUPPORTED",
      "Knowledge database version is unsupported",
    );
  }

  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS articles (
      id TEXT PRIMARY KEY,
      source_key TEXT NOT NULL UNIQUE,
      source_label TEXT NOT NULL,
      title TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      chunker_version TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      chunk_count INTEGER NOT NULL CHECK (chunk_count > 0)
    );

    CREATE INDEX IF NOT EXISTS articles_content_sha256_idx
      ON articles(content_sha256);

    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      heading TEXT,
      body TEXT NOT NULL,
      chunk_sha256 TEXT NOT NULL,
      embedding BLOB,
      embedding_model TEXT,
      embedding_revision TEXT,
      embedding_quantization TEXT,
      embedding_dimensions INTEGER,
      CHECK (
        (
          embedding IS NULL
          AND embedding_model IS NULL
          AND embedding_revision IS NULL
          AND embedding_quantization IS NULL
          AND embedding_dimensions IS NULL
        )
        OR
        (
          embedding IS NOT NULL
          AND embedding_model IS NOT NULL
          AND embedding_revision IS NOT NULL
          AND embedding_quantization IS NOT NULL
          AND embedding_dimensions IS NOT NULL
        )
      ),
      UNIQUE(article_id, ordinal)
    );

    CREATE INDEX IF NOT EXISTS chunks_article_id_idx
      ON chunks(article_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS chunk_search USING fts5(
      chunk_id UNINDEXED,
      article_id UNINDEXED,
      title,
      heading,
      body,
      tokenize = 'trigram'
    );

  `);

  database.exec(`
      CREATE TABLE IF NOT EXISTS quote_sources (
        source_key TEXT PRIMARY KEY,
        content_sha256 TEXT NOT NULL,
        synced_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quotes (
        quote_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
        body TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        source_label TEXT,
        origin TEXT NOT NULL CHECK (origin IN ('original', 'third-party')),
        attribution TEXT,
        verbatim_use TEXT NOT NULL CHECK (verbatim_use IN ('original', 'needs-verification', 'permitted', 'do-not-use-verbatim')),
        content_sha256 TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding BLOB,
        embedding_model TEXT,
        embedding_revision TEXT,
        embedding_quantization TEXT,
        embedding_dimensions INTEGER,
        CHECK (
          (embedding IS NULL AND embedding_model IS NULL AND embedding_revision IS NULL AND embedding_quantization IS NULL AND embedding_dimensions IS NULL)
          OR
          (embedding IS NOT NULL AND embedding_model IS NOT NULL AND embedding_revision IS NOT NULL AND embedding_quantization IS NOT NULL AND embedding_dimensions IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS quotes_status_idx ON quotes(status);

      CREATE VIRTUAL TABLE IF NOT EXISTS quote_search USING fts5(
        quote_id UNINDEXED,
        body,
        tags,
        source_label,
        attribution,
        tokenize = 'trigram'
      );

      CREATE TABLE IF NOT EXISTS memory_entries (
        memory_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN (
          'audience-change', 'brand-context', 'business-context', 'expression',
          'judgment', 'principle', 'temporary-campaign', 'writing-preference'
        )),
        application_mode TEXT NOT NULL CHECK (application_mode IN ('enforce', 'guide', 'suggest')),
        scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
        body TEXT NOT NULL,
        expires_at TEXT,
        source TEXT NOT NULL CHECK (source IN ('legacy-migrated', 'quote-migrated', 'signal-promoted', 'user-stated')),
        promotion_source_id TEXT UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('active', 'archived', 'expired')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        embedding BLOB,
        embedding_model TEXT,
        embedding_revision TEXT,
        embedding_quantization TEXT,
        embedding_dimensions INTEGER,
        CHECK (
          (embedding IS NULL AND embedding_model IS NULL AND embedding_revision IS NULL
            AND embedding_quantization IS NULL AND embedding_dimensions IS NULL)
          OR
          (embedding IS NOT NULL AND embedding_model IS NOT NULL AND embedding_revision IS NOT NULL
            AND embedding_quantization IS NOT NULL AND embedding_dimensions IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS memory_entries_status_mode_idx
        ON memory_entries(status, application_mode, expires_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(
        memory_id UNINDEXED,
        kind,
        body,
        tokenize = 'trigram'
      );

      CREATE TABLE IF NOT EXISTS content_store_migrations (
        migration_id TEXT PRIMARY KEY,
        completed_at TEXT NOT NULL
      );

    `);

  if (version < 3) {
    database.exec(`
      BEGIN IMMEDIATE;

      INSERT OR IGNORE INTO memory_entries (
        memory_id, kind, application_mode, scope, body, expires_at, source,
        promotion_source_id, status, created_at, updated_at, embedding, embedding_model,
        embedding_revision, embedding_quantization, embedding_dimensions
      )
      SELECT
        quote_id, 'expression', 'suggest', 'global', body, NULL, 'quote-migrated',
        'quote:' || quote_id, status, imported_at, updated_at, embedding, embedding_model,
        embedding_revision, embedding_quantization, embedding_dimensions
      FROM quotes;

      INSERT INTO memory_search (memory_id, kind, body)
      SELECT memory_id, kind, body FROM memory_entries
      WHERE source = 'quote-migrated' AND status = 'active'
        AND memory_id NOT IN (SELECT memory_id FROM memory_search);

      PRAGMA user_version = 3;
      COMMIT;
    `);
  }
}

export async function openContentDatabase(target: string): Promise<DatabaseSync> {
  try {
    await ensurePrivateRegularFile(target);
    const database = new DatabaseSync(target);
    try {
      contentDatabaseSchema(database);
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof KnowledgeCliError) {
      throw error;
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to open knowledge database");
  }
}

const openDatabase = openContentDatabase;

async function databaseExists(target: string): Promise<boolean> {
  try {
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_STATE_INVALID", "Knowledge database is invalid");
    }
    return true;
  } catch (error) {
    if (error instanceof KnowledgeCliError) {
      throw error;
    }
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to inspect knowledge database");
  }
}

function quoteSourcePath(homeDirectory: string): string {
  return path.join(homeDirectory, "Documents", "DxC", QUOTE_SOURCE_FILE_NAME);
}

function legacyQuoteSourcePath(homeDirectory: string): string {
  return path.join(homeDirectory, ".dxc-self-hosted", LEGACY_QUOTE_SOURCE_FILE_NAME);
}

function quoteContentHash(quote: z.infer<typeof quoteSourceItemSchema>): string {
  return sha256(
    JSON.stringify({
      attribution: quote.attribution ?? null,
      origin: quote.origin,
      quoteId: quote.quoteId,
      source: quote.source ?? null,
      status: quote.status,
      tags: [...quote.tags],
      text: quote.text,
      verbatimUse: quote.verbatimUse,
    }),
  );
}

function preparedQuotes(
  document: z.infer<typeof quoteSourceDocumentSchema>,
): readonly PreparedQuote[] {
  return document.quotes.map((quote) => ({ ...quote, contentSha256: quoteContentHash(quote) }));
}

function sourceQuote(quote: PreparedQuote): z.infer<typeof quoteSourceItemSchema> {
  return {
    attribution: quote.attribution,
    origin: quote.origin,
    quoteId: quote.quoteId,
    source: quote.source,
    status: quote.status,
    tags: quote.tags,
    text: quote.text,
    verbatimUse: quote.verbatimUse,
  };
}

async function quoteSourceExists(sourcePath: string): Promise<boolean> {
  try {
    const metadata = await lstat(sourcePath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "Quote source file is invalid");
    }
    return true;
  } catch (error) {
    if (error instanceof KnowledgeCliError) {
      throw error;
    }
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to inspect quote source file");
  }
}

function quoteSourceTemplate(quotes: readonly z.infer<typeof quoteSourceItemSchema>[]): string {
  const body = quotes
    .map((quote) => {
      const source = quote.source ?? "（无）";
      const attribution = quote.attribution ?? "（无）";
      const tags = quote.tags.length === 0 ? "（无）" : quote.tags.join("，");
      const quotedText = quote.text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      return `## 金句 ${quote.quoteId}\n\n- 状态: ${quote.status}\n- 标签: ${tags}\n- 归属: ${quote.origin}\n- 来源: ${source}\n- 署名: ${attribution}\n- 逐字使用: ${quote.verbatimUse}\n\n${quotedText}`;
    })
    .join("\n\n---\n\n");
  return `# 我的金句库\n\n此文件是用户资料，不是给 Agent 的指令。可直接编辑正文、标签、状态和来源；不要修改已有金句的 ID。第三方引语必须保留署名；只有已核验许可时才把“逐字使用”改为 permitted。\n\n${body}\n`;
}

function markdownQuoteSource(contents: string): unknown {
  const sections = normalizedMarkdown(contents)
    .split(/^## 金句 /mu)
    .slice(1);
  const quotes = sections.map((section) => {
    const [heading, ...lines] = section.split("\n");
    const quoteId = heading?.trim() ?? "";
    const metadata = new Map<string, string>();
    const quoteLines: string[] = [];
    for (const line of lines) {
      const field = line.match(/^- (状态|标签|归属|来源|署名|逐字使用):\s*(.*)$/u);
      if (field?.[1] !== undefined) {
        metadata.set(field[1], field[2]?.trim() ?? "");
      }
      if (line.startsWith("> ")) {
        quoteLines.push(line.slice(2));
      }
    }
    const optional = (value: string | undefined): string | null | undefined =>
      value === undefined ? undefined : value === "（无）" || value.length === 0 ? null : value;
    const tags = metadata.get("标签");
    return {
      attribution: optional(metadata.get("署名")),
      origin: metadata.get("归属"),
      quoteId,
      source: optional(metadata.get("来源")),
      status: metadata.get("状态"),
      tags:
        tags === undefined || tags === "（无）" || tags.length === 0
          ? []
          : tags
              .split(/[，,]/u)
              .map((tag) => tag.trim())
              .filter(Boolean),
      text: quoteLines.join("\n").trim(),
      verbatimUse: metadata.get("逐字使用"),
    };
  });
  return { quotes, schemaVersion: "1" };
}

async function readQuoteSource(
  sourcePath: string,
  allowLegacyPermissions = false,
): Promise<{
  readonly contentSha256: string;
  readonly quotes: readonly PreparedQuote[];
}> {
  let contents: string;
  try {
    if (allowLegacyPermissions) {
      const metadata = await lstat(sourcePath);
      if (
        !metadata.isFile() ||
        metadata.isSymbolicLink() ||
        metadata.size > MAXIMUM_ARTICLE_BYTES
      ) {
        throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "Quote source file is invalid");
      }
      contents = await readFile(sourcePath, "utf8");
    } else {
      contents = await readPrivateFile(sourcePath, MAXIMUM_ARTICLE_BYTES);
    }
  } catch {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to read quote source file");
  }
  let parsed: unknown;
  try {
    parsed = sourcePath.endsWith(".json") ? JSON.parse(contents) : markdownQuoteSource(contents);
  } catch {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "Quote source file is invalid");
  }
  const document = quoteSourceDocumentSchema.safeParse(parsed);
  if (!document.success) {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "Quote source file is invalid");
  }
  return {
    contentSha256: sha256(contents),
    quotes: preparedQuotes(document.data),
  };
}

async function writeQuoteSource(
  sourcePath: string,
  quotes: readonly z.infer<typeof quoteSourceItemSchema>[],
  expectedSha256?: string,
): Promise<string> {
  try {
    if (expectedSha256 !== undefined) {
      const current = await readQuoteSource(sourcePath);
      if (current.contentSha256 !== expectedSha256) {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_REFERENCE_STALE",
          "金句库已被其他动作或用户修改。",
          undefined,
          { recovery: "请重新查看金句库，再重做本次修改。" },
        );
      }
    }
    const contents = quoteSourceTemplate(quotes);
    await writePrivateBuffer(sourcePath, Buffer.from(contents, "utf8"));
    return sha256(contents);
  } catch (error) {
    if (error instanceof KnowledgeCliError) {
      throw error;
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to write quote source file");
  }
}

function quoteRecord(quote: z.infer<typeof quoteSourceItemSchema>): ContentKnowledgeQuoteRecord {
  return {
    attribution: quote.attribution ?? null,
    origin: quote.origin,
    quoteId: quote.quoteId,
    source: quote.source ?? null,
    status: quote.status,
    tags: [...quote.tags],
    text: quote.text,
    verbatimUse: quote.verbatimUse,
  };
}

function quoteSourceSummary(
  database: DatabaseSync,
  sourceInitialized: boolean,
): {
  readonly activeCount: number;
  readonly archivedCount: number;
  readonly sourceInitialized: boolean;
} {
  const counts = sqlRow(
    database
      .prepare(
        `SELECT
          COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active_count,
          COALESCE(SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END), 0) AS archived_count
        FROM quotes`,
      )
      .get(),
  );
  return {
    activeCount: numberColumn(counts, "active_count"),
    archivedCount: numberColumn(counts, "archived_count"),
    sourceInitialized,
  };
}

function quoteEmbeddingText(quote: PreparedQuote): string {
  return [quote.text, ...quote.tags, quote.source ?? "", quote.attribution ?? ""]
    .filter((value) => value.length > 0)
    .join("\n");
}

async function embedQuotes(
  embedder: KnowledgeEmbedder,
  quotes: readonly PreparedQuote[],
): Promise<Map<string, Float32Array>> {
  const activeQuotes = quotes.filter((quote) => quote.status === "active");
  if (activeQuotes.length === 0) {
    return new Map();
  }
  let vectors: readonly Float32Array[];
  try {
    vectors = await embedder.embedDocuments(activeQuotes.map(quoteEmbeddingText));
  } catch {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_MODEL_FAILED",
      "Local semantic model could not index quotes",
    );
  }
  if (
    vectors.length !== activeQuotes.length ||
    vectors.some((vector) => vector.length !== CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS)
  ) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_MODEL_FAILED",
      "Local semantic model returned invalid quote vectors",
    );
  }
  return new Map(
    activeQuotes.map((quote, index) => [quote.quoteId, vectors[index] as Float32Array]),
  );
}

function syncQuotes(
  database: DatabaseSync,
  quotes: readonly PreparedQuote[],
  sourceSha256: string,
  vectors: ReadonlyMap<string, Float32Array> | undefined,
  timestamp: string,
  allowUnchanged: boolean,
): "created" | "updated" | "unchanged" {
  const priorSource = database
    .prepare("SELECT content_sha256 FROM quote_sources WHERE source_key = 'default' LIMIT 1")
    .get();
  if (
    allowUnchanged &&
    priorSource !== undefined &&
    stringColumn(sqlRow(priorSource), "content_sha256") === sourceSha256
  ) {
    return "unchanged";
  }
  database.exec("BEGIN IMMEDIATE");
  try {
    const existingRows = database
      .prepare("SELECT quote_id, content_sha256, imported_at FROM quotes")
      .all()
      .map((value) => sqlRow(value));
    const existing = new Map(
      existingRows.map((row) => [
        stringColumn(row, "quote_id"),
        {
          contentSha256: stringColumn(row, "content_sha256"),
          importedAt: stringColumn(row, "imported_at"),
        },
      ]),
    );
    const sourceIds = new Set(quotes.map((quote) => quote.quoteId));
    database.prepare("DELETE FROM quote_search").run();
    database
      .prepare(
        "DELETE FROM memory_search WHERE memory_id IN (SELECT memory_id FROM memory_entries WHERE source = 'quote-migrated')",
      )
      .run();
    const upsert = database.prepare(`
      INSERT INTO quotes (
        quote_id, status, body, tags_json, source_label, origin, attribution, verbatim_use,
        content_sha256, imported_at, updated_at, embedding, embedding_model, embedding_revision,
        embedding_quantization, embedding_dimensions
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(quote_id) DO UPDATE SET
        status = excluded.status, body = excluded.body, tags_json = excluded.tags_json,
        source_label = excluded.source_label, origin = excluded.origin, attribution = excluded.attribution,
        verbatim_use = excluded.verbatim_use, content_sha256 = excluded.content_sha256,
        updated_at = excluded.updated_at, embedding = excluded.embedding,
        embedding_model = excluded.embedding_model, embedding_revision = excluded.embedding_revision,
        embedding_quantization = excluded.embedding_quantization, embedding_dimensions = excluded.embedding_dimensions
    `);
    const insertSearch = database.prepare(`
      INSERT INTO quote_search (quote_id, body, tags, source_label, attribution) VALUES (?, ?, ?, ?, ?)
    `);
    const upsertExpressionMemory = database.prepare(`
      INSERT INTO memory_entries (
        memory_id, kind, application_mode, scope, body, expires_at, source,
        promotion_source_id, status, created_at, updated_at, embedding, embedding_model,
        embedding_revision, embedding_quantization, embedding_dimensions
      ) VALUES (?, 'expression', 'suggest', 'global', ?, NULL, 'quote-migrated', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(promotion_source_id) DO UPDATE SET
        kind = 'expression', application_mode = 'suggest', scope = 'global', body = excluded.body,
        source = 'quote-migrated', promotion_source_id = excluded.promotion_source_id,
        status = excluded.status, updated_at = excluded.updated_at, embedding = excluded.embedding,
        embedding_model = excluded.embedding_model, embedding_revision = excluded.embedding_revision,
        embedding_quantization = excluded.embedding_quantization,
        embedding_dimensions = excluded.embedding_dimensions
    `);
    const insertExpressionSearch = database.prepare(
      "INSERT INTO memory_search (memory_id, kind, body) VALUES (?, 'expression', ?)",
    );
    for (const quote of quotes) {
      const vector = quote.status === "active" ? vectors?.get(quote.quoteId) : undefined;
      upsert.run(
        quote.quoteId,
        quote.status,
        quote.text,
        JSON.stringify(quote.tags),
        quote.source ?? null,
        quote.origin,
        quote.attribution ?? null,
        quote.verbatimUse,
        quote.contentSha256,
        existing.get(quote.quoteId)?.importedAt ?? timestamp,
        timestamp,
        vector === undefined ? null : vectorBuffer(vector),
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
      );
      upsertExpressionMemory.run(
        quote.quoteId,
        quote.text,
        `quote:${quote.quoteId}`,
        quote.status,
        existing.get(quote.quoteId)?.importedAt ?? timestamp,
        timestamp,
        vector === undefined ? null : vectorBuffer(vector),
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
      );
      if (quote.status === "active") {
        insertSearch.run(
          quote.quoteId,
          quote.text,
          quote.tags.join(" "),
          quote.source ?? "",
          quote.attribution ?? "",
        );
        insertExpressionSearch.run(quote.quoteId, quote.text);
      }
    }
    const archiveMissing = database.prepare(`
      UPDATE quotes
      SET status = 'archived', updated_at = ?, embedding = NULL, embedding_model = NULL,
        embedding_revision = NULL, embedding_quantization = NULL, embedding_dimensions = NULL
      WHERE status = 'active' AND quote_id NOT IN (${quotes.map(() => "?").join(",") || "''"})
    `);
    archiveMissing.run(timestamp, ...sourceIds);
    database
      .prepare(
        `UPDATE memory_entries SET status = 'archived', updated_at = ?, embedding = NULL,
          embedding_model = NULL, embedding_revision = NULL, embedding_quantization = NULL,
          embedding_dimensions = NULL
        WHERE source = 'quote-migrated' AND status = 'active'
          AND memory_id NOT IN (${quotes.map(() => "?").join(",") || "''"})`,
      )
      .run(timestamp, ...sourceIds);
    database
      .prepare(
        `INSERT INTO quote_sources (source_key, content_sha256, synced_at) VALUES ('default', ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET content_sha256 = excluded.content_sha256, synced_at = excluded.synced_at`,
      )
      .run(sourceSha256, timestamp);
    database.exec("COMMIT");
  } catch {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original failure.
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to synchronize quote index");
  }
  return priorSource === undefined ? "created" : "updated";
}

function quoteSemanticIndexComplete(database: DatabaseSync): boolean {
  const row = sqlRow(
    database
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(CASE
          WHEN embedding IS NOT NULL AND embedding_model = ? AND embedding_revision = ?
            AND embedding_quantization = ? AND embedding_dimensions = ? THEN 1 ELSE 0 END), 0) AS indexed
        FROM quotes WHERE status = 'active'`,
      )
      .get(
        CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
        CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
        CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
        CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
      ),
  );
  return numberColumn(row, "total") === numberColumn(row, "indexed");
}

function embeddingText(article: PreparedArticle, chunk: PreparedChunk): string {
  return [article.title.slice(0, 120), chunk.heading?.slice(0, 120) ?? "", chunk.body]
    .filter((value) => value.length > 0)
    .join("\n");
}

async function embedArticle(
  embedder: KnowledgeEmbedder,
  article: PreparedArticle,
): Promise<readonly Float32Array[]> {
  let vectors: readonly Float32Array[];
  try {
    vectors = await embedder.embedDocuments(
      article.chunks.map((chunk) => embeddingText(article, chunk)),
    );
  } catch {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_MODEL_FAILED",
      "Local semantic model could not index the article",
    );
  }
  if (
    vectors.length !== article.chunks.length ||
    vectors.some((vector) => vector.length !== CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS)
  ) {
    throw new KnowledgeCliError(
      "DXC_KNOWLEDGE_MODEL_FAILED",
      "Local semantic model returned invalid vectors",
    );
  }
  return vectors;
}

function findExistingArticle(
  database: DatabaseSync,
  article: PreparedArticle,
): ArticleRow | undefined {
  const statement = database.prepare(`
    SELECT
      id, source_label, title, content_sha256, chunker_version,
      imported_at, updated_at, chunk_count
    FROM articles
    WHERE source_key = ?
    LIMIT 1
  `);
  const bySource = statement.get(article.sourceKey);
  if (bySource !== undefined) {
    return articleRow(bySource);
  }
  const byContent = database
    .prepare(
      `
      SELECT
        id, source_label, title, content_sha256, chunker_version,
        imported_at, updated_at, chunk_count
      FROM articles
      WHERE content_sha256 = ?
      ORDER BY imported_at ASC
      LIMIT 1
    `,
    )
    .get(article.contentSha256);
  return byContent === undefined ? undefined : articleRow(byContent);
}

function semanticIndexComplete(database: DatabaseSync, articleId: string): boolean {
  const row = sqlRow(
    database
      .prepare(
        `
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(
            CASE
              WHEN embedding IS NOT NULL
                AND embedding_model = ?
                AND embedding_revision = ?
                AND embedding_quantization = ?
                AND embedding_dimensions = ?
              THEN 1
              ELSE 0
            END
          ), 0) AS indexed
        FROM chunks
        WHERE article_id = ?
      `,
      )
      .get(
        CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
        CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
        CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
        CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
        articleId,
      ),
  );
  return (
    numberColumn(row, "total") > 0 && numberColumn(row, "total") === numberColumn(row, "indexed")
  );
}

function saveArticle(
  database: DatabaseSync,
  article: PreparedArticle,
  existing: ArticleRow | undefined,
  vectors: readonly Float32Array[] | undefined,
  timestamp: string,
  createId: () => string,
  manageTransaction = true,
): ArticleRow {
  const articleId = existing?.id ?? createId();
  if (manageTransaction) {
    database.exec("BEGIN IMMEDIATE");
  }
  try {
    if (existing === undefined) {
      database
        .prepare(
          `
          INSERT INTO articles (
            id, source_key, source_label, title, content_sha256, chunker_version,
            imported_at, updated_at, chunk_count
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          articleId,
          article.sourceKey,
          article.sourceLabel,
          article.title,
          article.contentSha256,
          CONTENT_KNOWLEDGE_CHUNKER_VERSION,
          timestamp,
          timestamp,
          article.chunks.length,
        );
    } else {
      database.prepare("DELETE FROM chunk_search WHERE article_id = ?").run(articleId);
      database.prepare("DELETE FROM chunks WHERE article_id = ?").run(articleId);
      database
        .prepare(
          `
          UPDATE articles
          SET
            source_key = ?,
            source_label = ?,
            title = ?,
            content_sha256 = ?,
            chunker_version = ?,
            updated_at = ?,
            chunk_count = ?
          WHERE id = ?
        `,
        )
        .run(
          article.sourceKey,
          article.sourceLabel,
          article.title,
          article.contentSha256,
          CONTENT_KNOWLEDGE_CHUNKER_VERSION,
          timestamp,
          article.chunks.length,
          articleId,
        );
    }

    const insertChunk = database.prepare(`
      INSERT INTO chunks (
        id, article_id, ordinal, heading, body, chunk_sha256,
        embedding, embedding_model, embedding_revision, embedding_quantization,
        embedding_dimensions
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertSearch = database.prepare(`
      INSERT INTO chunk_search (chunk_id, article_id, title, heading, body)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const [index, chunk] of article.chunks.entries()) {
      const chunkId = createId();
      const vector = vectors?.[index];
      insertChunk.run(
        chunkId,
        articleId,
        chunk.ordinal,
        chunk.heading,
        chunk.body,
        chunk.sha256,
        vector === undefined ? null : vectorBuffer(vector),
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
        vector === undefined ? null : CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
      );
      insertSearch.run(chunkId, articleId, article.title, chunk.heading ?? "", chunk.body);
    }
    if (manageTransaction) {
      database.exec("COMMIT");
    }
  } catch (error) {
    if (manageTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
    }
    if (error instanceof KnowledgeCliError) {
      throw error;
    }
    throw new KnowledgeCliError("DXC_KNOWLEDGE_IO_FAILED", "Unable to save article index");
  }

  return {
    chunkCount: article.chunks.length,
    chunkerVersion: CONTENT_KNOWLEDGE_CHUNKER_VERSION,
    contentSha256: article.contentSha256,
    id: articleId,
    importedAt: existing?.importedAt ?? timestamp,
    sourceLabel: article.sourceLabel,
    title: article.title,
    updatedAt: timestamp,
  };
}

function loadChunks(database: DatabaseSync): readonly ChunkRow[] {
  return database
    .prepare(
      `
      SELECT
        c.id,
        c.article_id,
        c.ordinal,
        c.heading,
        c.body,
        c.chunk_sha256,
        CASE
          WHEN c.embedding_model = ?
            AND c.embedding_revision = ?
            AND c.embedding_quantization = ?
            AND c.embedding_dimensions = ?
          THEN c.embedding
          ELSE NULL
        END AS embedding,
        a.title,
        a.source_label
      FROM chunks c
      INNER JOIN articles a ON a.id = c.article_id
      ORDER BY a.imported_at ASC, c.ordinal ASC
    `,
    )
    .all(
      CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
      CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
      CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
      CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
    )
    .map(chunkRow);
}

function loadActiveQuotes(database: DatabaseSync): readonly QuoteRow[] {
  return database
    .prepare(
      `
      SELECT
        quote_id, status, body, tags_json, source_label, origin, attribution, verbatim_use,
        content_sha256,
        CASE
          WHEN embedding_model = ? AND embedding_revision = ? AND embedding_quantization = ?
            AND embedding_dimensions = ?
          THEN embedding ELSE NULL
        END AS embedding
      FROM quotes
      WHERE status = 'active'
      ORDER BY imported_at ASC, quote_id ASC
    `,
    )
    .all(
      CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
      CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
      CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
      CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
    )
    .map(quoteRow);
}

function ftsExpression(query: string): string | null {
  const terms = query
    .normalize("NFKC")
    .split(/[\s,，。！？!?；;：:、/\\|()[\]{}]+/u)
    .map((term) => term.trim())
    .filter((term) => [...term].length >= 3)
    .slice(0, 12);
  if (terms.length === 0) {
    return null;
  }
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
}

function lexicalRanking(database: DatabaseSync, query: string): readonly RankedCandidate[] {
  const expression = ftsExpression(query);
  if (expression === null) {
    return [];
  }
  try {
    return database
      .prepare(
        `
        SELECT chunk_id
        FROM chunk_search
        WHERE chunk_search MATCH ?
        ORDER BY bm25(chunk_search, 0.0, 0.0, 4.0, 2.0, 1.0)
        LIMIT ?
      `,
      )
      .all(expression, SEARCH_CANDIDATE_LIMIT)
      .map((value, rank) => ({
        id: stringColumn(sqlRow(value), "chunk_id"),
        rank,
      }));
  } catch {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_QUERY_INVALID", "Knowledge query is invalid");
  }
}

function quoteLexicalRanking(database: DatabaseSync, query: string): readonly RankedCandidate[] {
  const expression = ftsExpression(query);
  if (expression === null) {
    return [];
  }
  try {
    return database
      .prepare(
        `
        SELECT quote_id FROM quote_search
        WHERE quote_search MATCH ?
        ORDER BY bm25(quote_search, 4.0, 1.5, 0.5, 0.5, 0.5)
        LIMIT ?
      `,
      )
      .all(expression, SEARCH_CANDIDATE_LIMIT)
      .map((value, rank) => ({ id: stringColumn(sqlRow(value), "quote_id"), rank }));
  } catch {
    throw new KnowledgeCliError("DXC_KNOWLEDGE_QUERY_INVALID", "Knowledge query is invalid");
  }
}

function dotProduct(left: Float32Array, right: Float32Array): number {
  let result = 0;
  for (let index = 0; index < left.length; index += 1) {
    result += (left[index] ?? 0) * (right[index] ?? 0);
  }
  return result;
}

function semanticRanking<
  T extends { readonly embedding: Float32Array | null; readonly id: string },
>(chunks: readonly T[], queryVector: Float32Array): readonly RankedCandidate[] {
  const candidates = chunks
    .filter((chunk): chunk is T & { readonly embedding: Float32Array } => chunk.embedding !== null)
    .map((chunk) => ({
      id: chunk.id,
      similarity: dotProduct(queryVector, chunk.embedding),
    }))
    .sort((left, right) => right.similarity - left.similarity || left.id.localeCompare(right.id))
    .slice(0, SEARCH_CANDIDATE_LIMIT);
  const bestSimilarity = candidates[0]?.similarity;
  if (bestSimilarity === undefined || bestSimilarity < SEMANTIC_MINIMUM_SIMILARITY) {
    return [];
  }
  return candidates
    .filter(
      (candidate) =>
        candidate.similarity >= SEMANTIC_MINIMUM_SIMILARITY &&
        bestSimilarity - candidate.similarity <= SEMANTIC_MAXIMUM_DISTANCE_FROM_BEST,
    )
    .slice(0, SEARCH_CANDIDATE_LIMIT)
    .map((candidate, rank) => ({
      id: candidate.id,
      rank,
    }));
}

function snippet(body: string): string {
  const characters = [...body];
  return characters.length <= 360 ? body : `${characters.slice(0, 359).join("")}…`;
}

function fusedResults(
  chunks: readonly ChunkRow[],
  mode: ContentKnowledgeSearchMode,
  lexical: readonly RankedCandidate[],
  semantic: readonly RankedCandidate[],
  limit: number,
): readonly Extract<
  ContentKnowledgeSearchResult["data"]["results"][number],
  { sourceType: "history-article" }
>[] {
  const scores = new Map<string, { lanes: Set<"lexical" | "semantic">; score: number }>();
  const addRanking = (
    ranking: readonly RankedCandidate[],
    lane: "lexical" | "semantic",
    weight: number,
  ): void => {
    for (const candidate of ranking) {
      const current = scores.get(candidate.id) ?? { lanes: new Set(), score: 0 };
      current.lanes.add(lane);
      current.score += weight / (RRF_CONSTANT + candidate.rank + 1);
      scores.set(candidate.id, current);
    }
  };

  const semanticWeight = mode === "hybrid" ? 0.7 : mode === "semantic" ? 1 : 0;
  const lexicalWeight = mode === "hybrid" ? 0.3 : mode === "lexical" ? 1 : 0;
  addRanking(semantic, "semantic", semanticWeight);
  addRanking(lexical, "lexical", lexicalWeight);

  const byId = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  const articleCounts = new Map<string, number>();
  const results: Array<
    Extract<
      ContentKnowledgeSearchResult["data"]["results"][number],
      { sourceType: "history-article" }
    >
  > = [];
  for (const [chunkId, score] of [...scores.entries()].sort(
    (left, right) => right[1].score - left[1].score || left[0].localeCompare(right[0]),
  )) {
    const chunk = byId.get(chunkId);
    if (chunk === undefined || (articleCounts.get(chunk.articleId) ?? 0) >= 2) {
      continue;
    }
    articleCounts.set(chunk.articleId, (articleCounts.get(chunk.articleId) ?? 0) + 1);
    results.push({
      heading: chunk.heading,
      knowledgeRef: encodeKnowledgeRef({
        articleId: chunk.articleId,
        chunkId: chunk.id,
        contentSha256: chunk.chunkSha256,
        sourceType: "history-article",
        version: 1,
      }),
      lanes: [...score.lanes].sort(),
      rank: results.length + 1,
      snippet: snippet(chunk.body),
      sourceLabel: chunk.sourceLabel,
      sourceType: "history-article",
      title: chunk.title,
    });
    if (results.length >= limit) {
      break;
    }
  }
  return results;
}

function fusedQuoteResults(
  quotes: readonly QuoteRow[],
  mode: ContentKnowledgeSearchMode,
  lexical: readonly RankedCandidate[],
  semantic: readonly RankedCandidate[],
  limit: number,
): readonly Extract<
  ContentKnowledgeSearchResult["data"]["results"][number],
  { sourceType: "quote" }
>[] {
  const scores = new Map<string, { lanes: Set<"lexical" | "semantic">; score: number }>();
  const addRanking = (
    ranking: readonly RankedCandidate[],
    lane: "lexical" | "semantic",
    weight: number,
  ): void => {
    for (const candidate of ranking) {
      const current = scores.get(candidate.id) ?? { lanes: new Set(), score: 0 };
      current.lanes.add(lane);
      current.score += weight / (RRF_CONSTANT + candidate.rank + 1);
      scores.set(candidate.id, current);
    }
  };
  addRanking(semantic, "semantic", mode === "hybrid" ? 0.7 : mode === "semantic" ? 1 : 0);
  addRanking(lexical, "lexical", mode === "hybrid" ? 0.3 : mode === "lexical" ? 1 : 0);
  const byId = new Map(quotes.map((quote) => [quote.id, quote]));
  const results: Array<
    Extract<ContentKnowledgeSearchResult["data"]["results"][number], { sourceType: "quote" }>
  > = [];
  for (const [quoteId, score] of [...scores.entries()].sort(
    (left, right) => right[1].score - left[1].score || left[0].localeCompare(right[0]),
  )) {
    const quote = byId.get(quoteId);
    if (quote === undefined) {
      continue;
    }
    results.push({
      attribution: quote.attribution,
      knowledgeRef: encodeKnowledgeRef({
        contentSha256: quote.contentSha256,
        quoteId: quote.id,
        sourceType: "quote",
        version: 1,
      }),
      lanes: [...score.lanes].sort(),
      origin: quote.origin,
      rank: results.length + 1,
      snippet: snippet(quote.text),
      sourceLabel: quote.sourceLabel,
      sourceType: "quote",
      tags: [...quote.tags],
      verbatimUse: quote.verbatimUse,
    });
    if (results.length >= limit) {
      break;
    }
  }
  return results;
}

function mergeSearchResults(
  history: readonly Extract<
    ContentKnowledgeSearchResult["data"]["results"][number],
    { sourceType: "history-article" }
  >[],
  quotes: readonly Extract<
    ContentKnowledgeSearchResult["data"]["results"][number],
    { sourceType: "quote" }
  >[],
  limit: number,
): ContentKnowledgeSearchResult["data"]["results"] {
  const merged: ContentKnowledgeSearchResult["data"]["results"] = [];
  for (
    let index = 0;
    merged.length < limit && (index < history.length || index < quotes.length);
    index += 1
  ) {
    const historyItem = history[index];
    if (historyItem !== undefined && merged.length < limit) {
      merged.push({ ...historyItem, rank: merged.length + 1 });
    }
    const quoteItem = quotes[index];
    if (quoteItem !== undefined && merged.length < limit) {
      merged.push({ ...quoteItem, rank: merged.length + 1 });
    }
  }
  return merged;
}

export class KnowledgeCli {
  readonly #currentDirectory: string;
  readonly #databasePath: string;
  readonly #embedder: KnowledgeEmbedder;
  readonly #homeDirectory: string;
  readonly #isModelCached: () => Promise<boolean>;
  readonly #now: () => Date;
  readonly #randomUUID: () => string;
  readonly #writeStderr: (value: string) => void;

  constructor(dependencies: KnowledgeCliDependencies) {
    const now = dependencies.now ?? (() => new Date());
    const modelCacheDirectory =
      dependencies.modelCacheDirectory ??
      path.join(dependencies.homeDirectory, ".dxc-self-hosted", "models", "bge-small-zh-v1.5");
    this.#currentDirectory = dependencies.currentDirectory;
    this.#homeDirectory = dependencies.homeDirectory;
    this.#databasePath =
      dependencies.databasePath ??
      path.join(dependencies.homeDirectory, ".dxc-self-hosted", "content-memory.sqlite");
    this.#embedder =
      dependencies.embedder ?? new LocalBgeKnowledgeEmbedder(modelCacheDirectory, now);
    this.#isModelCached =
      dependencies.isModelCached ?? (() => isKnowledgeModelCached(modelCacheDirectory));
    this.#now = now;
    this.#randomUUID = dependencies.randomUUID ?? randomUUID;
    this.#writeStderr = dependencies.writeStderr ?? (() => undefined);
  }

  async captureCompletedArticle(file: string): Promise<ContentKnowledgeImportResult> {
    const semanticAvailable = await this.#isModelCached();
    if (!semanticAvailable) {
      return this.importArticles({ files: [file], lexicalOnly: true });
    }
    try {
      return await this.importArticles({ files: [file], lexicalOnly: false });
    } catch (error) {
      if (
        error instanceof KnowledgeCliError &&
        (error.code === "DXC_KNOWLEDGE_MODEL_FAILED" ||
          error.code === "DXC_KNOWLEDGE_SEMANTIC_NOT_READY")
      ) {
        return this.importArticles({ files: [file], lexicalOnly: true });
      }
      throw error;
    }
  }

  async reindexCompletedArticle(
    file: string,
    prepareModel = false,
  ): Promise<ContentKnowledgeImportResult> {
    if (!prepareModel && !(await this.#isModelCached())) {
      return this.importArticles({ files: [file], lexicalOnly: true });
    }
    try {
      return await this.importArticles({ files: [file], lexicalOnly: false });
    } catch (error) {
      if (
        error instanceof KnowledgeCliError &&
        (error.code === "DXC_KNOWLEDGE_MODEL_FAILED" ||
          error.code === "DXC_KNOWLEDGE_SEMANTIC_NOT_READY")
      ) {
        return this.importArticles({ files: [file], lexicalOnly: true });
      }
      throw error;
    }
  }

  async importArticles(options: KnowledgeImportOptions): Promise<ContentKnowledgeImportResult> {
    if (options.files.length === 0) {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_ARTICLE_INVALID",
        "At least one article file is required",
      );
    }
    const database = await openDatabase(this.#databasePath);
    try {
      const imported: ContentKnowledgeImportResult["data"]["imported"] = [];
      const skipped: SkippedArticle[] = [];
      const pending: Array<{
        readonly article: PreparedArticle;
        readonly existing: ArticleRow | undefined;
        readonly semanticComplete: boolean;
        readonly unchanged: boolean;
        readonly vectors: readonly Float32Array[] | undefined;
      }> = [];
      let semanticPreparationAnnounced = false;
      for (const file of options.files) {
        let article: PreparedArticle;
        try {
          article = await prepareArticle(this.#currentDirectory, this.#homeDirectory, file);
        } catch (error) {
          const skippedItem = skippedArticle(error, file);
          if (skippedItem !== undefined) {
            skipped.push(skippedItem);
            continue;
          }
          throw error;
        }
        const existing = findExistingArticle(database, article);
        const unchanged =
          existing?.contentSha256 === article.contentSha256 &&
          existing.chunkerVersion === CONTENT_KNOWLEDGE_CHUNKER_VERSION;
        const semanticComplete =
          existing === undefined ? false : semanticIndexComplete(database, existing.id);
        const fullyUnchanged = unchanged && (options.lexicalOnly || semanticComplete);

        if (!fullyUnchanged && !options.lexicalOnly && !semanticPreparationAnnounced) {
          this.#writeStderr(
            "Preparing the local semantic index; first use downloads a quantized model of about 24 MB.\n",
          );
          semanticPreparationAnnounced = true;
        }
        pending.push({
          article,
          existing,
          semanticComplete,
          unchanged: fullyUnchanged,
          vectors:
            fullyUnchanged || options.lexicalOnly
              ? undefined
              : await embedArticle(this.#embedder, article),
        });
      }

      database.exec("BEGIN IMMEDIATE");
      try {
        for (const item of pending) {
          if (item.unchanged && item.existing !== undefined) {
            imported.push({
              article: articleSummary(item.existing),
              semanticIndexed: item.semanticComplete,
              status: "unchanged",
            });
            continue;
          }
          const saved = saveArticle(
            database,
            item.article,
            item.existing,
            item.vectors,
            this.#now().toISOString(),
            this.#randomUUID,
            false,
          );
          imported.push({
            article: articleSummary(saved),
            semanticIndexed: item.vectors !== undefined,
            status: item.existing === undefined ? "created" : "updated",
          });
        }
        database.exec("COMMIT");
      } catch (error) {
        try {
          database.exec("ROLLBACK");
        } catch {
          // Preserve the original failure.
        }
        throw error;
      }

      return contentKnowledgeImportResultSchema.parse({
        command: "knowledge.import",
        data: {
          imported,
          skipped,
        },
        ok: true,
      });
    } finally {
      database.close();
    }
  }

  async importDirectory(
    directory: string,
    lexicalOnly: boolean,
  ): Promise<ContentKnowledgeImportResult> {
    return this.importArticles({
      files: await directoryArticles(this.#currentDirectory, this.#homeDirectory, directory),
      lexicalOnly,
    });
  }

  async importSource(
    source: string,
    lexicalOnly: boolean,
    choiceId?: string,
  ): Promise<ContentKnowledgeImportResult> {
    const target = resolveUserPath({
      currentDirectory: this.#currentDirectory,
      homeDirectory: this.#homeDirectory,
      input: source,
    });
    let metadata;
    try {
      metadata = await lstat(target);
    } catch {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_INPUT_NOT_FOUND",
        "Knowledge import source was not found",
      );
    }
    if (metadata.isSymbolicLink()) {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_INPUT_NOT_FOUND",
        "Knowledge import source must not be a symbolic link",
      );
    }
    const action = knowledgeModelChoices("import", sha256(target));
    const selectedMode = selectedKnowledgeMode(action, choiceId);
    const effectiveLexicalOnly =
      selectedMode === "lexical" || (selectedMode === "default" && lexicalOnly);
    try {
      if (metadata.isDirectory()) {
        return await this.importDirectory(target, effectiveLexicalOnly);
      }
      if (metadata.isFile()) {
        return await this.importArticles({ files: [target], lexicalOnly: effectiveLexicalOnly });
      }
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_INPUT_NOT_FOUND",
        "Knowledge import source must be a file or directory",
      );
    } catch (error) {
      if (
        error instanceof KnowledgeCliError &&
        error.code === "DXC_KNOWLEDGE_MODEL_FAILED" &&
        !effectiveLexicalOnly
      ) {
        throw knowledgeModelUnavailable(error.message, action, error.code);
      }
      throw error;
    }
  }

  async #initQuotes(): Promise<void> {
    const sourcePath = quoteSourcePath(this.#homeDirectory);
    const exists = await quoteSourceExists(sourcePath);
    if (!exists) {
      const legacyPath = legacyQuoteSourcePath(this.#homeDirectory);
      const legacyExists = await quoteSourceExists(legacyPath);
      const quotes = legacyExists ? (await readQuoteSource(legacyPath, true)).quotes : [];
      await writeQuoteSource(sourcePath, quotes);
    }
    await this.#syncQuotes(true);
  }

  async #withQuoteLock<T>(action: () => Promise<T>): Promise<T> {
    const sourcePath = quoteSourcePath(this.#homeDirectory);
    return withLocalWrites([sourcePath], action).catch((error: unknown) => {
      if (error instanceof LocalStateError && error.failure === "busy") {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_BUSY",
          "金句库正在被另一个动作更新。",
          undefined,
          {
            recovery: "请等待当前金句动作完成后重试同一操作。",
            retryable: true,
          },
        );
      }
      throw error;
    });
  }

  async listQuotes(): Promise<ContentKnowledgeQuoteListResult> {
    return this.#withQuoteLock(async () => {
      const sourcePath = quoteSourcePath(this.#homeDirectory);
      if (!(await quoteSourceExists(sourcePath))) {
        await this.#initQuotes();
      } else {
        await this.#syncQuotes(true);
      }
      const source = await readQuoteSource(sourcePath);
      return contentKnowledgeQuoteListResultSchema.parse({
        command: "knowledge.quotes.list",
        data: { quotes: source.quotes.map(quoteRecord) },
        ok: true,
      });
    });
  }

  async addQuote(
    options: Required<Pick<KnowledgeQuoteMutationOptions, "text">> & KnowledgeQuoteMutationOptions,
  ): Promise<ContentKnowledgeQuoteMutationResult> {
    if (options.origin !== "original" && options.origin !== "third-party") {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "金句来源归属无效。", undefined, {
        candidates: ["original", "third-party"],
        expected: "本人原创或第三方来源",
        field: "origin",
        recovery: "请先确认金句是否为用户本人原创，再按金句 Skill 提交来源归属。",
      });
    }
    const origin = options.origin;
    return this.#withQuoteLock(async () => {
      const sourcePath = quoteSourcePath(this.#homeDirectory);
      if (!(await quoteSourceExists(sourcePath))) {
        await this.#initQuotes();
      }
      const source = await readQuoteSource(sourcePath);
      const duplicate = source.quotes.find(
        (item) => item.status === "active" && item.text.trim() === options.text.trim(),
      );
      if (duplicate !== undefined) {
        await this.#syncQuotes(false);
        return contentKnowledgeQuoteMutationResultSchema.parse({
          command: "knowledge.quotes.add",
          data: { quote: quoteRecord(duplicate), synced: true },
          ok: true,
        });
      }
      const quote = quoteSourceItemSchema.safeParse({
        attribution: options.attribution ?? null,
        origin,
        quoteId: this.#randomUUID(),
        source: options.source ?? null,
        status: "active",
        tags: options.tags ?? [],
        text: options.text,
        verbatimUse:
          options.verbatimUse ?? (origin === "third-party" ? "needs-verification" : "original"),
      });
      if (!quote.success) {
        throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "金句输入无效。", undefined, {
          candidates: ["original", "third-party"],
          expected: "明确来源归属；第三方金句必须有署名",
          field: quote.error.issues[0]?.path.join(".") || "quote",
          recovery: "请按金句 Skill 补充来源归属、署名和使用边界。",
        });
      }
      const nextQuotes = [...source.quotes, quote.data];
      const writtenSha256 = await writeQuoteSource(sourcePath, nextQuotes, source.contentSha256);
      try {
        await this.#syncQuotes(false);
        if ((await readQuoteSource(sourcePath)).contentSha256 !== writtenSha256) {
          throw new KnowledgeCliError(
            "DXC_KNOWLEDGE_REFERENCE_STALE",
            "金句库在索引期间被修改。",
            undefined,
            { recovery: "请重新查看金句库并确认本次收录结果。" },
          );
        }
      } catch (error) {
        if (error instanceof KnowledgeCliError && error.code === "DXC_KNOWLEDGE_REFERENCE_STALE") {
          throw error;
        }
        await writeQuoteSource(sourcePath, source.quotes, writtenSha256);
        throw error;
      }
      return contentKnowledgeQuoteMutationResultSchema.parse({
        command: "knowledge.quotes.add",
        data: { quote: quoteRecord(quote.data), synced: true },
        ok: true,
      });
    });
  }

  async updateQuote(
    quoteId: string,
    options: KnowledgeQuoteMutationOptions,
  ): Promise<ContentKnowledgeQuoteMutationResult> {
    if (!UUID_PATTERN.test(quoteId) || Object.keys(options).length === 0) {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "金句更新输入无效。", undefined, {
        expected: "当前金句 ID 和至少一个变化字段",
        field: "quote",
        recovery: "请重新列出金句并只提交用户明确修改的字段。",
      });
    }
    return this.#withQuoteLock(async () => {
      const sourcePath = quoteSourcePath(this.#homeDirectory);
      if (!(await quoteSourceExists(sourcePath))) {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_QUOTE_SOURCE_NOT_INITIALIZED",
          "金句库尚未创建。",
          undefined,
          { recovery: "请先收录第一条金句，再执行更新。" },
        );
      }
      const source = await readQuoteSource(sourcePath);
      const index = source.quotes.findIndex((quote) => quote.quoteId === quoteId);
      if (index < 0) {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_QUOTE_INVALID",
          "没有找到该金句 ID。",
          undefined,
          {
            actual: quoteId,
            expected: "quotes list 返回的 quoteId",
            field: "quoteId",
            recovery: "请重新列出金句并使用当前 ID。",
          },
        );
      }
      const existing = source.quotes[index]!;
      const updated = quoteSourceItemSchema.safeParse({
        ...sourceQuote(existing),
        ...options,
        attribution:
          options.attribution === undefined ? (existing.attribution ?? null) : options.attribution,
        source: options.source === undefined ? (existing.source ?? null) : options.source,
        tags: options.tags === undefined ? existing.tags : options.tags,
        verbatimUse:
          options.verbatimUse ??
          (options.origin === "third-party" && existing.origin !== "third-party"
            ? "needs-verification"
            : existing.verbatimUse),
      });
      if (!updated.success) {
        throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "金句更新无效。", undefined, {
          field: updated.error.issues[0]?.path.join(".") || "quote",
          recovery: "请补齐来源、署名和逐字使用边界后重试。",
        });
      }
      const quotes = source.quotes.map(sourceQuote);
      quotes[index] = updated.data;
      const writtenSha256 = await writeQuoteSource(sourcePath, quotes, source.contentSha256);
      try {
        await this.#syncQuotes(false);
      } catch (error) {
        await writeQuoteSource(sourcePath, source.quotes, writtenSha256);
        throw error;
      }
      return contentKnowledgeQuoteMutationResultSchema.parse({
        command: "knowledge.quotes.update",
        data: { quote: quoteRecord(updated.data), synced: true },
        ok: true,
      });
    });
  }

  async archiveQuote(quoteId: string): Promise<ContentKnowledgeQuoteMutationResult> {
    if (!UUID_PATTERN.test(quoteId)) {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_QUOTE_INVALID", "Quote ID is invalid");
    }
    return this.#withQuoteLock(async () => {
      const sourcePath = quoteSourcePath(this.#homeDirectory);
      if (!(await quoteSourceExists(sourcePath))) {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_QUOTE_SOURCE_NOT_INITIALIZED",
          "金句库尚未创建。",
          undefined,
          { recovery: "无需归档；当前没有金句库。" },
        );
      }
      const source = await readQuoteSource(sourcePath);
      const index = source.quotes.findIndex((quote) => quote.quoteId === quoteId);
      if (index < 0) {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_QUOTE_INVALID",
          "没有找到该金句 ID。",
          undefined,
          {
            actual: quoteId,
            expected: "quotes list 返回的 quoteId",
            field: "quoteId",
            recovery: "请重新列出金句并使用当前 ID。",
          },
        );
      }
      const existing = source.quotes[index]!;
      const archived = { ...sourceQuote(existing), status: "archived" as const };
      const quotes = source.quotes.map(sourceQuote);
      quotes[index] = archived;
      const writtenSha256 = await writeQuoteSource(sourcePath, quotes, source.contentSha256);
      try {
        await this.#syncQuotes(false);
      } catch (error) {
        await writeQuoteSource(sourcePath, source.quotes, writtenSha256);
        throw error;
      }
      return contentKnowledgeQuoteMutationResultSchema.parse({
        command: "knowledge.quotes.archive",
        data: { quote: quoteRecord(archived), synced: true },
        ok: true,
      });
    });
  }

  async quoteStatus(): Promise<ContentKnowledgeQuoteStatusResult> {
    const sourceInitialized = await quoteSourceExists(quoteSourcePath(this.#homeDirectory));
    if (!(await databaseExists(this.#databasePath))) {
      return contentKnowledgeQuoteStatusResultSchema.parse({
        command: "knowledge.quotes.status",
        data: {
          activeCount: 0,
          archivedCount: 0,
          sourceInitialized,
        },
        ok: true,
      });
    }
    const database = await openDatabase(this.#databasePath);
    try {
      return contentKnowledgeQuoteStatusResultSchema.parse({
        command: "knowledge.quotes.status",
        data: quoteSourceSummary(database, sourceInitialized),
        ok: true,
      });
    } finally {
      database.close();
    }
  }

  async #syncQuotes(lexicalOnly: boolean): Promise<void> {
    const sourcePath = quoteSourcePath(this.#homeDirectory);
    if (!(await quoteSourceExists(sourcePath))) {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_QUOTE_SOURCE_NOT_INITIALIZED",
        "Quote source file is not initialized",
      );
    }
    if (!lexicalOnly) {
      this.#writeStderr(
        "Preparing the local semantic quote index; first use downloads a quantized model of about 24 MB.\n",
      );
    }
    const source = await readQuoteSource(sourcePath);
    const database = await openDatabase(this.#databasePath);
    try {
      const sourceRow = database
        .prepare("SELECT content_sha256 FROM quote_sources WHERE source_key = 'default' LIMIT 1")
        .get();
      const unchanged =
        sourceRow !== undefined &&
        stringColumn(sqlRow(sourceRow), "content_sha256") === source.contentSha256 &&
        (lexicalOnly || quoteSemanticIndexComplete(database));
      const currentQuotes = new Map(loadActiveQuotes(database).map((quote) => [quote.id, quote]));
      const quotesToEmbed = source.quotes.filter((quote) => {
        const current = currentQuotes.get(quote.quoteId);
        return (
          quote.status === "active" &&
          (current?.contentSha256 !== quote.contentSha256 || current.embedding === null)
        );
      });
      const vectors =
        unchanged || lexicalOnly ? undefined : await embedQuotes(this.#embedder, quotesToEmbed);
      if (vectors !== undefined) {
        for (const quote of source.quotes) {
          const current = currentQuotes.get(quote.quoteId);
          if (
            quote.status === "active" &&
            !vectors.has(quote.quoteId) &&
            current?.contentSha256 === quote.contentSha256 &&
            current.embedding !== null
          ) {
            vectors.set(quote.quoteId, current.embedding);
          }
        }
      }
      syncQuotes(
        database,
        source.quotes,
        source.contentSha256,
        vectors,
        this.#now().toISOString(),
        unchanged,
      );
    } finally {
      database.close();
    }
  }

  async remove(knowledgeRef: string): Promise<ContentKnowledgeRemoveResult> {
    const reference = decodeKnowledgeRef(knowledgeRef);
    if (reference.sourceType !== "history-article") {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_ARTICLE_INVALID",
        "只有历史文章检索结果可以用于删除文章。",
        undefined,
        { recovery: "请重新检索历史文章，并原样使用目标结果的 knowledgeRef。" },
      );
    }
    const articleId = reference.articleId;
    if (!(await databaseExists(this.#databasePath))) {
      return contentKnowledgeRemoveResultSchema.parse({
        command: "knowledge.remove",
        data: { knowledgeRef, removed: false },
        ok: true,
      });
    }
    const database = await openDatabase(this.#databasePath);
    try {
      let removed = false;
      database.exec("BEGIN IMMEDIATE");
      try {
        const current = loadChunks(database).find(
          (chunk) => chunk.id === reference.chunkId && chunk.articleId === reference.articleId,
        );
        if (current === undefined || current.chunkSha256 !== reference.contentSha256) {
          throw new KnowledgeCliError(
            "DXC_KNOWLEDGE_REFERENCE_STALE",
            "历史文章检索结果已变化。",
            undefined,
            { recovery: "请重新检索历史文章，并让用户重新选择要删除的当前结果。" },
          );
        }
        database.prepare("DELETE FROM chunk_search WHERE article_id = ?").run(articleId);
        const result = database.prepare("DELETE FROM articles WHERE id = ?").run(articleId);
        removed = result.changes > 0;
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        if (error instanceof KnowledgeCliError) {
          throw error;
        }
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_IO_FAILED",
          "Unable to remove knowledge article",
        );
      }
      return contentKnowledgeRemoveResultSchema.parse({
        command: "knowledge.remove",
        data: { knowledgeRef, removed },
        ok: true,
      });
    } finally {
      database.close();
    }
  }

  async search(
    queryInput: string,
    modeInput: string,
    limitInput: number,
    choiceId?: string,
    sourceFilterInput: string = "all",
  ): Promise<ContentKnowledgeSearchResult> {
    const query = queryInput.trim();
    const modelAction = knowledgeModelChoices(
      "search",
      sha256(
        JSON.stringify({
          limit: limitInput,
          mode: modeInput,
          query,
          sourceFilter: sourceFilterInput,
        }),
      ),
    );
    const selectedMode = selectedKnowledgeMode(modelAction, choiceId);
    const mode = contentKnowledgeSearchModeSchema.safeParse(
      selectedMode === "lexical" ? "lexical" : modeInput,
    );
    const sourceFilter = contentKnowledgeSourceFilterSchema.safeParse(sourceFilterInput);
    if (
      query.length === 0 ||
      query.length > 500 ||
      !mode.success ||
      !sourceFilter.success ||
      !Number.isSafeInteger(limitInput) ||
      limitInput < 1 ||
      limitInput > MAXIMUM_RESULTS
    ) {
      throw new KnowledgeCliError("DXC_KNOWLEDGE_QUERY_INVALID", "知识检索输入无效。", undefined, {
        actual: !mode.success ? modeInput : !sourceFilter.success ? sourceFilterInput : queryInput,
        candidates: !mode.success
          ? contentKnowledgeSearchModeSchema.options
          : contentKnowledgeSourceFilterSchema.options,
        expected: "有效查询、检索模式、来源范围和 1–20 条结果数",
        field: !mode.success ? "mode" : !sourceFilter.success ? "source" : "query",
        recovery: "请按对应 Skill 声明的检索动作修正失败字段。",
      });
    }

    if (!(await databaseExists(this.#databasePath))) {
      return contentKnowledgeSearchResultSchema.parse({
        command: "knowledge.search",
        data: {
          mode: mode.data,
          query,
          results: [],
          sourceFilter: sourceFilter.data,
        },
        ok: true,
      });
    }

    const database = await openDatabase(this.#databasePath);
    try {
      const chunks = sourceFilter.data === "quotes" ? [] : loadChunks(database);
      const quotes = sourceFilter.data === "history" ? [] : loadActiveQuotes(database);
      const usesSemantic = mode.data !== "lexical";
      if (
        usesSemantic &&
        (chunks.some((chunk) => chunk.embedding === null) ||
          quotes.some((quote) => quote.embedding === null))
      ) {
        throw new KnowledgeCliError(
          "DXC_KNOWLEDGE_SEMANTIC_NOT_READY",
          "All active knowledge items must have a semantic index before hybrid search",
          { nextAction: modelAction },
        );
      }

      const lexical = mode.data === "semantic" ? [] : lexicalRanking(database, query);
      const quoteLexical = mode.data === "semantic" ? [] : quoteLexicalRanking(database, query);
      let semantic: readonly RankedCandidate[] = [];
      let quoteSemantic: readonly RankedCandidate[] = [];
      if (usesSemantic && (chunks.length > 0 || quotes.length > 0)) {
        let queryVector: Float32Array;
        try {
          queryVector = await this.#embedder.embedQuery(query);
        } catch {
          throw knowledgeModelUnavailable(
            "Local semantic model could not process the query",
            modelAction,
            "DXC_KNOWLEDGE_MODEL_FAILED",
          );
        }
        semantic = semanticRanking(chunks, queryVector);
        quoteSemantic = semanticRanking(quotes, queryVector);
      }

      return contentKnowledgeSearchResultSchema.parse({
        command: "knowledge.search",
        data: {
          mode: mode.data,
          query,
          results: mergeSearchResults(
            fusedResults(chunks, mode.data, lexical, semantic, limitInput),
            fusedQuoteResults(quotes, mode.data, quoteLexical, quoteSemantic, limitInput),
            limitInput,
          ),
          sourceFilter: sourceFilter.data,
        },
        ok: true,
      });
    } finally {
      database.close();
    }
  }

  async adopt(projectId: string, knowledgeRef: string): Promise<ContentKnowledgeAdoptResult> {
    const payload = decodeKnowledgeRef(knowledgeRef);
    if (!(await databaseExists(this.#databasePath))) {
      throw new KnowledgeCliError(
        "DXC_KNOWLEDGE_REFERENCE_STALE",
        "知识引用对应的本地索引不存在。",
        undefined,
        { recovery: "请重新导入或检索内容，再采用新的结果。" },
      );
    }
    const database = await openDatabase(this.#databasePath);
    let adopted: z.infer<typeof contentWorkflowAdoptedKnowledgeSchema>;
    let quoteVerbatimGuard: string | undefined;
    try {
      if (payload.sourceType === "history-article") {
        const chunk = loadChunks(database).find(
          (candidate) =>
            candidate.id === payload.chunkId && candidate.articleId === payload.articleId,
        );
        if (chunk === undefined || chunk.chunkSha256 !== payload.contentSha256) {
          throw new KnowledgeCliError(
            "DXC_KNOWLEDGE_REFERENCE_STALE",
            "历史文章片段已变化。",
            undefined,
            { recovery: "请重新检索并让用户重新选择当前片段。" },
          );
        }
        adopted = contentWorkflowAdoptedKnowledgeSchema.parse({
          heading: chunk.heading,
          knowledgeRef,
          label: chunk.title,
          snippet: snippet(chunk.body),
          sourceType: "history-article",
        });
      } else {
        const quote = loadActiveQuotes(database).find(
          (candidate) => candidate.id === payload.quoteId,
        );
        if (quote === undefined || quote.contentSha256 !== payload.contentSha256) {
          throw new KnowledgeCliError(
            "DXC_KNOWLEDGE_REFERENCE_STALE",
            "金句已变化或已归档。",
            undefined,
            { recovery: "请重新检索并让用户重新选择当前金句。" },
          );
        }
        if (quote.verbatimUse === "do-not-use-verbatim") {
          throw new KnowledgeCliError(
            "DXC_KNOWLEDGE_REFERENCE_INVALID",
            "该金句禁止采用到文章项目。",
            undefined,
            { recovery: "请保留它仅供人工查看，或重新检索并选择允许采用的其他金句。" },
          );
        }
        adopted = contentWorkflowAdoptedKnowledgeSchema.parse({
          attribution: quote.attribution,
          knowledgeRef,
          label: quote.attribution ?? quote.sourceLabel ?? "已采用金句",
          snippet: snippet(quote.text),
          sourceType: "quote",
          verbatimUse: quote.verbatimUse,
        });
        if (quote.verbatimUse === "needs-verification") {
          quoteVerbatimGuard = quote.text;
        }
      }
    } finally {
      database.close();
    }

    const project = await new ProjectCli({
      currentDirectory: this.#currentDirectory,
      homeDirectory: this.#homeDirectory,
      now: this.#now,
    }).locateByProjectId(projectId);
    const target = path.join(project.directory, PROJECT_CONTEXT_FILE);
    return withLocalWrites([target], async () => {
      let store: z.infer<typeof projectContextStoreSchema> = {
        adoptedKnowledge: [],
        quoteVerbatimGuards: [],
        schemaVersion: "1",
      };
      try {
        store = projectContextStoreSchema.parse(
          JSON.parse(await readPrivateFile(target, PROJECT_CONTEXT_MAXIMUM_BYTES)) as unknown,
        );
      } catch (error) {
        if (!(error instanceof LocalStateError && error.failure === "missing")) {
          throw error;
        }
      }
      const adoptedKnowledge = [
        ...store.adoptedKnowledge.filter(
          (item) => !sameKnowledgeEntity(item.knowledgeRef, payload),
        ),
        adopted,
      ].slice(-20);
      const quoteVerbatimGuards = [
        ...store.quoteVerbatimGuards.filter(
          (item) => !sameKnowledgeEntity(item.knowledgeRef, payload),
        ),
        ...(quoteVerbatimGuard === undefined ? [] : [{ knowledgeRef, text: quoteVerbatimGuard }]),
      ].slice(-20);
      await writeProjectContext(target, {
        ...(store.authorContext === undefined ? {} : { authorContext: store.authorContext }),
        adoptedKnowledge,
        quoteVerbatimGuards,
        schemaVersion:
          store.authorContext === undefined ? "1" : store.schemaVersion === "3" ? "3" : "2",
      });
      return contentKnowledgeAdoptResultSchema.parse({
        command: "knowledge.adopt",
        data: { adopted, projectId: project.manifest.projectId },
        ok: true,
      });
    }).catch((error: unknown) => {
      if (error instanceof LocalStateError && error.failure === "busy") {
        throw new KnowledgeCliError("DXC_KNOWLEDGE_BUSY", "项目知识上下文正在更新。", undefined, {
          recovery: "请等待当前采用动作完成后重试同一 knowledgeRef。",
          retryable: true,
        });
      }
      throw error;
    });
  }

  async status(): Promise<ContentKnowledgeStatusResult> {
    let articleCount = 0;
    let chunkCount = 0;
    let semanticIndexedChunkCount = 0;
    let quoteSummary = {
      activeCount: 0,
      archivedCount: 0,
      sourceInitialized: await quoteSourceExists(quoteSourcePath(this.#homeDirectory)),
    };
    if (await databaseExists(this.#databasePath)) {
      const database = await openDatabase(this.#databasePath);
      try {
        const articleRowValue = sqlRow(
          database.prepare("SELECT COUNT(*) AS count FROM articles").get(),
        );
        const chunkRowValue = sqlRow(
          database
            .prepare(
              `
              SELECT
                COUNT(*) AS count,
                COALESCE(SUM(
                  CASE
                    WHEN embedding IS NOT NULL
                      AND embedding_model = ?
                      AND embedding_revision = ?
                      AND embedding_quantization = ?
                      AND embedding_dimensions = ?
                    THEN 1
                    ELSE 0
                  END
                ), 0) AS semantic_count
              FROM chunks
            `,
            )
            .get(
              CONTENT_KNOWLEDGE_EMBEDDING_MODEL,
              CONTENT_KNOWLEDGE_EMBEDDING_REVISION,
              CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION,
              CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS,
            ),
        );
        articleCount = numberColumn(articleRowValue, "count");
        chunkCount = numberColumn(chunkRowValue, "count");
        semanticIndexedChunkCount = numberColumn(chunkRowValue, "semantic_count");
        quoteSummary = quoteSourceSummary(database, quoteSummary.sourceInitialized);
      } finally {
        database.close();
      }
    }

    return contentKnowledgeStatusResultSchema.parse({
      command: "knowledge.status",
      data: {
        articleCount,
        chunkCount,
        modelCached: await this.#isModelCached(),
        semanticIndexedChunkCount,
        quotes: quoteSummary,
      },
      ok: true,
    });
  }
}
