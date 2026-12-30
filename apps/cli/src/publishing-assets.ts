import { createHash } from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import type {
  WechatTemplateId,
  ContentWorkflowAssetAssignment,
  ContentWorkflowSection,
} from "@dxc/contracts";
import {
  CONTENT_WORKFLOW_COVER_ASPECT_RATIO,
  CONTENT_WORKFLOW_COVER_ASPECT_RATIO_LABEL,
  CONTENT_WORKFLOW_COVER_ASPECT_RATIO_TOLERANCE,
  CONTENT_WORKFLOW_COVER_CENTER_SAFE_AREA,
  CONTENT_WORKFLOW_COVER_RECOMMENDED_DIMENSIONS,
  CONTENT_WORKFLOW_COVER_SQUARE_CROP_MAX_X,
  CONTENT_WORKFLOW_COVER_SQUARE_CROP_WIDTH,
} from "@dxc/contracts";
import {
  WECHAT_DIGEST_CHARACTER_LIMIT,
  applyPublishingTitle,
  isSafeLogicalAssetPath,
  isWechatCapacityOnlyFailure,
  parseArticleDocument,
  renderWechatArticle,
  rewriteWechatAssetSources,
} from "@dxc/renderer-wechat";
import sharp from "sharp";
import {
  YAMLParseError,
  parse as parseYaml,
  parseDocument,
  stringify as stringifyYaml,
} from "yaml";

import { writePrivateBuffer, writePrivateJson } from "./local-state.js";
import { optimizePublishingImages } from "./publishing-image-optimization.js";
import { WechatCliError } from "./wechat-error.js";

const MAXIMUM_ARTICLE_BYTES = 512 * 1024;
export const PUBLISHING_COVER_MAXIMUM_BYTES = 5 * 1024 * 1024;
export const PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES = 1024 * 1024 - 1;
export const PUBLISHING_OPTIMIZABLE_IMAGE_MAXIMUM_BYTES = 32 * 1024 * 1024;
export const PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT = 20;
const MAXIMUM_IMAGE_BYTES = PUBLISHING_COVER_MAXIMUM_BYTES;
const MAXIMUM_INLINE_IMAGE_BYTES = PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES;
const MAXIMUM_OPTIMIZABLE_IMAGE_BYTES = PUBLISHING_OPTIMIZABLE_IMAGE_MAXIMUM_BYTES;
const MAXIMUM_INLINE_IMAGES = PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT;
const SUPPORTED_IMAGE_EXTENSIONS = new Set([".jpeg", ".jpg", ".png"]);
const VISUAL_PLAN_MAXIMUM_BYTES = 128 * 1024;
const LOCAL_PREVIEW_MAXIMUM_BYTES = 40 * 1024 * 1024;
const ARTICLE_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u;
const VISUAL_PLAN_FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const LOCAL_WORKFLOW_FRONTMATTER_KEYS = ["dxc", "goldenLinesPath", "goldenLinesSha256"];
const WORKFLOW_VISUAL_SIDECAR_FILE = ".dxc/visual-assets.json";
const WORKFLOW_PUBLISHING_VISUAL_PLAN_FILE = ".dxc/publishing-visual-plan.md";
const WORKFLOW_LOCAL_PREVIEW_DIRECTORY = ".dxc/previews";
const WORKFLOW_LEGACY_LOCAL_PREVIEW_FILE = ".dxc/previews/current.html";

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface PublishingInput {
  readonly bytes: Buffer;
  readonly path: string;
}

export interface PreparedInlineAsset extends PublishingInput {
  readonly logicalPath: string;
  readonly mediaType: "image/jpeg" | "image/png";
}

export interface PreparedPublishingDraft {
  readonly article: PublishingInput;
  readonly bundle: ReturnType<typeof parseArticleDocument>;
  readonly collectedInlineCount: number;
  readonly cover: PublishingInput;
  readonly coverCrop: PublishingCoverCrop;
  readonly coverMode: "article-frontmatter" | "assets-directory" | "explicit-file" | "visual-plan";
  readonly coverSquarePreview: PublishingInput;
  readonly inlineAssets: readonly PreparedInlineAsset[];
  readonly localRender: ReturnType<typeof renderWechatArticle>;
}

export interface PublishingCoverCrop {
  readonly mode: "auto" | "custom" | "preset";
  readonly picCrop1To1: string;
  readonly picCrop235To1: "0_0_1_1";
  readonly x: number;
}

type CoverCropRequest =
  | { readonly mode: "auto" }
  | { readonly mode: "preset"; readonly preset: "center" | "left" | "right" }
  | { readonly mode: "custom"; readonly x: number };

function assertPublishingCoverAspectRatio(width: number, height: number): void {
  if (
    Math.abs(width / height - CONTENT_WORKFLOW_COVER_ASPECT_RATIO) <=
    CONTENT_WORKFLOW_COVER_ASPECT_RATIO_TOLERANCE
  ) {
    return;
  }
  throw new WechatCliError(
    "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
    "封面必须接近 2.35:1，并保留所选水平位置的 1:1 主体裁切区。",
    false,
    {
      actual: `${width}:${height}`,
      expected: CONTENT_WORKFLOW_COVER_ASPECT_RATIO_LABEL,
      field: "cover.aspectRatio",
      recovery:
        "请把封面裁切或留白适配为 2.35:1，并把主题、标题和关键元素保留在所选的 1:1 裁切区；完成后再明确要求继续当前阶段。",
      retryable: false,
    },
  );
}

function normalizedCoordinate(value: number): string {
  if (value <= 0) return "0";
  if (value >= 1) return "1";
  return value.toFixed(6).replace(/0+$/u, "").replace(/\.$/u, "");
}

async function resolvePublishingCoverCrop(
  cover: PublishingInput,
  request: CoverCropRequest = { mode: "auto" },
): Promise<{ readonly crop: PublishingCoverCrop; readonly squarePreview: PublishingInput }> {
  const image = sharp(cover.bytes, { failOn: "error", limitInputPixels: 80_000_000 }).rotate();
  const metadata = await image.metadata();
  if (metadata.width === undefined || metadata.height === undefined) {
    throw new WechatCliError("DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID");
  }
  assertPublishingCoverAspectRatio(metadata.width, metadata.height);
  const cropWidth = metadata.height;
  const maximumLeft = metadata.width - cropWidth;
  let left: number;
  if (request.mode === "preset") {
    left =
      request.preset === "left"
        ? 0
        : request.preset === "right"
          ? maximumLeft
          : Math.round(maximumLeft / 2);
  } else if (request.mode === "custom") {
    left = Math.round(Math.min(request.x, maximumLeft / metadata.width) * metadata.width);
  } else {
    const detected = await sharp(cover.bytes, {
      failOn: "error",
      limitInputPixels: 80_000_000,
    })
      .rotate()
      .resize({
        fit: "cover",
        height: metadata.height,
        position: sharp.strategy.attention,
        width: cropWidth,
      })
      .png()
      .toBuffer({ resolveWithObject: true });
    left = Math.min(
      maximumLeft,
      Math.max(0, detected.info.cropOffsetLeft ?? Math.round(maximumLeft / 2)),
    );
  }
  const right = left + cropWidth;
  const x = left / metadata.width;
  const squarePreviewBytes = await sharp(cover.bytes, {
    failOn: "error",
    limitInputPixels: 80_000_000,
  })
    .rotate()
    .extract({ height: metadata.height, left, top: 0, width: cropWidth })
    .png()
    .toBuffer();
  return {
    crop: {
      mode: request.mode,
      picCrop1To1: `${normalizedCoordinate(x)}_0_${normalizedCoordinate(right / metadata.width)}_1`,
      picCrop235To1: "0_0_1_1",
      x,
    },
    squarePreview: {
      bytes: squarePreviewBytes,
      path: `${cover.path}.crop-1-to-1.png`,
    },
  };
}

async function validatePublishingImage(
  bytes: Buffer,
  target: string,
  role: "cover" | "inline-image",
): Promise<void> {
  let metadata;
  try {
    metadata = await sharp(bytes, { failOn: "error", limitInputPixels: 80_000_000 }).metadata();
  } catch {
    throw new WechatCliError(
      "DXC_PUBLISHING_INPUT_INVALID",
      `图片 ${path.basename(target)} 无法被安全解码；仅支持有效 PNG/JPEG。`,
    );
  }
  const extension = path.extname(target).toLowerCase();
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
      "DXC_PUBLISHING_INPUT_INVALID",
      `图片 ${path.basename(target)} 的扩展名与真实 PNG/JPEG 格式不一致。`,
    );
  }
  if (role === "cover") {
    assertPublishingCoverAspectRatio(metadata.width, metadata.height);
  }
}

