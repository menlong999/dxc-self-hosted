import { z } from "zod";

import {
  contentAuthorSignalCandidateSchema,
  contentMemoryApplicationModeSchema,
  contentMemoryKindSchema,
  contentMemoryViewSchema,
  contentProfileFieldSchema,
  contentProfileViewSchema,
} from "./content-workflow.js";

export const contentAuthorSignalActionSchema = z.enum([
  "user-choice",
  "user-edit",
  "user-feedback",
  "user-rejection",
]);

export const contentAuthorSignalSchema = z
  .object({
    action: contentAuthorSignalActionSchema,
    observedAt: z.iso.datetime(),
    projectId: z.uuid(),
    signalId: z.uuid(),
    summary: z.string().trim().min(1).max(500),
  })
  .strict();

export const contentAuthorSignalsRecordResultSchema = z
  .object({
    command: z.literal("memory.signals.record"),
    data: z.discriminatedUnion("recorded", [
      z.object({ recorded: z.literal(true), signal: contentAuthorSignalSchema }).strict(),
      z
        .object({
          reason: z.literal("learning-disabled"),
          recorded: z.literal(false),
        })
        .strict(),
    ]),
    ok: z.literal(true),
  })
  .strict();

export const contentAuthorLearningResultSchema = z
  .object({
    command: z.enum([
      "memory.learning.disable",
      "memory.learning.enable",
      "memory.learning.status",
    ]),
    data: z.discriminatedUnion("status", [
      z.object({ localOnly: z.literal(true), status: z.literal("not-configured") }).strict(),
      z
        .object({
          enabledAt: z.iso.datetime().optional(),
          localOnly: z.literal(true),
          status: z.literal("disabled"),
          updatedAt: z.iso.datetime(),
        })
        .strict(),
      z
        .object({
          enabledAt: z.iso.datetime(),
          localOnly: z.literal(true),
          status: z.literal("enabled"),
          updatedAt: z.iso.datetime(),
        })
        .strict(),
    ]),
    ok: z.literal(true),
  })
  .strict();

export const contentAuthorSignalsListResultSchema = z
  .object({
    command: z.literal("memory.signals.list"),
    data: z.object({ signals: z.array(contentAuthorSignalSchema).max(500) }).strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentAuthorSignalsCandidatesResultSchema = z
  .object({
    command: z.literal("memory.signals.candidates"),
    data: z
      .object({
        candidate: contentAuthorSignalCandidateSchema.nullable(),
        learningStatus: z.enum(["disabled", "enabled", "not-configured"]),
        pendingSignalCount: z.number().int().nonnegative().max(500),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentMemoryReindexResultSchema = z
  .object({
    command: z.literal("memory.reindex"),
    data: z
      .object({
        indexed: z.number().int().nonnegative().max(100),
        modelStatus: z.enum(["ready", "required"]),
        pending: z.number().int().nonnegative().max(100),
      })
      .strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentAuthorSignalsDiscardResultSchema = z
  .object({
    command: z.literal("memory.signals.discard"),
    data: z.object({ discarded: z.array(z.uuid()).min(1).max(100) }).strict(),
    ok: z.literal(true),
  })
  .strict();

export const contentAuthorSignalsPromoteMemoryInputSchema = z
  .object({
    applicationMode: contentMemoryApplicationModeSchema,
    content: z.string().trim().min(1).max(500),
    expiresAt: z.iso.datetime().optional(),
    kind: contentMemoryKindSchema,
    signalIds: z.array(z.uuid()).min(1).max(100),
    target: z.literal("memory"),
  })
  .strict();

export const contentAuthorSignalsPromoteProfileInputSchema = z
  .object({
    content: z.string().trim().min(1).max(500),
    field: contentProfileFieldSchema.extract([
      "core-values",
      "point-of-view",
      "publishing-cadence",
      "red-lines",
      "title-preferences",
      "visual-preferences",
      "writing-voice",
    ]),
    signalIds: z.array(z.uuid()).min(1).max(100),
    target: z.literal("profile"),
  })
  .strict();

export const contentAuthorSignalsPromoteInputSchema = z.discriminatedUnion("target", [
  contentAuthorSignalsPromoteMemoryInputSchema,
  contentAuthorSignalsPromoteProfileInputSchema,
]);

export const contentAuthorSignalsPromoteResultSchema = z
  .object({
    command: z.literal("memory.signals.promote"),
    data: z.discriminatedUnion("target", [
      z
        .object({
          consumedSignalIds: z.array(z.uuid()).min(1).max(100),
          memory: contentMemoryViewSchema,
          target: z.literal("memory"),
        })
        .strict(),
      z
        .object({
          consumedSignalIds: z.array(z.uuid()).min(1).max(100),
          profile: contentProfileViewSchema,
          target: z.literal("profile"),
        })
        .strict(),
    ]),
    ok: z.literal(true),
  })
  .strict();

export type ContentAuthorSignal = z.infer<typeof contentAuthorSignalSchema>;
export type ContentAuthorSignalAction = z.infer<typeof contentAuthorSignalActionSchema>;
export type ContentAuthorLearningResult = z.infer<typeof contentAuthorLearningResultSchema>;
export type ContentAuthorSignalsCandidatesResult = z.infer<
  typeof contentAuthorSignalsCandidatesResultSchema
>;
export type ContentAuthorSignalsDiscardResult = z.infer<
  typeof contentAuthorSignalsDiscardResultSchema
>;
export type ContentAuthorSignalsListResult = z.infer<typeof contentAuthorSignalsListResultSchema>;
export type ContentAuthorSignalsPromoteInput = z.infer<
  typeof contentAuthorSignalsPromoteInputSchema
>;
export type ContentAuthorSignalsPromoteResult = z.infer<
  typeof contentAuthorSignalsPromoteResultSchema
>;
export type ContentAuthorSignalsRecordResult = z.infer<
  typeof contentAuthorSignalsRecordResultSchema
>;
export type ContentMemoryReindexResult = z.infer<typeof contentMemoryReindexResultSchema>;
