import { z } from "zod";

export const CONTENT_KNOWLEDGE_SCHEMA_VERSION = "3";
export const CONTENT_KNOWLEDGE_EMBEDDING_MODEL = "Xenova/bge-small-zh-v1.5";
export const CONTENT_KNOWLEDGE_EMBEDDING_REVISION = "75c43b069aac4d136ba6bc1122f995fedcfd2781";
export const CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS = 512;
export const CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION = "q8";
export const CONTENT_KNOWLEDGE_CHUNKER_VERSION = "dxc-markdown-chunker@3";

export const contentKnowledgeSearchModeSchema = z.enum(["hybrid", "lexical", "semantic"]);
export const contentKnowledgeSourceFilterSchema = z.enum(["all", "history", "quotes"]);
export const contentKnowledgeRefSchema = z.string().regex(/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u);
export const contentKnowledgeQuoteStatusSchema = z.enum(["active", "archived"]);
export const contentKnowledgeQuoteOriginSchema = z.enum(["original", "third-party"]);
export const contentKnowledgeQuoteVerbatimUseSchema = z.enum([
  "original",
  "needs-verification",
  "permitted",
  "do-not-use-verbatim",
]);

export const contentKnowledgeModelSchema = z
  .object({
    dimensions: z.literal(CONTENT_KNOWLEDGE_EMBEDDING_DIMENSIONS),
    id: z.literal(CONTENT_KNOWLEDGE_EMBEDDING_MODEL),
    quantization: z.literal(CONTENT_KNOWLEDGE_EMBEDDING_QUANTIZATION),
    revision: z.literal(CONTENT_KNOWLEDGE_EMBEDDING_REVISION),
  })
  .strict();

