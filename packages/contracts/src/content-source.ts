import { z } from "zod";

export const sourceFetchKindSchema = z.enum(["rss", "api", "html"]);

export const sourceExecutionLocationSchema = z.literal("local-device");
export const sourceDataTransitSchema = z.literal("local-only");

export const sourceCaptureMetadataSchema = z
  .object({
    capturedAt: z.iso.datetime(),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/u),
    dataTransit: sourceDataTransitSchema,
    executionLocation: sourceExecutionLocationSchema,
    extractor: z.string().trim().min(1).max(120),
    finalUrl: z.url(),
    mediaType: z.string().trim().min(1).max(160),
    sourceUrl: z.url(),
  })
  .strict();

export const sourceFeedItemSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    publishedAt: z.iso.datetime().optional(),
    summary: z.string().trim().min(1).max(2_000).optional(),
    title: z.string().trim().min(1).max(500),
    url: z.url().optional(),
  })
  .strict();

export const sourceHtmlDocumentSchema = z
  .object({
    canonicalUrl: z.url().optional(),
    excerpt: z.string().trim().min(1).max(12_000),
    title: z.string().trim().min(1).max(500),
  })
  .strict();

export const sourceFetchDataSchema = z.discriminatedUnion("kind", [
  z
    .object({
      capture: sourceCaptureMetadataSchema,
      items: z.array(sourceFeedItemSchema).max(100),
      kind: z.literal("rss"),
    })
    .strict(),
  z
    .object({
      capture: sourceCaptureMetadataSchema,
      kind: z.literal("api"),
      payload: z.unknown(),
    })
    .strict(),
  z
    .object({
      capture: sourceCaptureMetadataSchema,
      document: sourceHtmlDocumentSchema,
      kind: z.literal("html"),
    })
    .strict(),
]);

export const sourceFetchResultSchema = z
  .object({
    command: z.literal("source.fetch"),
    data: sourceFetchDataSchema,
    ok: z.literal(true),
  })
  .strict();

export const sourceFetchErrorResultSchema = z
  .object({
    command: z.literal("source.fetch"),
    error: z
      .object({
        code: z
          .enum([
            "DXC_SOURCE_AUTH_MISSING",
            "DXC_SOURCE_CONTENT_INVALID",
            "DXC_SOURCE_FETCH_FAILED",
            "DXC_SOURCE_REDIRECT_LIMIT",
            "DXC_SOURCE_RESPONSE_TOO_LARGE",
            "DXC_SOURCE_URL_BLOCKED",
            "DXC_SOURCE_URL_INVALID",
          ])
          .or(z.literal("DXC_SOURCE_FAILED")),
        message: z.string().trim().min(1).max(500),
        recovery: z.string().trim().min(1).max(800).optional(),
      })
      .strict(),
    ok: z.literal(false),
  })
  .strict();

export type SourceFetchData = z.infer<typeof sourceFetchDataSchema>;
export type SourceFetchErrorResult = z.infer<typeof sourceFetchErrorResultSchema>;
export type SourceFetchResult = z.infer<typeof sourceFetchResultSchema>;
