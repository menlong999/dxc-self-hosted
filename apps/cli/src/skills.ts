import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import cliPackage from "../package.json" with { type: "json" };

import { resolveUserPath } from "./user-path.js";

const OFFICIAL_SKILLS = [
  "dxc-content-workflow",
  "dxc-research",
  "dxc-content-brief",
  "dxc-article-outline",
  "dxc-article-write",
  "dxc-title-write",
  "dxc-visual-plan",
  "dxc-content-review",
  "dxc-wechat-publisher",
  "dxc-project-overview",
  "dxc-profile",
  "dxc-memory",
  "dxc-knowledge",
  "dxc-quote-curator",
] as const;
const SKILL_INSTALLATION_MANIFEST = ".dxc-self-hosted-installation.json";
const SKILL_PROVENANCE_MARKER = ".dxc-self-hosted-skill.json";

interface SkillProvenance {
  readonly contentHash: string;
  readonly name: string;
  readonly skillSetVersion: string;
}

interface SkillInstallationManifest {
  readonly aggregateHash: string;
  readonly installerCliVersion: string;
  readonly officialSkillCount: number;
  readonly skillSetVersion: string;
  readonly skills: readonly SkillProvenance[];
  readonly version: 1;
}

export const SKILL_INSTALL_TARGETS = [
  "agents",
  "codex",
  "workbuddy",
  "antigravity",
  "antigravity-cli",
  "claude",
] as const;
export type SkillInstallTarget = (typeof SKILL_INSTALL_TARGETS)[number];
export interface SkillHostEnvironment {
  readonly CODEX_HOME?: string;
  readonly CLAUDE_CONFIG_DIR?: string;
}

export interface SkillInstallOptions {
  readonly directory?: string;
  readonly force: boolean;
  readonly target?: SkillInstallTarget;
  readonly upgrade?: boolean;
}

export interface SkillInstallResult {
  readonly cliVersion: string;
  readonly cleanupWarnings: readonly string[];
  readonly conflicts: readonly SkillInstallConflict[];
  readonly directory: string;
  readonly installed: readonly string[];
  readonly skipped: readonly string[];
  readonly skillSetVersion: string;
  readonly target: SkillInstallTarget | "custom";
}

export interface SkillInstallConflict {
  readonly name: string;
  readonly reason: "legacy-dxc-skill" | "unofficial-dxc-skill";
  readonly recovery: string;
}

export class SkillInstallerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SkillInstallerError";
  }
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await lstat(directory)).isDirectory();
  } catch {
    return false;
  }
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile();
  } catch {
    return false;
  }
}

async function skillContentHash(directory: string): Promise<string> {
  const hash = createHash("sha256");
  async function visit(current: string, prefix: string): Promise<void> {
    const entries = (await readdir(current, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name, "en"),
    );
    for (const entry of entries) {
      if (prefix === "" && entry.name === SKILL_PROVENANCE_MARKER) {
        continue;
      }
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) {
        hash.update(`d:${relative}\0`);
        await visit(target, relative);
      } else if (entry.isFile()) {
        hash.update(`f:${relative}\0`);
        hash.update(await readFile(target));
        hash.update("\0");
      } else {
        throw new SkillInstallerError(
          "DXC_SKILL_SOURCE_UNSAFE",
          "Skill contains an unsupported file",
        );
      }
    }
  }
  await visit(directory, "");
  return hash.digest("hex");
}

function parsedSkillProvenance(value: unknown, name: string): SkillProvenance | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return record["name"] === name &&
    typeof record["contentHash"] === "string" &&
    /^[a-f0-9]{64}$/u.test(record["contentHash"]) &&
    typeof record["skillSetVersion"] === "string"
    ? {
        contentHash: record["contentHash"],
        name,
        skillSetVersion: record["skillSetVersion"],
      }
    : undefined;
}

async function readSkillProvenance(
  directory: string,
  name: string,
): Promise<SkillProvenance | undefined> {
  try {
    return parsedSkillProvenance(
      JSON.parse(await readFile(path.join(directory, SKILL_PROVENANCE_MARKER), "utf8")) as unknown,
      name,
    );
  } catch {
    return undefined;
  }
}

async function installedSkillProvenance(targetRoot: string): Promise<readonly SkillProvenance[]> {
  const skills: SkillProvenance[] = [];
  for (const name of OFFICIAL_SKILLS) {
    const directory = path.join(targetRoot, name);
    if (!(await isDirectory(directory))) {
      continue;
    }
    const marker = await readSkillProvenance(directory, name);
    const actualHash = await skillContentHash(directory);
    skills.push({
      contentHash: actualHash,
      name,
      skillSetVersion:
        marker?.contentHash === actualHash ? marker.skillSetVersion : "unknown-or-modified",
    });
  }
  return skills;
}