export async function readPublishingInput(
  inputPath: string,
  maximumBytes: number,
  role: "article" | "cover" | "inline-image" | "visual-plan" = "article",
): Promise<PublishingInput> {
  const target = path.resolve(inputPath);
  let handle;
  try {
    handle = await open(target, fileConstants.O_RDONLY | fileConstants.O_NOFOLLOW);
    const metadata = await handle.stat();
    if (metadata.isFile() && metadata.size > maximumBytes) {
      const fileName = path.basename(target);
      if (role === "inline-image") {
        throw new WechatCliError(
          "DXC_PUBLISHING_INLINE_IMAGE_TOO_LARGE",
          `正文图片 ${fileName} 为 ${metadata.size} bytes；必须小于 1048576 bytes。请导出为 JPEG、降低尺寸或质量后重新预览。`,
        );
      }
      if (role === "cover") {
        throw new WechatCliError(
          "DXC_PUBLISHING_COVER_TOO_LARGE",
          `封面 ${fileName} 为 ${metadata.size} bytes；上限为 ${maximumBytes} bytes。请降低尺寸或质量后重新预览。`,
        );
      }
      throw new WechatCliError(
        "DXC_PUBLISHING_INPUT_INVALID",
        `文件 ${fileName} 为 ${metadata.size} bytes，超过 ${maximumBytes} bytes 的限制。`,
      );
    }
    if (!metadata.isFile() || metadata.size <= 0) {
      throw new WechatCliError(
        "DXC_PUBLISHING_INPUT_INVALID",
        `文件 ${path.basename(target)} 不是可读取的非空普通文件。`,
      );
    }
    const bytes = await handle.readFile();
    if (role === "cover" || role === "inline-image") {
      await validatePublishingImage(bytes, target, role);
    }
    return { bytes, path: target };
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    throw new WechatCliError(
      "DXC_PUBLISHING_INPUT_INVALID",
      `无法读取文件 ${path.basename(target)}；请确认路径、权限且文件不是符号链接。`,
    );
  } finally {
    await handle?.close();
  }
}

async function readContainedPublishingInput(
  inputPath: string,
  maximumBytes: number,
  allowedDirectories: readonly string[],
  role: "cover" | "inline-image",
): Promise<PublishingInput> {
  try {
    const [target, ...directories] = await Promise.all([
      realpath(path.resolve(inputPath)),
      ...allowedDirectories.map((directory) => realpath(path.resolve(directory))),
    ]);
    const contained = directories.some(
      (directory) => target !== directory && target.startsWith(`${directory}${path.sep}`),
    );
    if (!contained) {
      throw new WechatCliError(
        "DXC_PUBLISHING_INPUT_INVALID",
        `自动解析的素材 ${path.basename(inputPath)} 不在文章目录或显式素材目录中。`,
      );
    }
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    throw new WechatCliError(
      "DXC_PUBLISHING_INPUT_INVALID",
      `无法安全解析素材 ${path.basename(inputPath)}。`,
    );
  }
  return readPublishingInput(inputPath, maximumBytes, role);
}

export function publishingImageMediaType(inputPath: string): "image/jpeg" | "image/png" {
  const extension = path.extname(inputPath).toLowerCase();
  if (extension === ".png") {
    return "image/png";
  }
  if (extension === ".jpg" || extension === ".jpeg") {
    return "image/jpeg";
  }
  throw new WechatCliError("DXC_PUBLISHING_INPUT_TYPE_UNSUPPORTED");
}

