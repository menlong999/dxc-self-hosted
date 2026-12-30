import { sanitizeLogString } from "@dxc/security";
import { redactDiagnosticMessage } from "@dxc/wechat-client";
import { runWechatDraftWorker } from "./wechat-draft-runtime.js";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

try {
  await runWechatDraftWorker(controller.signal, process.env);
} catch (error) {
  const ioCode = error instanceof Error && "code" in error ? error.code : undefined;
  process.stderr.write(
    `${JSON.stringify({
      event: "self_host.worker.startup_failed",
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
    })}\n`,
  );
  process.exitCode = 1;
}