export async function writeSkillProvenance(directory: string, name: string): Promise<void> {
  const contentHash = await skillContentHash(directory);
  await writeFile(
    path.join(directory, SKILL_PROVENANCE_MARKER),
    `${JSON.stringify({ contentHash, name, skillSetVersion: cliPackage.version })}\n`,
    { mode: 0o600 },
  );
}

export async function writeInstallationManifest(
  targetRoot: string,
): Promise<SkillInstallationManifest> {
  const skills = await installedSkillProvenance(targetRoot);
  const completeCurrentSet =
    skills.length === OFFICIAL_SKILLS.length &&
    skills.every((skill) => skill.skillSetVersion === cliPackage.version);
  const skillSetVersion = completeCurrentSet ? cliPackage.version : "mixed-or-unverified";
  const aggregateHash = createHash("sha256").update(JSON.stringify(skills)).digest("hex");
  const manifest: SkillInstallationManifest = {
    aggregateHash,
    installerCliVersion: cliPackage.version,
    officialSkillCount: OFFICIAL_SKILLS.length,
    skillSetVersion,
    skills,
    version: 1,
  };
  const temporary = path.join(targetRoot, `.dxc-self-hosted-installation-${process.pid}.json`);
  await writeFile(temporary, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
  await rename(temporary, path.join(targetRoot, SKILL_INSTALLATION_MANIFEST));
  return manifest;
}

function parsedInstallationManifest(value: unknown): SkillInstallationManifest | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record["version"] !== 1 ||
    typeof record["aggregateHash"] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record["aggregateHash"]) ||
    typeof record["installerCliVersion"] !== "string" ||
    typeof record["officialSkillCount"] !== "number" ||
    typeof record["skillSetVersion"] !== "string" ||
    !Array.isArray(record["skills"])
  ) {
    return undefined;
  }
  const skills = record["skills"]
    .map((entry) => {
      const name =
        typeof entry === "object" && entry !== null && !Array.isArray(entry)
          ? (entry as Record<string, unknown>)["name"]
          : undefined;
      return typeof name === "string" ? parsedSkillProvenance(entry, name) : undefined;
    })
    .filter((entry): entry is SkillProvenance => entry !== undefined);
  if (skills.length !== record["skills"].length) {
    return undefined;
  }
  return {
    aggregateHash: record["aggregateHash"],
    installerCliVersion: record["installerCliVersion"],
    officialSkillCount: record["officialSkillCount"],
    skillSetVersion: record["skillSetVersion"],
    skills,
    version: 1,
  };
}

export async function inspectSkillInstallation(targetRoot: string): Promise<boolean> {
  try {
    const manifest = parsedInstallationManifest(
      JSON.parse(
        await readFile(path.join(targetRoot, SKILL_INSTALLATION_MANIFEST), "utf8"),
      ) as unknown,
    );
    if (
      manifest === undefined ||
      manifest.installerCliVersion !== cliPackage.version ||
      manifest.skillSetVersion !== cliPackage.version ||
      manifest.officialSkillCount !== OFFICIAL_SKILLS.length ||
      manifest.skills.length !== OFFICIAL_SKILLS.length ||
      (await findConflictingSkills(targetRoot)).length > 0
    ) {
      return false;
    }
    const actualSkills = await installedSkillProvenance(targetRoot);
    const actualAggregate = createHash("sha256").update(JSON.stringify(actualSkills)).digest("hex");
    return (
      actualAggregate === manifest.aggregateHash &&
      actualSkills.every(
        (skill, index) =>
          skill.name === manifest.skills[index]?.name &&
          skill.contentHash === manifest.skills[index]?.contentHash &&
          skill.skillSetVersion === cliPackage.version,
      )
    );
  } catch {
    return false;
  }
}

export async function findSkillInstallerResidue(targetRoot: string): Promise<readonly string[]> {
  try {
    return (await readdir(targetRoot, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isDirectory() &&
          (entry.name.startsWith(".dxc-backup-") || entry.name.startsWith(".dxc-install-")),
      )
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right, "en"));
  } catch {
    return [];
  }
}

async function findConflictingSkills(targetRoot: string): Promise<readonly SkillInstallConflict[]> {
  const official = new Set<string>(OFFICIAL_SKILLS);
  const conflicts: SkillInstallConflict[] = [];
  for (const entry of await readdir(targetRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".dxc-") || official.has(entry.name)) {
      continue;
    }
    const reason =
      entry.name === "dx-content-delivery-ops"
        ? "legacy-dxc-skill"
        : entry.name.startsWith("dxc-")
          ? "unofficial-dxc-skill"
          : undefined;
    if (
      reason === undefined ||
      !(await isRegularFile(path.join(targetRoot, entry.name, "SKILL.md")))
    ) {
      continue;
    }
    conflicts.push({
      name: entry.name,
      reason,
      recovery: `确认不再需要 ${entry.name} 后，将它移出启用目录并重新加载宿主 Skill 索引。`,
    });
  }
  return conflicts.sort((left, right) => left.name.localeCompare(right.name, "en"));
}

