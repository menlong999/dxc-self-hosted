import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { redactDiagnosticMessage } from "@dxc/wechat-client";

export type FailureRequest = Pick<FastifyRequest, "id" | "log" | "method" | "routeOptions">;
export const requestCorrelation = new AsyncLocalStorage<string>();
const recorded = new WeakSet<FailureRequest>();

// Use registered route templates. Actual paths can contain a preview capability or account ID.
export function observesHttpFailure(route: string | undefined): boolean {
  return (
    route !== undefined &&
    (route.startsWith("/api/v1/device-sessions") ||
      route.startsWith("/api/v1/device-binding-sessions") ||
      route.startsWith("/api/v1/uploads") ||
      route.startsWith("/api/v1/render-snapshots/") ||
      route.startsWith("/api/v1/draft-intents") ||
      route.startsWith("/api/v1/articles") ||
      route.startsWith("/previews/") ||
      route.startsWith("/self-host/pair/") ||
      route.startsWith("/api/v1/self-host/") ||
      route.startsWith("/api/v1/wechat/"))
  );
}

function originalErrors(error: unknown) {
  const chain: Record<string, unknown>[] = [];
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    const fields = error as Error & {
      code?: unknown;
      Code?: unknown;
      $metadata?: { httpStatusCode?: number; requestId?: string };
    };
    const code = fields.code ?? fields.Code;
    const safeCode =
      typeof code === "number" ||
      (typeof code === "string" && /^[A-Za-z0-9_.-]{1,128}$/u.test(code))
        ? code
        : undefined;
    const type = /^[A-Za-z][A-Za-z0-9_.-]{0,90}$/u.test(error.name) ? error.name : "Error";
    if (error instanceof z.ZodError) {
      for (const issue of error.issues) {
        // Unknown property names come from the request. Preserve the issue, never echo those keys.
        chain.push({
          type,
          code: issue.code,
          field: issue.path
            .map((segment) =>
              typeof segment === "number" ||
              (typeof segment === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/u.test(segment))
                ? segment
                : "[REDACTED]",
            )
            .join("."),
          message:
            issue.code === "unrecognized_keys"
              ? "Unrecognized keys: [REDACTED]"
              : redactDiagnosticMessage(issue.message),
        });
      }
    } else {
      const message =
        error.message === safeCode
          ? safeCode
          : redactDiagnosticMessage(
              error.message
                .replace(/(dup key:).*$/isu, "$1 [REDACTED]")
                .replace(/tenants\/[^\s"'<>]+/gu, "[REDACTED_OBJECT_KEY]"),
            );
      chain.push({
        type,
        code: safeCode,
        message,
        upstreamHttpStatus: fields.$metadata?.httpStatusCode,
        upstreamRequestId: fields.$metadata?.requestId?.match(/^[A-Za-z0-9_.:-]{1,128}$/u)?.[0],
      });
    }
    error = error.cause;
  }
  return chain;
}

export function logHttpFailure(
  request: FailureRequest,
  status: number,
  error: unknown,
  stage = "handler",
): void {
  if (recorded.has(request)) return;
  recorded.add(request);
  request.log.warn(
    {
      event: "http.request.failed",
      reqId: request.id,
      method: request.method,
      route: request.routeOptions.url,
      httpStatus: status,
      stage,
      errors: originalErrors(error),
    },
    "请求处理失败",
  );
}
