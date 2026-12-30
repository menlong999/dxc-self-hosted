import { logHttpFailure, type FailureRequest } from "../http-failure.js";
import {
  apiErrorResponseSchema,
  createPublishingApprovalRequestSchema,
  createPublishingArticleRequestSchema,
  createPublishingDraftIntentRequestSchema,
  createPublishingPreviewLinkRequestSchema,
  createPublishingRenderSnapshotRequestSchema,
  createPublishingUploadRequestSchema,
  wechatTemplateIdSchema,
  type ApiErrorResponse,
  type PublishingApproval,
  type PublishingArticle,
  type PublishingDraftAttentionDiagnostics,
  type PublishingDraftIntentResponse,
  type PublishingPreviewLink,
  type PublishingPreviewSelectionState,
  type PublishingRenderSnapshot,
  type PublishingUploadReceipt,
  type PublishingUploadSession,
} from "@dxc/contracts";
import { ObjectStorageError } from "@dxc/object-storage";
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyRequest,
  FastifyTypeProvider,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerBase,
} from "fastify";
import { z } from "zod";

import { IdentityError } from "../identity/service.js";
import { PublishingStoreConflictError } from "./model.js";
import {
  PUBLISHING_PREVIEW_SCRIPT_CSP_SOURCE,
  PREVIEW_REOPEN_INSTRUCTION,
  PublishingError,
  type PublishingService,
} from "./service.js";

const MAXIMUM_UPLOAD_BYTES = 5 * 1024 * 1024;

const uuidParametersSchema = z
  .object({
    id: z.uuid(),
  })
  .strict();

const uploadQuerySchema = z
  .object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  })
  .strict();

const previewAssetParametersSchema = z
  .object({
    index: z.coerce.number().int().nonnegative().max(19),
    token: z.string().min(1),
  })
  .strict();

const previewTemplateFormSchema = z
  .object({
    selectionRevision: z.coerce.number().int().nonnegative(),
    templateId: wechatTemplateIdSchema,
  })
  .strict();

const previewSelectionStateQuerySchema = z
  .object({
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new PublishingError("PUBLISHING_REQUEST_INVALID", 400, {
      reason: "Request validation failed",
      cause: result.error,
    });
  }
  return result.data;
}

function bearerToken(authorization: string | readonly string[] | undefined): string {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    throw new PublishingError("DEVICE_SESSION_UNAUTHORIZED", 401, {
      reason:
        authorization === undefined
          ? "Authorization header missing"
          : "Expected bearer authorization",
    });
  }
  const token = authorization.slice("Bearer ".length).trim();
  if (token.length < 32) {
    throw new PublishingError("DEVICE_SESSION_UNAUTHORIZED", 401, {
      reason: "Bearer credential too short",
    });
  }
  return token;
}

function idempotencyKey(value: string | readonly string[] | undefined): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/u.test(value)) {
    throw new PublishingError("IDEMPOTENCY_KEY_INVALID", 400);
  }
  return value;
}

function errorResponse(error: PublishingError): ApiErrorResponse {
  return apiErrorResponseSchema.parse({
    error: {
      code: error.code,
      message:
        error.guidance ??
        (error.statusCode >= 500 ? "DxC 发布服务暂时不可用" : "DxC 发布请求未通过校验"),
      ...(error.recovery === undefined ? {} : { recovery: error.recovery }),
      retryable: error.retryable,
    },
  });
}

async function runApi<T>(
  reply: { readonly request: FailureRequest; readonly code: (statusCode: number) => unknown },
  operation: () => Promise<T>,
): Promise<T | ApiErrorResponse> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof PublishingError) {
      logHttpFailure(reply.request, error.statusCode, error);
      reply.code(error.statusCode);
      return errorResponse(error);
    }
    if (error instanceof IdentityError) {
      logHttpFailure(reply.request, 401, error);
      reply.code(401);
      return errorResponse(new PublishingError("DEVICE_SESSION_UNAUTHORIZED", 401));
    }
    if (error instanceof PublishingStoreConflictError) {
      logHttpFailure(reply.request, 409, error);
      reply.code(409);
      return errorResponse(new PublishingError(error.code, 409));
    }
    if (error instanceof z.ZodError) {
      logHttpFailure(reply.request, 500, error);
      reply.code(500);
      return errorResponse(new PublishingError("PUBLISHING_RESPONSE_INVALID", 500));
    }
    if (error instanceof ObjectStorageError) {
      logHttpFailure(reply.request, 503, error);
      reply.code(503);
      return errorResponse(new PublishingError("PUBLISHING_STORAGE_UNAVAILABLE", 503, true));
    }
    throw error;
  }
}

function previewHeaders(reply: {
  readonly header: (name: string, value: string) => unknown;
}): void {
  reply.header("cache-control", "private, no-store");
  reply.header("referrer-policy", "no-referrer");
  reply.header("x-content-type-options", "nosniff");
  reply.header("x-robots-tag", "noindex, nofollow");
}