async function findBundledSkills(): Promise<string> {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDirectory, "../skills"),
    path.resolve(moduleDirectory, "../../../skills"),
  ];
  for (const candidate of candidates) {
    if (await isDirectory(path.join(candidate, "dxc-content-workflow"))) {
      return candidate;
    }
  }
  throw new SkillInstallerError(
    "DXC_SKILLS_NOT_BUNDLED",
    "This DxC CLI package does not contain the official Skills",
  );
}

async function assertRegularSkillTree(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    const entryStat = await lstat(entryPath);
    if (entryStat.isSymbolicLink()) {
      throw new SkillInstallerError(
        "DXC_SKILL_SOURCE_UNSAFE",
        "Bundled Skill contains a symbolic link",
      );
    }
    if (entryStat.isDirectory()) {
      await assertRegularSkillTree(entryPath);
      continue;
    }
    if (!entryStat.isFile()) {
      throw new SkillInstallerError(
        "DXC_SKILL_SOURCE_UNSAFE",
        "Bundled Skill contains an unsupported file",
      );
    }
  }
}

async function renderCliInvocation(sourceRoot: string, stagedSkill: string): Promise<void> {
  const skillFile = path.join(stagedSkill, "SKILL.md");
  const skill = await readFile(skillFile, "utf8");
  const invocation = skill.includes("{{DXC_CLI_INVOCATION}}")
    ? (await readFile(path.join(sourceRoot, ".dxc-cli-invocation.template.md"), "utf8"))
        .replaceAll("{{VERSION}}", cliPackage.version)
        .trim()
    : "";
  const hostPreview =
    "当正在运行的推进调用输出 `DXC_BROWSER_EVENT` 时，仅在宿主已提供并验证右侧内置浏览器能力时打开事件携带的一次性地址；否则保持当前调用运行，由 CLI 自动降级。不要展示、复制、修改或保存事件地址。";
  const rendered = skill
    .replaceAll("{{DXC_CLI_INVOCATION}}", invocation)
    .replaceAll("{{DXC_HOST_PREVIEW}}", hostPreview);
  if (
    rendered.includes("{{DXC_CLI_INVOCATION}}") ||
    rendered.includes("{{DXC_HOST_PREVIEW}}") ||
    rendered.includes("{{VERSION}}")
  ) {
    throw new SkillInstallerError(
      "DXC_SKILL_TEMPLATE_INVALID",
      "Bundled Skill invocation template contains an unresolved placeholder",
    );
  }
  const updates = `## 自行安装的版本提醒

个人自托管版仅检查自身 npm 包。
每个新的 DxC 用户任务开始时直接调用一次 \`dxc-self-hosted update check --json\`，同一任务的阶段切换和子智能体
不重复调用。CLI 负责联网与提醒节流，宿主不读取缓存、不自行查 npm、不轮询。

仅当结构化结果 \`data.notify=true\` 时，用一句话告知当前版本和最新版本，说明可直接说“更新 DxC”，
随后继续用户原任务，不单独发确认问题，不把提醒写进文章、图片或长期记忆。没有更新或检查不可用时
安静继续；此独立检查失败不适用业务操作的失败停止规则，不重试，也不改换 CLI。

用户明确选择更新时，按个人自托管版安装说明升级 @deployxai/dxc-self-hosted，沿用原宿主目录配置。
核验 PATH、CLI 与 14 个 Skill 同版及对应 doctor 后重新加载宿主 Skill，再继续创作。
不自动升级，不强制覆盖用户修改，不在业务推进调用运行中安装或切换版本。`;
  await writeFile(skillFile, `${rendered.trimEnd()}\n\n${updates.trim()}\n`, { mode: 0o600 });
}

function defaultTargetDirectory(
  homeDirectory: string,
  target: SkillInstallTarget,
  environment: SkillHostEnvironment = {},
): string {
  const configuredHome =
    target === "codex"
      ? environment.CODEX_HOME
      : target === "claude"
        ? environment.CLAUDE_CONFIG_DIR
        : undefined;
  if (configuredHome?.trim())
    return path.join(
      resolveUserPath({ currentDirectory: homeDirectory, homeDirectory, input: configuredHome }),
      "skills",
    );
  const hostDirectory = {
    agents: ".agents",
    codex: ".codex",
    workbuddy: ".workbuddy",
    antigravity: ".gemini/config",
    "antigravity-cli": ".gemini/antigravity-cli",
    claude: ".claude",
  }[target];
  return path.join(homeDirectory, hostDirectory, "skills");
}