function safeFileName(value: string): string {
  return value
    .normalize("NFKC")
    .replaceAll(/[^A-Za-z0-9._-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, 80);
}

function isWithinDirectory(target: string, directory: string): boolean {
  const relative = path.relative(directory, target);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`) && relative !== "..")
  );
}

function commonDirectory(left: string, right: string): string {
  let directory = path.resolve(left);
  while (!isWithinDirectory(right, directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) {
      return directory;
    }
    directory = parent;
  }
  return directory;
}

async function collectedImages(
  directoryInput: string | undefined,
  articleDirectory: string,
): Promise<readonly string[]> {
  if (directoryInput === undefined) {
    return [];
  }
  const directory = path.resolve(directoryInput);
  let entries;
  try {
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new WechatCliError(
        "DXC_PUBLISHING_ASSETS_DIRECTORY_INVALID",
        "素材目录必须是用户明确选择的真实目录，不能是符号链接。",
      );
    }
    const sharedDirectory = commonDirectory(articleDirectory, directory);
    const [resolvedDirectory, resolvedSharedDirectory] = await Promise.all([
      realpath(directory),
      realpath(sharedDirectory),
    ]);
    const expectedDirectory = path.resolve(
      resolvedSharedDirectory,
      path.relative(sharedDirectory, directory),
    );
    if (resolvedDirectory !== expectedDirectory) {
      throw new WechatCliError(
        "DXC_PUBLISHING_ASSETS_DIRECTORY_INVALID",
        "素材目录路径经过了符号链接，请选择不经过符号链接的真实目录。",
      );
    }
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    throw new WechatCliError("DXC_PUBLISHING_ASSETS_DIRECTORY_INVALID");
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() && SUPPORTED_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
    )
    .map((entry) => path.join(directory, entry.name))
    .sort((left, right) => left.localeCompare(right, "zh-CN"));
}

function injectCollectedImages(
  source: string,
  images: readonly {
    readonly alt: string;
    readonly headingIndex?: number;
    readonly logicalPath: string;
    readonly placementAnchor?: string;
  }[],
): string {
  const diagnosticText = (value: string, maximum = 120): string => {
    const sanitized = [...value]
      .map((character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return codePoint < 32 || (codePoint >= 127 && codePoint <= 159) ? " " : character;
      })
      .join("")
      .trim();
    return sanitized.length <= maximum ? sanitized : `${sanitized.slice(0, maximum)}…`;
  };
  if (images.length === 0) {
    return source;
  }
  const lines = source.split("\n");
  const headingLines: number[] = [];
  const headingLineByText = new Map<string, number[]>();
  let inFence = false;
  for (const [index, line] of lines.entries()) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^##\s+\S/u.test(line)) {
      headingLines.push(index);
      const text = line
        .replace(/^##\s+/u, "")
        .replace(/\s+#+\s*$/u, "")
        .trim();
      headingLineByText.set(text, [...(headingLineByText.get(text) ?? []), index]);
    }
  }
  const insertions = new Map<number, string[]>();
  for (const [index, image] of images.entries()) {
    let headingLine =
      image.headingIndex === undefined ? headingLines[index] : headingLines[image.headingIndex];
    if (image.headingIndex !== undefined && headingLine === undefined) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_ANCHOR_INVALID",
        `视觉计划章节序号 ${image.headingIndex + 1} 不存在。`,
      );
    }
    if (image.headingIndex === undefined && image.placementAnchor !== undefined) {
      const match = /^after-heading:(.+)$/u.exec(image.placementAnchor);
      const requestedHeading = match?.[1]
        ?.trim()
        .replace(/^##\s+/u, "")
        .replace(/\s+#+\s*$/u, "")
        .trim();
      const matches =
        requestedHeading === undefined ? undefined : headingLineByText.get(requestedHeading);
      if (matches === undefined || matches.length !== 1) {
        const matchCount = matches?.length ?? 0;
        const availableHeadings = [...headingLineByText.keys()]
          .slice(0, 10)
          .map((heading) => diagnosticText(heading))
          .join("、")
          .slice(0, 600);
        throw new WechatCliError(
          "DXC_PUBLISHING_VISUAL_ANCHOR_INVALID",
          `视觉计划锚点 ${diagnosticText(image.placementAnchor, 180)} 的精确匹配数为 ${matchCount}；必须唯一匹配正文中的一个二级标题。可用标题：${availableHeadings.length === 0 ? "（无）" : availableHeadings}。请复制标题原文（含标点）更新 placementAnchor。`,
        );
      }
      headingLine = matches[0];
    }
    const target = headingLine === undefined ? lines.length : headingLine + 1;
    const insertion = `\n![${image.alt}](${image.logicalPath})\n`;
    insertions.set(target, [...(insertions.get(target) ?? []), insertion]);
  }
  const output: string[] = [];
  for (let index = 0; index <= lines.length; index += 1) {
    output.push(...(insertions.get(index) ?? []));
    if (index < lines.length) {
      output.push(lines[index] ?? "");
    }
  }
  return output.join("\n");
}

function parsedVisualPlan(source: string): Record<string, unknown> {
  const yamlSource = VISUAL_PLAN_FRONTMATTER.exec(source)?.[1];
  if (yamlSource === undefined) {
    throw new WechatCliError("DXC_PUBLISHING_VISUAL_PLAN_INVALID");
  }
  try {
    const plan = recordValue(parseYaml(yamlSource, { maxAliasCount: 10, uniqueKeys: true }));
    if (plan === undefined) {
      throw new WechatCliError("DXC_PUBLISHING_VISUAL_PLAN_INVALID");
    }
    return plan;
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    if (error instanceof YAMLParseError) {
      const position = error.linePos?.[0];
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_YAML_INVALID",
        position === undefined
          ? "视觉计划 frontmatter YAML 语法无效；请修正后再明确要求继续当前阶段。"
          : `视觉计划 frontmatter YAML 在第 ${position.line} 行第 ${position.col} 列语法无效；请修正该处后再明确要求继续当前阶段。`,
        false,
        {
          column: position?.col ?? 0,
          line: position?.line ?? 0,
        },
      );
    }
    throw new WechatCliError("DXC_PUBLISHING_VISUAL_PLAN_INVALID");
  }
}

interface SemanticVisualPlan {
  readonly cover: {
    readonly crop1To1: CoverCropRequest;
    readonly purpose: string;
  };
  readonly inline: readonly { readonly purpose: string; readonly sectionId: string }[];
}

export interface WorkflowVisualAssetsSidecar {
  readonly articleSha256: string;
  readonly assets: readonly {
    readonly assetId: string;
    readonly relativePath: string;
    readonly role: "cover" | "inline";
    readonly semanticFingerprint: string;
    readonly sectionId?: string;
    readonly sha256: string;
  }[];
  readonly localPreviewPath: string;
  readonly publishingVisualPlanPath: string;
  readonly version: 2 | 3;
  readonly visualPlanSha256: string;
}

function parsedWorkflowVisualAssetsSidecar(value: unknown): WorkflowVisualAssetsSidecar {
  const sidecar = recordValue(value);
  const assets = sidecar?.["assets"];
  if (
    (sidecar?.["version"] !== 2 && sidecar?.["version"] !== 3) ||
    typeof sidecar["articleSha256"] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(sidecar["articleSha256"]) ||
    typeof sidecar["visualPlanSha256"] !== "string" ||
    !/^[a-f0-9]{64}$/u.test(sidecar["visualPlanSha256"]) ||
    typeof sidecar["localPreviewPath"] !== "string" ||
    typeof sidecar["publishingVisualPlanPath"] !== "string" ||
    !Array.isArray(assets) ||
    assets.length < 1 ||
    assets.length > MAXIMUM_INLINE_IMAGES + 1
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "视觉素材 sidecar（旁车元数据）无效。",
    );
  }
  const parsedAssets = assets.map((entry, index) => {
    const asset = recordValue(entry);
    const expectedAssetId = index === 0 ? "cover" : `inline-${String(index).padStart(2, "0")}`;
    const relativePath = asset?.["relativePath"];
    const sectionId = asset?.["sectionId"];
    if (
      asset?.["assetId"] !== expectedAssetId ||
      asset["role"] !== (index === 0 ? "cover" : "inline") ||
      typeof relativePath !== "string" ||
      relativePath.includes("\\") ||
      path.posix.isAbsolute(relativePath) ||
      relativePath
        .split("/")
        .some((segment) => segment === "" || segment === "." || segment === "..") ||
      typeof asset["sha256"] !== "string" ||
      !/^[a-f0-9]{64}$/u.test(asset["sha256"]) ||
      typeof asset["semanticFingerprint"] !== "string" ||
      !/^[a-f0-9]{64}$/u.test(asset["semanticFingerprint"]) ||
      (index > 0 &&
        (typeof sectionId !== "string" ||
          !/^(?:sec_[0-9]{2}_[a-f0-9]{8}|sec2_[a-f0-9]{12})$/u.test(sectionId))) ||
      (index === 0 && sectionId !== undefined)
    ) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        `视觉素材 ${expectedAssetId} 的 sidecar（旁车元数据）无效。`,
      );
    }
    const parsedSectionId = typeof sectionId === "string" ? sectionId : undefined;
    return {
      assetId: expectedAssetId,
      relativePath,
      role: index === 0 ? ("cover" as const) : ("inline" as const),
      semanticFingerprint: asset["semanticFingerprint"],
      ...(parsedSectionId === undefined ? {} : { sectionId: parsedSectionId }),
      sha256: asset["sha256"],
    };
  });
  return {
    articleSha256: sidecar["articleSha256"],
    assets: parsedAssets,
    localPreviewPath: sidecar["localPreviewPath"],
    publishingVisualPlanPath: sidecar["publishingVisualPlanPath"],
    version: sidecar["version"],
    visualPlanSha256: sidecar["visualPlanSha256"],
  };
}

function workflowSha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizedSectionBodies(
  articleSource: string,
  sections: readonly ContentWorkflowSection[],
): ReadonlyMap<string, string> {
  const bodies = new Map<string, string>();
  const lines = articleSource.split(/\r?\n/u);
  let body: string[] = [];
  let inFence = false;
  let sectionIndex = -1;
  const commit = () => {
    const section = sections[sectionIndex];
    if (section !== undefined) {
      bodies.set(section.sectionId, body.join("\n").replace(/\s+/gu, " ").trim());
    }
  };
  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && /^##\s+\S/u.test(line)) {
      commit();
      sectionIndex += 1;
      body = [];
      continue;
    }
    if (sectionIndex >= 0) {
      body.push(line);
    }
  }
  commit();
  return bodies;
}

function semanticVisualAssetFingerprints(
  plan: SemanticVisualPlan,
  articleSource: string,
  sections: readonly ContentWorkflowSection[],
  title: string,
): readonly string[] {
  const article = parseArticleDocument(articleSource);
  const sectionBodies = normalizedSectionBodies(articleSource, sections);
  return [
    workflowSha256(
      JSON.stringify({
        crop1To1: plan.cover.crop1To1,
        digest: article.digest,
        purpose: plan.cover.purpose,
        role: "cover",
        title,
      }),
    ),
    ...plan.inline.map((item) =>
      workflowSha256(
        JSON.stringify({
          purpose: item.purpose,
          role: "inline",
          sectionBody: sectionBodies.get(item.sectionId) ?? "",
          sectionId: item.sectionId,
        }),
      ),
    ),
  ];
}

function semanticVisualPlan(
  source: string,
  sections: readonly ContentWorkflowSection[],
): SemanticVisualPlan {
  const plan = parsedVisualPlan(source);
  const allowedPlanFields = ["cover", "inline"] as const;
  const unknownPlanFields = Object.keys(plan).filter(
    (key) => !allowedPlanFields.includes(key as (typeof allowedPlanFields)[number]),
  );
  if (unknownPlanFields.length > 0) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      `视觉计划含不允许的字段：${unknownPlanFields.join(", ")}。当前只允许 cover 和 inline。`,
      false,
      {
        actual: unknownPlanFields.join(", "),
        allowed: allowedPlanFields,
        expected: "object with only cover and inline",
        field: "visual-plan",
        recovery: `请删除不允许的字段 ${unknownPlanFields.join(", ")}，只保留 cover 和 inline；完成后再明确要求继续当前阶段。`,
        retryable: false,
      },
    );
  }
  const cover = recordValue(plan["cover"]);
  const inline = Array.isArray(plan["inline"]) ? plan["inline"] : [];
  const allowedCoverFields = ["purpose", "crop1To1"] as const;
  const unknownCoverFields =
    cover === undefined
      ? []
      : Object.keys(cover).filter(
          (key) => !allowedCoverFields.includes(key as (typeof allowedCoverFields)[number]),
        );
  if (unknownCoverFields.length > 0) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      `视觉计划 cover 含不允许的字段：${unknownCoverFields.join(", ")}。`,
      false,
      {
        actual: unknownCoverFields.join(", "),
        allowed: allowedCoverFields,
        expected: "object with purpose and optional crop1To1",
        field: "cover",
        recovery: `请删除 cover 中不允许的字段 ${unknownCoverFields.join(", ")}，只保留 purpose 和可选 crop1To1；完成后再明确要求继续当前阶段。`,
        retryable: false,
      },
    );
  }
  if (typeof cover?.["purpose"] !== "string" || cover["purpose"].trim().length === 0) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "视觉计划的 cover.purpose 必须是非空字符串。",
      false,
      {
        actual: "missing-or-invalid",
        allowed: allowedCoverFields,
        expected: "non-empty string",
        field: "cover.purpose",
        recovery: "请在 cover.purpose 填写封面的内容目的；完成后再明确要求继续当前阶段。",
        retryable: false,
      },
    );
  }
  const rawCrop = cover["crop1To1"] ?? { mode: "auto" };
  const crop = recordValue(rawCrop);
  const cropMode = typeof crop?.["mode"] === "string" ? crop["mode"] : undefined;
  const allowedCropFields =
    cropMode === "preset" ? ["mode", "preset"] : cropMode === "custom" ? ["mode", "x"] : ["mode"];
  const unknownCropFields =
    crop === undefined ? [] : Object.keys(crop).filter((key) => !allowedCropFields.includes(key));
  const validPreset =
    crop !== undefined &&
    cropMode === "preset" &&
    (["left", "center", "right"] as const).includes(crop["preset"] as never);
  const validCustom =
    crop !== undefined &&
    cropMode === "custom" &&
    typeof crop["x"] === "number" &&
    Number.isFinite(crop["x"]) &&
    crop["x"] >= 0 &&
    crop["x"] <= CONTENT_WORKFLOW_COVER_SQUARE_CROP_MAX_X;
  if (
    crop === undefined ||
    unknownCropFields.length > 0 ||
    (cropMode !== "auto" && !validPreset && !validCustom)
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "视觉计划的 cover.crop1To1 必须是 auto、left/center/right 预设，或有效的自定义水平位置。",
      false,
      {
        actual: crop === undefined ? typeof rawCrop : (cropMode ?? typeof crop["mode"]),
        allowed: ["auto", "preset:left|center|right", "custom:x"],
        expected: "auto, preset, or custom horizontal square crop",
        field: "cover.crop1To1",
        recovery:
          "请把 cover.crop1To1 设为 { mode: auto }、{ mode: preset, preset: left|center|right }，或 { mode: custom, x: 归一化水平起点 }；完成后再明确要求继续当前阶段。",
        retryable: false,
      },
    );
  }
  const crop1To1: CoverCropRequest =
    cropMode === "preset"
      ? { mode: "preset", preset: crop["preset"] as "center" | "left" | "right" }
      : cropMode === "custom"
        ? { mode: "custom", x: crop["x"] as number }
        : { mode: "auto" };
  const sectionIds = new Set(sections.map((section) => section.sectionId));
  if (inline.length > MAXIMUM_INLINE_IMAGES) {
    throw new WechatCliError("DXC_PUBLISHING_TOO_MANY_INLINE_IMAGES");
  }
  const seenSections = new Set<string>();
  const parsedInline = inline.map((entry, index) => {
    const item = recordValue(entry);
    const unknownInlineFields =
      item === undefined
        ? []
        : Object.keys(item).filter((key) => !["purpose", "sectionId"].includes(key));
    if (unknownInlineFields.length > 0) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        `视觉计划 inline[${index}] 含不允许的字段：${unknownInlineFields.join(", ")}。`,
        false,
        {
          actual: unknownInlineFields.join(", "),
          allowed: ["purpose", "sectionId"],
          expected: "object with purpose and sectionId",
          field: `inline[${index}]`,
          recovery: `请删除 inline[${index}] 中不允许的字段 ${unknownInlineFields.join(", ")}，只保留 purpose 和 sectionId；完成后再明确要求继续当前阶段。`,
          retryable: false,
        },
      );
    }
    if (
      typeof item?.["sectionId"] !== "string" ||
      !sectionIds.has(item["sectionId"]) ||
      typeof item["purpose"] !== "string" ||
      item["purpose"].trim().length === 0 ||
      seenSections.has(item["sectionId"])
    ) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        "正文视觉计划必须为有效且唯一的 sectionId 填写图片目的。",
        false,
        {
          actual: item === undefined ? "non-object" : "invalid-or-duplicate-section-binding",
          allowed: ["purpose", "sectionId"],
          expected: "a non-empty purpose bound to one current unique sectionId",
          field: `inline[${index}]`,
          recovery:
            "请从当前阶段返回的章节中选择一个尚未使用的 sectionId，并填写非空 purpose；完成后再明确要求继续当前阶段。",
          retryable: false,
        },
      );
    }
    seenSections.add(item["sectionId"]);
    return { purpose: item["purpose"].trim(), sectionId: item["sectionId"] };
  });
  return {
    cover: {
      crop1To1,
      purpose: cover["purpose"].trim(),
    },
    inline: parsedInline,
  };
}

export function parseWorkflowArticleSections(
  articleSource: string,
): readonly ContentWorkflowSection[] {
  const lines = articleSource.split(/\r?\n/u);
  const sections: ContentWorkflowSection[] = [];
  const headingOccurrences = new Map<string, number>();
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !/^##\s+\S/u.test(line)) {
      continue;
    }
    const heading = line
      .replace(/^##\s+/u, "")
      .replace(/\s+#+\s*$/u, "")
      .trim();
    const normalizedHeading = heading.normalize("NFKC").replace(/\s+/gu, " ").toLocaleLowerCase();
    const occurrence = (headingOccurrences.get(normalizedHeading) ?? 0) + 1;
    headingOccurrences.set(normalizedHeading, occurrence);
    const identity = workflowSha256(`${normalizedHeading}:${occurrence}`).slice(0, 12);
    sections.push({
      heading,
      sectionId: `sec2_${identity}`,
    });
  }
  return sections;
}

export function validateWorkflowSemanticVisualPlan(input: {
  readonly sections: readonly ContentWorkflowSection[];
  readonly source: string;
}): SemanticVisualPlan {
  return semanticVisualPlan(input.source, input.sections);
}

export function validateWorkflowPublishingVisualPlanBinding(input: {
  readonly articleSource: string;
  readonly publishingVisualPlanSource: string;
  readonly sections: readonly ContentWorkflowSection[];
  readonly semanticVisualPlanSource: string;
  readonly sidecar: WorkflowVisualAssetsSidecar;
  readonly title: string;
}): readonly string[] {
  const semantic = semanticVisualPlan(input.semanticVisualPlanSource, input.sections);
  const semanticFingerprints = semanticVisualAssetFingerprints(
    semantic,
    input.articleSource,
    input.sections,
    input.title,
  );
  const publishing = parsedVisualPlan(input.publishingVisualPlanSource);
  const inlineAssets = Array.isArray(publishing["inlineAssets"]) ? publishing["inlineAssets"] : [];
  if (inlineAssets.length !== semantic.inline.length) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "发布视觉计划与已确认语义计划的正文配图数量不一致。",
    );
  }
  const sectionIndexes = new Map(
    input.sections.map((section, index) => [section.sectionId, index] as const),
  );
  const cover = input.sidecar.assets[0];
  if (
    cover?.role !== "cover" ||
    cover.semanticFingerprint !== semanticFingerprints[0] ||
    publishing["coverAsset"] !== cover.relativePath ||
    publishing["coverSha256"] !== cover.sha256 ||
    JSON.stringify(publishing["coverCrop1To1Request"]) !== JSON.stringify(semantic.cover.crop1To1)
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "发布视觉计划的封面身份与已确认视觉素材不一致。",
    );
  }
  return semantic.inline.map((expected, index) => {
    const actual = recordValue(inlineAssets[index]);
    const expectedAssetId = `inline-${String(index + 1).padStart(2, "0")}`;
    const expectedAsset = input.sidecar.assets[index + 1];
    if (
      expectedAsset?.assetId !== expectedAssetId ||
      expectedAsset.role !== "inline" ||
      expectedAsset.semanticFingerprint !== semanticFingerprints[index + 1] ||
      actual?.["assetId"] !== expectedAssetId ||
      actual["placementHeadingIndex"] !== sectionIndexes.get(expected.sectionId) ||
      actual["purpose"] !== expected.purpose ||
      actual["path"] !== expectedAsset.relativePath ||
      actual["sha256"] !== expectedAsset.sha256
    ) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        `发布视觉计划 ${expectedAssetId} 与已确认语义计划不一致。`,
      );
    }
    return expected.purpose;
  });
}

export function workflowVisualAssetAssignments(input: {
  readonly assetsDirectory?: string;
  readonly projectDirectory: string;
  readonly sections: readonly ContentWorkflowSection[];
  readonly visualPlanSource: string;
}): readonly ContentWorkflowAssetAssignment[] {
  const plan = semanticVisualPlan(input.visualPlanSource, input.sections);
  const directory = path.join(
    input.assetsDirectory ?? path.join(input.projectDirectory, "assets"),
    "visuals",
  );
  return [
    {
      assetId: "cover",
      crop1To1:
        plan.cover.crop1To1.mode === "auto"
          ? ({ fallback: "center", mode: "auto", strategy: "attention" } as const)
          : plan.cover.crop1To1.mode === "preset"
            ? ({
                mode: "preset",
                preset: plan.cover.crop1To1.preset,
                safeArea: {
                  height: 1,
                  width: CONTENT_WORKFLOW_COVER_SQUARE_CROP_WIDTH,
                  x:
                    plan.cover.crop1To1.preset === "left"
                      ? 0
                      : plan.cover.crop1To1.preset === "right"
                        ? CONTENT_WORKFLOW_COVER_SQUARE_CROP_MAX_X
                        : CONTENT_WORKFLOW_COVER_CENTER_SAFE_AREA.x,
                  y: 0,
                },
              } as const)
            : ({
                mode: "custom",
                safeArea: {
                  height: 1,
                  width: CONTENT_WORKFLOW_COVER_SQUARE_CROP_WIDTH,
                  x: plan.cover.crop1To1.x,
                  y: 0,
                },
              } as const),
      outputMediaType: "image/png" as const,
      path: path.join(directory, "cover.png"),
      recommendedDimensions: CONTENT_WORKFLOW_COVER_RECOMMENDED_DIMENSIONS,
      requiredAspectRatio: CONTENT_WORKFLOW_COVER_ASPECT_RATIO_LABEL,
      role: "cover",
    },
    ...plan.inline.map((item, index) => ({
      assetId: `inline-${String(index + 1).padStart(2, "0")}` as const,
      outputMediaType: "image/png" as const,
      path: path.join(directory, `inline-${String(index + 1).padStart(2, "0")}.png`),
      role: "inline" as const,
      sectionId: item.sectionId,
    })),
  ];
}

export async function reusableWorkflowVisualAssetIds(input: {
  readonly articleSource: string;
  readonly assetsDirectory: string;
  readonly projectDirectory: string;
  readonly sections: readonly ContentWorkflowSection[];
  readonly title: string;
  readonly visualPlanSource: string;
}): Promise<ReadonlySet<string>> {
  let sidecar: WorkflowVisualAssetsSidecar;
  try {
    sidecar = await readWorkflowVisualAssetsSidecar(input.projectDirectory);
  } catch {
    return new Set();
  }
  if (sidecar.version < 3) {
    return new Set();
  }
  const plan = semanticVisualPlan(input.visualPlanSource, input.sections);
  const fingerprints = semanticVisualAssetFingerprints(
    plan,
    input.articleSource,
    input.sections,
    input.title,
  );
  const assignments = workflowVisualAssetAssignments(input);
  const reusable = new Set<string>();
  for (const [index, assignment] of assignments.entries()) {
    const previous = sidecar.assets.find((asset) => asset.assetId === assignment.assetId);
    if (
      previous === undefined ||
      previous.role !== assignment.role ||
      previous.sectionId !== (assignment.role === "inline" ? assignment.sectionId : undefined) ||
      previous.semanticFingerprint !== fingerprints[index]
    ) {
      continue;
    }
    try {
      const [assignedBytes, materializedBytes] = await Promise.all([
        readFile(assignment.path),
        readFile(path.join(input.projectDirectory, previous.relativePath)),
      ]);
      if (assignedBytes.length > 0 && workflowSha256(materializedBytes) === previous.sha256) {
        reusable.add(assignment.assetId);
      }
    } catch {
      // Missing or unreadable assets cannot be reused.
    }
  }
  return reusable;
}

function localWorkflowPreviewHtml(prepared: PreparedPublishingDraft): string {
  const imageSources = new Map(
    prepared.inlineAssets.map((asset) => [
      asset.logicalPath,
      `data:${asset.mediaType};base64,${asset.bytes.toString("base64")}`,
    ]),
  );
  const article = rewriteWechatAssetSources(prepared.localRender.html, imageSources);
  const coverMediaType = publishingImageMediaType(prepared.cover.path);
  const cropLabel =
    prepared.coverCrop.mode === "auto"
      ? "自动检测"
      : prepared.coverCrop.mode === "preset"
        ? "预设位置"
        : "自定义位置";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>本地带图预览</title></head><body><main><p>本地内容与配图预览；最终交付以云端不可变预览为准。</p><img alt="2.35:1 封面原图" style="max-width:100%" src="data:${coverMediaType};base64,${prepared.cover.bytes.toString("base64")}"><p>1:1 裁切预览（${cropLabel}）</p><img alt="1:1 封面裁切预览" style="max-width:360px;width:100%" src="data:image/png;base64,${prepared.coverSquarePreview.bytes.toString("base64")}"><article>${article}</article></main></body></html>`;
}

export async function finalizeWorkflowVisualAssets(input: {
  readonly articleFile: string;
  readonly articleSource: string;
  readonly assetsDirectory: string;
  readonly assignments: readonly ContentWorkflowAssetAssignment[];
  readonly projectDirectory: string;
  readonly sections: readonly ContentWorkflowSection[];
  readonly title: string;
  readonly visualPlanSource: string;
}): Promise<WorkflowVisualAssetsSidecar> {
  const plan = semanticVisualPlan(input.visualPlanSource, input.sections);
  const semanticFingerprints = semanticVisualAssetFingerprints(
    plan,
    input.articleSource,
    input.sections,
    input.title,
  );
  const expected = workflowVisualAssetAssignments(input);
  if (
    expected.length !== input.assignments.length ||
    expected.some(
      (asset, index) =>
        asset.assetId !== input.assignments[index]?.assetId ||
        path.resolve(asset.path) !== path.resolve(input.assignments[index]?.path),
    )
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "视觉素材分配与当前工作项不一致。",
    );
  }
  const coverAssignment = expected[0];
  if (coverAssignment?.role !== "cover") {
    throw new WechatCliError("DXC_PUBLISHING_VISUAL_PLAN_INVALID", "视觉素材分配缺少封面。");
  }

  let coverMetadata: Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>> | undefined;
  try {
    coverMetadata = await sharp(coverAssignment.path, {
      failOn: "error",
      limitInputPixels: 80_000_000,
    }).metadata();
  } catch {
    coverMetadata = undefined;
  }
  if (
    coverMetadata !== undefined &&
    (coverMetadata.width === undefined || coverMetadata.height === undefined)
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_IMAGE_OPTIMIZATION_INVALID",
      "封面尺寸无法识别，必须重新生成有效的 2.35:1 图片。",
      false,
      {
        actual: "unknown",
        expected: CONTENT_WORKFLOW_COVER_ASPECT_RATIO_LABEL,
        field: "cover.aspectRatio",
        recovery:
          "请重新生成有效的 2.35:1 封面，并把主题、标题和关键元素保留在所选的 1:1 裁切区；完成后再明确要求继续当前阶段。",
        retryable: false,
      },
    );
  }
  if (coverMetadata?.width !== undefined && coverMetadata.height !== undefined) {
    assertPublishingCoverAspectRatio(coverMetadata.width, coverMetadata.height);
  }

  await mkdir(path.join(input.assetsDirectory, "visuals"), { recursive: true });
  const sectionIndex = new Map(input.sections.map((section, index) => [section.sectionId, index]));
  const publishingPlanPath = path.join(
    input.projectDirectory,
    WORKFLOW_PUBLISHING_VISUAL_PLAN_FILE,
  );
  const relative = (target: string): string =>
    path.relative(input.projectDirectory, target).split(path.sep).join("/");
  const publishingPlan = {
    assetsDirectory: relative(input.assetsDirectory),
    coverAsset: relative(coverAssignment.path),
    coverCrop1To1Request: plan.cover.crop1To1,
    inlineAssets: expected.slice(1).map((asset, index) => ({
      assetId: asset.assetId,
      path: relative(asset.path),
      placementHeadingIndex: sectionIndex.get(asset.role === "inline" ? asset.sectionId : ""),
      purpose: plan.inline[index]?.purpose,
      source: "agent-generated",
    })),
  };
  await writePrivateBuffer(
    publishingPlanPath,
    Buffer.from(`---\n${stringifyYaml(publishingPlan, { lineWidth: 0 }).trimEnd()}\n---\n`, "utf8"),
  );
  await optimizePublishingImages({
    projectDirectory: input.projectDirectory,
    visualPlanFile: publishingPlanPath,
  });
  const prepared = await preparePublishingDraft({
    articleFile: input.articleFile,
    assetsDirectory: input.assetsDirectory,
    coverFile: "auto",
    title: input.title,
    visualPlanFile: publishingPlanPath,
  });
  const localPreviewBytes = Buffer.from(localWorkflowPreviewHtml(prepared), "utf8");
  const localPreviewHash = workflowSha256(localPreviewBytes);
  const localPreviewPath = path.join(
    input.projectDirectory,
    WORKFLOW_LOCAL_PREVIEW_DIRECTORY,
    `preview-${localPreviewHash}.html`,
  );
  await writePrivateBuffer(localPreviewPath, localPreviewBytes);
  const materializedPlan = parsedVisualPlan(await readFile(publishingPlanPath, "utf8"));
  const materializedInline = Array.isArray(materializedPlan["inlineAssets"])
    ? materializedPlan["inlineAssets"]
    : [];
  const materializedCover = String(materializedPlan["coverAsset"]);
  const materialized: Array<{
    assetId: string;
    path: string;
    role: "cover" | "inline";
    sectionId?: string;
  }> = [
    { assetId: "cover", path: materializedCover, role: "cover" },
    ...materializedInline.map((entry, index) => {
      const item = recordValue(entry);
      const expectedAsset = expected[index + 1];
      const sectionId = expectedAsset?.role === "inline" ? expectedAsset.sectionId : undefined;
      return {
        assetId: expected[index + 1]?.assetId ?? `inline-${index + 1}`,
        path: String(item?.["path"]),
        role: "inline" as const,
        ...(sectionId === undefined ? {} : { sectionId }),
      };
    }),
  ];
  const sidecar: WorkflowVisualAssetsSidecar = {
    articleSha256: workflowSha256(input.articleSource),
    assets: await Promise.all(
      materialized.map(async (asset, index) => {
        const bytes = await readFile(path.join(input.projectDirectory, asset.path));
        return {
          assetId: asset.assetId,
          relativePath: asset.path,
          role: asset.role,
          semanticFingerprint: semanticFingerprints[index]!,
          ...(asset.sectionId === undefined ? {} : { sectionId: asset.sectionId }),
          sha256: workflowSha256(bytes),
        };
      }),
    ),
    localPreviewPath,
    publishingVisualPlanPath: publishingPlanPath,
    version: 3,
    visualPlanSha256: workflowSha256(input.visualPlanSource),
  };
  await writePrivateJson(path.join(input.projectDirectory, WORKFLOW_VISUAL_SIDECAR_FILE), sidecar);
  return sidecar;
}