function previewPageFailure(
  request: Pick<FastifyRequest, "headers">,
  reply: {
    readonly header: (name: string, value: string) => unknown;
    readonly type: (contentType: string) => unknown;
  },
  result: ApiErrorResponse,
): string | ApiErrorResponse {
  const navigation =
    request.headers["sec-fetch-mode"] === "navigate" ||
    request.headers.accept?.split(",", 1)[0]?.trim().toLowerCase() === "text/html";
  reply.header("vary", "Accept, Sec-Fetch-Mode");
  if (
    !navigation ||
    (result.error.code !== "PUBLISHING_PREVIEW_NOT_FOUND" &&
      result.error.code !== "PUBLISHING_PREVIEW_STALE")
  )
    return result;
  reply.header(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  );
  reply.type("text/html; charset=utf-8");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>重新打开文章预览 · DxC</title>
<style>body{margin:0;background:#f4f6f8;color:#1f2937;font:16px/1.7 system-ui,sans-serif}main{max-width:32rem;margin:12vh auto;padding:2rem}h1{font-size:1.5rem}</style></head>
<body><main><h1>请重新打开文章预览</h1><p>${PREVIEW_REOPEN_INSTRUCTION}</p></main></body></html>`;
}

export function registerPublishingRoutes<
  RawServer extends RawServerBase,
  RawRequest extends RawRequestDefaultExpression<RawServer>,
  RawReply extends RawReplyDefaultExpression<RawServer>,
  Logger extends FastifyBaseLogger,
  TypeProvider extends FastifyTypeProvider,
>(
  server: FastifyInstance<RawServer, RawRequest, RawReply, Logger, TypeProvider>,
  service: PublishingService,
): void {
  if (!server.hasContentTypeParser("application/octet-stream")) {
    server.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer" },
      (_request, body, done) => {
        done(null, body);
      },
    );
  }
  if (!server.hasContentTypeParser("application/x-www-form-urlencoded")) {
    server.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_request, body, done) => {
        done(null, body);
      },
    );
  }

  server.post<{
    Reply: ApiErrorResponse | PublishingUploadSession;
  }>("/api/v1/uploads", async (request, reply) =>
    runApi(reply.code(201), async () => {
      const token = bearerToken(request.headers.authorization);
      return service.createUpload(
        token,
        parseRequest(createPublishingUploadRequestSchema, request.body),
      );
    }),
  );

  server.put<{
    Body: Buffer;
    Params: { readonly id: string };
    Querystring: { readonly token: string };
    Reply: ApiErrorResponse | PublishingUploadReceipt;
  }>(
    "/api/v1/uploads/:id/content",
    {
      bodyLimit: MAXIMUM_UPLOAD_BYTES,
    },
    async (request, reply) =>
      runApi(reply, async () => {
        const parameters = parseRequest(uuidParametersSchema, request.params);
        const query = parseRequest(uploadQuerySchema, request.query);
        if (!Buffer.isBuffer(request.body)) {
          throw new PublishingError("PUBLISHING_UPLOAD_BODY_INVALID", 400);
        }
        const token = bearerToken(request.headers.authorization);
        return service.completeUpload(token, parameters.id, query.token, request.body);
      }),
  );

  server.get<{
    Params: { readonly id: string };
    Querystring: { readonly snapshotHash: string };
    Reply: ApiErrorResponse | PublishingPreviewSelectionState;
  }>("/api/v1/render-snapshots/:id/preview-state", async (request, reply) =>
    runApi(reply, () => {
      const parameters = parseRequest(uuidParametersSchema, request.params);
      const query = parseRequest(previewSelectionStateQuerySchema, request.query);
      return service.getPreviewSelectionState(
        bearerToken(request.headers.authorization),
        parameters.id,
        query.snapshotHash,
      );
    }),
  );

  server.post<{
    Reply: ApiErrorResponse | PublishingArticle;
  }>("/api/v1/articles", async (request, reply) =>
    runApi(reply.code(201), async () => {
      const token = bearerToken(request.headers.authorization);
      return service.createArticle(
        token,
        parseRequest(createPublishingArticleRequestSchema, request.body),
      );
    }),
  );

  server.post<{
    Params: { readonly id: string };
    Reply: ApiErrorResponse | PublishingRenderSnapshot;
  }>("/api/v1/articles/:id/render-snapshots", async (request, reply) =>
    runApi(reply.code(201), async () => {
      const parameters = parseRequest(uuidParametersSchema, request.params);
      const token = bearerToken(request.headers.authorization);
      return service.createRenderSnapshot(
        token,
        parameters.id,
        parseRequest(createPublishingRenderSnapshotRequestSchema, request.body),
      );
    }),
  );

  server.post<{
    Params: { readonly id: string };
    Reply: ApiErrorResponse | PublishingPreviewLink;
  }>("/api/v1/render-snapshots/:id/preview-links", async (request, reply) =>
    runApi(reply.code(201), async () => {
      const parameters = parseRequest(uuidParametersSchema, request.params);
      const token = bearerToken(request.headers.authorization);
      return service.createPreviewLink(
        token,
        parameters.id,
        parseRequest(createPublishingPreviewLinkRequestSchema, request.body),
      );
    }),
  );

  server.post<{
    Params: { readonly id: string };
    Reply: ApiErrorResponse | PublishingApproval;
  }>("/api/v1/render-snapshots/:id/approvals", async (request, reply) =>
    runApi(reply.code(201), async () => {
      const parameters = parseRequest(uuidParametersSchema, request.params);
      const token = bearerToken(request.headers.authorization);
      return service.createApproval(
        token,
        parameters.id,
        parseRequest(createPublishingApprovalRequestSchema, request.body),
      );
    }),
  );

  server.post<{
    Reply: ApiErrorResponse | PublishingDraftIntentResponse;
  }>("/api/v1/draft-intents", async (request, reply) =>
    runApi(reply.code(202), async () => {
      const token = bearerToken(request.headers.authorization);
      return service.createDraftIntent(
        token,
        idempotencyKey(request.headers["idempotency-key"]),
        parseRequest(createPublishingDraftIntentRequestSchema, request.body),
      );
    }),
  );

  server.get<{ Reply: ApiErrorResponse | PublishingDraftIntentResponse }>(
    "/api/v1/draft-intents/by-key",
    async (request, reply) =>
      runApi(reply, () =>
        service.getDraftByKey(
          bearerToken(request.headers.authorization),
          idempotencyKey(request.headers["idempotency-key"]),
        ),
      ),
  );

  server.get<{
    Params: { readonly id: string };
    Reply: ApiErrorResponse | PublishingDraftIntentResponse;
  }>("/api/v1/draft-intents/:id", async (request, reply) =>
    runApi(reply, () => {
      const parameters = parseRequest(uuidParametersSchema, request.params);
      return service.getDraftIntent(bearerToken(request.headers.authorization), parameters.id);
    }),
  );

  server.get<{
    Params: { readonly id: string };
    Reply: ApiErrorResponse | PublishingDraftAttentionDiagnostics;
  }>("/api/v1/draft-intents/:id/diagnostics", async (request, reply) =>
    runApi(reply, () => {
      const parameters = parseRequest(uuidParametersSchema, request.params);
      return service.getDraftIntentDiagnostics(
        bearerToken(request.headers.authorization),
        parameters.id,
      );
    }),
  );

  server.post<{
    Params: { readonly id: string };
    Reply: ApiErrorResponse | PublishingDraftIntentResponse;
  }>("/api/v1/draft-intents/:id/reverify", async (request, reply) =>
    runApi(reply.code(202), () => {
      const parameters = parseRequest(uuidParametersSchema, request.params);
      return service.requestDraftIntentReverification(
        bearerToken(request.headers.authorization),
        parameters.id,
      );
    }),
  );

  server.get<{
    Params: { readonly token: string };
  }>("/previews/:token", async (request, reply) => {
    previewHeaders(reply);
    const result = await runApi(reply, () => service.getPreview(request.params.token));
    if (typeof result !== "string") {
      return previewPageFailure(request, reply, result);
    }
    reply.header(
      "content-security-policy",
      `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src ${PUBLISHING_PREVIEW_SCRIPT_CSP_SOURCE}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    );
    reply.type("text/html; charset=utf-8");
    return reply.send(result);
  });

  server.post<{
    Body: string;
    Params: { readonly token: string };
  }>("/previews/:token/template", async (request, reply) => {
    previewHeaders(reply);
    const body = typeof request.body === "string" ? request.body : "";
    const values = Object.fromEntries(new URLSearchParams(body));
    const result = await runApi(reply, () => {
      const selection = parseRequest(previewTemplateFormSchema, values);
      return service.selectPreviewTemplate(
        request.params.token,
        selection.templateId,
        selection.selectionRevision,
      );
    });
    if ("error" in result) {
      return previewPageFailure(request, reply, result);
    }
    return reply.redirect(new URL(result.url).pathname, 303);
  });

  server.get<{
    Params: { readonly token: string };
  }>("/previews/:token/cover", async (request, reply) => {
    previewHeaders(reply);
    const result = await runApi(reply, () => service.getPreviewCover(request.params.token));
    if ("error" in result) {
      return result;
    }
    reply.type(result.contentType);
    return reply.send(Buffer.from(result.bytes));
  });

  server.get<{
    Params: { readonly index: string; readonly token: string };
  }>("/previews/:token/assets/:index", async (request, reply) => {
    previewHeaders(reply);
    const result = await runApi(reply, () => {
      const parameters = parseRequest(previewAssetParametersSchema, request.params);
      return service.getPreviewInlineAsset(parameters.token, parameters.index);
    });
    if ("error" in result) {
      return result;
    }
    reply.type(result.contentType);
    return reply.send(Buffer.from(result.bytes));
  });
}
