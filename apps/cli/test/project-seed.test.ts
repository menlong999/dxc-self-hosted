import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import * as filesystem from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { ProjectCli } from "../src/project.js";

vi.mock("node:fs/promises", { spy: true });

describe("project initial files", () => {
  it("creates initial files when the host rejects nonrecursive mkdir on existing directories", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-seed-host-mkdir-"));
    const { mkdir: realMkdir } = await vi.importActual<typeof filesystem>("node:fs/promises");
    const mkdirSpy = vi.spyOn(filesystem, "mkdir").mockImplementation(async (target, options) => {
      if (typeof options !== "object" || options?.recursive !== true) {
        throw Object.assign(new Error("host wrapped EEXIST"), { code: "CODEBUDDY_BROKER_DENY" });
      }
      return realMkdir(target, options);
    });
    try {
      const projects = new ProjectCli({ currentDirectory: root, homeDirectory: root });
      const project = await projects.initialize(undefined, "文章", [
        { relativePath: "artifacts/04-article.md", bytes: Buffer.from("正文") },
        { relativePath: "assets/imported/cover.png", bytes: Buffer.from("cover") },
      ]);
      expect(
        await readFile(path.join(project.data.directory, "artifacts/04-article.md"), "utf8"),
      ).toBe("正文");
      expect(await projects.list()).toHaveLength(1);
    } finally {
      mkdirSpy.mockRestore();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("rolls back only newly written seeds when a later initial write fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-seed-rollback-"));
    try {
      const directory = path.join(root, "project");
      await mkdir(directory);
      await writeFile(path.join(directory, "keep.txt"), "用户文件");
      const projects = new ProjectCli({
        currentDirectory: root,
        homeDirectory: path.join(root, "home"),
      });
      await expect(
        projects.initialize(directory, "文章", [
          { relativePath: "assets/collision", bytes: Buffer.from("first file") },
          {
            relativePath: "assets/collision/next.png",
            bytes: Buffer.from("cannot write below a file"),
          },
        ]),
      ).rejects.toBeDefined();
      await expect(access(path.join(directory, "assets/collision"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(access(path.join(directory, "dxc.project.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(path.join(directory, "keep.txt"), "utf8")).toBe("用户文件");
      expect(await projects.list()).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not overwrite or register a project when any initial target exists", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-seed-conflict-"));
    try {
      const directory = path.join(root, "project");
      await mkdir(path.join(directory, "artifacts"), { recursive: true });
      await writeFile(path.join(directory, "artifacts/04-article.md"), "用户正在编辑");
      const projects = new ProjectCli({
        currentDirectory: root,
        homeDirectory: path.join(root, "home"),
      });
      await expect(
        projects.initialize(directory, "文章", [
          { relativePath: "artifacts/05-titles.md", bytes: Buffer.from("标题") },
          { relativePath: "artifacts/04-article.md", bytes: Buffer.from("替换") },
        ]),
      ).rejects.toMatchObject({ code: "DXC_PROJECT_EXISTS" });
      expect(await readFile(path.join(directory, "artifacts/04-article.md"), "utf8")).toBe(
        "用户正在编辑",
      );
      await expect(access(path.join(directory, "artifacts/05-titles.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await projects.list()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects traversal and symlink parents without writing outside the project", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dxc-seed-path-"));
    try {
      const directory = path.join(root, "project");
      const outside = path.join(root, "outside");
      await mkdir(directory);
      await mkdir(outside);
      await symlink(outside, path.join(directory, "assets"), "dir");
      const projects = new ProjectCli({
        currentDirectory: root,
        homeDirectory: path.join(root, "home"),
      });
      for (const relativePath of ["../escape.md", "assets/imported/escape.png"]) {
        await expect(
          projects.initialize(directory, "文章", [{ relativePath, bytes: Buffer.from("禁止") }]),
        ).rejects.toBeDefined();
      }
      await expect(access(path.join(outside, "imported/escape.png"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await projects.list()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
