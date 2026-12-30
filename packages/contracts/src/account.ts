import { z } from "zod";
export const diagnosticErrorDetailsSchema = z
  .object({
    correlationId: z.uuid(),
    externalEffect: z.enum(["none", "possible", "confirmed"]),
    localState: z.string().trim().min(1),
    occurredAt: z.iso.datetime(),
    operation: z.string().trim().min(1),
    phase: z.string().trim().min(1),
    providerCode: z.string().trim().min(1).max(128).optional(),
    providerRequestId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export type DiagnosticErrorDetails = z.infer<typeof diagnosticErrorDetailsSchema>;
