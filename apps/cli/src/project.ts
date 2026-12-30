import { randomUUID } from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";

import {
  CONTENT_WORKFLOW_ID,
  contentProjectIndexSchema,
  contentProjectManifestSchema,
  contentProjectRelinkResultSchema,
  type ContentProjectArtifactPaths,
  type ContentProjectIndex,
  type ContentProjectIndexEntry,
  type ContentProjectManifest,
  type ContentProjectRelinkResult,
} from "@dxc/contracts";

import {
  LocalStateError,
  localIoErrorCode,
  localPermissionDenied,
  ensurePrivateDirectory,
  readPrivateFile,
  withLocalWrites,
  writePrivateJson,
} from "./local-state.js";
import { resolveUserPath } from "./user-path.js";

const MANIFEST_NAME = "dxc.project.json";
const MANIFEST_MAXIMUM_BYTES = 32 * 1024;
const PROJECT_INDEX_MAXIMUM_BYTES = 512 * 1024;
const PROJECT_INDEX_RELATIVE_PATH = ".dxc-self-hosted/content-projects.json";
const DEFAULT_PROJECTS_RELATIVE_PATH = ".dxc-self-hosted/projects";

const DEFAULT_ARTIFACT_PATHS = {
  article: "artifacts/04-article.md",
  brief: "artifacts/02-brief.md",
  delivery: "artifacts/08-delivery.md",
  outline: "artifacts/03-outline.md",
  "quality-review": "artifacts/07-quality-review.md",
  research: "artifacts/01-research.md",
  titles: "artifacts/05-titles.md",
  "visual-plan": "artifacts/06-visual-plan.md",
} satisfies ContentProjectArtifactPaths;

type ProjectErrorCode =
  | "DXC_PROJECT_BUSY"
  | "DXC_PROJECT_EXISTS"
  | "DXC_PROJECT_INVALID"
  | "DXC_PROJECT_IO_FAILED"
  | "DXC_PROJECT_NOT_FOUND";

export class ProjectCliError extends Error {
  constructor(
    readonly code: ProjectErrorCode,
    message: string,
    readonly fields: Readonly<{
      actual?: string;
      candidates?: readonly string[];
      expected?: string;
      field?: string;
      recovery: string;
      retryable?: boolean;
    }> = { recovery: "请按当前项目 Skill 的恢复动作重试。" },
  ) {
    super(message);
    this.name = "ProjectCliError";
  }
}

export interface ProjectCliDependencies {
  readonly currentDirectory: string;
  readonly homeDirectory: string;
  readonly now?: () => Date;
  readonly randomUUID?: () => string;
}

export interface ContentProjectLocation {
  readonly directory: string;
  readonly manifest: ContentProjectManifest;
}

export interface ProjectInitializeResult {
  readonly data: {
    readonly directory: string;
    readonly manifest: ContentProjectManifest;
  };
}