export async function readWorkflowVisualAssetsSidecar(
  projectDirectory: string,
): Promise<WorkflowVisualAssetsSidecar> {
  const input = await readPublishingInput(
    path.join(projectDirectory, WORKFLOW_VISUAL_SIDECAR_FILE),
    VISUAL_PLAN_MAXIMUM_BYTES,
  );
  try {
    return parsedWorkflowVisualAssetsSidecar(JSON.parse(input.bytes.toString("utf8")) as unknown);
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "视觉素材 sidecar（旁车元数据）无法解析。",
    );
  }
}

export async function workflowVisualAssetsFingerprint(projectDirectory: string): Promise<string> {
  try {
    const sidecar = await readWorkflowVisualAssetsSidecar(projectDirectory);
    const assets = await Promise.all(
      sidecar.assets.map(async (asset) => {
        const target = path.resolve(projectDirectory, asset.relativePath);
        if (!isWithinDirectory(target, projectDirectory)) {
          return { assetId: asset.assetId, state: "invalid" };
        }
        try {
          const input = await readPublishingInput(
            target,
            asset.role === "cover" ? MAXIMUM_IMAGE_BYTES : MAXIMUM_INLINE_IMAGE_BYTES,
            asset.role === "cover" ? "cover" : "inline-image",
          );
          return { assetId: asset.assetId, sha256: workflowSha256(input.bytes) };
        } catch {
          return { assetId: asset.assetId, state: "invalid" };
        }
      }),
    );
    return workflowSha256(JSON.stringify({ assets, sidecar }));
  } catch {
    return workflowSha256("visual-assets:missing-or-invalid");
  }
}

