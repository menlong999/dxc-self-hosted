import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  contentWorkflowErrorResultSchema,
  doctorResultSchema,
  versionResultSchema,
  type DoctorResult,
  type VersionResult,
} from "@dxc/contracts";
import { describe, expect, it, vi } from "vitest";

import cliPackage from "../package.json" with { type: "json" };
import { LocalStateError } from "../src/local-state.js";
import { runDoctor } from "../src/doctor.js";
import { runCli, type CliContext } from "../src/program.js";
import { WechatCliError } from "../src/wechat-error.js";
import { WorkflowDeliveryCli } from "../src/workflow-delivery.js";

interface CapturedCli {
  readonly context: CliContext;
  readonly exitCode: () => number;
  readonly machineFrames: string[];
  readonly stderr: string[];
  readonly stdout: string[];
}

function capturedCli(nodeVersion = "v24.0.0"): CapturedCli {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const machineFrames: string[] = [];
  let exitCode = 0;

  return {
    context: {
      currentDirectory: process.cwd(),
      homeDirectory: process.cwd(),
      nodeVersion,
      setExitCode(code) {
        exitCode = code;
      },
      writeStderr(value) {
        stderr.push(value);
      },
      writeMachineFrame(value) {
        machineFrames.push(value);
      },
      writeStdout(value) {
        stdout.push(value);
      },
    },
    exitCode: () => exitCode,
    machineFrames,
    stderr,
    stdout,
  };
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

describe("dxc CLI", () => {
  it.each([
    [true, undefined],
    [false, undefined],
    [true, "CODEBUDDY_BROKER_DENY"],
    [false, "CODEBUDDY_BROKER_OUTCOME_UNKNOWN"],
  ] as const)(
    "keeps local permission evidence and recovery in one result frame: %s %s",
    async (permissionDenied, ioCode) => {
      const captured = capturedCli();
      const advance = vi
        .spyOn(WorkflowDeliveryCli.prototype, "advance")
        .mockRejectedValueOnce(new LocalStateError("io", undefined, permissionDenied, ioCode));
      try {
        await runCli(
          ["node", "dxc", "workflow", "advance", "--work-item", "wi2_permission", "--json"],
          captured.context,
        );
      } finally {
        advance.mockRestore();
      }
      const result = contentWorkflowErrorResultSchema.parse(parseJson(captured.stdout.join("")));
      expect(result.error).toMatchObject({
        code: "DXC_WORKFLOW_IO_FAILED",
        retryable: false,
        actual: ioCode ?? (permissionDenied ? "permission-denied" : "local-state-unavailable"),
      });
      expect(result.error.recovery).toContain(
        ioCode === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN"
          ? "结果未知"
          : permissionDenied
            ? "自然语言同意"
            : "原因尚未确定",
      );
      expect(captured.machineFrames).toEqual([`DXC_RESULT ${captured.stdout.join("").trim()}\n`]);
      expect(captured.stderr).toEqual([]);
    },
  );

  it("returns a stable version JSON contract", async () => {
    const captured = capturedCli();

    await runCli(["node", "dxc", "version", "--json"], captured.context);

    const result: VersionResult = versionResultSchema.parse(parseJson(captured.stdout.join("")));
    expect(result.data.cliVersion).toBe(cliPackage.version);
    expect(captured.machineFrames).toEqual([`DXC_RESULT ${captured.stdout.join("").trim()}\n`]);
    expect(captured.stderr).toEqual([]);
    expect(captured.exitCode()).toBe(0);
  });

  it("returns a structured JSON fallback when an unexpected top-level failure occurs", async () => {
    const captured = capturedCli();
    let failFirstWrite = true;
    const context: CliContext = {
      ...captured.context,
      writeStdout(value) {
        if (failFirstWrite) {
          failFirstWrite = false;
          throw new TypeError("simulated output failure");
        }
        captured.context.writeStdout(value);
      },
    };

    await runCli(["node", "dxc", "version", "--json"], context);

    expect(parseJson(captured.stdout.join(""))).toMatchObject({
      command: "version",
      error: {
        code: "DXC_COMMAND_FAILED",
        details: { errorType: "TypeError" },
        message: "DxC 未能生成受控的结构化结果。",
        retryable: false,
      },
      ok: false,
    });
    expect(captured.machineFrames).toEqual([`DXC_RESULT ${captured.stdout.join("").trim()}\n`]);
    expect(captured.stderr).toEqual([]);
    expect(captured.exitCode()).toBe(1);
  });

  it("preserves detailed cloud preflight errors through the workflow JSON contract", async () => {
    const captured = capturedCli();
    const advance = vi.spyOn(WorkflowDeliveryCli.prototype, "advance").mockRejectedValueOnce(
      new WechatCliError(
        "DXC_PUBLISHING_CLOUD_PREFLIGHT_FAILED",
        "云端最终模板预检未通过：正文预计 20040 字符，超过 19999 字符限制。",
        false,
        {
          currentLength: 20_040,
          errorCodes: ["DELIVERY_HTML_PROJECTED_CHARACTER_LIMIT_EXCEEDED"],
          max: 19_999,
          recovery: "请缩短正文后重新生成预览。",
        },
      ),
    );

    try {
      await runCli(
        ["node", "dxc", "workflow", "advance", "--work-item", "wi2_preflight", "--json"],
        captured.context,
      );
    } finally {
      advance.mockRestore();
    }

    const result = contentWorkflowErrorResultSchema.parse(parseJson(captured.stdout.join("")));
    expect(result).toMatchObject({
      command: "workflow.advance",
      error: {
        code: "DXC_PUBLISHING_CLOUD_PREFLIGHT_FAILED",
        details: { currentLength: 20_040, max: 19_999 },
        errorCodes: ["DELIVERY_HTML_PROJECTED_CHARACTER_LIMIT_EXCEEDED"],
        message: "云端最终模板预检未通过：正文预计 20040 字符，超过 19999 字符限制。",
        recovery: "请缩短正文后重新生成预览。",
        retryable: false,
      },
      ok: false,
    });
    expect(captured.machineFrames).toEqual([`DXC_RESULT ${captured.stdout.join("").trim()}\n`]);
    expect(captured.stderr).toEqual([]);
    expect(captured.exitCode()).toBe(1);
  });

  it.each([
    ["auth", "start"],
    ["wechat", "bind"],
    ["subscription", "buy"],
  ])("rejects hosted commands %s %s without connecting", async (first, second) => {
    const captured = capturedCli();
    await runCli(["node", "dxc-self-hosted", first, second, "--json"], captured.context);
    expect(captured.exitCode()).toBe(1);
    expect(JSON.parse(captured.stdout.join(""))).toMatchObject({ ok: false });
  });

  it("frames a failed JSON result independently from stderr progress", async () => {
    const captured = capturedCli();

    await runCli(["node", "dxc", "workflow", "advance", "--json"], captured.context);

    const result = parseJson(captured.stdout.join("")) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(captured.machineFrames).toEqual([`DXC_RESULT ${captured.stdout.join("").trim()}\n`]);
  });

  it.each(["v22.16.0", "v22.22.1", "v24.0.0", "v26.0.0"])(
    "runs doctor successfully on Node.js %s",
    async (nodeVersion) => {
      const captured = capturedCli(nodeVersion);

      await runCli(["node", "dxc", "doctor", "--runtime-only", "--json"], captured.context);

      const result: DoctorResult = doctorResultSchema.parse(parseJson(captured.stdout.join("")));
      expect(result.ok).toBe(true);
      expect(result.data.checks).toHaveLength(2);
      expect(captured.stderr).toEqual([]);
      expect(captured.exitCode()).toBe(0);
    },
  );

  it.each(["v22.13.0", "v22.15.0", "v23.11.1"])(
    "rejects Node.js %s without the supported FTS5 runtime contract",
    async (nodeVersion) => {
      const captured = capturedCli(nodeVersion);

      await runCli(["node", "dxc", "doctor", "--runtime-only", "--json"], captured.context);

      const result: DoctorResult = doctorResultSchema.parse(parseJson(captured.stdout.join("")));
      expect(result.ok).toBe(false);
      expect(result.data.checks[0]?.message).toBe("Node.js 22.16+ or 24+ is required");
      expect(captured.exitCode()).toBe(1);
    },
  );

  it("rejects a supported Node.js version whose SQLite build lacks FTS5", async () => {
    const result = await runDoctor({
      currentDirectory: process.cwd(),
      nodeVersion: "v22.16.0",
      sqliteFts5Available: false,
    });

    expect(result.ok).toBe(false);
    expect(result.data.checks[0]?.message).toBe(
      "Node.js SQLite FTS5 with trigram support is required",
    );
  });

  it("fails doctor without leaking a local path on an unsupported runtime", async () => {
    const captured = capturedCli("v21.7.0");

    await runCli(["node", "dxc", "doctor", "--runtime-only", "--json"], captured.context);

    const output = captured.stdout.join("");
    const result: DoctorResult = doctorResultSchema.parse(parseJson(output));
    expect(result.ok).toBe(false);
    expect(output).not.toContain(process.cwd());
    expect(captured.exitCode()).toBe(1);
  });

  it("uses one portable package entry for POSIX and Windows shims", () => {
    expect(cliPackage.engines.node).toBe(">=22.16.0 <23 || >=24.0.0");
    const entry = cliPackage.bin["dxc-self-hosted"];

    expect(path.posix.normalize(entry)).toBe("dist/self-host.js");
    expect(path.win32.normalize(entry)).toBe("dist\\self-host.js");
  });

  it("executes the compiled package entry", () => {
    const entry = fileURLToPath(new URL("../dist/self-host.js", import.meta.url));
    const execution = spawnSync(process.execPath, [entry, "version", "--json"], {
      encoding: "utf8",
    });

    expect(execution.status).toBe(0);
    expect(execution.stderr).toBe(`DXC_RESULT ${execution.stdout.trim()}\n`);
    versionResultSchema.parse(parseJson(execution.stdout));
  });
});