export function resolveSkillInstallDirectory(input: {
  readonly currentDirectory: string;
  readonly directory?: string;
  readonly homeDirectory: string;
  readonly target?: SkillInstallTarget;
  readonly hostEnvironment?: SkillHostEnvironment;
}): string | undefined {
  if (input.directory !== undefined && input.target !== undefined) {
    throw new SkillInstallerError(
      "DXC_SKILL_TARGET_CONFLICT",
      "Use either --target or --directory, not both",
    );
  }
  if (input.directory !== undefined) {
    return resolveUserPath({
      currentDirectory: input.currentDirectory,
      homeDirectory: input.homeDirectory,
      input: input.directory,
    });
  }
  return input.target === undefined
    ? undefined
    : defaultTargetDirectory(input.homeDirectory, input.target, input.hostEnvironment);
}

function resolveInstallDestination(
  homeDirectory: string,
  options: SkillInstallOptions,
  environment: SkillHostEnvironment,
): { readonly input: string; readonly target: SkillInstallResult["target"] } {
  if (options.directory !== undefined && options.target !== undefined) {
    throw new SkillInstallerError(
      "DXC_SKILL_TARGET_CONFLICT",
      "Use either --target or --directory, not both",
    );
  }
  if (options.directory !== undefined) {
    return { input: options.directory, target: "custom" };
  }
  if (options.target !== undefined) {
    return {
      input: defaultTargetDirectory(homeDirectory, options.target, environment),
      target: options.target,
    };
  }
  throw new SkillInstallerError(
    "DXC_SKILL_TARGET_REQUIRED",
    `Specify --target ${SKILL_INSTALL_TARGETS.join("|")}, or provide --directory for this host`,
  );
}

export class SkillInstaller {
  constructor(
    private readonly homeDirectory = os.homedir(),
    private readonly currentDirectory = process.cwd(),
    private readonly remove: typeof rm = rm,
    private readonly hostEnvironment: SkillHostEnvironment = {},
  ) {}

  async install(options: SkillInstallOptions): Promise<SkillInstallResult> {
    const resolvedDestination = resolveInstallDestination(
      this.homeDirectory,
      options,
      this.hostEnvironment,
    );
    const sourceRoot = await findBundledSkills();
    const targetRoot = resolveUserPath({
      currentDirectory: this.currentDirectory,
      homeDirectory: this.homeDirectory,
      input: resolvedDestination.input,
    });
    await mkdir(targetRoot, { mode: 0o700, recursive: true });
    const transactionParent = path.join(path.dirname(targetRoot), ".dxc-skill-transactions");
    await mkdir(transactionParent, { mode: 0o700, recursive: true });
    const conflicts = await findConflictingSkills(targetRoot);

    const installed: string[] = [];
    const skipped: string[] = [];
    const cleanupWarnings: string[] = [];
    for (const skill of OFFICIAL_SKILLS) {
      const source = path.join(sourceRoot, skill);
      const destination = path.join(targetRoot, skill);
      await assertRegularSkillTree(source);
      const destinationExists = await isDirectory(destination);
      if (destinationExists) {
        if (!options.force) {
          const provenance = options.upgrade
            ? await readSkillProvenance(destination, skill)
            : undefined;
          if (
            provenance === undefined ||
            provenance.contentHash !== (await skillContentHash(destination))
          ) {
            skipped.push(skill);
            continue;
          }
        }
      }

      const transactionRoot = await mkdtemp(
        path.join(transactionParent, `${path.basename(targetRoot)}-${skill}-`),
      );
      const stagedSkill = path.join(transactionRoot, "staged");
      const backup = path.join(transactionRoot, "backup");
      try {
        await cp(source, stagedSkill, {
          errorOnExist: true,
          recursive: true,
        });
        await renderCliInvocation(sourceRoot, stagedSkill);
        await writeSkillProvenance(stagedSkill, skill);
        if (destinationExists) {
          await rename(destination, backup);
        }
        await rename(stagedSkill, destination);
        installed.push(skill);
      } catch (error) {
        if (!(await isDirectory(destination)) && (await isDirectory(backup))) {
          await rename(backup, destination);
        }
        throw error;
      } finally {
        try {
          await this.remove(transactionRoot, { force: true, recursive: true });
        } catch {
          cleanupWarnings.push(`${skill}:transaction`);
        }
      }
    }

    const manifest = await writeInstallationManifest(targetRoot);

    return {
      cliVersion: cliPackage.version,
      cleanupWarnings,
      conflicts,
      directory: targetRoot,
      installed,
      skipped,
      skillSetVersion: manifest.skillSetVersion,
      target: resolvedDestination.target,
    };
  }
}