export async function validateWorkflowVisualAssets(input: {
  readonly articleSource: string;
  readonly assetsDirectory: string;
  readonly projectDirectory: string;
  readonly visualPlanSource: string;
}): Promise<WorkflowVisualAssetsSidecar> {
  const sidecar = await readWorkflowVisualAssetsSidecar(input.projectDirectory);
  const resolvedLocalPreviewPath = path.resolve(sidecar.localPreviewPath);
  const previewsDirectory = path.resolve(input.projectDirectory, WORKFLOW_LOCAL_PREVIEW_DIRECTORY);
  const legacyLocalPreviewPath = path.resolve(
    input.projectDirectory,
    WORKFLOW_LEGACY_LOCAL_PREVIEW_FILE,
  );
  const versionedPreviewMatch = /^preview-([a-f0-9]{64})\.html$/u.exec(
    path.basename(resolvedLocalPreviewPath),
  );
  const isVersionedPreview =
    isWithinDirectory(resolvedLocalPreviewPath, previewsDirectory) &&
    resolvedLocalPreviewPath !== previewsDirectory &&
    versionedPreviewMatch !== null;
  if (
    sidecar.articleSha256 !== workflowSha256(input.articleSource) ||
    sidecar.visualPlanSha256 !== workflowSha256(input.visualPlanSource) ||
    (!isVersionedPreview && resolvedLocalPreviewPath !== legacyLocalPreviewPath) ||
    path.resolve(sidecar.publishingVisualPlanPath) !==
      path.resolve(input.projectDirectory, WORKFLOW_PUBLISHING_VISUAL_PLAN_FILE)
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "文章、视觉计划或本地预览与视觉素材 sidecar（旁车元数据）不一致。",
    );
  }
  for (const asset of sidecar.assets) {
    const target = path.resolve(input.projectDirectory, asset.relativePath);
    if (!isWithinDirectory(target, path.resolve(input.assetsDirectory))) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        `视觉素材 ${asset.assetId} 不在项目素材目录中。`,
      );
    }
    const materialized = await readPublishingInput(
      target,
      asset.role === "cover" ? MAXIMUM_IMAGE_BYTES : MAXIMUM_INLINE_IMAGE_BYTES,
      asset.role === "cover" ? "cover" : "inline-image",
    );
    if (workflowSha256(materialized.bytes) !== asset.sha256) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        `视觉素材 ${asset.assetId} 已变化，请重新完成 visual-plan 阶段。`,
      );
    }
  }
  await readPublishingInput(
    sidecar.publishingVisualPlanPath,
    VISUAL_PLAN_MAXIMUM_BYTES,
    "visual-plan",
  );
  const preview = await readPublishingInput(sidecar.localPreviewPath, LOCAL_PREVIEW_MAXIMUM_BYTES);
  if (
    versionedPreviewMatch !== null &&
    versionedPreviewMatch[1] !== workflowSha256(preview.bytes)
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "本地带图预览版本与内容哈希不一致，请重新完成 visual-plan 阶段。",
    );
  }
  return sidecar;
}

