import { z } from "zod";

import { sourceFetchKindSchema } from "./content-source.js";

export const CONTENT_MONITOR_SCHEMA_VERSION = "1";

export const contentMonitorSourceSchema = z
  .object({
    bearerEnvironment: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u)
      .nullable(),
    createdAt: z.iso.datetime(),
    enabled: z.boolean(),
    headerEnvironments: z
      .array(
        z
          .object({
            environment: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
            header: z.string().regex(/^[A-Za-z0-9-]+$/u),
          })
          .strict(),
      )
      .max(12),
    id: z.uuid(),
    kind: sourceFetchKindSchema,
    name: z.string().trim().min(1).max(120),
    rssLimit: z.number().int().min(1).max(100).nullable(),
    url: z.url(),
  })
  .strict();

export const contentMonitorSourceSummarySchema = contentMonitorSourceSchema.extend({
  lastRunAt: z.iso.datetime().nullable(),
  lastRunSummary: z.string().trim().min(1).max(200).nullable(),
  latestItemAt: z.iso.datetime().nullable(),
  observedItemCount: z.number().int().nonnegative(),
});

export const contentMonitorRunSourceResultSchema = z
  .object({
    failureMessage: z.string().trim().min(1).max(500).nullable(),
    monitoredItemCount: z.number().int().nonnegative(),
    newItemCount: z.number().int().nonnegative(),
    sourceId: z.uuid(),
    sourceName: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(200),
    unchangedItemCount: z.number().int().nonnegative(),
    updatedItemCount: z.number().int().nonnegative(),
  })
  .strict();

export const contentMonitorAddResultSchema = z
  .object({
    command: z.literal("monitor.add"),
    data: z
      .object({
        source: contentMonitorSourceSchema,
        summary: z.string().trim().min(1).max(200),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentMonitorListResultSchema = z
  .object({
    command: z.literal("monitor.list"),
    data: z
      .object({
        sources: z.array(contentMonitorSourceSummarySchema),
        summary: z.string().trim().min(1).max(200),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentMonitorRunResultSchema = z
  .object({
    command: z.literal("monitor.run"),
    data: z
      .object({
        failedSourceCount: z.number().int().nonnegative(),
        finishedAt: z.iso.datetime(),
        results: z.array(contentMonitorRunSourceResultSchema),
        startedAt: z.iso.datetime(),
        summary: z.string().trim().min(1).max(200),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentMonitorStatusResultSchema = z
  .object({
    command: z.literal("monitor.status"),
    data: z
      .object({
        databasePath: z.literal("~/.dxc/source-monitor.sqlite"),
        enabledSourceCount: z.number().int().nonnegative(),
        latestRunAt: z.iso.datetime().nullable(),
        latestRunSummary: z.string().trim().min(1).max(200).nullable(),
        sourceCount: z.number().int().nonnegative(),
        summary: z.string().trim().min(1).max(200),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentMonitorRemoveResultSchema = z
  .object({
    command: z.literal("monitor.remove"),
    data: z
      .object({
        removed: z.boolean(),
        sourceId: z.uuid(),
        summary: z.string().trim().min(1).max(200),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentMonitorCommandSchema = z.enum([
  "monitor.add",
  "monitor.list",
  "monitor.remove",
  "monitor.run",
  "monitor.status",
]);

export const contentMonitorErrorResultSchema = z
  .object({
    command: contentMonitorCommandSchema,
    error: z
      .object({
        code: z.enum([
          "DXC_MONITOR_IO_FAILED",
          "DXC_MONITOR_SCHEMA_UNSUPPORTED",
          "DXC_MONITOR_SOURCE_INVALID",
          "DXC_MONITOR_SOURCE_NOT_FOUND",
          "DXC_MONITOR_STATE_INVALID",
        ]),
        message: z.string().trim().min(1).max(500),
      })
      .strict(),
    ok: z.literal(false),
  })
  .strict();

export type ContentMonitorAddResult = z.infer<typeof contentMonitorAddResultSchema>;
export type ContentMonitorCommand = z.infer<typeof contentMonitorCommandSchema>;
export type ContentMonitorListResult = z.infer<typeof contentMonitorListResultSchema>;
export type ContentMonitorRemoveResult = z.infer<typeof contentMonitorRemoveResultSchema>;
export type ContentMonitorRunResult = z.infer<typeof contentMonitorRunResultSchema>;
export type ContentMonitorSource = z.infer<typeof contentMonitorSourceSchema>;
export type ContentMonitorStatusResult = z.infer<typeof contentMonitorStatusResultSchema>;