export interface ProjectInitialFile {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

async function checkInitialTarget(directory: string, relativePath: string): Promise<void> {
  const segments = relativePath.split("/");
  if (
    path.isAbsolute(relativePath) ||
    relativePath.includes("\\") ||
    segments.some((part) => part === ".." || part === "." || part.length === 0) ||
    relativePath === MANIFEST_NAME
  ) {
    throw new ProjectCliError("DXC_PROJECT_INVALID", "初始文章文件位置不合法。");
  }
  let current = directory;
  for (const segment of ["", ...segments]) {
    if (segment !== "") current = path.join(current, segment);
    try {
      const stat = await lstat(current);
      if (current === path.join(directory, relativePath)) {
        throw new ProjectCliError("DXC_PROJECT_EXISTS", "目标位置已有内容，未覆盖用户文件。");
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new ProjectCliError("DXC_PROJECT_INVALID", "文章目录包含不安全的位置。");
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
}

export interface IndexedContentProject {
  readonly entry: ContentProjectIndexEntry;
  readonly unavailableReason?:
    "project-directory-missing" | "project-invalid" | "project-unreadable";
  readonly location?: ContentProjectLocation;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

function indexPath(homeDirectory: string): string {
  return path.join(homeDirectory, PROJECT_INDEX_RELATIVE_PATH);
}

async function readManifest(directory: string): Promise<ContentProjectManifest> {
  try {
    const source = await readPrivateFile(
      path.join(directory, MANIFEST_NAME),
      MANIFEST_MAXIMUM_BYTES,
    );
    const parsed = contentProjectManifestSchema.safeParse(JSON.parse(source) as unknown);
    if (!parsed.success) {
      throw new ProjectCliError("DXC_PROJECT_INVALID", "项目文件 dxc.project.json 已损坏。");
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof ProjectCliError) {
      throw error;
    }
    if (error instanceof LocalStateError && error.failure === "missing") {
      throw new ProjectCliError("DXC_PROJECT_NOT_FOUND", "没有找到内容项目。");
    }
    throw new ProjectCliError("DXC_PROJECT_IO_FAILED", "无法读取内容项目。");
  }
}

async function readIndex(homeDirectory: string): Promise<ContentProjectIndex> {
  try {
    const source = await readPrivateFile(indexPath(homeDirectory), PROJECT_INDEX_MAXIMUM_BYTES);
    const parsed = contentProjectIndexSchema.safeParse(JSON.parse(source) as unknown);
    if (!parsed.success) {
      throw new ProjectCliError("DXC_PROJECT_INVALID", "本地项目列表已损坏。");
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof LocalStateError && error.failure === "missing") {
      return { projects: [], schemaVersion: "1" };
    }
    if (error instanceof ProjectCliError) {
      throw error;
    }
    throw new ProjectCliError("DXC_PROJECT_IO_FAILED", "无法读取本地项目列表。");
  }
}

export class ProjectCli {
  readonly #currentDirectory: string;
  readonly #homeDirectory: string;
  readonly #now: () => Date;
  readonly #randomUUID: () => string;

  constructor(dependencies: ProjectCliDependencies) {
    this.#currentDirectory = dependencies.currentDirectory;
    this.#homeDirectory = dependencies.homeDirectory;
    this.#now = dependencies.now ?? (() => new Date());
    this.#randomUUID = dependencies.randomUUID ?? randomUUID;
  }

  async #rememberLocked(directory: string, manifest: ContentProjectManifest): Promise<void> {
    const target = indexPath(this.#homeDirectory);
    const index = await readIndex(this.#homeDirectory);
    const entry: ContentProjectIndexEntry = {
      directory,
      projectId: manifest.projectId,
      title: manifest.title,
      updatedAt: this.#now().toISOString(),
    };
    const projects = [
      entry,
      ...index.projects.filter(
        (project) => project.projectId !== entry.projectId && project.directory !== entry.directory,
      ),
    ].slice(0, 1_000);
    await writePrivateJson(target, { projects, schemaVersion: "1" });
  }

  async initialize(
    directoryInput: string | undefined,
    title: string,
    initialFilesInput:
      | readonly ProjectInitialFile[]
      | ((manifest: ContentProjectManifest) => readonly ProjectInitialFile[]) = [],
  ): Promise<ProjectInitializeResult> {
    const projectId = this.#randomUUID();
    const directory =
      directoryInput === undefined
        ? path.join(this.#homeDirectory, DEFAULT_PROJECTS_RELATIVE_PATH, projectId)
        : resolveUserPath({
            currentDirectory: this.#currentDirectory,
            homeDirectory: this.#homeDirectory,
            input: directoryInput,
          });
    const manifestTarget = path.join(directory, MANIFEST_NAME);
    const parsed = contentProjectManifestSchema.safeParse({
      artifacts: DEFAULT_ARTIFACT_PATHS,
      assetsDirectory: "assets",
      createdAt: this.#now().toISOString(),
      projectId,
      schemaVersion: "1",
      title,
      workflowId: CONTENT_WORKFLOW_ID,
    });
    if (!parsed.success) {
      throw new ProjectCliError("DXC_PROJECT_INVALID", "项目标题或目录不合法。");
    }
    const initialFiles =
      typeof initialFilesInput === "function" ? initialFilesInput(parsed.data) : initialFilesInput;

    const target = indexPath(this.#homeDirectory);
    await withLocalWrites([target], async () => {
      const initialPaths = new Set<string>();
      for (const file of initialFiles) {
        if (initialPaths.has(file.relativePath))
          throw new ProjectCliError("DXC_PROJECT_INVALID", "初始文件位置重复。");
        initialPaths.add(file.relativePath);
        await checkInitialTarget(directory, file.relativePath);
      }
      try {
        await lstat(manifestTarget);
        throw new ProjectCliError("DXC_PROJECT_EXISTS", "该目录已经是 DxC 内容项目。");
      } catch (error) {
        if (error instanceof ProjectCliError) {
          throw error;
        }
        if (errorCode(error) !== "ENOENT") {
          throw new ProjectCliError("DXC_PROJECT_IO_FAILED", "无法检查项目目录。");
        }
      }

      let manifestWritten = false;
      let field = "project-files";
      const createdFiles: Array<{ target: string; ino: number; dev: number }> = [];
      try {
        if (directoryInput === undefined) {
          await ensurePrivateDirectory(directory);
          await ensurePrivateDirectory(path.join(directory, "artifacts"));
          await ensurePrivateDirectory(path.join(directory, parsed.data.assetsDirectory));
        } else {
          await mkdir(path.join(directory, "artifacts"), { recursive: true });
          await mkdir(path.join(directory, parsed.data.assetsDirectory), { recursive: true });
        }
        for (const file of initialFiles) {
          // Recheck after directory creation; never follow a user-supplied symlink.
          await checkInitialTarget(directory, file.relativePath);
          let parent = directory;
          for (const segment of file.relativePath.split("/").slice(0, -1)) {
            parent = path.join(parent, segment);
            await mkdir(parent, { mode: 0o700, recursive: true });
            const stat = await lstat(parent);
            if (!stat.isDirectory() || stat.isSymbolicLink())
              throw new ProjectCliError("DXC_PROJECT_INVALID", "初始文件父目录不安全。");
          }
          const fileTarget = path.join(directory, file.relativePath);
          const handle = await open(
            fileTarget,
            fileConstants.O_WRONLY |
              fileConstants.O_CREAT |
              fileConstants.O_EXCL |
              fileConstants.O_NOFOLLOW,
            0o600,
          );
          try {
            const stat = await handle.stat();
            createdFiles.push({ target: fileTarget, ino: stat.ino, dev: stat.dev });
            await handle.writeFile(file.bytes);
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
        field = "project-manifest";
        await writePrivateJson(manifestTarget, parsed.data);
        manifestWritten = true;
        field = "project-index";
        await this.#rememberLocked(directory, parsed.data);
      } catch (error) {
        const code = localIoErrorCode(error);
        const outcomeUnknown = code === "CODEBUDDY_BROKER_OUTCOME_UNKNOWN";
        // The host may have completed a rename before its response was lost.
        if (!outcomeUnknown) {
          if (manifestWritten) {
            await unlink(manifestTarget).catch(() => undefined);
          }
          for (const file of createdFiles) {
            const stat = await lstat(file.target).catch(() => undefined);
            if (stat?.ino === file.ino && stat.dev === file.dev)
              await unlink(file.target).catch(() => undefined);
          }
        }
        if (error instanceof ProjectCliError) {
          throw error;
        }
        const permissionDenied = localPermissionDenied(error);
        throw new ProjectCliError("DXC_PROJECT_IO_FAILED", "无法创建内容项目。", {
          actual: code ?? (permissionDenied ? "permission-denied" : "io"),
          field,
          recovery: outcomeUnknown
            ? "宿主文件操作结果未知，已保留现有项目文件。请停止写入并报告此错误；先只读核实项目状态，不自动重试或更换保存位置。"
            : permissionDenied
              ? "当前执行环境拒绝写入项目文件。请通过宿主权限机制授权目标目录；保留原始文章，权限问题解决后由用户明确要求继续。"
              : code?.startsWith("CODEBUDDY_BROKER_")
                ? "宿主文件访问服务未能完成请求。请保留原始文章并检查宿主运行状态；查明原因后由用户明确要求继续，不自动重试。"
                : "项目文件写入未完成。请保留原始文章并检查目标目录与磁盘状态；查明原因后由用户明确要求继续。",
          retryable: false,
        });
      }
    }).catch((error: unknown) => {
      if (error instanceof LocalStateError && error.failure === "busy") {
        throw new ProjectCliError("DXC_PROJECT_BUSY", "本地项目索引正在更新。", {
          recovery: "项目尚未创建；请等待当前项目动作完成后重试同一操作。",
          retryable: true,
        });
      }
      throw error;
    });

    return { data: { directory, manifest: parsed.data } };
  }

  async locateByProjectId(projectIdInput: string): Promise<ContentProjectLocation> {
    const projectId = projectIdInput.trim().toLocaleLowerCase("en-US");
    const index = await readIndex(this.#homeDirectory);
    const entry = index.projects.find(
      (candidate) => candidate.projectId.toLocaleLowerCase("en-US") === projectId,
    );
    if (entry === undefined) {
      throw new ProjectCliError("DXC_PROJECT_NOT_FOUND", "没有找到指定的内容项目。");
    }
    const manifest = await readManifest(entry.directory);
    if (manifest.projectId !== entry.projectId) {
      throw new ProjectCliError("DXC_PROJECT_INVALID", "本地项目登记与项目文件不一致。");
    }
    return { directory: entry.directory, manifest };
  }

  async locate(directoryInput?: string): Promise<ContentProjectLocation> {
    if (directoryInput !== undefined) {
      const directory = resolveUserPath({
        currentDirectory: this.#currentDirectory,
        homeDirectory: this.#homeDirectory,
        input: directoryInput,
      });
      return { directory, manifest: await readManifest(directory) };
    }

    let directory = path.resolve(this.#currentDirectory);
    while (true) {
      try {
        return { directory, manifest: await readManifest(directory) };
      } catch (error) {
        if (!(error instanceof ProjectCliError) || error.code !== "DXC_PROJECT_NOT_FOUND") {
          throw error;
        }
      }
      const parent = path.dirname(directory);
      if (parent === directory) {
        throw new ProjectCliError("DXC_PROJECT_NOT_FOUND", "当前目录中没有 DxC 内容项目。");
      }
      directory = parent;
    }
  }

  async relink(
    projectIdInput: string,
    directoryInput: string,
  ): Promise<ContentProjectRelinkResult> {
    const projectId = projectIdInput.trim().toLocaleLowerCase("en-US");
    const directory = resolveUserPath({
      currentDirectory: this.#currentDirectory,
      homeDirectory: this.#homeDirectory,
      input: directoryInput,
    });
    const manifest = await readManifest(directory);
    if (manifest.projectId.toLocaleLowerCase("en-US") !== projectId) {
      throw new ProjectCliError("DXC_PROJECT_INVALID", "所选位置不属于该项目 ID。", {
        actual: manifest.projectId,
        expected: projectId,
        field: "project",
        recovery: "请让用户重新选择与该项目 ID 对应的项目位置。",
      });
    }
    const target = indexPath(this.#homeDirectory);
    return withLocalWrites([target], async () => {
      const index = await readIndex(this.#homeDirectory);
      const existing = index.projects.find(
        (entry) => entry.projectId.toLocaleLowerCase("en-US") === projectId,
      );
      if (existing === undefined) {
        throw new ProjectCliError("DXC_PROJECT_NOT_FOUND", "本地项目列表中没有该项目 ID。", {
          actual: projectId,
          field: "project",
          recovery: "请重新列出项目并使用当前返回的项目 ID。",
        });
      }
      const updatedAt = this.#now().toISOString();
      await writePrivateJson(target, {
        projects: index.projects.map((entry) =>
          entry.projectId === existing.projectId
            ? { directory, projectId: manifest.projectId, title: manifest.title, updatedAt }
            : entry,
        ),
        schemaVersion: "1",
      });
      return contentProjectRelinkResultSchema.parse({
        command: "project.relink",
        data: { projectId: manifest.projectId, title: manifest.title, updatedAt },
        ok: true,
      });
    }).catch((error: unknown) => {
      if (error instanceof LocalStateError && error.failure === "busy") {
        throw new ProjectCliError("DXC_PROJECT_BUSY", "本地项目索引正在更新。", {
          recovery: "请等待当前项目动作完成后重试同一操作。",
          retryable: true,
        });
      }
      throw error;
    });
  }

  async find(query?: string, directoryInput?: string): Promise<readonly ContentProjectLocation[]> {
    if (directoryInput !== undefined) {
      return [await this.locate(directoryInput)];
    }
    if (query === undefined || query.trim().length === 0) {
      try {
        return [await this.locate()];
      } catch (error) {
        if (!(error instanceof ProjectCliError) || error.code !== "DXC_PROJECT_NOT_FOUND") {
          throw error;
        }
      }
    }

    const normalized = query?.trim().toLocaleLowerCase("zh-CN");
    const index = await readIndex(this.#homeDirectory);
    const candidates = index.projects.filter(
      (project) =>
        normalized === undefined ||
        project.projectId.toLocaleLowerCase("zh-CN").includes(normalized) ||
        project.title.toLocaleLowerCase("zh-CN").includes(normalized),
    );
    const locations: ContentProjectLocation[] = [];
    for (const candidate of candidates) {
      try {
        const manifest = await readManifest(candidate.directory);
        if (manifest.projectId === candidate.projectId) {
          locations.push({ directory: candidate.directory, manifest });
        }
      } catch (error) {
        if (!(error instanceof ProjectCliError)) {
          throw error;
        }
      }
    }
    return locations;
  }

  async list(): Promise<readonly IndexedContentProject[]> {
    const index = await readIndex(this.#homeDirectory);
    const projects: IndexedContentProject[] = [];
    for (const entry of index.projects) {
      try {
        const manifest = await readManifest(entry.directory);
        projects.push({
          entry,
          ...(manifest.projectId === entry.projectId
            ? { location: { directory: entry.directory, manifest } }
            : {}),
        });
      } catch (error) {
        if (!(error instanceof ProjectCliError)) {
          throw error;
        }
        projects.push({
          entry,
          unavailableReason:
            error.code === "DXC_PROJECT_NOT_FOUND"
              ? "project-directory-missing"
              : error.code === "DXC_PROJECT_INVALID"
                ? "project-invalid"
                : "project-unreadable",
        });
      }
    }
    return projects;
  }
}