export function validateVisualPlanPlacementAnchors(
  articleSource: string,
  visualPlanSource: string,
): void {
  const plan = parsedVisualPlan(visualPlanSource);
  const inlineAssets = Array.isArray(plan["inlineAssets"]) ? plan["inlineAssets"] : [];
  const images = inlineAssets.map((rawAsset) => {
    const asset = recordValue(rawAsset);
    const headingIndex = asset?.["placementHeadingIndex"];
    if (
      typeof asset?.["path"] !== "string" ||
      (typeof asset["placementAnchor"] !== "string" &&
        (!Number.isInteger(headingIndex) || Number(headingIndex) < 0))
    ) {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        "正文配图需要安全路径和有效章节引用。",
      );
    }
    return {
      alt: "视觉计划锚点校验",
      ...(typeof headingIndex === "number" ? { headingIndex } : {}),
      logicalPath: asset["path"],
      ...(typeof asset["placementAnchor"] === "string"
        ? { placementAnchor: asset["placementAnchor"] }
        : {}),
    };
  });
  injectCollectedImages(articleSource, images);
}

async function plannedVisualAssets(
  visualPlanFile: string,
  assetsDirectoryInput: string | undefined,
  maximumCoverBytes = MAXIMUM_IMAGE_BYTES,
  maximumInlineBytes = MAXIMUM_INLINE_IMAGE_BYTES,
  fixedSource?: { readonly sha256: string; readonly source: string },
): Promise<{
  readonly cover: PublishingInput;
  readonly coverCropRequest?: CoverCropRequest;
  readonly inline: readonly {
    readonly absolutePath: string;
    readonly alt: string;
    readonly bytes: Buffer;
    readonly headingIndex?: number;
    readonly logicalPath: string;
    readonly path: string;
    readonly placementAnchor?: string;
    readonly plannedPath: string;
    readonly sourceLogicalPath?: string;
  }[];
}> {
  let source: string;
  try {
    if (fixedSource === undefined) {
      source = (
        await readPublishingInput(visualPlanFile, VISUAL_PLAN_MAXIMUM_BYTES, "visual-plan")
      ).bytes.toString("utf8");
    } else {
      const bytes = Buffer.from(fixedSource.source, "utf8");
      if (
        bytes.length === 0 ||
        bytes.length > VISUAL_PLAN_MAXIMUM_BYTES ||
        workflowSha256(bytes) !== fixedSource.sha256
      ) {
        throw new TypeError("fixed visual plan mismatch");
      }
      source = fixedSource.source;
    }
  } catch {
    throw new WechatCliError("DXC_PUBLISHING_VISUAL_PLAN_INVALID");
  }
  const plan = parsedVisualPlan(source);
  const coverAsset = plan["coverAsset"];
  const coverCropRequestValue = recordValue(plan["coverCrop1To1Request"]);
  let coverCropRequest: CoverCropRequest | undefined;
  if (coverCropRequestValue !== undefined) {
    const mode = coverCropRequestValue["mode"];
    if (mode === "auto" && Object.keys(coverCropRequestValue).length === 1) {
      coverCropRequest = { mode: "auto" };
    } else if (
      mode === "preset" &&
      Object.keys(coverCropRequestValue).length === 2 &&
      (["left", "center", "right"] as const).includes(coverCropRequestValue["preset"] as never)
    ) {
      coverCropRequest = {
        mode: "preset",
        preset: coverCropRequestValue["preset"] as "center" | "left" | "right",
      };
    } else if (
      mode === "custom" &&
      Object.keys(coverCropRequestValue).length === 2 &&
      typeof coverCropRequestValue["x"] === "number" &&
      coverCropRequestValue["x"] >= 0 &&
      coverCropRequestValue["x"] <= CONTENT_WORKFLOW_COVER_SQUARE_CROP_MAX_X
    ) {
      coverCropRequest = { mode: "custom", x: coverCropRequestValue["x"] };
    } else {
      throw new WechatCliError(
        "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
        "发布视觉计划包含无效的 1:1 封面裁切请求。",
      );
    }
  }
  const inlineAssets = Array.isArray(plan["inlineAssets"]) ? plan["inlineAssets"] : [];
  if (typeof coverAsset !== "string" || coverAsset.trim().length === 0) {
    throw new WechatCliError("DXC_PUBLISHING_VISUAL_PLAN_INVALID");
  }
  if (assetsDirectoryInput === undefined) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "使用视觉计划时必须显式提供其声明的素材目录。",
    );
  }
  const assetsDirectory = path.resolve(assetsDirectoryInput);
  const projectDirectory = commonDirectory(
    path.dirname(path.resolve(visualPlanFile)),
    assetsDirectory,
  );
  const declaredAssetsDirectory =
    typeof plan["assetsDirectory"] === "string"
      ? path.resolve(projectDirectory, plan["assetsDirectory"])
      : assetsDirectory;
  if (!isWithinDirectory(assetsDirectory, declaredAssetsDirectory)) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "显式素材目录不在视觉计划声明的项目素材目录中。",
    );
  }
  const resolvePlannedAsset = (assetPath: string): string => {
    const target = path.resolve(projectDirectory, assetPath);
    if (
      !isWithinDirectory(target, declaredAssetsDirectory) ||
      !isWithinDirectory(target, assetsDirectory)
    ) {
      throw new WechatCliError("DXC_PUBLISHING_VISUAL_PLAN_INVALID");
    }
    return target;
  };
  const coverAbsolutePath = resolvePlannedAsset(coverAsset);
  const cover = await readContainedPublishingInput(
    coverAbsolutePath,
    maximumCoverBytes,
    [assetsDirectory],
    "cover",
  );
  if (
    fixedSource !== undefined &&
    (typeof plan["coverSha256"] !== "string" || workflowSha256(cover.bytes) !== plan["coverSha256"])
  ) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "固定视觉计划的封面内容与声明哈希不一致。",
    );
  }
  return {
    cover,
    ...(coverCropRequest === undefined ? {} : { coverCropRequest }),
    inline: await Promise.all(
      inlineAssets.map(async (rawAsset) => {
        const asset = recordValue(rawAsset);
        const headingIndex = asset?.["placementHeadingIndex"];
        if (
          typeof asset?.["path"] !== "string" ||
          (typeof asset["placementAnchor"] !== "string" &&
            (!Number.isInteger(headingIndex) || Number(headingIndex) < 0))
        ) {
          throw new WechatCliError(
            "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
            "正文配图需要安全路径和有效章节引用。",
          );
        }
        const absolutePath = resolvePlannedAsset(asset["path"]);
        if (!isWithinDirectory(absolutePath, assetsDirectory)) {
          throw new WechatCliError(
            "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
            `视觉计划声明的素材 ${path.posix.basename(asset["path"])} 不在指定素材目录中。`,
          );
        }
        const materialized = await readContainedPublishingInput(
          absolutePath,
          maximumInlineBytes,
          [assetsDirectory],
          "inline-image",
        );
        if (
          fixedSource !== undefined &&
          (typeof asset["sha256"] !== "string" ||
            workflowSha256(materialized.bytes) !== asset["sha256"])
        ) {
          throw new WechatCliError(
            "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
            "固定视觉计划的正文图片内容与声明哈希不一致。",
          );
        }
        const sourceLogicalPath = asset["sourcePath"];
        if (
          sourceLogicalPath !== undefined &&
          (typeof sourceLogicalPath !== "string" || !isSafeLogicalAssetPath(sourceLogicalPath))
        ) {
          throw new WechatCliError(
            "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
            "正文配图的原始路径必须是项目内安全相对路径。",
          );
        }
        const digest = createHash("sha256").update(absolutePath).digest("hex").slice(0, 12);
        const fileName = safeFileName(path.basename(absolutePath)) || `visual-${digest}.png`;
        return {
          absolutePath,
          alt:
            typeof asset["purpose"] === "string"
              ? asset["purpose"]
              : path.basename(absolutePath, path.extname(absolutePath)),
          bytes: materialized.bytes,
          logicalPath: `assets/dxc-visuals/${digest}-${fileName}`,
          path: materialized.path,
          ...(typeof headingIndex === "number" ? { headingIndex } : {}),
          ...(typeof asset["placementAnchor"] === "string"
            ? { placementAnchor: asset["placementAnchor"] }
            : {}),
          plannedPath: asset["path"],
          ...(sourceLogicalPath === undefined ? {} : { sourceLogicalPath }),
        };
      }),
    ),
  };
}

