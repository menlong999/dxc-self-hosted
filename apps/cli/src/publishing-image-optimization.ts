import { createHash, randomUUID } from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import sharp from "sharp";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { WechatCliError } from "./wechat-error.js";

const MAXIMUM_INPUT_BYTES = 32 * 1024 * 1024;
const INLINE_IMAGE_LIMIT = 1024 * 1024 - 1;
const INLINE_IMAGE_TARGET = 950 * 1024;
const COVER_IMAGE_LIMIT = 5 * 1024 * 1024;
const COVER_IMAGE_TARGET = 4_500 * 1024;
const VISUAL_PLAN_MAXIMUM_BYTES = 128 * 1024;
const VISUAL_PLAN_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u;

interface ImageMutation {
  readonly alphaPreserved: boolean;
  readonly afterBytes: number;
  readonly afterSha256: string;
  readonly beforeBytes: number;
  readonly beforeSha256: string;
  readonly from: string;
  readonly role: "cover" | "inline";
  readonly to: string;
}

interface DecodedImageMetadata {
  readonly format: "jpeg" | "png";
  readonly hasAlpha: boolean;
  readonly height: number;
  readonly width: number;
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeDerivativeBase(value: string): string {
  return (
    value
      .normalize("NFKC")
      .replaceAll(/[^A-Za-z0-9._-]+/gu, "-")
      .replaceAll(/^-+|-+$/gu, "")
      .slice(0, 80) || "image"
  );
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function portablePath(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    path.isAbsolute(value) ||
    value.includes("\\") ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      `${label} 必须是项目内使用 / 分隔的安全相对路径。`,
    );
  }
  return value;
}

