import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { contentWorkflowErrorResultSchema } from "@dxc/contracts";
import { describe, expect, it, vi } from "vitest";

import { runCli } from "../src/program.js";
import { ProjectCli } from "../src/project.js";

vi.mock("node:fs/promises", { spy: true });

describe("workflow start project failures", () => {
  it.each(["project-manifest", "project-index"])(
    "preserves files when the host commits %s but loses the response",
    async (field) => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dxc-host-unknown-")));
      const directory = path.join(root, "project");
      const homeDirectory = path.join(root, "home");
      const { rename: originalRename } = await vi.importActual<typeof fs>("node:fs/promises");
      const target =
        field === "project-manifest"
          ? path.join(directory, "dxc.project.json")
          : path.join(homeDirectory, ".dxc-self-hosted/content-projects.json");
      const rename = vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
        await originalRename(...args);
        if (args[1] === target)
          throw Object.assign(new Error("private host response"), {
            code: "CODEBUDDY_BROKER_OUTCOME_UNKNOWN",
          });
      });
      try {
        const projects = new ProjectCli({ currentDirectory: root, homeDirectory });
        await expect(
          projects.initialize(directory, "文章", [
            { relativePath: "artifacts/04-article.md", bytes: Buffer.from("保留已写入内容") },
          ]),
        ).rejects.toMatchObject({
          code: "DXC_PROJECT_IO_FAILED",
          fields: { field, actual: "CODEBUDDY_BROKER_OUTCOME_UNKNOWN", retryable: false },
        });
        await expect(fs.access(path.join(directory, "dxc.project.json"))).resolves.toBeUndefined();
        expect(await fs.readFile(path.join(directory, "artifacts/04-article.md"), "utf8")).toBe(
          "保留已写入内容",
        );
        expect(await projects.list()).toHaveLength(field === "project-index" ? 1 : 0);
      } finally {
        rename.mockRestore();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["BUSY", "EXISTS", "INVALID", "IO_FAILED"])(
    "accepts the existing project %s error contract",
    (suffix) => {
      expect(
        contentWorkflowErrorResultSchema.safeParse({
          command: "workflow.start",
          error: {
            code: `DXC_PROJECT_${suffix}`,
            message: "项目操作失败。",
            recovery: "保留输入并停止当前操作。",
            retryable: false,
          },
          ok: false,
        }).success,
      ).toBe(true);
    },
  );

  it.each([
    ...["EPERM", "EACCES", "EROFS", "EIO", "EXISTS"].map((failure) => [failure, "project-files"]),
    ...["CODEBUDDY_BROKER_DENY", "CODEBUDDY_BROKER_OUTCOME_UNKNOWN"].flatMap((failure) =>
      ["project-files", "project-manifest", "project-index"].map((field) => [failure, field]),
    ),
  ])(
    "preserves %s at %s without replacing it with a serialization ZodError",
    async (failure, field) => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dxc-start-error-")));
      const directory = path.join(root, "Mobile Documents", "公众号写作");
      const homeDirectory = path.join(root, "home");
      const source = path.join(root, "article.md");
      const original =
        "---\nauthor: 作者\nwechat_digest: 自定义摘要\n---\n# 已有文章\n\n正文保持原样。\n";
      const stdout: string[] = [];
      const stderr: string[] = [];
      const frames: string[] = [];
      let exitCode = 0;
      const context = {
        currentDirectory: root,
        homeDirectory,
        nodeVersion: process.version,
        writeStdout: (value: string) => {
          stdout.push(value);
        },
        writeStderr: (value: string) => {
          stderr.push(value);
        },
        writeMachineFrame: (value: string) => {
          frames.push(value);
        },
        setExitCode: (value: number) => {
          exitCode = value;
        },
      };
      const { open: originalOpen } = await vi.importActual<typeof fs>("node:fs/promises");
      let open;
      let rename;
      try {
        await fs.writeFile(source, original);
        await runCli(["node", "dxc", "workflow", "inspect", "--source", source, "--json"], context);
        expect(exitCode, stdout.join("")).toBe(0);
        const inspected = JSON.parse(stdout.join("")) as { data: { sourceSha256: string } };
        stdout.length = stderr.length = frames.length = 0;
        if (failure === "EXISTS") {
          await fs.mkdir(path.join(directory, ".dxc"), { recursive: true });
          await fs.writeFile(path.join(directory, ".dxc/source-article.md"), "原有内容");
        } else if (field === "project-files") {
          open = vi.spyOn(fs, "open").mockImplementation((...args) => {
            if (args[0] === path.join(directory, ".dxc/source-article.md")) {
              return Promise.reject(
                Object.assign(new Error("secret path must not escape"), { code: failure }),
              );
            }
            return originalOpen(...args);
          });
        } else {
          const { rename: originalRename } = await vi.importActual<typeof fs>("node:fs/promises");
          rename = vi.spyOn(fs, "rename").mockImplementation((...args) => {
            const target =
              field === "project-manifest"
                ? path.join(directory, "dxc.project.json")
                : path.join(homeDirectory, ".dxc-self-hosted/content-projects.json");
            if (args[1] === target)
              return Promise.reject(
                Object.assign(new Error("secret path must not escape"), { code: failure }),
              );
            return originalRename(...args);
          });
        }
        await runCli(
          [
            "node",
            "dxc",
            "workflow",
            "start",
            "--source",
            source,
            "--source-sha256",
            inspected.data.sourceSha256,
            "--from",
            "article",
            "--directory",
            directory,
            "--json",
          ],
          context,
        );
        expect(exitCode).toBe(1);
        expect(stdout).toHaveLength(1);
        expect(frames).toEqual([`DXC_RESULT ${stdout[0]!}`]);
        expect(stderr).toEqual([]);
        const result = contentWorkflowErrorResultSchema.parse(JSON.parse(stdout[0]!));
        expect(result.error).toMatchObject({
          code: failure === "EXISTS" ? "DXC_PROJECT_EXISTS" : "DXC_PROJECT_IO_FAILED",
          ...(failure === "EXISTS" ? {} : { actual: failure, field, retryable: false }),
        });
        if (failure === "CODEBUDDY_BROKER_DENY")
          expect(result.error.recovery).toContain("宿主权限机制");
        if (failure === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN")
          expect(result.error.recovery).toContain("结果未知");
        expect(stdout.join("")).not.toContain("secret path");
        expect(await fs.readFile(source, "utf8")).toBe(original);
        expect(await new ProjectCli({ currentDirectory: root, homeDirectory }).list()).toEqual([]);
        if (failure === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN" && field === "project-index") {
          await expect(
            fs.access(path.join(directory, "dxc.project.json")),
          ).resolves.toBeUndefined();
          expect(
            await fs.readFile(path.join(directory, "artifacts/04-article.md"), "utf8"),
          ).toContain("正文保持原样");
        } else {
          await expect(fs.access(path.join(directory, "dxc.project.json"))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        if (failure === "EXISTS") {
          expect(await fs.readFile(path.join(directory, ".dxc/source-article.md"), "utf8")).toBe(
            "原有内容",
          );
        }
      } finally {
        open?.mockRestore();
        rename?.mockRestore();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});