export async function validateWorkflowVisualPlan(input: {
  readonly articleSource: string;
  readonly assetsDirectory: string;
  readonly projectDirectory: string;
  readonly visualPlanFile: string;
  readonly visualPlanSource: string;
}): Promise<void> {
  const plan = parsedVisualPlan(input.visualPlanSource);
  if (typeof plan["assetsDirectory"] !== "string" || plan["assetsDirectory"].trim().length === 0) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      "视觉计划必须声明项目素材基础目录 assetsDirectory。",
    );
  }
  const expectedAssetsDirectory = path.resolve(input.assetsDirectory);
  const declaredAssetsDirectory = path.resolve(input.projectDirectory, plan["assetsDirectory"]);
  if (declaredAssetsDirectory !== expectedAssetsDirectory) {
    throw new WechatCliError(
      "DXC_PUBLISHING_VISUAL_PLAN_INVALID",
      `视觉计划 assetsDirectory 必须是项目素材基础目录 ${path.relative(input.projectDirectory, expectedAssetsDirectory) || "."}，不能填写其子目录。`,
    );
  }
  await plannedVisualAssets(
    input.visualPlanFile,
    expectedAssetsDirectory,
    MAXIMUM_OPTIMIZABLE_IMAGE_BYTES,
    MAXIMUM_OPTIMIZABLE_IMAGE_BYTES,
  );
  validateVisualPlanPlacementAnchors(input.articleSource, input.visualPlanSource);
}

function logicalInlinePaths(bundle: ReturnType<typeof parseArticleDocument>): readonly string[] {
  return bundle.assets.filter((asset) => asset.role === "inline").map((asset) => asset.logicalPath);
}