export const contentKnowledgeArticleSummarySchema = z
  .object({
    articleId: z.uuid(),
    chunkCount: z.number().int().positive(),
    importedAt: z.iso.datetime(),
    sourceLabel: z.string().trim().min(1).max(255),
    title: z.string().trim().min(1).max(300),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export const contentKnowledgeImportItemSchema = z
  .object({
    article: contentKnowledgeArticleSummarySchema,
    semanticIndexed: z.boolean(),
    status: z.enum(["created", "updated", "unchanged"]),
  })
  .strict();

export const contentKnowledgeImportSkippedItemSchema = z
  .object({
    code: z.enum(["DXC_KNOWLEDGE_ARTICLE_INVALID", "DXC_KNOWLEDGE_FILE_TOO_LARGE"]),
    message: z.string().trim().min(1),
    sourceLabel: z.string().trim().min(1).max(255),
  })
  .strict();

export const contentKnowledgeImportResultSchema = z
  .object({
    command: z.literal("knowledge.import"),
    data: z
      .object({
        imported: z.array(contentKnowledgeImportItemSchema),
        skipped: z.array(contentKnowledgeImportSkippedItemSchema),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeReindexResultSchema = z
  .object({
    command: z.literal("knowledge.reindex"),
    data: z
      .object({
        knowledge: z.enum(["indexed", "pending", "unchanged"]),
        modelStatus: z.enum(["ready", "required"]),
        projectId: z.uuid(),
        semantic: z.enum(["pending", "ready"]),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeMatchLaneSchema = z.enum(["lexical", "semantic"]);

const contentKnowledgeSearchItemBaseSchema = z
  .object({
    lanes: z.array(contentKnowledgeMatchLaneSchema).min(1).max(2),
    rank: z.number().int().positive().max(20),
    snippet: z.string().trim().min(1).max(420),
  })
  .strict();

export const contentKnowledgeHistorySearchItemSchema = contentKnowledgeSearchItemBaseSchema.extend({
  heading: z.string().trim().min(1).max(300).nullable(),
  knowledgeRef: contentKnowledgeRefSchema,
  sourceType: z.literal("history-article"),
  sourceLabel: z.string().trim().min(1).max(255),
  title: z.string().trim().min(1).max(300),
});

export const contentKnowledgeQuoteSearchItemSchema = contentKnowledgeSearchItemBaseSchema.extend({
  attribution: z.string().trim().min(1).max(300).nullable(),
  knowledgeRef: contentKnowledgeRefSchema,
  origin: contentKnowledgeQuoteOriginSchema,
  sourceLabel: z.string().trim().min(1).max(300).nullable(),
  sourceType: z.literal("quote"),
  tags: z.array(z.string().trim().min(1).max(80)).max(20),
  verbatimUse: contentKnowledgeQuoteVerbatimUseSchema,
});

export const contentKnowledgeSearchItemSchema = z.discriminatedUnion("sourceType", [
  contentKnowledgeHistorySearchItemSchema,
  contentKnowledgeQuoteSearchItemSchema,
]);

export const contentKnowledgeQuoteSummarySchema = z
  .object({
    activeCount: z.number().int().nonnegative(),
    archivedCount: z.number().int().nonnegative(),
    sourceInitialized: z.boolean(),
  })
  .strict();

export const contentKnowledgeQuoteRecordSchema = z
  .object({
    attribution: z.string().trim().min(1).max(300).nullable(),
    origin: contentKnowledgeQuoteOriginSchema,
    quoteId: z.uuid(),
    source: z.string().trim().min(1).max(300).nullable(),
    status: contentKnowledgeQuoteStatusSchema,
    tags: z.array(z.string().trim().min(1).max(80)).max(20),
    text: z.string().trim().min(1).max(2_000),
    verbatimUse: contentKnowledgeQuoteVerbatimUseSchema,
  })
  .strict();

export const contentKnowledgeQuoteListResultSchema = z
  .object({
    command: z.literal("knowledge.quotes.list"),
    data: z.object({ quotes: z.array(contentKnowledgeQuoteRecordSchema).max(5_000) }).strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeQuoteMutationResultSchema = z
  .object({
    command: z.enum([
      "knowledge.quotes.add",
      "knowledge.quotes.update",
      "knowledge.quotes.archive",
    ]),
    data: z.object({ quote: contentKnowledgeQuoteRecordSchema, synced: z.literal(true) }).strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeQuoteStatusResultSchema = z
  .object({
    command: z.literal("knowledge.quotes.status"),
    data: contentKnowledgeQuoteSummarySchema,
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeSearchItemLegacySchema = z
  .object({
    articleId: z.uuid(),
    chunkId: z.uuid(),
    chunkSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    heading: z.string().trim().min(1).max(300).nullable(),
    lanes: z.array(contentKnowledgeMatchLaneSchema).min(1).max(2),
    ordinal: z.number().int().nonnegative(),
    rank: z.number().int().positive().max(20),
    snippet: z.string().trim().min(1).max(420),
    sourceLabel: z.string().trim().min(1).max(255),
    title: z.string().trim().min(1).max(300),
  })
  .strict();

export const contentKnowledgeSearchResultSchema = z
  .object({
    command: z.literal("knowledge.search"),
    data: z
      .object({
        mode: contentKnowledgeSearchModeSchema,
        query: z.string().trim().min(1).max(500),
        results: z.array(contentKnowledgeSearchItemSchema).max(20),
        sourceFilter: contentKnowledgeSourceFilterSchema,
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeStatusResultSchema = z
  .object({
    command: z.literal("knowledge.status"),
    data: z
      .object({
        articleCount: z.number().int().nonnegative(),
        chunkCount: z.number().int().nonnegative(),
        modelCached: z.boolean(),
        semanticIndexedChunkCount: z.number().int().nonnegative(),
        quotes: contentKnowledgeQuoteSummarySchema,
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeRemoveResultSchema = z
  .object({
    command: z.literal("knowledge.remove"),
    data: z
      .object({
        knowledgeRef: contentKnowledgeRefSchema,
        removed: z.boolean(),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeAdoptResultSchema = z
  .object({
    command: z.literal("knowledge.adopt"),
    data: z
      .object({
        adopted: z.discriminatedUnion("sourceType", [
          z
            .object({
              heading: z.string().trim().min(1).max(300).nullable(),
              knowledgeRef: contentKnowledgeRefSchema,
              label: z.string().trim().min(1).max(300),
              snippet: z.string().trim().min(1).max(420),
              sourceType: z.literal("history-article"),
            })
            .strict(),
          z
            .object({
              attribution: z.string().trim().min(1).max(300).nullable(),
              knowledgeRef: contentKnowledgeRefSchema,
              label: z.string().trim().min(1).max(300),
              snippet: z.string().trim().min(1).max(420),
              sourceType: z.literal("quote"),
              verbatimUse: contentKnowledgeQuoteVerbatimUseSchema,
            })
            .strict(),
        ]),
        projectId: z.uuid(),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentKnowledgeCommandSchema = z.enum([
  "knowledge.adopt",
  "knowledge.import",
  "knowledge.reindex",
  "knowledge.remove",
  "knowledge.search",
  "knowledge.status",
  "knowledge.quotes.add",
  "knowledge.quotes.archive",
  "knowledge.quotes.list",
  "knowledge.quotes.status",
  "knowledge.quotes.update",
]);

export const contentKnowledgeErrorResultSchema = z
  .object({
    command: contentKnowledgeCommandSchema,
    error: z
      .object({
        code: z.enum([
          "DXC_COMMAND_FAILED",
          "DXC_KNOWLEDGE_ARTICLE_INVALID",
          "DXC_KNOWLEDGE_BUSY",
          "DXC_KNOWLEDGE_DIRECTORY_INVALID",
          "DXC_KNOWLEDGE_DIRECTORY_TOO_LARGE",
          "DXC_KNOWLEDGE_FILE_TOO_LARGE",
          "DXC_KNOWLEDGE_INPUT_NOT_FOUND",
          "DXC_KNOWLEDGE_IO_FAILED",
          "DXC_KNOWLEDGE_MODEL_FAILED",
          "DXC_KNOWLEDGE_QUERY_INVALID",
          "DXC_KNOWLEDGE_REFERENCE_INVALID",
          "DXC_KNOWLEDGE_REFERENCE_STALE",
          "DXC_KNOWLEDGE_QUOTE_INVALID",
          "DXC_KNOWLEDGE_QUOTE_SOURCE_NOT_INITIALIZED",
          "DXC_KNOWLEDGE_SCHEMA_UNSUPPORTED",
          "DXC_KNOWLEDGE_SEMANTIC_NOT_READY",
          "DXC_KNOWLEDGE_STATE_INVALID",
        ]),
        actual: z.string().trim().min(1).optional(),
        candidates: z.array(z.string().trim().min(1)).max(32).optional(),
        details: z
          .object({
            nextAction: z
              .object({
                choices: z
                  .array(
                    z
                      .object({
                        choiceId: z
                          .string()
                          .regex(/^knowledge-choice1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u),
                        label: z.string().trim().min(1).max(120),
                      })
                      .strict(),
                  )
                  .length(2),
                purpose: z.literal("knowledge-model-unavailable"),
                type: z.literal("select-choice"),
              })
              .strict(),
          })
          .strict()
          .optional(),
        expected: z.string().trim().min(1).optional(),
        field: z.string().trim().min(1).optional(),
        message: z.string().trim().min(1),
        recovery: z.string().trim().min(1),
        retryable: z.boolean(),
      })
      .strict(),
    ok: z.literal(false),
  })
  .strict();

export type ContentKnowledgeArticleSummary = z.infer<typeof contentKnowledgeArticleSummarySchema>;
export type ContentKnowledgeAdoptResult = z.infer<typeof contentKnowledgeAdoptResultSchema>;
export type ContentKnowledgeCommand = z.infer<typeof contentKnowledgeCommandSchema>;
export type ContentKnowledgeErrorResult = z.infer<typeof contentKnowledgeErrorResultSchema>;
export type ContentKnowledgeImportResult = z.infer<typeof contentKnowledgeImportResultSchema>;
export type ContentKnowledgeReindexResult = z.infer<typeof contentKnowledgeReindexResultSchema>;
export type ContentKnowledgeModel = z.infer<typeof contentKnowledgeModelSchema>;
export type ContentKnowledgeQuoteListResult = z.infer<typeof contentKnowledgeQuoteListResultSchema>;
export type ContentKnowledgeQuoteMutationResult = z.infer<
  typeof contentKnowledgeQuoteMutationResultSchema
>;
export type ContentKnowledgeQuoteRecord = z.infer<typeof contentKnowledgeQuoteRecordSchema>;
export type ContentKnowledgeQuoteStatus = z.infer<typeof contentKnowledgeQuoteStatusSchema>;
export type ContentKnowledgeQuoteStatusResult = z.infer<
  typeof contentKnowledgeQuoteStatusResultSchema
>;
export type ContentKnowledgeRemoveResult = z.infer<typeof contentKnowledgeRemoveResultSchema>;
export type ContentKnowledgeSearchMode = z.infer<typeof contentKnowledgeSearchModeSchema>;
export type ContentKnowledgeSourceFilter = z.infer<typeof contentKnowledgeSourceFilterSchema>;
export type ContentKnowledgeSearchResult = z.infer<typeof contentKnowledgeSearchResultSchema>;
export type ContentKnowledgeStatusResult = z.infer<typeof contentKnowledgeStatusResultSchema>;
