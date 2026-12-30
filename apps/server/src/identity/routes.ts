import {
  apiErrorResponseSchema,
  createDeviceBindingSessionRequestSchema,
  deviceSessionCredentialEnrollmentRequestSchema,
  deviceSessionRefreshRequestSchema,
  proveDeviceBindingSessionRequestSchema,
  type ApiErrorResponse,
  type CreateDeviceBindingSessionRequest,
  type CreateDeviceBindingSessionResponse,
  type DeviceSessionCredentialEnrollmentRequest,
  type DeviceSessionRefreshRequest,
  type DeviceSessionStatusResponse,
  type ProveDeviceBindingSessionRequest,
  type ProveDeviceBindingSessionResponse,
} from "@dxc/contracts";
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyTypeProvider,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerBase,
} from "fastify";
import { z } from "zod";

import { logHttpFailure, type FailureRequest } from "../http-failure.js";
import { FixedWindowRateLimiter } from "../rate-limit.js";
import { IdentityError, type IdentityService } from "./service.js";

const sessionParametersSchema = z.object({ id: z.uuid() }).strict();

function bearerToken(authorization: string | readonly string[] | undefined): string {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    throw new IdentityError(
      "DEVICE_SESSION_UNAUTHORIZED",
      401,
      authorization === undefined
        ? "Authorization header missing"
        : "Expected bearer authorization",
    );
  }
  const token = authorization.slice("Bearer ".length).trim();
  if (token.length < 32) {
    throw new IdentityError("DEVICE_SESSION_UNAUTHORIZED", 401, "Bearer credential too short");
  }
  return token;
}

function errorResponse(error: IdentityError): ApiErrorResponse {
  return apiErrorResponseSchema.parse({
    error: {
      code: error.code,
      message: error.statusCode >= 500 ? "设备身份服务暂时不可用" : "设备身份请求未通过校验",
      retryable: false,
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
    if (error instanceof IdentityError) {
      logHttpFailure(reply.request, error.statusCode, error);
      reply.code(error.statusCode);
      return errorResponse(error);
    }
    if (error instanceof z.ZodError) {
      logHttpFailure(reply.request, 400, error);
      reply.code(400);
      return errorResponse(new IdentityError("DEVICE_REQUEST_INVALID", 400));
    }
    throw error;
  }
}

export function registerIdentityRoutes<
  RawServer extends RawServerBase,
  RawRequest extends RawRequestDefaultExpression<RawServer>,
  RawReply extends RawReplyDefaultExpression<RawServer>,
  Logger extends FastifyBaseLogger,
  TypeProvider extends FastifyTypeProvider,
>(
  server: FastifyInstance<RawServer, RawRequest, RawReply, Logger, TypeProvider>,
  service: IdentityService,
): void {
  const bindingCreationLimiter = new FixedWindowRateLimiter({
    limit: 30,
    windowMilliseconds: 10 * 60 * 1000,
  });
  const bindingProofBySessionLimiter = new FixedWindowRateLimiter({
    limit: 5,
    windowMilliseconds: 10 * 60 * 1000,
  });
  const bindingProofByIpLimiter = new FixedWindowRateLimiter({
    limit: 100,
    windowMilliseconds: 10 * 60 * 1000,
  });
  const sessionRefreshLimiter = new FixedWindowRateLimiter({
    limit: 60,
    windowMilliseconds: 10 * 60 * 1000,
  });

  server.post<{
    Body: CreateDeviceBindingSessionRequest;
    Reply: ApiErrorResponse | CreateDeviceBindingSessionResponse;
  }>("/api/v1/device-binding-sessions", async (request, reply) =>
    runApi(reply.code(201), () => {
      if (!bindingCreationLimiter.allow(request.ip)) {
        throw new IdentityError("DEVICE_BINDING_RATE_LIMITED", 429);
      }
      return service.createBindingSession(
        createDeviceBindingSessionRequestSchema.parse(request.body),
      );
    }),
  );

  server.post<{
    Body: ProveDeviceBindingSessionRequest;
    Params: { readonly id: string };
    Reply: ApiErrorResponse | ProveDeviceBindingSessionResponse;
  }>("/api/v1/device-binding-sessions/:id/proof", async (request, reply) =>
    runApi(reply, () => {
      const parameters = sessionParametersSchema.parse(request.params);
      if (
        !bindingProofByIpLimiter.allow(request.ip) ||
        !bindingProofBySessionLimiter.allow(`${request.ip}:${parameters.id}`)
      ) {
        throw new IdentityError("DEVICE_BINDING_RATE_LIMITED", 429);
      }
      return service.proveBindingSession(
        parameters.id,
        proveDeviceBindingSessionRequestSchema.parse(request.body),
      );
    }),
  );

  server.get<{
    Reply: ApiErrorResponse | DeviceSessionStatusResponse;
  }>("/api/v1/device-sessions/current", async (request, reply) =>
    runApi(reply, () => service.status(bearerToken(request.headers.authorization))),
  );

  server.post<{
    Body: DeviceSessionCredentialEnrollmentRequest;
    Reply: ApiErrorResponse | DeviceSessionStatusResponse;
  }>("/api/v1/device-sessions/current/refresh-credential", async (request, reply) =>
    runApi(reply, () =>
      service.enrollRefreshCredential(
        bearerToken(request.headers.authorization),
        deviceSessionCredentialEnrollmentRequestSchema.parse(request.body),
      ),
    ),
  );

  server.post<{
    Body: DeviceSessionRefreshRequest;
    Reply: ApiErrorResponse | DeviceSessionStatusResponse;
  }>("/api/v1/device-sessions/refresh", async (request, reply) =>
    runApi(reply, () => {
      if (!sessionRefreshLimiter.allow(request.ip)) {
        throw new IdentityError("DEVICE_REFRESH_RATE_LIMITED", 429);
      }
      return service.refreshSession(deviceSessionRefreshRequestSchema.parse(request.body));
    }),
  );

  server.delete<{
    Reply: ApiErrorResponse | undefined;
  }>("/api/v1/device-sessions/current", async (request, reply) =>
    runApi(reply.code(204), async () => {
      await service.logout(bearerToken(request.headers.authorization));
      return undefined;
    }),
  );
}