function publishingArticleSource(source: string, digestOverride?: string): string {
  const match = ARTICLE_FRONTMATTER.exec(source);
  const yamlSource = match?.[1];
  const body = match?.[2];
  if (yamlSource === undefined || body === undefined) {
    throw new WechatCliError("DXC_PUBLISHING_ARTICLE_INVALID");
  }
  const document = parseDocument(yamlSource, { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new WechatCliError("DXC_PUBLISHING_ARTICLE_INVALID");
  }
  for (const key of LOCAL_WORKFLOW_FRONTMATTER_KEYS) {
    document.delete(key);
  }
  if (digestOverride !== undefined) {
    document.set("digest", digestOverride.trim());
    document.delete("wechat_digest");
  }
  return `---\n${document.toString().trimEnd()}\n---\n${body}`;
}

export async function preparePublishingDraft(input: {
  readonly articleFile: string;
  readonly templateId?: WechatTemplateId;
  readonly allowCapacityRecoveryPreview?: boolean;
  readonly articleSha256?: string;
  readonly articleSource?: string;
  readonly assetsDirectory?: string;
  readonly coverFile?: string;
  readonly digest?: string;
  readonly title?: string;
  readonly visualPlanFile?: string;
  readonly visualPlanSha256?: string;
  readonly visualPlanSource?: string;
}): Promise<PreparedPublishingDraft> {
  if (
    (input.articleSource === undefined) !== (input.articleSha256 === undefined) ||
    (input.visualPlanSource === undefined) !== (input.visualPlanSha256 === undefined)
  ) {
    throw new WechatCliError(
      input.articleSource === undefined && input.articleSha256 === undefined
        ? "DXC_PUBLISHING_VISUAL_PLAN_INVALID"
        : "DXC_PUBLISHING_ARTICLE_INVALID",
      "固定发布输入必须同时提供内容和 SHA-256。",
    );
  }
  const articleInput =
    input.articleSource === undefined
      ? await readPublishingInput(input.articleFile, MAXIMUM_ARTICLE_BYTES)
      : {
          bytes: Buffer.from(input.articleSource, "utf8"),
          path: path.resolve(input.articleFile),
        };
  if (
    articleInput.bytes.length === 0 ||
    articleInput.bytes.length > MAXIMUM_ARTICLE_BYTES ||
    (input.articleSha256 !== undefined &&
      workflowSha256(articleInput.bytes) !== input.articleSha256)
  ) {
    throw new WechatCliError("DXC_PUBLISHING_ARTICLE_INVALID");
  }
  const originalSource = articleInput.bytes.toString("utf8");
  let originalBundle;
  try {
    originalBundle = parseArticleDocument(originalSource);
  } catch {
    throw new WechatCliError("DXC_PUBLISHING_ARTICLE_INVALID");
  }
  const articleDirectory = path.dirname(articleInput.path);
  const availableImages = await collectedImages(input.assetsDirectory, articleDirectory);
  const availableByFileName = new Map(
    availableImages.map((candidate) => [path.basename(candidate), candidate]),
  );
  const projectDirectory =
    input.assetsDirectory === undefined
      ? articleDirectory
      : commonDirectory(articleDirectory, path.resolve(input.assetsDirectory));
  const resolveDeclaredAsset = (logicalPath: string): string =>
    availableByFileName.get(path.posix.basename(logicalPath)) ??
    path.resolve(projectDirectory, logicalPath);
  const referenced = new Set(logicalInlinePaths(originalBundle));
  const automaticAssetDirectories = [
    articleDirectory,
    ...(input.assetsDirectory === undefined ? [] : [path.resolve(input.assetsDirectory)]),
  ];
  const articleCoverCandidate =
    originalBundle.coverImage !== undefined && isSafeLogicalAssetPath(originalBundle.coverImage)
      ? resolveDeclaredAsset(originalBundle.coverImage)
      : undefined;
  const namedCoverCandidate = availableImages.find((candidate) =>
    /^cover(?:[._-]|$)/iu.test(path.basename(candidate)),
  );
  const explicitCover =
    input.coverFile !== undefined && input.coverFile !== "auto" ? input.coverFile : undefined;
  const planned =
    input.visualPlanFile === undefined
      ? undefined
      : await plannedVisualAssets(
          input.visualPlanFile,
          input.assetsDirectory,
          MAXIMUM_IMAGE_BYTES,
          MAXIMUM_INLINE_IMAGE_BYTES,
          input.visualPlanSource === undefined || input.visualPlanSha256 === undefined
            ? undefined
            : { sha256: input.visualPlanSha256, source: input.visualPlanSource },
        );
  const plannedInline = planned?.inline ?? [];
  const plannedReferenceFiles = new Map<string, string>();
  const plannedInlineForInjection = plannedInline.filter((asset) => {
    const referencedLogicalPath = [asset.sourceLogicalPath, asset.plannedPath].find(
      (candidate): candidate is string => candidate !== undefined && referenced.has(candidate),
    );
    if (referencedLogicalPath === undefined) {
      return true;
    }
    plannedReferenceFiles.set(referencedLogicalPath, asset.absolutePath);
    return false;
  });
  const referencedFilesByLogicalPath = new Map(
    [...referenced].map((logicalPath) => [
      logicalPath,
      plannedReferenceFiles.get(logicalPath) ?? resolveDeclaredAsset(logicalPath),
    ]),
  );
  const referencedFiles = new Set(referencedFilesByLogicalPath.values());
  const coverCandidate =
    explicitCover ?? planned?.cover.path ?? articleCoverCandidate ?? namedCoverCandidate;
  const coverMode =
    explicitCover !== undefined
      ? "explicit-file"
      : planned?.cover !== undefined
        ? "visual-plan"
        : articleCoverCandidate !== undefined
          ? "article-frontmatter"
          : namedCoverCandidate !== undefined
            ? "assets-directory"
            : undefined;
  const pickupCandidates = availableImages.filter(
    (candidate) =>
      candidate !== namedCoverCandidate &&
      candidate !== articleCoverCandidate &&
      !referencedFiles.has(path.resolve(candidate)) &&
      input.visualPlanFile === undefined,
  );
  const injected = [
    ...plannedInlineForInjection,
    ...pickupCandidates
      .slice(0, Math.max(0, MAXIMUM_INLINE_IMAGES - referenced.size))
      .map((candidate) => {
        const digest = createHash("sha256").update(candidate).digest("hex").slice(0, 12);
        const fileName = safeFileName(path.basename(candidate)) || `visual-${digest}.png`;
        return {
          absolutePath: candidate,
          alt: path.basename(candidate, path.extname(candidate)),
          logicalPath: `assets/dxc-visuals/${digest}-${fileName}`,
        };
      })
      .filter((asset) => !referenced.has(asset.logicalPath)),
  ];
  const materializedSource = injectCollectedImages(originalSource, injected);
  let finalSource;
  let bundle;
  try {
    parseArticleDocument(materializedSource);
    finalSource = publishingArticleSource(materializedSource, input.digest);
    bundle = parseArticleDocument(finalSource);
  } catch (error) {
    if (error instanceof WechatCliError) {
      throw error;
    }
    throw new WechatCliError("DXC_PUBLISHING_ARTICLE_INVALID");
  }
  bundle = input.title === undefined ? bundle : applyPublishingTitle(bundle, input.title);
  // Visual-only preparation has no final template binding; keep its minimal baseline.
  const templateId =
    input.templateId ??
    (input.allowCapacityRecoveryPreview === true ? bundle.templateHint : undefined);
  const localRender = renderWechatArticle(bundle, templateId === undefined ? {} : { templateId });
  if (
    !localRender.preflight.ok &&
    !(
      input.allowCapacityRecoveryPreview === true &&
      isWechatCapacityOnlyFailure(localRender.preflight)
    )
  ) {
    const digestTooLong = localRender.preflight.errors.some(
      (error) => error.code === "DIGEST_TOO_LONG",
    );
    const guidance = digestTooLong
      ? `摘要为 ${localRender.preflight.metrics.digestCharacters}/${WECHAT_DIGEST_CHARACTER_LIMIT} 个 Unicode 字符；请缩短 article frontmatter 中的 digest 后重新预览。`
      : `本地预检未通过：${localRender.preflight.errors
          .map((error) => `${error.code}（${error.message}）`)
          .join("；")}`;
    throw new WechatCliError(
      "DXC_PUBLISHING_PREFLIGHT_FAILED",
      guidance,
      false,
      digestTooLong
        ? {
            currentLength: localRender.preflight.metrics.digestCharacters,
            max: WECHAT_DIGEST_CHARACTER_LIMIT,
            metadataField: "digest",
          }
        : undefined,
    );
  }
  if (localRender.preflight.metrics.imageCount > MAXIMUM_INLINE_IMAGES) {
    throw new WechatCliError("DXC_PUBLISHING_TOO_MANY_INLINE_IMAGES");
  }

  const injectedByLogicalPath = new Map(
    injected.map((asset) => [asset.logicalPath, asset.absolutePath]),
  );
  const fixedPlannedByPath = new Map(
    plannedInline.map((asset) => [path.resolve(asset.absolutePath), asset] as const),
  );
  const inlineAssets = await Promise.all(
    logicalInlinePaths(bundle).map(async (logicalPath): Promise<PreparedInlineAsset> => {
      const target =
        injectedByLogicalPath.get(logicalPath) ??
        referencedFilesByLogicalPath.get(logicalPath) ??
        path.resolve(articleDirectory, logicalPath);
      const asset =
        fixedPlannedByPath.get(path.resolve(target)) ??
        (await readContainedPublishingInput(
          target,
          MAXIMUM_INLINE_IMAGE_BYTES,
          automaticAssetDirectories,
          "inline-image",
        ));
      return {
        ...asset,
        logicalPath,
        mediaType: publishingImageMediaType(asset.path),
      };
    }),
  );

  if (coverCandidate === undefined || coverMode === undefined) {
    throw new WechatCliError(
      "DXC_PUBLISHING_COVER_REQUIRED",
      "没有找到可交付封面。请在当前视觉步骤生成内容封面并保存为素材目录中的 cover.png。",
    );
  }
  const cover =
    coverMode === "visual-plan" && planned !== undefined
      ? planned.cover
      : explicitCover === undefined
        ? await readContainedPublishingInput(
            coverCandidate,
            MAXIMUM_IMAGE_BYTES,
            automaticAssetDirectories,
            "cover",
          )
        : await readPublishingInput(coverCandidate, MAXIMUM_IMAGE_BYTES, "cover");
  publishingImageMediaType(cover.path);
  const resolvedCoverCrop = await resolvePublishingCoverCrop(
    cover,
    planned?.coverCropRequest ?? { mode: "auto" },
  );

  return {
    article: {
      bytes: Buffer.from(finalSource, "utf8"),
      path: articleInput.path,
    },
    bundle,
    collectedInlineCount: injected.length,
    cover,
    coverCrop: resolvedCoverCrop.crop,
    coverMode,
    coverSquarePreview: resolvedCoverCrop.squarePreview,
    inlineAssets,
    localRender,
  };
}
