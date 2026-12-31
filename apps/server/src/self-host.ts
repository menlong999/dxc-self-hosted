import { sanitizeLogString } from "@dxc/security";
import { redactDiagnosticMessage } from "@dxc/wechat-client";
import { ConfigValidationError } from "@dxc/config";

import { createSelfHostServer } from "./self-host-runtime.js";

try {
  const { server, listen } = await createSelfHostServer();
  process.once("SIGINT", () => {
    void server.close();
  });
  process.once("SIGTERM", () => {
    void server.close();
  });
  try {
    await server.listen(listen);
    process.send?.("ready");
  } catch (error) {
    await server.close();
    throw error;
  }
} catch (error) {
  const ioCode = error instanceof Error && "code" in error ? error.code : undefined;
  process.stderr.write(
    `${JSON.stringify({
      event: "self_host.server.startup_failed",
      stage: "startup",
      message:
        error instanceof Error
          ? redactDiagnosticMessage(sanitizeLogString(error.message))
          : "Unknown startup error",
      errorType: error instanceof Error ? error.name : typeof error,
      ...(typeof ioCode === "number" ||
      (typeof ioCode === "string" && /^[a-z0-9_.-]{1,80}$/iu.test(ioCode))
        ? { ioCode }
        : {}),
      ...(error instanceof ConfigValidationError ? { variables: error.variables } : {}),
    })}\n`,
  );
  process.exitCode = 1;
}