function isWithin(target: string, directory: string): boolean {
  const relative = path.relative(directory, target);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`) && relative !== "..")
  );
}

async function regularImage(target: string): Promise<Buffer> {
  let handle;
  try {
    handle = await open(target, fileConstants.O_RDONLY | fileConstants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size <= 0 || metadata.size > MAXIMUM_INPUT_BYTES) {
      throw new Error("invalid image");
    }
    return await handle.readFile();
  } catch {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      `无法安全读取图片 ${path.basename(target)}；文件必须是小于 ${MAXIMUM_INPUT_BYTES} bytes 的普通文件。`,
    );
  } finally {
    await handle?.close();
  }
}

async function requirePreservedAlpha(bytes: Buffer): Promise<void> {
  const metadata = await sharp(bytes, {
    failOn: "error",
    limitInputPixels: 80_000_000,
  }).metadata();
  if (metadata.format !== "png" || metadata.hasAlpha !== true) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_ALPHA_LOST",
      "透明图片优化后丢失透明通道；已阻断且不会覆盖原图。",
    );
  }
}

async function decodedImageMetadata(
  source: Buffer,
  sourcePath: string,
): Promise<DecodedImageMetadata> {
  let metadata;
  try {
    metadata = await sharp(source, { failOn: "error", limitInputPixels: 80_000_000 }).metadata();
  } catch {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      "图片无法被安全解码；仅支持有效 PNG/JPEG。",
    );
  }
  const extension = path.extname(sourcePath).toLowerCase();
  const expectedFormat =
    extension === ".png"
      ? "png"
      : extension === ".jpg" || extension === ".jpeg"
        ? "jpeg"
        : undefined;
  if (
    expectedFormat === undefined ||
    metadata.format !== expectedFormat ||
    metadata.width === undefined ||
    metadata.height === undefined
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      "图片扩展名、真实格式或尺寸无效；仅支持扩展名与内容一致的 PNG/JPEG。",
    );
  }
  return {
    format: expectedFormat,
    hasAlpha: metadata.hasAlpha === true,
    height: metadata.height,
    width: metadata.width,
  };
}

async function writeExclusiveOrVerify(target: string, bytes: Buffer): Promise<boolean> {
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    const existing = await regularImage(target);
    if (sha256(existing) !== sha256(bytes)) {
      throw new WechatCliError(
        "DXC_PUBLISHING_IMAGE_OPTIMIZATION_CONFLICT",
        `优化目标 ${path.basename(target)} 已存在但内容不同；未覆盖任何文件。`,
      );
    }
    return false;
  }
}

async function safeRealPathWithin(
  target: string,
  directory: string,
  label: string,
): Promise<string> {
  const resolved = await realpath(target).catch(() => undefined);
  if (resolved === undefined || !isWithin(resolved, directory)) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      `${label} 的真实路径不在允许的项目目录内。`,
    );
  }
  return resolved;
}

async function ensureSafeOptimizedDirectory(
  assetsDirectory: string,
  realAssetsDirectory: string,
): Promise<string> {
  const optimizedDirectory = path.join(assetsDirectory, "optimized");
  await mkdir(optimizedDirectory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(optimizedDirectory).catch(() => undefined);
  if (metadata === undefined || !metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      "优化目录必须是素材目录内的普通目录，不能是符号链接。",
    );
  }
  await safeRealPathWithin(optimizedDirectory, realAssetsDirectory, "优化目录");
  return optimizedDirectory;
}

async function writePlanAtomically(
  target: string,
  expectedSource: string,
  source: string,
): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  let committed = false;
  try {
    await writeFile(temporary, source, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if ((await readFile(target, "utf8")) !== expectedSource) {
      throw new WechatCliError(
        "DXC_PUBLISHING_IMAGE_OPTIMIZATION_CONFLICT",
        "视觉计划在图片优化期间已被其他操作修改；未覆盖新内容，请重新读取后再试。",
      );
    }
    await rename(temporary, target);
    committed = true;
  } finally {
    if (!committed) {
      await rename(temporary, `${target}.aborted`).catch(() => undefined);
    }
  }
}

function candidateWidths(width: number): readonly number[] {
  return [...new Set([width, 2400, 2000, 1600, 1280, 1080, 900, 720])]
    .filter((candidate) => candidate > 0 && candidate <= width)
    .sort((left, right) => right - left);
}

async function optimizedImage(
  source: Buffer,
  targetBytes: number,
  metadata: DecodedImageMetadata,
): Promise<{
  readonly alphaPreserved: boolean;
  readonly bytes: Buffer;
  readonly extension: string;
}> {
  const hasAlpha = metadata.hasAlpha;
  for (const width of candidateWidths(metadata.width)) {
    if (hasAlpha) {
      const lossless = await sharp(source, { failOn: "error", limitInputPixels: 80_000_000 })
        .rotate()
        .resize({ fit: "inside", width, withoutEnlargement: true })
        .png({ compressionLevel: 9, effort: 10 })
        .toBuffer();
      if (lossless.byteLength <= targetBytes) {
        await requirePreservedAlpha(lossless);
        return { alphaPreserved: true, bytes: lossless, extension: ".png" };
      }
      for (const colours of [256, 192, 128, 96, 64]) {
        const quantized = await sharp(source, {
          failOn: "error",
          limitInputPixels: 80_000_000,
        })
          .rotate()
          .resize({ fit: "inside", width, withoutEnlargement: true })
          .png({ colours, compressionLevel: 9, effort: 10, palette: true })
          .toBuffer();
        if (quantized.byteLength <= targetBytes) {
          await requirePreservedAlpha(quantized);
          return { alphaPreserved: true, bytes: quantized, extension: ".png" };
        }
      }
      continue;
    }
    for (const quality of [88, 82, 76, 70, 64, 58]) {
      const jpeg = await sharp(source, { failOn: "error", limitInputPixels: 80_000_000 })
        .rotate()
        .resize({ fit: "inside", width, withoutEnlargement: true })
        .jpeg({ chromaSubsampling: "4:4:4", mozjpeg: true, progressive: true, quality })
        .toBuffer();
      if (jpeg.byteLength <= targetBytes) {
        return { alphaPreserved: true, bytes: jpeg, extension: ".jpg" };
      }
    }
  }
  throw new WechatCliError(
    "DXC_PUBLISHING_IMAGE_OPTIMIZATION_LIMIT_UNREACHABLE",
    `无法在不丢失透明通道或低于最小尺寸策略的前提下压到 ${targetBytes} bytes；请更换或裁剪图片。`,
  );
}

export async function optimizePublishingImages(input: {
  readonly projectDirectory: string;
  readonly visualPlanFile: string;
}): Promise<{
  readonly command: "wechat.draft.optimize-images";
  readonly data: {
    readonly mutations: readonly ImageMutation[];
    readonly unchangedCount: number;
    readonly visualPlanPath: string;
  };
  readonly ok: true;
}> {
  const projectDirectory = path.resolve(input.projectDirectory);
  const visualPlanPath = path.resolve(input.visualPlanFile);
  if (!isWithin(visualPlanPath, projectDirectory)) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      "视觉计划必须位于当前内容项目内。",
    );
  }
  const projectMetadata = await lstat(projectDirectory).catch(() => undefined);
  const visualPlanMetadata = await lstat(visualPlanPath).catch(() => undefined);
  if (
    projectMetadata === undefined ||
    !projectMetadata.isDirectory() ||
    projectMetadata.isSymbolicLink() ||
    visualPlanMetadata === undefined ||
    !visualPlanMetadata.isFile() ||
    visualPlanMetadata.isSymbolicLink() ||
    visualPlanMetadata.size > VISUAL_PLAN_MAXIMUM_BYTES
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      "内容项目和视觉计划必须是非符号链接的普通目录与文件。",
    );
  }
  const realProjectDirectory = await realpath(projectDirectory);
  await safeRealPathWithin(visualPlanPath, realProjectDirectory, "视觉计划");
  const source = await readFile(visualPlanPath, "utf8").catch(() => "");
  if (Buffer.byteLength(source, "utf8") > VISUAL_PLAN_MAXIMUM_BYTES) {
    throw new WechatCliError("DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID");
  }
  const match = VISUAL_PLAN_FRONTMATTER.exec(source);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new WechatCliError("DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID");
  }
  let frontmatter: Record<string, unknown> | undefined;
  try {
    frontmatter = recordValue(parseYaml(match[1], { maxAliasCount: 10, uniqueKeys: true }));
  } catch {
    throw new WechatCliError("DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID");
  }
  if (frontmatter === undefined) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      "视觉计划的 YAML 头无法读取。",
    );
  }
  const assetsRelative =
    frontmatter["assetsDirectory"] === undefined
      ? "assets"
      : portablePath(frontmatter["assetsDirectory"], "assetsDirectory");
  frontmatter["assetsDirectory"] = assetsRelative;
  frontmatter["inlineImagesSupported"] = true;
  const assetsDirectory = path.resolve(projectDirectory, assetsRelative);
  if (!isWithin(assetsDirectory, projectDirectory)) {
    throw new WechatCliError("DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID");
  }
  const assetsMetadata = await lstat(assetsDirectory).catch(() => undefined);
  if (
    assetsMetadata === undefined ||
    !assetsMetadata.isDirectory() ||
    assetsMetadata.isSymbolicLink()
  ) {
    throw new WechatCliError("DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID");
  }
  const realAssetsDirectory = await safeRealPathWithin(
    assetsDirectory,
    realProjectDirectory,
    "素材目录",
  );

  const inlineAssets = Array.isArray(frontmatter["inlineAssets"])
    ? frontmatter["inlineAssets"]
    : [];
  const entries: Array<{
    readonly assetId: string;
    readonly limit: number;
    readonly record: Record<string, unknown> | undefined;
    readonly role: "cover" | "inline";
    readonly target: number;
  }> = [
    {
      assetId: "cover",
      limit: COVER_IMAGE_LIMIT,
      record: { path: frontmatter["coverAsset"] },
      role: "cover",
      target: COVER_IMAGE_TARGET,
    },
    ...inlineAssets.map((asset, index) => ({
      assetId: `inline-${String(index + 1).padStart(2, "0")}`,
      limit: INLINE_IMAGE_LIMIT,
      record: recordValue(asset),
      role: "inline" as const,
      target: INLINE_IMAGE_TARGET,
    })),
  ];
  const mutations: ImageMutation[] = [];
  let unchangedCount = 0;
  let optimizedDirectory: string | undefined;
  try {
    for (const entry of entries) {
      const assetPath = portablePath(entry.record?.["path"], `${entry.role} 图片路径`);
      const absolutePath = path.resolve(projectDirectory, assetPath);
      if (!isWithin(absolutePath, assetsDirectory)) {
        throw new WechatCliError(
          "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
          `${assetPath} 不在视觉计划声明的素材目录内。`,
        );
      }
      const assetMetadata = await lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
      if (assetMetadata === undefined) {
        throw new WechatCliError(
          "DXC_PUBLISHING_VISUAL_ASSET_MISSING",
          `视觉素材 ${entry.assetId} 缺失；请将真实图片写入 CLI 分配的位置后重试。`,
          false,
          { assetId: entry.assetId, role: entry.role },
        );
      }
      await safeRealPathWithin(absolutePath, realAssetsDirectory, `${assetPath} 图片`);
      const bytes = await regularImage(absolutePath);
      const metadata = await decodedImageMetadata(bytes, assetPath);
      const beforeSha256 = sha256(bytes);
      let finalPath = assetPath;
      let finalBytes = bytes;
      let alphaPreserved = true;
      if (bytes.byteLength > entry.limit) {
        const optimized = await optimizedImage(bytes, entry.target, metadata);
        optimizedDirectory ??= await ensureSafeOptimizedDirectory(
          assetsDirectory,
          realAssetsDirectory,
        );
        const baseName = safeDerivativeBase(path.basename(assetPath, path.extname(assetPath)));
        const optimizedSha256 = sha256(optimized.bytes);
        const optimizedName = `${baseName}-${entry.role}-${beforeSha256.slice(0, 12)}-${optimizedSha256.slice(0, 12)}${optimized.extension}`;
        const optimizedAbsolute = path.join(optimizedDirectory, optimizedName);
        await writeExclusiveOrVerify(optimizedAbsolute, optimized.bytes);
        finalPath = path.relative(projectDirectory, optimizedAbsolute).split(path.sep).join("/");
        finalBytes = optimized.bytes;
        alphaPreserved = optimized.alphaPreserved;
        mutations.push({
          alphaPreserved,
          afterBytes: finalBytes.byteLength,
          afterSha256: sha256(finalBytes),
          beforeBytes: bytes.byteLength,
          beforeSha256,
          from: assetPath,
          role: entry.role,
          to: finalPath,
        });
      } else {
        unchangedCount += 1;
      }
      if (entry.role === "cover") {
        frontmatter["coverAsset"] = finalPath;
        frontmatter["coverSha256"] = sha256(finalBytes);
      } else if (entry.record !== undefined) {
        if (finalPath !== assetPath && entry.record["sourcePath"] === undefined) {
          entry.record["sourcePath"] = assetPath;
        }
        entry.record["path"] = finalPath;
        entry.record["sha256"] = sha256(finalBytes);
      }
    }
    frontmatter["inlineAssets"] = inlineAssets;
    const normalizedSource = `---\n${stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n${match[2]}`;
    await writePlanAtomically(visualPlanPath, source, normalizedSource);
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_FAILED",
      "图片优化未完成；原图和视觉计划均未被覆盖。",
    );
  }
  return {
    command: "wechat.draft.optimize-images",
    data: { mutations, unchangedCount, visualPlanPath },
    ok: true,
  };
}
