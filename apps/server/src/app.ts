import { randomUUID } from "node:crypto";
import type { ServerConfig } from "@dxc/config";
import {
  liveHealthResponseSchema,
  readyHealthResponseSchema,
  type LiveHealthResponse,
  type ReadyHealthResponse,
} from "@dxc/contracts";
import { createLogger, type DxcLogger } from "@dxc/security";
import Fastify, { LogController } from "fastify";

import { logHttpFailure, observesHttpFailure, requestCorrelation } from "./http-failure.js";

export function createHttpServer(options: {
  readonly logLevel: ServerConfig["logLevel"];
  readonly logger?: DxcLogger;
}) {
  const logger =
    options.logger === undefined
      ? createLogger({
          level: options.logLevel,
          name: "dxc-server",
        })
      : options.logger;
  const server = Fastify({
    bodyLimit: 256 * 1024,
    genReqId: () => randomUUID(),
    logController: new LogController({
      disableRequestLogging: true,
    }),
    loggerInstance: logger,
    trustProxy: ["127.0.0.1", "::1"],
  });

  server.addHook("onRequest", (request, reply, done) => {
    if (observesHttpFailure(request.routeOptions.url)) reply.header("x-dxc-request-id", request.id);
    requestCorrelation.run(request.id, done);
  });
  server.addHook("onError", (request, _reply, error, done) => {
    if (observesHttpFailure(request.routeOptions.url))
      logHttpFailure(request, error.statusCode ?? 500, error, "framework");
    done();
  });
  server.addHook("onRequestAbort", (request, done) => {
    if (observesHttpFailure(request.routeOptions.url))
      logHttpFailure(
        request,
        499,
        new Error("Client closed request before completion"),
        "request-aborted",
      );
    done();
  });
  server.addHook("onResponse", (request, reply, done) => {
    if (reply.statusCode >= 400 && observesHttpFailure(request.routeOptions.url))
      logHttpFailure(
        request,
        reply.statusCode,
        new Error("Handler returned an error without a diagnostic cause"),
        "response",
      );
    done();
  });

  server.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, body);
    },
  );

  server.get<{ Reply: LiveHealthResponse }>("/health/live", () =>
    liveHealthResponseSchema.parse({
      status: "ok",
    }),
  );

  server.get<{ Reply: ReadyHealthResponse }>("/health/ready", () =>
    readyHealthResponseSchema.parse({
      status: "ready",
      checks: {
        configuration: "ok",
      },
    }),
  );

  return server;
}
