import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import {
  articleWechatTargetSchema,
  type ArticleWechatTarget,
  CONTENT_ANTI_AI_CHECK_IDS,
  CONTENT_ANTI_AI_REVIEW_GROUPS,
  CONTENT_ANTI_AI_REVIEW_VERSION,
  CONTENT_ARTIFACT_KINDS,
  CONTENT_STAGE_DEFINITIONS,
  CONTENT_FILE_ENTRY_OPTIONS,
  contentWorkflowInspectResultSchema,
  type ContentWorkflowInspectResult,
  CONTENT_WORKFLOW_ACTIVE_OPERATIONS,
  CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_MESSAGE,
  CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_RECOVERY,
  contentProjectListResultSchema,
  contentAntiAiReviewArtifactSchema,
  contentWorkflowContextSchema,
  type ContentArtifactKind,
  type ArticleBundle,
  type ContentConfirmationPolicy,
  type ContentProjectListResult,
  type ContentWorkflowActiveOperation,
  type ContentWorkflowConstraints,
  type ContentWorkflowContext,
  type ContentWorkflowNextAction,
  type ContentWorkflowNextResult,
  type ContentWorkflowResources,
  type ContentWorkflowSection,
  type ContentWorkflowWorkItem,
} from "@dxc/contracts";
import {
  WECHAT_AUTHOR_CHARACTER_LIMIT,
  WECHAT_DIGEST_CHARACTER_LIMIT,
  WECHAT_TITLE_CHARACTER_LIMIT,
  ArticleDocumentValidationError,
  parseArticleDocument,
  wechatAuthorDisplayCharacters,
  wechatAuthorFits,
  wechatAuthorWidthUnits,
  wechatReaderVisibleText,
} from "@dxc/renderer-wechat";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import type { PreparedArticleImport } from "./article-import.js";

import { AuthorLearningLifecycle } from "./author-learning.js";
import {
  ensurePrivateDirectory,
  LocalStateError,
  readPrivateFile,
  withLocalWrites,
  writePrivateBuffer,
  writePrivateJson,
} from "./local-state.js";
import {
  PUBLISHING_COVER_MAXIMUM_BYTES,
  PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES,
  PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT,
  finalizeWorkflowVisualAssets,
  parseWorkflowArticleSections,
  reusableWorkflowVisualAssetIds,
  readWorkflowVisualAssetsSidecar,
  validateWorkflowVisualAssets,
  validateWorkflowSemanticVisualPlan,
  validateWorkflowPublishingVisualPlanBinding,
  workflowVisualAssetsFingerprint,
  workflowVisualAssetAssignments,
} from "./publishing-assets.js";
import { ProjectCli, ProjectCliError, type ContentProjectLocation } from "./project.js";
import { ProfileCli } from "./profile.js";
import { PROJECT_CONTEXT_MAXIMUM_BYTES, writeProjectContext } from "./project-context.js";
import { WechatCliError } from "./wechat-error.js";

const WORKFLOW_STATE_FILE = ".dxc/workflow.json";
const WORKFLOW_STATE_MAXIMUM_BYTES = 16 * 1024;
const ARTIFACT_MAXIMUM_BYTES = 5 * 1024 * 1024;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const WORK_ITEM_PATTERN = /^wi2_([A-Za-z0-9_-]{1,240})\.([a-f0-9]{32})$/u;
const CHOICE_PATTERN = /^choice2_([A-Za-z0-9_-]{1,96})\.([a-f0-9]{32})$/u;
const WORK_ITEM_ENCODING_VERSION = 2;
const PROJECT_CONTEXT_FILE = ".dxc/context.json";
const ARTICLE_REVIEW_FILE = ".dxc/article-review.json";
const ARTICLE_REVIEW_MAXIMUM_BYTES = 256 * 1024;
const PUBLISHING_VISUAL_PLAN_MAXIMUM_BYTES = 128 * 1024;
const PURE_PLACEHOLDER_LINE =
  /^[\u005b<（(【{]*\s*(?:TODO|TBD|待填写|待补充|请填写)\s*[\u005d>）)】}]*[。.!！]?$/iu;
const LABELED_PLACEHOLDER_LINE =
  /^(?:背景|目标|读者|问题|结论|证据|资料|结构|大纲|要点|内容|摘要|备注|标题|论点|论据|行动|来源)\s*[:：]\s*[\u005b<（(【{]*\s*(?:TODO|TBD|待填写|待补充|请填写)\s*[\u005d>）)】}]*[。.!！]?$/iu;

export type WorkflowStep = ContentArtifactKind;

interface WorkflowState {
  readonly targets?: ArticleWechatTarget[];
  readonly confirmationPolicy?: "auto-until-delivery";
  readonly lastCompletedStep: WorkflowStep | null;
  readonly projectId: string;
  readonly updatedAt: string;
  readonly version: 1;
}

type WorkItemAction =
  | "article-review"
  | "completed"
  | "delivery-confirm"
  | "delivery-preview"
  | "knowledge-repair"
  | "project-revision"
  | "review-revision"
  | "stage"
  | "stage-confirm"
  | "visual-assets";

// Append only: the array index is part of the compact public work item encoding.
const WORK_ITEM_ACTIONS: readonly WorkItemAction[] = [
  "completed",
  "delivery-confirm",
  "delivery-preview",
  "knowledge-repair",
  "review-revision",
  "stage",
  "stage-confirm",
  "visual-assets",
  "project-revision",
  "article-review",
];

interface WorkItemPayload {
  readonly accountFingerprint?: string;
  readonly action: WorkItemAction;
  readonly bindingFingerprint?: string;
  readonly cursorFingerprint: string;
  readonly inputFingerprint: string;
  readonly outputFingerprint?: string;
  readonly projectId: string;
  readonly stage: WorkflowStep;
  readonly version: 1;
}

interface ResolvedWorkItem {
  readonly location: ContentProjectLocation;
  readonly payload: WorkItemPayload;
  readonly state: WorkflowState;
}

export interface WorkflowProjectSummary {
  readonly projectId: string;
  readonly title: string;
}

export interface WorkflowDeliveryInputs {
  readonly targets?: ArticleWechatTarget[];
  readonly articleFile: string;
  readonly articleSha256: string;
  readonly articleSource: string;
  readonly assetsDirectory: string;
  readonly project: WorkflowProjectSummary;
  readonly projectDirectory: string;
  readonly title: string;
  readonly visualPlanFile: string;
  readonly visualPlanSha256: string;
  readonly visualPlanSource: string;
  readonly confirmationChangeReason?: "account";
}

export interface WorkflowCompletedDeliveryInputs {
  readonly articleTitle: string;
  readonly project: WorkflowProjectSummary;
  readonly projectDirectory: string;
}

export class WorkflowCliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, boolean | number | string>>,
    readonly fields?: Readonly<Record<string, boolean | number | string | readonly string[]>>,
  ) {
    super(message);
    this.name = "WorkflowCliError";
  }
}

const ACTIVE_WORKFLOW_OPERATION_LABELS: Readonly<Record<ContentWorkflowActiveOperation, string>> = {
  "advancing-stage": "验收并推进当前内容阶段",
  "confirming-stage": "确认并推进当前内容阶段",
  "delivering-draft": "创建或更新微信公众号草稿",
  "generating-assets": "校验并登记当前视觉素材",
  "generating-preview": "生成或刷新最终预览",
  "managing-draft": "核对或管理微信公众号草稿",
  "repairing-knowledge": "处理当前知识采用修复",
  "selecting-revision": "应用当前返修选择",
  "starting-workflow": "初始化当前文章工作流",
  "workflow-operation": "处理当前文章",
};

function isActiveWorkflowOperation(
  value: string | undefined,
): value is ContentWorkflowActiveOperation {
  return (
    value !== undefined &&
    CONTENT_WORKFLOW_ACTIVE_OPERATIONS.includes(value as ContentWorkflowActiveOperation)
  );
}

export function workflowBusyError(error: LocalStateError): WorkflowCliError {
  const activeOperation = isActiveWorkflowOperation(error.contention?.activeOperation)
    ? error.contention.activeOperation
    : "workflow-operation";
  const activeSince =
    error.contention?.activeSince !== undefined &&
    !Number.isNaN(Date.parse(error.contention.activeSince))
      ? new Date(error.contention.activeSince).toISOString()
      : new Date().toISOString();
  return new WorkflowCliError(
    "DXC_WORKFLOW_BUSY",
    `当前文章正在${ACTIVE_WORKFLOW_OPERATION_LABELS[activeOperation]}；原调用已取得执行权，本次没有推进。`,
    {
      activeOperation,
      activeSince,
      ...(error.contention?.invocationId === undefined
        ? {}
        : { invocationId: error.contention.invocationId }),
    },
    {
      reason: "active-operation",
      recovery: "保留原调用并停止当前回合；当前调用不得启动新的 CLI 调用。",
      retryAllowed: false,
      retryable: false,
    },
  );
}

export function workflowLockOperation(
  action: ContentWorkflowNextAction["type"],
): ContentWorkflowActiveOperation {
  switch (action) {
    case "run-stage":
    case "review-article":
      return "advancing-stage";
    case "generate-assets":
      return "generating-assets";
    case "confirm-stage":
      return "confirming-stage";
    case "select-revision":
      return "selecting-revision";
    case "confirm-knowledge-repair":
      return "repairing-knowledge";
    case "preview":
    case "select-choice":
      return "generating-preview";
    case "confirm-delivery":
      return "delivering-draft";
    case "manage-draft":
    case "completed":
      return "managing-draft";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function workflowState(value: unknown, projectId: string): WorkflowState | undefined {
  if (!isRecord(value) || value["version"] !== 1 || value["projectId"] !== projectId) {
    return undefined;
  }
  const targets = articleWechatTargetSchema.array().min(1).optional().safeParse(value["targets"]);
  if (!targets.success) return undefined;
  const lastCompletedStep = value["lastCompletedStep"];
  const updatedAt = value["updatedAt"];
  if (
    (lastCompletedStep !== null &&
      !CONTENT_ARTIFACT_KINDS.includes(lastCompletedStep as ContentArtifactKind)) ||
    typeof updatedAt !== "string" ||
    Number.isNaN(Date.parse(updatedAt)) ||
    (value["confirmationPolicy"] !== undefined &&
      value["confirmationPolicy"] !== "auto-until-delivery")
  ) {
    return undefined;
  }
  return {
    ...(targets.data ? { targets: targets.data } : {}),
    ...(value["confirmationPolicy"] === "auto-until-delivery"
      ? { confirmationPolicy: "auto-until-delivery" as const }
      : {}),
    lastCompletedStep: lastCompletedStep as WorkflowStep | null,
    projectId,
    updatedAt,
    version: 1,
  };
}

function statePath(directory: string): string {
  return path.join(directory, WORKFLOW_STATE_FILE);
}

function projectSummary(location: ContentProjectLocation): WorkflowProjectSummary {
  return { projectId: location.manifest.projectId, title: location.manifest.title };
}

function nextStep(lastCompletedStep: WorkflowStep | null): WorkflowStep | null {
  const nextIndex =
    lastCompletedStep === null ? 0 : CONTENT_ARTIFACT_KINDS.indexOf(lastCompletedStep) + 1;
  return CONTENT_ARTIFACT_KINDS[nextIndex] ?? null;
}

function previousStep(step: WorkflowStep): WorkflowStep | null {
  const index = CONTENT_ARTIFACT_KINDS.indexOf(step);
  return index <= 0 ? null : (CONTENT_ARTIFACT_KINDS[index - 1] ?? null);
}

function requestedStep(value: string): WorkflowStep {
  if (!CONTENT_ARTIFACT_KINDS.includes(value as WorkflowStep)) {
    throw new WorkflowCliError(
      "DXC_WORKFLOW_STEP_INVALID",
      `未知阶段 ${value}。请使用 ${CONTENT_ARTIFACT_KINDS.join("、")}。`,
    );
  }
  return value as WorkflowStep;
}

function requiresStageConfirmation(policy: ContentConfirmationPolicy, step: WorkflowStep): boolean {
  if (step === "delivery" || policy === "auto-until-delivery") {
    return false;
  }
  if (policy === "review-every-stage") {
    return true;
  }
  return ["article", "titles", "visual-plan", "quality-review"].includes(step);
}

function stageLabel(step: WorkflowStep): string {
  return (
    {
      article: "正文",
      brief: "Brief",
      delivery: "微信交付",
      outline: "大纲",
      "quality-review": "审校结果",
      research: "研究结果",
      titles: "最终标题",
      "visual-plan": "图片和视觉结果",
    } satisfies Record<WorkflowStep, string>
  )[step];
}

const REVIEW_REVISION_STAGES = CONTENT_ARTIFACT_KINDS.filter(
  (stage): stage is Exclude<WorkflowStep, "quality-review" | "delivery"> =>
    stage !== "quality-review" && stage !== "delivery",
);

function revisionLabel(stage: (typeof REVIEW_REVISION_STAGES)[number]): string {
  return (
    {
      article: "修改正文",
      brief: "修改 Brief",
      outline: "修改大纲",
      research: "修改研究结果",
      titles: "修改标题",
      "visual-plan": "修改图片和视觉结果",
    } satisfies Record<(typeof REVIEW_REVISION_STAGES)[number], string>
  )[stage];
}

function encodeRevisionChoice(workItemId: string, stage: WorkflowStep): string {
  const stageIndex = REVIEW_REVISION_STAGES.indexOf(
    stage as (typeof REVIEW_REVISION_STAGES)[number],
  );
  if (stageIndex < 0) {
    throw invalidRevisionChoice("返修 choiceId 阶段无效。");
  }
  const payload = Buffer.concat([
    Buffer.from([0, stageIndex]),
    Buffer.from(sha256(workItemId).slice(0, 32), "hex"),
  ]).toString("base64url");
  return `choice2_${payload}.${sha256(payload).slice(0, 32)}`;
}

function decodeRevisionChoice(choiceId: string, workItemId: string): WorkflowStep {
  const match = CHOICE_PATTERN.exec(choiceId);
  if (
    match === null ||
    match[1] === undefined ||
    match[2] === undefined ||
    sha256(match[1]).slice(0, 32) !== match[2]
  ) {
    throw invalidRevisionChoice("返修 choiceId 无效。");
  }
  const payload = Buffer.from(match[1], "base64url");
  const stage = REVIEW_REVISION_STAGES[payload[1] ?? -1];
  if (
    payload.length !== 18 ||
    payload[0] !== 0 ||
    stage === undefined ||
    payload.toString("base64url") !== match[1]
  ) {
    throw invalidRevisionChoice("返修 choiceId 载荷无效。");
  }
  if (payload.subarray(2).toString("hex") !== sha256(workItemId).slice(0, 32)) {
    throw new WorkflowCliError(
      "DXC_WORK_ITEM_STALE",
      "返修选项不属于当前返修工作项，请使用当前返回的选项。",
      { workItemId },
      {
        expected: workItemId,
        field: "workItemId",
        recovery: "丢弃过期选项，原样使用当前返修工作项返回的 choiceId。",
        retryable: false,
      },
    );
  }
  return stage;
}

function invalidRevisionChoice(message: string): WorkflowCliError {
  return new WorkflowCliError("DXC_WORK_ITEM_INVALID", message, undefined, {
    actual: "格式、版本、载荷或完整性无效",
    expected: "当前返修工作项结构化结果原样返回的 choiceId",
    field: "choiceId",
    recovery: "停止当前回合，不执行其他动作。",
    retryable: false,
  });
}

function frontmatter(source: string): Record<string, unknown> {
  const yaml = FRONTMATTER.exec(source)?.[1];
  if (yaml === undefined) {
    return {};
  }
  try {
    const value = parseYaml(yaml, { maxAliasCount: 10, uniqueKeys: true }) as unknown;
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function selectedTitle(value: Record<string, unknown>): string | undefined {
  const title = value["selectedTitle"];
  return typeof title === "string" && title.trim().length > 0 ? title.trim() : undefined;
}

function canonicalArtifactSource(source: string): string {
  const match = FRONTMATTER.exec(source);
  if (match === null) {
    return source;
  }
  return `${match[0].replace(/^dxcScaffold: true\r?\n/gmu, "")}${source.slice(match[0].length)}`;
}

function artifactReaderBody(source: string): string {
  const emptyFrontmatter = /^---\r?\n---(?:\r?\n|$)/u.exec(source);
  if (emptyFrontmatter !== null) {
    return source.slice(emptyFrontmatter[0].length).trim();
  }
  return source.replace(FRONTMATTER, "").trim();
}

function hasIncompleteMarkdownBody(source: string): boolean {
  let fenced = false;
  let hasContent = false;
  for (const rawLine of artifactReaderBody(source).split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (/^(?:```|~~~)/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (line.length === 0 || /^#{1,6}(?:\s|$)/u.test(line)) {
      continue;
    }
    hasContent = true;
    if (fenced || /^>/u.test(line)) {
      continue;
    }
    const normalized = line.replace(/^[-*+]\s+/u, "").trim();
    if (PURE_PLACEHOLDER_LINE.test(normalized) || LABELED_PLACEHOLDER_LINE.test(normalized)) {
      return true;
    }
  }
  return !hasContent;
}

function artifactPath(location: ContentProjectLocation, kind: ContentArtifactKind): string {
  return path.join(location.directory, location.manifest.artifacts[kind]);
}

async function migrateLegacyArtifactMarker(target: string, source: string): Promise<string> {
  const migrated = canonicalArtifactSource(source);
  if (migrated === source) {
    return source;
  }
  const latest = await readFile(target, "utf8");
  if (latest !== source) {
    if (canonicalArtifactSource(latest) === latest) {
      return latest;
    }
    throw new WorkflowCliError(
      "DXC_WORKFLOW_ARTIFACT_BUSY",
      "阶段产物正在变化；为避免覆盖当前编辑，本次没有修改文件。",
      { path: target },
      {
        actual: "读取期间产物发生变化",
        expected: "内容稳定的当前阶段产物",
        field: "artifact",
        recovery: "停止当前回合；完成当前编辑后，再明确要求继续当前阶段。",
        retryable: false,
      },
    );
  }
  await writePrivateBuffer(target, Buffer.from(migrated));
  return migrated;
}

async function readArtifact(
  location: ContentProjectLocation,
  kind: ContentArtifactKind,
): Promise<string> {
  const target = path.resolve(location.directory, location.manifest.artifacts[kind]);
  const relative = path.relative(location.directory, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new WorkflowCliError(
      "DXC_WORKFLOW_ARTIFACT_INVALID",
      `${kind} 产物路径不在项目目录中。`,
      { path: target, stage: kind },
    );
  }
  try {
    const metadata = await lstat(target);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size === 0 ||
      metadata.size > ARTIFACT_MAXIMUM_BYTES
    ) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTIFACT_INVALID",
        `${kind} 产物为空、过大或不是普通文件。`,
        { path: target, stage: kind },
      );
    }
    return await migrateLegacyArtifactMarker(target, await readFile(target, "utf8"));
  } catch (error) {
    if (error instanceof WorkflowCliError) {
      throw error;
    }
    throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_MISSING", `缺少命名输入或产物 ${kind}。`, {
      path: target,
      stage: kind,
    });
  }
}

async function artifactAvailability(
  location: ContentProjectLocation,
  kind: ContentArtifactKind,
): Promise<
  | { readonly availability: "missing" }
  | { readonly availability: "present"; readonly hash: string; readonly path: string }
> {
  const target = artifactPath(location, kind);
  try {
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size <= 0) {
      return { availability: "missing" };
    }
    const source = await migrateLegacyArtifactMarker(target, await readFile(target, "utf8"));
    return { availability: "present", hash: sha256(source), path: target };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return { availability: "missing" };
    }
    throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_INVALID", `无法安全读取命名输入 ${kind}。`, {
      path: target,
      stage: kind,
    });
  }
}

function stageScaffold(stage: WorkflowStep, title: string): string {
  switch (stage) {
    case "article":
      return `---\ntitle: ""\nauthor: ""\ndigest: ""\ntags: []\n---\n\n# ${title}\n`;
    case "titles":
      return `---\nselectedTitle: ""\n---\n\n# 标题候选\n`;
    case "visual-plan":
      return `---\ncover:\n  purpose: ""\n  crop1To1:\n    mode: auto\ninline: []\n---\n\n# 视觉计划\n`;
    case "quality-review":
      return `---\nverdict: block\n---\n\n# 审校结果\n`;
    case "delivery":
      return "# 微信草稿交付\n";
    default:
      return `# ${stageLabel(stage)}\n`;
  }
}

function articleReviewScaffold(articleSha256: string): Record<string, unknown> {
  return {
    checklistVersion: CONTENT_ANTI_AI_REVIEW_VERSION,
    checks: CONTENT_ANTI_AI_CHECK_IDS.map((checkId) => ({
      checkId,
      finding: "",
      location: "",
      status: "unverified",
    })),
    reviewedArticleSha256: articleSha256,
    verdict: "block",
  };
}

async function ensureStageScaffold(
  location: ContentProjectLocation,
  stage: WorkflowStep,
): Promise<"created" | "existing" | "not-applicable"> {
  if (stage === "delivery") {
    return "not-applicable";
  }
  const target = artifactPath(location, stage);
  try {
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTIFACT_INVALID",
        `${stage} 输出位置不是普通文件。`,
        { path: target, stage },
      );
    }
    if (metadata.size > 0) {
      if (metadata.size <= ARTIFACT_MAXIMUM_BYTES) {
        const source = await readFile(target, "utf8");
        await migrateLegacyArtifactMarker(target, source);
      }
      return "existing";
    }
  } catch (error) {
    if (
      error instanceof WorkflowCliError ||
      !(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
    ) {
      throw error;
    }
  }
  await writePrivateBuffer(target, Buffer.from(stageScaffold(stage, location.manifest.title)));
  return "created";
}

async function workflowSections(
  location: ContentProjectLocation,
  stage: WorkflowStep,
): Promise<readonly ContentWorkflowSection[] | undefined> {
  if (stage !== "visual-plan") {
    return undefined;
  }
  const article = await artifactAvailability(location, "article");
  if (article.availability === "missing") {
    return [];
  }
  return parseWorkflowArticleSections(await readFile(article.path, "utf8"));
}

function workflowConstraints(stage: WorkflowStep): ContentWorkflowConstraints {
  if (stage === "article" || stage === "titles") {
    return {
      authorMaxCharacters: WECHAT_AUTHOR_CHARACTER_LIMIT,
      digestMaxCharacters: WECHAT_DIGEST_CHARACTER_LIMIT,
      titleMaxCharacters: WECHAT_TITLE_CHARACTER_LIMIT,
    };
  }
  if (stage === "visual-plan" || stage === "delivery") {
    return {
      coverMaxBytes: PUBLISHING_COVER_MAXIMUM_BYTES,
      inlineImageMaxBytes: PUBLISHING_INLINE_IMAGE_MAXIMUM_BYTES,
      inlineImageMaxCount: PUBLISHING_INLINE_IMAGE_MAXIMUM_COUNT,
      supportedImageTypes: ["image/jpeg", "image/png"],
    };
  }
  return {};
}

async function namedResources(
  location: ContentProjectLocation,
  stage: WorkflowStep,
  scaffold: "created" | "existing" | "not-applicable",
): Promise<ContentWorkflowResources> {
  const definition = CONTENT_STAGE_DEFINITIONS[stage];
  const inputs: Record<
    string,
    { availability: "missing" } | { availability: "present"; path: string }
  > = {};
  for (const kind of [...definition.inputs.required, ...definition.inputs.optional]) {
    const availability = await artifactAvailability(location, kind);
    inputs[kind] =
      availability.availability === "missing"
        ? { availability: "missing" }
        : { availability: "present", path: availability.path };
  }
  const imported = await importedSource(location);
  if (imported !== undefined)
    inputs["source-article"] = { availability: "present", path: imported.path };
  return {
    inputs,
    output: { path: artifactPath(location, definition.output), scaffold },
  };
}

async function importedSource(
  location: ContentProjectLocation,
): Promise<{ path: string; hash: string } | undefined> {
  const target = path.join(location.directory, ".dxc/source-article.md");
  try {
    return { path: target, hash: sha256(await readPrivateFile(target, ARTIFACT_MAXIMUM_BYTES)) };
  } catch (error) {
    if (error instanceof LocalStateError && error.failure === "missing") return undefined;
    throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_INVALID", "无法安全读取已采用的原始稿件。");
  }
}

async function inputFingerprint(
  location: ContentProjectLocation,
  stage: WorkflowStep,
  context?: ContentWorkflowContext,
): Promise<string> {
  const definition = CONTENT_STAGE_DEFINITIONS[stage];
  const inputs: Record<string, unknown> = {};
  for (const kind of [...definition.inputs.required, ...definition.inputs.optional]) {
    const availability = await artifactAvailability(location, kind);
    inputs[kind] =
      availability.availability === "missing"
        ? { availability: "missing" }
        : { availability: "present", hash: availability.hash };
  }
  if (stage === "delivery") {
    inputs["visual-assets"] = await workflowVisualAssetsFingerprint(location.directory);
    try {
      inputs["project-knowledge-context"] = sha256(
        await readPrivateFile(
          path.join(location.directory, PROJECT_CONTEXT_FILE),
          PROJECT_CONTEXT_MAXIMUM_BYTES,
        ),
      );
    } catch (error) {
      inputs["project-knowledge-context"] =
        error instanceof LocalStateError && error.failure === "missing" ? "missing" : "unreadable";
    }
  }
  const imported = await importedSource(location);
  if (imported !== undefined) inputs["source-article"] = imported.hash;
  if (context !== undefined) {
    inputs["long-lived-context"] = sha256(JSON.stringify(context));
  }
  return sha256(JSON.stringify(inputs));
}

interface ProjectKnowledgeSnapshot {
  readonly adoptedKnowledge: ContentWorkflowContext["adoptedKnowledge"];
  readonly quoteVerbatimGuards: ReadonlyMap<string, string>;
}

interface ForbiddenKnowledgeRepairSnapshot {
  readonly adoptedKnowledge: ContentWorkflowContext["adoptedKnowledge"];
  readonly authorContext?: unknown;
  readonly fingerprint: string;
  readonly labels: readonly string[];
  readonly quoteVerbatimGuards: readonly { readonly knowledgeRef: string; readonly text: string }[];
  readonly schemaVersion: "1" | "2" | "3";
}

function forbiddenKnowledgeRepairSnapshot(
  source: string,
  allowEmpty = false,
): ForbiddenKnowledgeRepairSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(source) as unknown;
  } catch {
    throw new WorkflowCliError("DXC_WORKFLOW_STATE_INVALID", "项目知识上下文已损坏，未执行修复。");
  }
  if (
    !isRecord(value) ||
    (value["schemaVersion"] !== "1" &&
      value["schemaVersion"] !== "2" &&
      value["schemaVersion"] !== "3") ||
    Object.keys(value).some(
      (key) =>
        !["adoptedKnowledge", "authorContext", "quoteVerbatimGuards", "schemaVersion"].includes(
          key,
        ),
    ) ||
    !Array.isArray(value["adoptedKnowledge"]) ||
    !Array.isArray(value["quoteVerbatimGuards"]) ||
    value["adoptedKnowledge"].length > 20 ||
    value["quoteVerbatimGuards"].length > 20
  ) {
    throw new WorkflowCliError("DXC_WORKFLOW_STATE_INVALID", "项目知识上下文已损坏，未执行修复。");
  }
  const forbiddenRefs = new Set<string>();
  const labels: string[] = [];
  const retained: unknown[] = [];
  for (const item of value["adoptedKnowledge"] as unknown[]) {
    if (
      isRecord(item) &&
      item["sourceType"] === "quote" &&
      item["verbatimUse"] === "do-not-use-verbatim"
    ) {
      if (
        typeof item["knowledgeRef"] !== "string" ||
        !/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u.test(item["knowledgeRef"]) ||
        typeof item["label"] !== "string" ||
        item["label"].trim().length < 1 ||
        [...item["label"]].length > 300
      ) {
        throw new WorkflowCliError(
          "DXC_WORKFLOW_STATE_INVALID",
          "禁止采用项本身已损坏，不能执行有损修复。",
        );
      }
      forbiddenRefs.add(item["knowledgeRef"]);
      labels.push(item["label"].trim());
    } else {
      retained.push(item);
    }
  }
  const adopted = contentWorkflowContextSchema.shape.adoptedKnowledge.safeParse(retained);
  const guards: Array<{ knowledgeRef: string; text: string }> = [];
  for (const guard of value["quoteVerbatimGuards"] as unknown[]) {
    if (
      !isRecord(guard) ||
      typeof guard["knowledgeRef"] !== "string" ||
      !/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u.test(guard["knowledgeRef"]) ||
      typeof guard["text"] !== "string" ||
      guard["text"].trim().length < 1 ||
      [...guard["text"]].length > 2_000
    ) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_STATE_INVALID",
        "金句校验上下文还有其他损坏，未执行部分修复。",
      );
    }
    if (!forbiddenRefs.has(guard["knowledgeRef"])) {
      guards.push({ knowledgeRef: guard["knowledgeRef"], text: guard["text"] });
    }
  }
  if (!adopted.success || (!allowEmpty && labels.length === 0)) {
    throw new WorkflowCliError(
      "DXC_WORKFLOW_STATE_INVALID",
      labels.length === 0
        ? "当前项目没有可修复的禁止采用项。"
        : "项目知识上下文还有其他损坏，未执行部分修复。",
    );
  }
  return {
    adoptedKnowledge: adopted.data,
    ...(value["authorContext"] === undefined ? {} : { authorContext: value["authorContext"] }),
    fingerprint: sha256(source),
    labels,
    quoteVerbatimGuards: guards,
    schemaVersion: value["schemaVersion"],
  };
}

async function projectKnowledgeSnapshot(
  location: ContentProjectLocation,
): Promise<ProjectKnowledgeSnapshot> {
  try {
    const value = JSON.parse(
      await readPrivateFile(
        path.join(location.directory, PROJECT_CONTEXT_FILE),
        PROJECT_CONTEXT_MAXIMUM_BYTES,
      ),
    ) as unknown;
    const rawAdopted = isRecord(value) ? value["adoptedKnowledge"] : undefined;
    const adoptedItems: readonly unknown[] = Array.isArray(rawAdopted) ? rawAdopted : [];
    const forbidden = adoptedItems.find(
      (item) =>
        isRecord(item) &&
        item["sourceType"] === "quote" &&
        item["verbatimUse"] === "do-not-use-verbatim",
    );
    if (isRecord(forbidden)) {
      const label = typeof forbidden["label"] === "string" ? forbidden["label"] : "旧金句";
      throw new WorkflowCliError(
        "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
        `项目包含禁止采用的金句：${label}。`,
        undefined,
        {
          actual: "do-not-use-verbatim",
          expected: "original、permitted 或 needs-verification",
          field: "adoptedKnowledge.verbatimUse",
          recovery:
            "当前文章含有不可直接采用的金句。请让用户选择修改金句策略，或查看并确认移除当前文章中的禁止采用项。",
          retryable: false,
        },
      );
    }
    const adopted = contentWorkflowContextSchema.shape.adoptedKnowledge.safeParse(rawAdopted);
    if (!adopted.success) {
      throw new WorkflowCliError("DXC_WORKFLOW_STATE_INVALID", "项目采用的知识上下文已损坏。");
    }
    const guards = isRecord(value) ? value["quoteVerbatimGuards"] : undefined;
    if (guards !== undefined && (!Array.isArray(guards) || guards.length > 20)) {
      throw new WorkflowCliError("DXC_WORKFLOW_STATE_INVALID", "项目金句校验上下文已损坏。");
    }
    const parsedGuards = new Map<string, string>();
    for (const guard of guards ?? []) {
      if (
        !isRecord(guard) ||
        typeof guard["knowledgeRef"] !== "string" ||
        !/^kr1_[A-Za-z0-9_-]+\.[a-f0-9]{32}$/u.test(guard["knowledgeRef"]) ||
        typeof guard["text"] !== "string" ||
        guard["text"].trim().length < 1 ||
        [...guard["text"]].length > 2_000
      ) {
        throw new WorkflowCliError("DXC_WORKFLOW_STATE_INVALID", "项目金句校验上下文已损坏。");
      }
      parsedGuards.set(guard["knowledgeRef"], guard["text"]);
    }
    return { adoptedKnowledge: adopted.data, quoteVerbatimGuards: parsedGuards };
  } catch (error) {
    if (error instanceof LocalStateError && error.failure === "missing") {
      return { adoptedKnowledge: [], quoteVerbatimGuards: new Map() };
    }
    if (error instanceof WorkflowCliError) {
      throw error;
    }
    throw new WorkflowCliError("DXC_WORKFLOW_STATE_INVALID", "无法读取项目金句校验上下文。");
  }
}

async function adoptedProjectKnowledge(
  location: ContentProjectLocation,
): Promise<ContentWorkflowContext["adoptedKnowledge"]> {
  return (await projectKnowledgeSnapshot(location)).adoptedKnowledge;
}

function normalizedVerbatimText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}+/gu, "")
    .replace(/\s+/gu, "")
    .trim();
}

function meaningfulVerbatimFragments(value: string): readonly string[] {
  const fragments = new Set<string>();
  const addFragments = (segment: readonly string[], allowShort: boolean): void => {
    if (segment.length < 8) {
      return;
    }
    if (segment.length < 24) {
      if (allowShort) {
        fragments.add(segment.join(""));
      }
      return;
    }
    for (let offset = 0; offset + 24 <= segment.length; offset += 1) {
      fragments.add(segment.slice(offset, offset + 24).join(""));
    }
  };
  for (const rawSegment of value.split(/[。！？!?；;\r\n]+/u)) {
    addFragments([...normalizedVerbatimText(rawSegment)], true);
  }
  const whole = [...normalizedVerbatimText(value)];
  addFragments(whole, false);
  if (fragments.size === 0) {
    const normalizedWhole = whole.join("");
    if (normalizedWhole.length > 0) {
      fragments.add(normalizedWhole);
    }
  }
  return [...fragments];
}

interface GuardedPattern {
  readonly item: ContentWorkflowContext["adoptedKnowledge"][number];
  readonly text: string;
}

interface GuardedPatternHashes {
  readonly first: number;
  readonly second: number;
}

const VERBATIM_HASH_BASE_FIRST = 1_000_003;
const VERBATIM_HASH_BASE_SECOND = 1_000_033;

function verbatimPatternHash(value: string, start: number, length: number): GuardedPatternHashes {
  let first = 0;
  let second = 0;
  for (let index = start; index < start + length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    first = (Math.imul(first, VERBATIM_HASH_BASE_FIRST) + codeUnit) >>> 0;
    second = (Math.imul(second, VERBATIM_HASH_BASE_SECOND) + codeUnit) >>> 0;
  }
  return { first, second };
}

function verbatimHashPower(base: number, exponent: number): number {
  let result = 1;
  for (let index = 0; index < exponent; index += 1) {
    result = Math.imul(result, base) >>> 0;
  }
  return result;
}

function blockedAdoptedQuote(
  snapshot: Awaited<ReturnType<typeof projectKnowledgeSnapshot>>,
  articleText: string,
): ContentWorkflowContext["adoptedKnowledge"][number] | undefined {
  const patternsByLength = new Map<number, Map<number, Map<number, GuardedPattern[]>>>();
  for (const item of snapshot.adoptedKnowledge) {
    if (item.sourceType !== "quote" || item.verbatimUse !== "needs-verification") {
      continue;
    }
    const guardedText = snapshot.quoteVerbatimGuards.get(item.knowledgeRef);
    if (guardedText === undefined) {
      continue;
    }
    for (const fragment of meaningfulVerbatimFragments(guardedText)) {
      const hashes = verbatimPatternHash(fragment, 0, fragment.length);
      const byFirst =
        patternsByLength.get(fragment.length) ?? new Map<number, Map<number, GuardedPattern[]>>();
      patternsByLength.set(fragment.length, byFirst);
      const bySecond = byFirst.get(hashes.first) ?? new Map<number, GuardedPattern[]>();
      byFirst.set(hashes.first, bySecond);
      const bucket: GuardedPattern[] = bySecond.get(hashes.second) ?? [];
      bySecond.set(hashes.second, bucket);
      bucket.push({ item, text: fragment });
    }
  }

  const normalizedArticle = normalizedVerbatimText(articleText);
  for (const [length, byFirst] of patternsByLength) {
    if (normalizedArticle.length < length) {
      continue;
    }
    const firstPower = verbatimHashPower(VERBATIM_HASH_BASE_FIRST, length - 1);
    const secondPower = verbatimHashPower(VERBATIM_HASH_BASE_SECOND, length - 1);
    let hashes = verbatimPatternHash(normalizedArticle, 0, length);
    for (let offset = 0; offset + length <= normalizedArticle.length; offset += 1) {
      const bucket = byFirst.get(hashes.first)?.get(hashes.second);
      if (bucket !== undefined) {
        const match = bucket.find((pattern) => normalizedArticle.startsWith(pattern.text, offset));
        if (match !== undefined) {
          return match.item;
        }
      }
      if (offset + length < normalizedArticle.length) {
        const outgoing = normalizedArticle.charCodeAt(offset);
        const incoming = normalizedArticle.charCodeAt(offset + length);
        hashes = {
          first:
            (Math.imul(
              (hashes.first - Math.imul(outgoing, firstPower)) >>> 0,
              VERBATIM_HASH_BASE_FIRST,
            ) +
              incoming) >>>
            0,
          second:
            (Math.imul(
              (hashes.second - Math.imul(outgoing, secondPower)) >>> 0,
              VERBATIM_HASH_BASE_SECOND,
            ) +
              incoming) >>>
            0,
        };
      }
    }
  }
  return undefined;
}

async function validateAdoptedQuoteUsage(
  location: ContentProjectLocation,
  article: ArticleBundle,
  finalTitle = article.title,
  additionalReaderText: readonly string[] = [],
): Promise<void> {
  const articleText = [
    finalTitle,
    article.author,
    article.digest,
    wechatReaderVisibleText(article.markdown),
    ...additionalReaderText,
  ].join("\n");
  const snapshot = await projectKnowledgeSnapshot(location);
  const missingGuard = snapshot.adoptedKnowledge.find(
    (item) =>
      item.sourceType === "quote" &&
      item.verbatimUse === "needs-verification" &&
      !snapshot.quoteVerbatimGuards.has(item.knowledgeRef),
  );
  if (missingGuard !== undefined) {
    throw new WorkflowCliError(
      "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
      `尚未核验的金句缺少完整校验事实：${missingGuard.label}。`,
      { stage: "article" },
      {
        actual: missingGuard.label,
        expected: "当前 knowledgeRef 对应的完整逐字校验事实",
        field: "quoteVerbatimGuards",
        recovery:
          "重新检索并采用当前金句，或从项目中移除该旧采用项；完成后再明确要求继续当前阶段。",
        retryable: false,
      },
    );
  }
  const blocked = blockedAdoptedQuote(snapshot, articleText);
  if (blocked !== undefined) {
    throw new WorkflowCliError(
      "DXC_WORKFLOW_QUOTE_USAGE_INVALID",
      `正文逐字使用了尚未核验的金句：${blocked.label}。`,
      { stage: "article" },
      {
        actual: blocked.label,
        expected: "仅逐字使用 original 或 permitted 金句",
        field: "adoptedKnowledge.verbatimUse",
        recovery:
          "删除该原句、改为不复现原句的概念表达，或先完成来源核验；完成后再明确要求继续当前阶段。",
        retryable: false,
      },
    );
  }
}

function cursorFingerprint(state: WorkflowState): string {
  return sha256(JSON.stringify(workflowState(state, state.projectId)));
}

function encodeWorkItem(payload: WorkItemPayload): string {
  const stageIndex = CONTENT_ARTIFACT_KINDS.indexOf(payload.stage);
  const actionIndex = WORK_ITEM_ACTIONS.indexOf(payload.action);
  const flags =
    (payload.outputFingerprint === undefined ? 0 : 1) |
    (payload.bindingFingerprint === undefined ? 0 : 2) |
    (payload.accountFingerprint === undefined ? 0 : 4);
  const uuid = Buffer.from(payload.projectId.replaceAll("-", ""), "hex");
  const hashes = [payload.cursorFingerprint, payload.inputFingerprint];
  if (payload.outputFingerprint !== undefined) hashes.push(payload.outputFingerprint);
  if (payload.bindingFingerprint !== undefined) hashes.push(payload.bindingFingerprint);
  if (
    stageIndex < 0 ||
    actionIndex < 0 ||
    uuid.length !== 16 ||
    (payload.accountFingerprint !== undefined &&
      !/^[a-f0-9]{32}$/u.test(payload.accountFingerprint)) ||
    hashes.some((hash) => !/^[a-f0-9]{64}$/u.test(hash))
  ) {
    throw invalidWorkItem("工作项载荷无法编码。");
  }
  const encoded = Buffer.concat([
    Buffer.from([WORK_ITEM_ENCODING_VERSION, stageIndex, actionIndex, flags]),
    uuid,
    ...hashes.map((hash) => Buffer.from(hash, "hex")),
    ...(payload.accountFingerprint === undefined
      ? []
      : [Buffer.from(payload.accountFingerprint, "hex")]),
  ]).toString("base64url");
  return `wi2_${encoded}.${sha256(encoded).slice(0, 32)}`;
}

function invalidWorkItem(message: string): WorkflowCliError {
  return new WorkflowCliError("DXC_WORK_ITEM_INVALID", message, undefined, {
    actual: "格式、版本、载荷或完整性无效",
    expected: "CLI 上一次结构化结果原样返回的当前 workItemId",
    field: "workItemId",
    recovery: "停止当前回合，不执行其他动作。",
    retryable: false,
  });
}

function decodeWorkItem(workItemId: string): WorkItemPayload {
  const match = WORK_ITEM_PATTERN.exec(workItemId);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw invalidWorkItem("工作项 ID 格式无效。");
  }
  if (sha256(match[1]).slice(0, 32) !== match[2]) {
    throw invalidWorkItem("工作项 ID 完整性校验失败。");
  }
  try {
    const value = Buffer.from(match[1], "base64url");
    const flags = value[3];
    const stage = CONTENT_ARTIFACT_KINDS[value[1] ?? -1];
    const action = WORK_ITEM_ACTIONS[value[2] ?? -1];
    const expectedLength =
      flags === undefined
        ? -1
        : 84 + (flags & 1 ? 32 : 0) + (flags & 2 ? 32 : 0) + (flags & 4 ? 16 : 0);
    if (
      value[0] !== WORK_ITEM_ENCODING_VERSION ||
      stage === undefined ||
      action === undefined ||
      flags === undefined ||
      (flags & ~7) !== 0 ||
      value.length !== expectedLength ||
      value.toString("base64url") !== match[1]
    ) {
      throw new TypeError("invalid work item payload");
    }
    const uuidHex = value.subarray(4, 20).toString("hex");
    let offset = 84;
    const outputFingerprint =
      flags & 1 ? value.subarray(offset, (offset += 32)).toString("hex") : undefined;
    const bindingFingerprint =
      flags & 2 ? value.subarray(offset, (offset += 32)).toString("hex") : undefined;
    const accountFingerprint =
      flags & 4 ? value.subarray(offset, offset + 16).toString("hex") : undefined;
    return {
      ...(accountFingerprint === undefined ? {} : { accountFingerprint }),
      action,
      ...(bindingFingerprint === undefined ? {} : { bindingFingerprint }),
      cursorFingerprint: value.subarray(20, 52).toString("hex"),
      inputFingerprint: value.subarray(52, 84).toString("hex"),
      ...(outputFingerprint === undefined ? {} : { outputFingerprint }),
      projectId: `${uuidHex.slice(0, 8)}-${uuidHex.slice(8, 12)}-${uuidHex.slice(12, 16)}-${uuidHex.slice(16, 20)}-${uuidHex.slice(20)}`,
      stage,
      version: 1,
    };
  } catch (error) {
    if (error instanceof WorkflowCliError) {
      throw error;
    }
    throw invalidWorkItem("工作项 ID 载荷无效。");
  }
}

async function readSelectedTitle(location: ContentProjectLocation): Promise<string> {
  const title = selectedTitle(frontmatter(await readArtifact(location, "titles")));
  if (title === undefined) {
    throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_INVALID", "标题产物缺少最终标题。");
  }
  return title;
}

async function validateRequiredInputs(
  location: ContentProjectLocation,
  stage: WorkflowStep,
): Promise<void> {
  for (const kind of CONTENT_STAGE_DEFINITIONS[stage].inputs.required) {
    if ((await artifactAvailability(location, kind)).availability === "missing") {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_INPUT_MISSING",
        `当前 ${stage} 阶段缺少命名输入 ${kind}。`,
        { input: kind, stage },
        {
          actual: "missing",
          expected: `当前 ${stage} 阶段所需的 ${kind} 输入`,
          field: kind,
          recovery: `请先补齐 ${kind}；完成后再由用户明确要求继续当前阶段。`,
          retryable: false,
        },
      );
    }
  }
}

async function validateStageResult(
  stage: WorkflowStep,
  source: string,
  location: ContentProjectLocation,
): Promise<void> {
  const canonicalSource = canonicalArtifactSource(source);
  const incompleteMarkdownStage =
    (stage === "research" || stage === "brief" || stage === "outline" || stage === "article") &&
    hasIncompleteMarkdownBody(canonicalSource);
  if (
    canonicalSource.trim().length === 0 ||
    canonicalSource.trim() === stageScaffold(stage, location.manifest.title).trim() ||
    /^---\r?\n---$/u.test(canonicalSource.trim()) ||
    incompleteMarkdownStage
  ) {
    throw new WorkflowCliError(
      "DXC_WORKFLOW_ARTIFACT_INVALID",
      incompleteMarkdownStage
        ? `${stage} 阶段仍包含未完成的占位内容。`
        : `${stage} 阶段仍是未填写的 scaffold（脚手架）。`,
      { path: artifactPath(location, stage), stage },
      {
        actual: incompleteMarkdownStage ? "缺少正文内容或仍有占位行" : "未填写的阶段脚手架",
        expected: "已经填写真实内容且不含未完成占位的当前阶段产物",
        field: stage,
        recovery: `请填写当前 ${stage} 阶段产物中的真实内容并移除未完成占位；完成后再明确要求继续当前阶段。`,
        retryable: false,
      },
    );
  }
  if (stage === "article") {
    let article;
    try {
      article = parseArticleDocument(canonicalSource);
    } catch (error) {
      if (error instanceof ArticleDocumentValidationError && error.code === "FRONTMATTER_INVALID") {
        const unknown = error.unknownPaths.length > 0;
        const actual =
          (unknown ? error.unknownPaths : error.paths).join(",") || "YAML 或字段结构无效";
        const recovery = unknown
          ? "请删除不允许的字段或按正文脚手架修正；完成后再明确要求继续当前阶段。"
          : "请按正文脚手架补齐或修正失败字段；完成后再明确要求继续当前阶段。";
        throw new WorkflowCliError(
          "DXC_WORKFLOW_ARTICLE_FRONTMATTER_INVALID",
          unknown
            ? `正文 frontmatter 含不允许的字段：${actual}。请删除后按正文脚手架修正。`
            : `正文 frontmatter 字段无效：${actual}。请按正文脚手架补齐或修正。`,
          { path: artifactPath(location, stage), stage },
          {
            actual,
            field: "frontmatter",
            recovery,
            retryable: false,
          },
        );
      }
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTIFACT_INVALID",
        "正文需要包含可发布的标题、作者和 Markdown 正文。",
        { path: artifactPath(location, stage), stage },
      );
    }
    const lengths = {
      author: wechatAuthorDisplayCharacters(article.author),
      digest: [...(article.digest ?? "")].length,
      title: [...article.title].length,
    };
    const invalid =
      lengths.title > WECHAT_TITLE_CHARACTER_LIMIT
        ? `标题为 ${lengths.title}/${WECHAT_TITLE_CHARACTER_LIMIT}`
        : !wechatAuthorFits(article.author)
          ? `作者为 ${lengths.author}/${WECHAT_AUTHOR_CHARACTER_LIMIT}`
          : lengths.digest > WECHAT_DIGEST_CHARACTER_LIMIT
            ? `摘要为 ${lengths.digest}/${WECHAT_DIGEST_CHARACTER_LIMIT}`
            : undefined;
    if (invalid !== undefined) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTICLE_FIELD_INVALID",
        `${invalid}${!wechatAuthorFits(article.author) ? ` 个微信显示字符（宽度权重 ${wechatAuthorWidthUnits(article.author)}/16）` : " 个 Unicode 字符"}；请在正文阶段修正后再继续。`,
        { path: artifactPath(location, stage), stage },
      );
    }
    await validateAdoptedQuoteUsage(location, article);
  }
  if (stage === "titles") {
    const title = selectedTitle(frontmatter(canonicalSource));
    const titleLength = title === undefined ? 0 : [...title].length;
    if (title === undefined || titleLength > WECHAT_TITLE_CHARACTER_LIMIT) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_TITLE_FIELD_INVALID",
        `标题步骤需要在 selectedTitle 中保存一个不超过 ${WECHAT_TITLE_CHARACTER_LIMIT} 字的最终标题。`,
        { path: artifactPath(location, stage), stage },
        {
          actual: String(titleLength),
          expected: `不超过 ${WECHAT_TITLE_CHARACTER_LIMIT} 个 Unicode 字符`,
          field: "selectedTitle",
          recovery: "请填写或缩短 selectedTitle；完成后再明确要求继续当前阶段。",
          retryable: false,
        },
      );
    }
    await validateAdoptedQuoteUsage(
      location,
      parseArticleDocument(await readArtifact(location, "article")),
      title,
    );
  }
  if (stage === "visual-plan") {
    const articleSource = await readArtifact(location, "article");
    const plan = validateWorkflowSemanticVisualPlan({
      sections: parseWorkflowArticleSections(articleSource),
      source: canonicalSource,
    });
    const title = selectedTitle(frontmatter(await readArtifact(location, "titles")));
    if (title === undefined) {
      throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_INVALID", "标题产物缺少最终标题。");
    }
    await validateAdoptedQuoteUsage(
      location,
      parseArticleDocument(articleSource),
      title,
      plan.inline.map((item) => item.purpose),
    );
  }
  if (stage === "quality-review") {
    const verdict = frontmatter(canonicalSource)["verdict"];
    if (verdict !== "pass" && verdict !== "block") {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTIFACT_INVALID",
        "审校步骤需要使用 verdict: pass 或 verdict: block。",
        { path: artifactPath(location, stage), stage },
      );
    }
    if (verdict === "block") {
      return;
    }
    const title = selectedTitle(frontmatter(await readArtifact(location, "titles")));
    if (title === undefined) {
      throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_INVALID", "标题产物缺少最终标题。");
    }
    const visualPlan = await artifactAvailability(location, "visual-plan");
    const inlinePurposes =
      visualPlan.availability === "missing"
        ? []
        : validateWorkflowSemanticVisualPlan({
            sections: parseWorkflowArticleSections(await readArtifact(location, "article")),
            source: await readArtifact(location, "visual-plan"),
          }).inline.map((item) => item.purpose);
    await validateAdoptedQuoteUsage(
      location,
      parseArticleDocument(await readArtifact(location, "article")),
      title,
      [...inlinePurposes],
    );
  }
}

async function validateArticleReviewReceipt(
  location: ContentProjectLocation,
  articleSource: string,
): Promise<void> {
  const receiptPath = path.join(location.directory, ARTICLE_REVIEW_FILE);
  let value: unknown;
  try {
    value = JSON.parse(await readPrivateFile(receiptPath, ARTICLE_REVIEW_MAXIMUM_BYTES)) as unknown;
  } catch (error) {
    if (error instanceof LocalStateError && error.failure === "invalid") {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTICLE_REVIEW_INVALID",
        "正文独立审校回执文件未满足私有文件安全要求。",
        { stage: "article" },
        {
          actual: "审校回执不是当前用户私有的普通文件，或超过允许大小",
          expected: "当前用户拥有的普通文件；macOS/Linux 权限为 0600；不超过 256 KiB",
          field: "articleReview.file",
          recovery:
            "让当前独立审校者保留原回执内容，在 macOS/Linux 将文件权限恢复为 0600 后重新校验；不得放宽私有文件检查或改用符号链接。",
          retryable: false,
        },
      );
    }
    throw new WorkflowCliError(
      "DXC_WORKFLOW_ARTICLE_REVIEW_INVALID",
      "当前正文还没有完整的独立去 AI 味校验回执。",
      { stage: "article" },
      {
        actual: "缺少或无法解析当前正文的审校回执",
        expected: `${CONTENT_ANTI_AI_REVIEW_VERSION} 的完整 subagent 逐项回执`,
        field: "articleReview",
        recovery:
          "保留当前正文，使用正文工作项返回的审校动作启动干净 subagent，完成整份清单后再继续。",
        retryable: false,
      },
    );
  }
  const parsed = contentAntiAiReviewArtifactSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new WorkflowCliError(
      "DXC_WORKFLOW_ARTICLE_REVIEW_INVALID",
      "正文独立审校回执结构无效，请按字段定位修正。",
      { stage: "article" },
      {
        actual: issue?.message ?? "审校回执结构无效",
        expected: `${CONTENT_ANTI_AI_REVIEW_VERSION} 的完整逐项回执`,
        field:
          issue?.code === "unrecognized_keys"
            ? [...issue.path, issue.keys[0]].join(".")
            : issue?.path.join(".") || "articleReview",
        recovery:
          issue?.code === "unrecognized_keys"
            ? "让当前独立审校者删除所定位的多余字段，严格保留回执脚手架的四个顶层键；requiredReviewerMode 是执行要求，不是回执字段。不要由主写代理代填结论。"
            : "让当前干净 subagent 按 CLI 给出的完整清单补齐位置、判断和修复动作；不要由主写代理代填。",
        retryable: false,
      },
    );
  }
  const articleSha256 = sha256(articleSource);
  if (parsed.data.reviewedArticleSha256 !== articleSha256) {
    throw new WorkflowCliError(
      "DXC_WORKFLOW_ARTICLE_REVIEW_STALE",
      "正文已经变化，旧 subagent 审校结论自动失效。",
      { stage: "article" },
      {
        actual: parsed.data.reviewedArticleSha256,
        expected: articleSha256,
        field: "reviewedArticleSha256",
        recovery:
          "使用正文生产工作项重新绑定当前候选稿，并启动新的干净 subagent 全量复核；不能只复查上次问题。",
        retryable: false,
      },
    );
  }
  if (parsed.data.verdict !== "pass") {
    const blocked = parsed.data.checks
      .filter((check) => check.status !== "pass")
      .map((check) => check.checkId);
    throw new WorkflowCliError(
      "DXC_WORKFLOW_ARTICLE_REVIEW_BLOCKED",
      "正文仍有去 AI 味或整体回归问题，暂不向用户展示完整稿。",
      { stage: "article" },
      {
        actual: blocked.join(", ") || "存在未通过项",
        expected: "完整清单和整体文章回归门全部通过",
        field: "checks",
        recovery:
          "主写代理只按回执修复当前正文，然后使用正文生产工作项重新绑定新版本并启动新的干净 subagent 全量复核。",
        retryable: false,
      },
    );
  }
}

export class WorkflowCli {
  readonly #currentDirectory: string;
  readonly #homeDirectory: string;
  readonly #authorLearning: AuthorLearningLifecycle;
  readonly #now: () => Date;
  readonly #profile: ProfileCli;
  readonly #projects: ProjectCli;

  constructor(input: {
    readonly currentDirectory: string;
    readonly homeDirectory: string;
    readonly now?: () => Date;
    readonly projects?: ProjectCli;
  }) {
    this.#currentDirectory = input.currentDirectory;
    this.#homeDirectory = input.homeDirectory;
    this.#now = input.now ?? (() => new Date());
    this.#authorLearning = new AuthorLearningLifecycle({
      currentDirectory: input.currentDirectory,
      homeDirectory: input.homeDirectory,
      now: this.#now,
    });
    this.#profile = new ProfileCli({
      currentDirectory: input.currentDirectory,
      homeDirectory: input.homeDirectory,
      now: this.#now,
    });
    this.#projects =
      input.projects ??
      new ProjectCli({
        currentDirectory: input.currentDirectory,
        homeDirectory: input.homeDirectory,
        now: this.#now,
      });
  }

  async #confirmationPolicy(): Promise<ContentConfirmationPolicy> {
    return this.#profile.confirmationPolicy();
  }

  async #loadState(
    location: ContentProjectLocation,
    persistMigration = true,
    migrationUpdatedAt = this.#now().toISOString(),
  ): Promise<WorkflowState> {
    try {
      const raw = await readPrivateFile(
        statePath(location.directory),
        WORKFLOW_STATE_MAXIMUM_BYTES,
      );
      const parsed = workflowState(JSON.parse(raw) as unknown, location.manifest.projectId);
      if (parsed === undefined) {
        throw new WorkflowCliError(
          "DXC_WORKFLOW_STATE_INVALID",
          "本地工作流状态已损坏，未修改任何文章产物。",
        );
      }
      return parsed;
    } catch (error) {
      if (error instanceof WorkflowCliError) {
        throw error;
      }
      if (!(error instanceof LocalStateError) || error.failure !== "missing") {
        throw new WorkflowCliError(
          "DXC_WORKFLOW_STATE_INVALID",
          "无法读取本地工作流状态，未修改任何文章产物。",
        );
      }
    }

    let lastCompletedStep: WorkflowStep | null = null;
    if (location.manifest.checkpointsDirectory !== undefined) {
      for (const step of CONTENT_ARTIFACT_KINDS) {
        try {
          const raw = await readPrivateFile(
            path.join(location.directory, location.manifest.checkpointsDirectory, `${step}.json`),
            WORKFLOW_STATE_MAXIMUM_BYTES,
          );
          const checkpoint = JSON.parse(raw) as unknown;
          if (
            !isRecord(checkpoint) ||
            checkpoint["stage"] !== step ||
            (checkpoint["status"] !== "completed" && checkpoint["status"] !== "skipped")
          ) {
            break;
          }
          lastCompletedStep = step;
        } catch {
          break;
        }
      }
    }
    const migrated: WorkflowState = {
      lastCompletedStep,
      projectId: location.manifest.projectId,
      updatedAt: migrationUpdatedAt,
      version: 1,
    };
    if (persistMigration) {
      await writePrivateJson(statePath(location.directory), migrated);
    }
    return migrated;
  }

  #nextTimestamp(previous?: string): string {
    const current = this.#now().getTime();
    const previousTime = previous === undefined ? Number.NEGATIVE_INFINITY : Date.parse(previous);
    return new Date(Math.max(current, previousTime + 1)).toISOString();
  }

  async #basePayload(
    location: ContentProjectLocation,
    state: WorkflowState,
    stage: WorkflowStep,
    action: WorkItemAction,
    knownContext?: ContentWorkflowContext,
  ): Promise<WorkItemPayload> {
    const context =
      action === "stage" || action === "article-review"
        ? (knownContext ?? (await this.#workflowContext(location)))
        : undefined;
    return {
      action,
      cursorFingerprint: cursorFingerprint(state),
      inputFingerprint: await inputFingerprint(
        location,
        stage,
        action === "stage" || action === "article-review" ? context : undefined,
      ),
      projectId: location.manifest.projectId,
      stage,
      version: 1,
    };
  }

  async #workflowContext(location: ContentProjectLocation): Promise<ContentWorkflowContext> {
    const fixed = await this.#authorLearning.fixedProjectContext(location);
    const userContext = fixed ?? (await this.#profile.workflowContext());
    return contentWorkflowContextSchema.parse({
      adoptedKnowledge: await adoptedProjectKnowledge(location),
      ...(fixed?.knowledgeRecallStatus === undefined
        ? {}
        : { knowledgeRecallStatus: fixed.knowledgeRecallStatus }),
      memories: userContext.memories,
      profile: userContext.profile,
      ...(fixed?.recalledKnowledge === undefined
        ? {}
        : { recalledKnowledge: fixed.recalledKnowledge }),
    });
  }

  async #stagePayload(
    location: ContentProjectLocation,
    state: WorkflowState,
    knownContext?: ContentWorkflowContext,
  ): Promise<WorkItemPayload> {
    const revalidation = await this.#pendingArticleRevalidationPayload(
      location,
      state,
      knownContext,
    );
    if (revalidation !== undefined) {
      return revalidation;
    }
    const stage = nextStep(state.lastCompletedStep);
    if (stage === null) {
      return this.#basePayload(location, state, "delivery", "completed");
    }
    return this.#basePayload(
      location,
      state,
      stage,
      stage === "delivery" ? "delivery-preview" : "stage",
      knownContext,
    );
  }

  async #confirmationPayload(
    location: ContentProjectLocation,
    state: WorkflowState,
    stage: WorkflowStep,
    validatedSource?: string,
  ): Promise<WorkItemPayload> {
    const source = validatedSource ?? (await readArtifact(location, stage));
    if (validatedSource === undefined) {
      await validateStageResult(stage, source, location);
    }
    const base = await this.#basePayload(location, state, stage, "stage-confirm");
    let bindingFingerprint: string | undefined;
    if (stage === "visual-plan") {
      bindingFingerprint = await workflowVisualAssetsFingerprint(location.directory);
    }
    return {
      ...base,
      ...(bindingFingerprint === undefined ? {} : { bindingFingerprint }),
      outputFingerprint: sha256(source),
    };
  }

  async #articleReviewPayload(
    location: ContentProjectLocation,
    state: WorkflowState,
    validatedSource?: string,
    knownContext?: ContentWorkflowContext,
  ): Promise<WorkItemPayload> {
    const source = validatedSource ?? (await readArtifact(location, "article"));
    if (validatedSource === undefined) {
      await validateStageResult("article", source, location);
    }
    return {
      ...(await this.#basePayload(location, state, "article", "article-review", knownContext)),
      outputFingerprint: sha256(source),
    };
  }

  async #pendingArticleRevalidationPayload(
    location: ContentProjectLocation,
    state: WorkflowState,
    knownContext?: ContentWorkflowContext,
  ): Promise<WorkItemPayload | undefined> {
    const completedIndex =
      state.lastCompletedStep === null
        ? -1
        : CONTENT_ARTIFACT_KINDS.indexOf(state.lastCompletedStep);
    if (completedIndex < CONTENT_ARTIFACT_KINDS.indexOf("article")) {
      return undefined;
    }
    const receiptPath = path.join(location.directory, ARTICLE_REVIEW_FILE);
    let value: unknown;
    try {
      value = JSON.parse(
        await readPrivateFile(receiptPath, ARTICLE_REVIEW_MAXIMUM_BYTES),
      ) as unknown;
    } catch (error) {
      if (error instanceof LocalStateError && error.failure === "missing") {
        return undefined;
      }
      value = undefined;
    }
    const articleSource = await readArtifact(location, "article");
    const articleSha256 = sha256(articleSource);
    const parsed = contentAntiAiReviewArtifactSchema.safeParse(value);
    if (
      parsed.success &&
      parsed.data.reviewedArticleSha256 === articleSha256 &&
      parsed.data.verdict === "pass"
    ) {
      return undefined;
    }
    const recordedSha256 =
      isRecord(value) && typeof value["reviewedArticleSha256"] === "string"
        ? value["reviewedArticleSha256"]
        : undefined;
    const currentScaffold =
      isRecord(value) &&
      value["checklistVersion"] === CONTENT_ANTI_AI_REVIEW_VERSION &&
      recordedSha256 === articleSha256 &&
      Array.isArray(value["checks"]);
    if (!currentScaffold) {
      await writePrivateJson(receiptPath, articleReviewScaffold(articleSha256));
    }
    return this.#articleReviewPayload(location, state, articleSource, knownContext);
  }

  async #visualAssetsPayload(
    location: ContentProjectLocation,
    state: WorkflowState,
  ): Promise<WorkItemPayload> {
    const source = await readArtifact(location, "visual-plan");
    await validateStageResult("visual-plan", source, location);
    return {
      ...(await this.#basePayload(location, state, "visual-plan", "visual-assets")),
      outputFingerprint: sha256(source),
    };
  }

  async #reviewRevisionPayload(
    location: ContentProjectLocation,
    state: WorkflowState,
    validatedSource?: string,
  ): Promise<WorkItemPayload> {
    const source = validatedSource ?? (await readArtifact(location, "quality-review"));
    if (validatedSource === undefined) {
      await validateStageResult("quality-review", source, location);
    }
    return {
      ...(await this.#basePayload(location, state, "quality-review", "review-revision")),
      outputFingerprint: sha256(source),
    };
  }

  async #projectRevisionPayload(
    location: ContentProjectLocation,
    state: WorkflowState,
  ): Promise<WorkItemPayload> {
    return this.#basePayload(location, state, "delivery", "project-revision");
  }

  async #knowledgeRepairPayload(
    location: ContentProjectLocation,
    state: WorkflowState,
    allowEmpty = false,
  ): Promise<WorkItemPayload> {
    const stage = nextStep(state.lastCompletedStep);
    if (stage === null) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_STATE_INVALID",
        "已完成项目没有可执行的知识修复工作项。",
      );
    }
    const source = await readPrivateFile(
      path.join(location.directory, PROJECT_CONTEXT_FILE),
      PROJECT_CONTEXT_MAXIMUM_BYTES,
    );
    const snapshot = forbiddenKnowledgeRepairSnapshot(source, allowEmpty);
    return {
      action: "knowledge-repair",
      bindingFingerprint: sha256(JSON.stringify(snapshot.labels)),
      cursorFingerprint: cursorFingerprint(state),
      inputFingerprint: snapshot.fingerprint,
      projectId: location.manifest.projectId,
      stage,
      version: 1,
    };
  }

  async #repairStale(location: ContentProjectLocation, state: WorkflowState): Promise<never> {
    const source = await readPrivateFile(
      path.join(location.directory, PROJECT_CONTEXT_FILE),
      PROJECT_CONTEXT_MAXIMUM_BYTES,
    );
    const snapshot = forbiddenKnowledgeRepairSnapshot(source, true);
    if (snapshot.labels.length === 0) {
      return this.#stale(location, state);
    }
    const expected = encodeWorkItem(await this.#knowledgeRepairPayload(location, state));
    throw new WorkflowCliError(
      "DXC_WORK_ITEM_STALE",
      "待移除的禁止采用项已经变化；必须重新展示当前修复范围。",
      { workItemId: expected },
      {
        expected,
        field: "workItemId",
        recovery: "丢弃旧 ID，使用 expected 返回的修复工作项重新展示项目和待移除项。",
        retryable: false,
      },
    );
  }

  async #currentWorkItemId(
    location: ContentProjectLocation,
    state: WorkflowState,
  ): Promise<string> {
    return encodeWorkItem(await this.#stagePayload(location, state));
  }

  async #stale(location: ContentProjectLocation, state: WorkflowState): Promise<never> {
    const expected = await this.#currentWorkItemId(location, state);
    throw new WorkflowCliError(
      "DXC_WORK_ITEM_STALE",
      "工作项已过期；请使用当前工作项继续，不会替你静默完成旧动作。",
      { workItemId: expected },
      {
        expected,
        field: "workItemId",
        recovery: "丢弃过期 ID，原样使用 expected 返回的当前 workItemId 继续同一动作。",
        retryable: false,
      },
    );
  }

  async #workItemLocation(workItemId: string): Promise<ContentProjectLocation> {
    const payload = decodeWorkItem(workItemId);
    try {
      return await this.#projects.locateByProjectId(payload.projectId);
    } catch {
      throw invalidWorkItem("工作项指向的项目不存在或无效。");
    }
  }

  async #projectLocation(projectId: string): Promise<ContentProjectLocation> {
    try {
      return await this.#projects.locateByProjectId(projectId);
    } catch (error) {
      if (error instanceof ProjectCliError) {
        throw new WorkflowCliError(
          "DXC_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE",
          CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_MESSAGE,
          undefined,
          {
            field: "project",
            recovery: CONTENT_WORKFLOW_PROJECT_REFERENCE_UNAVAILABLE_RECOVERY,
            retryable: false,
          },
        );
      }
      throw error;
    }
  }

  async #withStateLock<T>(
    location: ContentProjectLocation,
    activeOperation: ContentWorkflowActiveOperation,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await withLocalWrites([statePath(location.directory)], action, {
        activeOperation,
        failFastOnBusy: true,
      });
    } catch (error) {
      if (error instanceof LocalStateError && error.failure === "busy") {
        throw workflowBusyError(error);
      }
      throw error;
    }
  }

  async #resolve(workItemId: string): Promise<ResolvedWorkItem> {
    const payload = decodeWorkItem(workItemId);
    const location = await this.#workItemLocation(workItemId);
    const state = await this.#loadState(location);
    const stage = nextStep(state.lastCompletedStep);
    if (payload.action === "article-review" && payload.stage === "article" && stage !== "article") {
      const expected = await this.#articleReviewPayload(location, state);
      if (encodeWorkItem(expected) !== workItemId) {
        return this.#stale(location, state);
      }
      return { location, payload, state };
    }
    if (stage === null) {
      const expected =
        payload.action === "project-revision"
          ? encodeWorkItem(await this.#projectRevisionPayload(location, state))
          : encodeWorkItem(await this.#stagePayload(location, state));
      if (
        (payload.action !== "completed" && payload.action !== "project-revision") ||
        expected !== workItemId
      ) {
        return this.#stale(location, state);
      }
      return { location, payload, state };
    }
    if (payload.stage !== stage) {
      return this.#stale(location, state);
    }
    if (payload.action === "knowledge-repair") {
      const expected = await this.#knowledgeRepairPayload(location, state);
      if (encodeWorkItem(expected) !== workItemId) {
        return this.#repairStale(location, state);
      }
      return { location, payload, state };
    }
    const currentBase = await this.#basePayload(location, state, stage, payload.action);
    if (
      payload.cursorFingerprint !== currentBase.cursorFingerprint ||
      payload.inputFingerprint !== currentBase.inputFingerprint
    ) {
      return this.#stale(location, state);
    }
    let expected: WorkItemPayload;
    switch (payload.action) {
      case "stage":
        expected = currentBase;
        break;
      case "article-review":
        if (stage !== "article") {
          return this.#stale(location, state);
        }
        expected = await this.#articleReviewPayload(location, state);
        break;
      case "delivery-preview":
        expected = await this.#stagePayload(location, state);
        break;
      case "stage-confirm":
        expected = await this.#confirmationPayload(location, state, stage);
        break;
      case "review-revision":
        if (stage !== "quality-review") {
          return this.#stale(location, state);
        }
        expected = await this.#reviewRevisionPayload(location, state);
        break;
      case "visual-assets":
        if (stage !== "visual-plan") {
          return this.#stale(location, state);
        }
        expected = await this.#visualAssetsPayload(location, state);
        break;
      case "delivery-confirm": {
        if (stage !== "delivery") {
          return this.#stale(location, state);
        }
        expected = {
          ...(await this.#basePayload(location, state, stage, "delivery-confirm")),
          ...(payload.accountFingerprint === undefined
            ? {}
            : { accountFingerprint: payload.accountFingerprint }),
          ...(payload.bindingFingerprint === undefined
            ? {}
            : { bindingFingerprint: payload.bindingFingerprint }),
        };
        break;
      }
      case "project-revision":
      case "completed":
        return this.#stale(location, state);
    }
    if (encodeWorkItem(expected) !== workItemId) {
      return this.#stale(location, state);
    }
    return { location, payload, state };
  }

  async #workItem(
    resolved: ResolvedWorkItem,
    rich: boolean,
    actionOverride?: ContentWorkflowNextAction,
    knownContext?: ContentWorkflowContext,
  ): Promise<ContentWorkflowWorkItem> {
    const { location, payload } = resolved;
    const definition = CONTENT_STAGE_DEFINITIONS[payload.stage];
    const workItemId = encodeWorkItem(payload);
    let nextAction: ContentWorkflowNextAction;
    switch (payload.action) {
      case "stage":
        nextAction = { type: "run-stage" };
        break;
      case "article-review":
        if (payload.outputFingerprint === undefined) {
          return this.#stale(location, resolved.state);
        }
        await validateRequiredInputs(location, "article");
        nextAction = {
          reviewContract: {
            articleSha256: payload.outputFingerprint,
            checklistVersion: CONTENT_ANTI_AI_REVIEW_VERSION,
            groups: CONTENT_ANTI_AI_REVIEW_GROUPS.map((group) => ({
              checkIds: [...group.checkIds],
              groupId: group.groupId,
            })),
            materials: {
              context: knownContext ?? (await this.#workflowContext(location)),
              resources: await namedResources(location, "article", "existing"),
            },
            receipt: {
              path: path.join(location.directory, ARTICLE_REVIEW_FILE),
              scaffold: "created",
            },
            requiredReviewerMode: "independent-clean-context",
          },
          type: "review-article",
        };
        break;
      case "visual-assets": {
        const article = await readArtifact(location, "article");
        const visualPlan = await readArtifact(location, "visual-plan");
        const sections = parseWorkflowArticleSections(article);
        const assetsDirectory = path.join(location.directory, location.manifest.assetsDirectory);
        await ensurePrivateDirectory(path.join(assetsDirectory, "visuals"));
        const assignments = workflowVisualAssetAssignments({
          assetsDirectory,
          projectDirectory: location.directory,
          sections,
          visualPlanSource: visualPlan,
        });
        const reusable = await reusableWorkflowVisualAssetIds({
          articleSource: article,
          assetsDirectory,
          projectDirectory: location.directory,
          sections,
          title: await readSelectedTitle(location),
          visualPlanSource: visualPlan,
        });
        const required = assignments.filter((asset) => !reusable.has(asset.assetId));
        nextAction = {
          assets: [...(required.length === 0 ? assignments : required)],
          type: "generate-assets",
        };
        break;
      }
      case "stage-confirm": {
        const preview =
          payload.stage === "visual-plan"
            ? {
                path: (await readWorkflowVisualAssetsSidecar(location.directory)).localPreviewPath,
                type: "local-preview" as const,
              }
            : undefined;
        nextAction = {
          presentation: { path: artifactPath(location, payload.stage), type: "artifact" },
          ...(preview === undefined ? {} : { preview }),
          type: "confirm-stage",
        };
        break;
      }
      case "project-revision":
      case "review-revision":
        nextAction = {
          choices: REVIEW_REVISION_STAGES.map((stage) => ({
            choiceId: encodeRevisionChoice(workItemId, stage),
            label: revisionLabel(stage),
          })),
          purpose: "revision-stage",
          type: "select-revision",
        };
        break;
      case "delivery-preview":
        nextAction = { type: "preview" };
        break;
      case "delivery-confirm":
        nextAction = actionOverride ?? {
          expiresAt: new Date(0).toISOString(),
          type: "confirm-delivery",
        };
        break;
      case "knowledge-repair": {
        const source = await readPrivateFile(
          path.join(location.directory, PROJECT_CONTEXT_FILE),
          PROJECT_CONTEXT_MAXIMUM_BYTES,
        );
        const snapshot = forbiddenKnowledgeRepairSnapshot(source);
        if (
          snapshot.fingerprint !== payload.inputFingerprint ||
          payload.bindingFingerprint !== sha256(JSON.stringify(snapshot.labels))
        ) {
          const state = await this.#loadState(location);
          return this.#repairStale(location, state);
        }
        nextAction = {
          items: snapshot.labels.map((label) => ({ label })),
          type: "confirm-knowledge-repair",
        };
        break;
      }
      case "completed":
        nextAction = { type: "completed" };
        break;
    }
    const base: ContentWorkflowWorkItem = {
      nextAction: actionOverride ?? nextAction,
      skill: definition.skill,
      stage: payload.stage,
      workItemId,
    };
    if (!rich || payload.action === "completed") {
      return base;
    }
    const scaffold =
      payload.action === "stage"
        ? await ensureStageScaffold(location, payload.stage)
        : payload.stage === "delivery"
          ? "not-applicable"
          : "existing";
    const sections = await workflowSections(location, payload.stage);
    return {
      ...base,
      constraints: workflowConstraints(payload.stage),
      context: knownContext ?? (await this.#workflowContext(location)),
      resources: await namedResources(location, payload.stage, scaffold),
      ...(sections === undefined ? {} : { sections: [...sections] }),
    };
  }

  async #result(
    location: ContentProjectLocation,
    payload: WorkItemPayload,
    rich = false,
    actionOverride?: ContentWorkflowNextAction,
  ): Promise<ContentWorkflowNextResult> {
    const state = await this.#loadState(location);
    let consistentPayload = payload;
    let consistentContext: ContentWorkflowContext | undefined;
    if (payload.action === "stage") {
      consistentContext = await this.#workflowContext(location);
      consistentPayload = await this.#stagePayload(location, state, consistentContext);
    }
    return {
      command: "workflow.next",
      data: {
        project: projectSummary(location),
        workItem: await this.#workItem(
          { location, payload: consistentPayload, state },
          rich,
          actionOverride,
          consistentContext,
        ),
      },
      ok: true,
    };
  }

  #importInputError(message: string, actual: string): WorkflowCliError {
    return new WorkflowCliError("DXC_WORKFLOW_INPUT_INVALID", message, undefined, {
      actual,
      field: "source",
      recovery: "保留原文件，按所示问题修正或补充信息后，重新检查文件并选择入口。",
      retryable: false,
    });
  }

  async #prepareImport(options: {
    source: string;
    title?: string;
    author?: string;
    digest?: string;
  }): Promise<PreparedArticleImport> {
    const { prepareArticleImport, ArticleImportError } = await import("./article-import.js");
    try {
      return await prepareArticleImport({
        ...options,
        currentDirectory: this.#currentDirectory,
        homeDirectory: this.#homeDirectory,
      });
    } catch (error) {
      if (error instanceof ArticleImportError)
        throw this.#importInputError(error.message, error.actual);
      throw this.#importInputError(
        "无法读取或转换来源文件，请检查文件格式与读取权限。",
        "source-unreadable",
      );
    }
  }

  async inspect(options: { source: string }): Promise<ContentWorkflowInspectResult> {
    const imported = await this.#prepareImport(options);
    return contentWorkflowInspectResultSchema.parse({
      command: "workflow.inspect",
      ok: true,
      data: {
        sourceSha256: imported.sourceSha256,
        format: imported.format,
        title: imported.title,
        author: imported.author,
        digest: imported.digest,
        content: imported.markdown,
        imageCount: imported.imageCount,
        missingFields: imported.missingFields,
        entryOptions: CONTENT_FILE_ENTRY_OPTIONS,
      },
    });
  }

  validateProjectInput(options: Parameters<WorkflowCli["start"]>[0]) {
    if (
      options.projectId !== undefined &&
      (options.directory !== undefined ||
        options.title !== undefined ||
        options.source !== undefined ||
        options.prepareDraft === true ||
        options.author !== undefined ||
        options.digest !== undefined ||
        options.sourceSha256 !== undefined)
    ) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_PROJECT_REFERENCE_INVALID",
        "已有项目只能使用 --project，不接受标题或目录。",
      );
    }
  }

  async start(options: {
    readonly targets?: ArticleWechatTarget[];
    readonly source?: string;
    readonly sourceSha256?: string;
    readonly author?: string;
    readonly digest?: string;
    readonly prepareDraft?: boolean;
    readonly directory?: string;
    readonly from?: string;
    readonly projectId?: string;
    readonly title?: string;
  }): Promise<ContentWorkflowNextResult> {
    this.validateProjectInput(options);
    const requested = options.from === undefined ? undefined : requestedStep(options.from);
    if (
      options.source === undefined &&
      (options.sourceSha256 !== undefined ||
        options.author !== undefined ||
        options.digest !== undefined ||
        options.prepareDraft === true)
    ) {
      throw this.#importInputError("文件采用参数需要同时提供来源文件。", "source-required");
    }
    let imported: PreparedArticleImport | undefined;
    if (options.source !== undefined) {
      if (requested === undefined && options.prepareDraft !== true) {
        throw this.#importInputError(
          "请先选择从哪个环节继续，或选择准备公众号草稿。",
          "entry-required",
        );
      }
      if (options.prepareDraft === true && requested !== undefined) {
        throw this.#importInputError("准备草稿与指定阶段不能同时使用。", "entry-conflict");
      }
      if (options.sourceSha256 === undefined || !/^[a-f0-9]{64}$/u.test(options.sourceSha256)) {
        throw this.#importInputError(
          "请先检查来源文件，再采用当前检查结果。",
          "inspection-required",
        );
      }
      imported = await this.#prepareImport({
        source: options.source,
        ...(options.title === undefined ? {} : { title: options.title }),
        ...(options.author === undefined ? {} : { author: options.author }),
        ...(options.digest === undefined ? {} : { digest: options.digest }),
      });
      if (imported.sourceSha256 !== options.sourceSha256) {
        throw this.#importInputError(
          "来源文件或图片已经变化，请重新检查并选择用途。",
          "source-changed",
        );
      }
      if (imported.missingFields.length > 0) {
        throw this.#importInputError("请提供这篇文章的作者署名后再采用。", "author-required");
      }
      try {
        parseArticleDocument(imported.markdown);
      } catch {
        throw this.#importInputError(
          "导入文章的发布字段或正文不合法，请修正来源或补充标题、作者与摘要。",
          "article-invalid",
        );
      }
      if (
        [...imported.title].length > WECHAT_TITLE_CHARACTER_LIMIT ||
        !wechatAuthorFits(imported.author) ||
        [...imported.digest].length > WECHAT_DIGEST_CHARACTER_LIMIT
      ) {
        throw this.#importInputError(
          "标题、作者或摘要超出公众号发布限制，请精简对应字段。",
          "metadata-too-long",
        );
      }
    }
    if (options.projectId !== undefined) {
      const location = await this.#projectLocation(options.projectId);
      return this.#withStateLock(location, "starting-workflow", async () => {
        const existingState = await this.#loadState(location);
        if (requested === undefined && !options.targets) {
          return this.#result(location, await this.#stagePayload(location, existingState));
        }
        const state: WorkflowState = {
          ...(existingState.targets ? { targets: existingState.targets } : {}),
          ...(options.targets ? { targets: options.targets } : {}),
          lastCompletedStep: requested
            ? previousStep(requested)
            : existingState.lastCompletedStep === "delivery"
              ? "quality-review"
              : existingState.lastCompletedStep,
          projectId: location.manifest.projectId,
          updatedAt: this.#nextTimestamp(existingState.updatedAt),
          version: 1,
        };
        await writePrivateJson(statePath(location.directory), state);
        return this.#result(location, await this.#stagePayload(location, state));
      });
    }
    const title = imported?.title ?? options.title;
    if (title === undefined || title.trim().length === 0) {
      throw new WorkflowCliError("DXC_WORKFLOW_TITLE_REQUIRED", "创建新项目时需要提供文章主题。");
    }
    const prepareDraft =
      options.prepareDraft === true || (imported !== undefined && requested === "delivery");
    const stage = prepareDraft ? "visual-plan" : (requested ?? "research");
    const initialFiles =
      imported === undefined
        ? []
        : [
            { relativePath: ".dxc/source-article.md", bytes: Buffer.from(imported.markdown) },
            ...imported.assets,
            ...(CONTENT_ARTIFACT_KINDS.indexOf(stage) >= CONTENT_ARTIFACT_KINDS.indexOf("article")
              ? [
                  {
                    relativePath: "artifacts/04-article.md",
                    bytes: Buffer.from(imported.markdown),
                  },
                  {
                    relativePath: "artifacts/05-titles.md",
                    bytes: Buffer.from(
                      `---\n${stringifyYaml({ selectedTitle: imported.title }).trimEnd()}\n---\n`,
                    ),
                  },
                ]
              : []),
          ];
    const initialized = await this.#projects.initialize(options.directory, title, (manifest) => [
      ...initialFiles,
      // Persist the requested cursor before registration so interruption is resumable.
      {
        relativePath: WORKFLOW_STATE_FILE,
        bytes: Buffer.from(
          JSON.stringify({
            ...(options.targets ? { targets: options.targets } : {}),
            ...(prepareDraft ? { confirmationPolicy: "auto-until-delivery" as const } : {}),
            lastCompletedStep: previousStep(stage),
            projectId: manifest.projectId,
            updatedAt: this.#nextTimestamp(),
            version: 1,
          } satisfies WorkflowState),
        ),
      },
    ]);
    const location = { directory: initialized.data.directory, manifest: initialized.data.manifest };
    await this.#authorLearning.createProjectContextSnapshot(location, location.manifest.title);
    return this.#withStateLock(location, "starting-workflow", async () => {
      const state = await this.#loadState(location);
      return this.#result(location, await this.#stagePayload(location, state));
    });
  }

  async articleContext(projectId: string) {
    const location = await this.#projectLocation(projectId);
    return { directory: location.directory, targets: (await this.#loadState(location)).targets };
  }

  async next(options: {
    readonly targets?: ArticleWechatTarget[];
    readonly projectId?: string;
    readonly workItemId?: string;
  }): Promise<ContentWorkflowNextResult> {
    if ((options.projectId === undefined) === (options.workItemId === undefined)) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_PROJECT_REFERENCE_INVALID",
        "workflow next 必须且只能指定 --project 或 --work-item。",
      );
    }
    if (options.workItemId !== undefined) {
      const resolved = await this.#resolve(options.workItemId);
      return this.#result(resolved.location, resolved.payload, true);
    }
    const location = await this.#projectLocation(options.projectId!);
    const targets = options.targets;
    if (targets)
      return this.#withStateLock(location, "starting-workflow", async () => {
        const current = await this.#loadState(location);
        if (JSON.stringify(current.targets) === JSON.stringify(targets))
          return this.#result(location, await this.#stagePayload(location, current));
        const state: WorkflowState = {
          ...current,
          targets,
          lastCompletedStep:
            current.lastCompletedStep === "delivery" ? "quality-review" : current.lastCompletedStep,
          updatedAt: this.#nextTimestamp(current.updatedAt),
        };
        await writePrivateJson(statePath(location.directory), state);
        return this.#result(location, await this.#stagePayload(location, state));
      });
    const state = await this.#loadState(location);
    return this.#result(location, await this.#stagePayload(location, state));
  }

  currentAction(workItemId: string): ContentWorkflowNextAction["type"] {
    switch (decodeWorkItem(workItemId).action) {
      case "stage":
        return "run-stage";
      case "article-review":
        return "review-article";
      case "visual-assets":
        return "generate-assets";
      case "stage-confirm":
        return "confirm-stage";
      case "delivery-preview":
        return "preview";
      case "delivery-confirm":
        return "confirm-delivery";
      case "knowledge-repair":
        return "confirm-knowledge-repair";
      case "review-revision":
        return "select-revision";
      case "project-revision":
        return "select-revision";
      case "completed":
        return "completed";
    }
  }

  async complete(workItemId: string, confirmed = false): Promise<ContentWorkflowNextResult> {
    const location = await this.#workItemLocation(workItemId);
    const result = await this.#withStateLock(
      location,
      workflowLockOperation(this.currentAction(workItemId)),
      () => this.#completeLocked(workItemId, confirmed),
    );
    return result;
  }

  async #completeLocked(
    workItemId: string,
    confirmed: boolean,
  ): Promise<ContentWorkflowNextResult> {
    const requested = decodeWorkItem(workItemId);
    if (requested.action === "stage-confirm" && !confirmed) {
      const location = await this.#workItemLocation(workItemId);
      const state = await this.#loadState(location);
      if (nextStep(state.lastCompletedStep) !== requested.stage) {
        return this.#stale(location, state);
      }
      return this.#completeLocked(encodeWorkItem(await this.#stagePayload(location, state)), false);
    }
    const resolved = await this.#resolve(workItemId);
    const { location, payload, state } = resolved;
    if (payload.action === "completed") {
      return this.#result(location, payload);
    }
    if (payload.action === "review-revision") {
      throw new WorkflowCliError("DXC_WORKFLOW_INPUT_INVALID", "当前审校需要选择要返修的阶段。");
    }
    if (payload.stage === "delivery" || payload.action.startsWith("delivery-")) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_DELIVERY_REQUIRED",
        "内容已经准备完成；请生成微信预览并确认交付。",
      );
    }
    if (payload.action === "stage-confirm") {
      if (!confirmed) {
        throw new WorkflowCliError(
          "DXC_WORKFLOW_CONFIRMATION_REQUIRED",
          `请明确确认采用当前${stageLabel(payload.stage)}。`,
        );
      }
      return this.#advance(location, state, payload.stage);
    }
    if (confirmed) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_CONFIRMATION_REQUIRED",
        "生产工作项不能直接确认；请先完成校验并展示 CLI 返回的确认工作项。",
      );
    }
    await validateRequiredInputs(location, payload.stage);
    const source = await readArtifact(location, payload.stage);
    await validateStageResult(payload.stage, source, location);

    if (payload.action === "stage" && payload.stage === "article") {
      const articleReviewPayload = await this.#articleReviewPayload(location, state, source);
      await writePrivateJson(
        path.join(location.directory, ARTICLE_REVIEW_FILE),
        articleReviewScaffold(articleReviewPayload.outputFingerprint!),
      );
      return this.#result(location, articleReviewPayload, true);
    }
    if (payload.action === "article-review") {
      await validateArticleReviewReceipt(location, source);
      if (nextStep(state.lastCompletedStep) !== "article") {
        const rewoundState: WorkflowState = {
          ...state,
          lastCompletedStep: "article",
          updatedAt: this.#nextTimestamp(state.updatedAt),
        };
        await writePrivateJson(statePath(location.directory), rewoundState);
        return this.#result(location, await this.#stagePayload(location, rewoundState));
      }
    }

    if (
      payload.action === "stage" &&
      payload.stage === "quality-review" &&
      frontmatter(source)["verdict"] === "block"
    ) {
      return this.#result(
        location,
        await this.#reviewRevisionPayload(location, state, source),
        true,
      );
    }

    if (payload.action === "stage" && payload.stage === "visual-plan") {
      const visualPayload = await this.#visualAssetsPayload(location, state);
      return this.#result(location, visualPayload, true);
    }
    if (payload.action === "visual-assets") {
      const articleSource = await readArtifact(location, "article");
      const sections = parseWorkflowArticleSections(articleSource);
      const assetsDirectory = path.join(location.directory, location.manifest.assetsDirectory);
      const assignments = workflowVisualAssetAssignments({
        assetsDirectory,
        projectDirectory: location.directory,
        sections,
        visualPlanSource: source,
      });
      try {
        await finalizeWorkflowVisualAssets({
          articleFile: artifactPath(location, "article"),
          articleSource,
          assetsDirectory,
          assignments,
          projectDirectory: location.directory,
          sections,
          title: await readSelectedTitle(location),
          visualPlanSource: source,
        });
      } catch (error) {
        if (error instanceof WechatCliError) {
          const details: Record<string, boolean | number | string> = { stage: payload.stage };
          const fields: Record<string, boolean | number | string | readonly string[]> = {};
          for (const [key, value] of Object.entries(error.fields ?? {})) {
            if (["actual", "allowed", "expected", "field", "recovery", "retryable"].includes(key)) {
              fields[key] = value;
            } else if (!Array.isArray(value)) {
              details[key] = value as boolean | number | string;
            }
          }
          throw new WorkflowCliError(
            error.code,
            error.guidance ?? error.message,
            details,
            Object.keys(fields).length === 0 ? undefined : fields,
          );
        }
        throw error;
      }
    }

    const policy = state.confirmationPolicy ?? (await this.#confirmationPolicy());
    if (requiresStageConfirmation(policy, payload.stage)) {
      const confirmationPayload = await this.#confirmationPayload(
        location,
        state,
        payload.stage,
        source,
      );
      return this.#result(location, confirmationPayload, true);
    }
    return this.#advance(location, state, payload.stage);
  }

  async revise(workItemId: string, choiceId: string): Promise<ContentWorkflowNextResult> {
    const location = await this.#workItemLocation(workItemId);
    return this.#withStateLock(location, "selecting-revision", async () => {
      const resolved = await this.#resolve(workItemId);
      const acceptsRevision =
        (resolved.payload.action === "review-revision" &&
          resolved.payload.stage === "quality-review") ||
        (resolved.payload.action === "project-revision" && resolved.payload.stage === "delivery");
      if (!acceptsRevision) {
        throw new WorkflowCliError("DXC_WORKFLOW_INPUT_INVALID", "当前工作项不接受返修选择。");
      }
      const stage = decodeRevisionChoice(choiceId, workItemId);
      const nextState: WorkflowState = {
        ...resolved.state,
        lastCompletedStep: previousStep(stage),
        updatedAt: this.#nextTimestamp(resolved.state.updatedAt),
      };
      await writePrivateJson(statePath(location.directory), nextState);
      return this.#result(location, await this.#stagePayload(location, nextState), true);
    });
  }

  async completedRevision(workItemId: string): Promise<ContentWorkflowNextResult> {
    const location = await this.#workItemLocation(workItemId);
    const resolved = await this.#resolve(workItemId);
    if (resolved.payload.action !== "completed") {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_INPUT_INVALID",
        "只有已删除草稿对应的完成工作项可以进入项目返修。",
      );
    }
    return this.#result(
      location,
      await this.#projectRevisionPayload(location, resolved.state),
      true,
    );
  }

  async #advance(
    location: ContentProjectLocation,
    state: WorkflowState,
    stage: WorkflowStep,
  ): Promise<ContentWorkflowNextResult> {
    // Standalone review may precede visual preparation. Return an executable next
    // work item, then review the completed visuals before issuing a preview.
    if (stage === "quality-review") {
      let visualsReady = false;
      const plan = await artifactAvailability(location, "visual-plan");
      if (plan.availability === "present") {
        try {
          await validateWorkflowVisualAssets({
            articleSource: await readArtifact(location, "article"),
            assetsDirectory: path.join(location.directory, location.manifest.assetsDirectory),
            projectDirectory: location.directory,
            visualPlanSource: await readArtifact(location, "visual-plan"),
          });
          visualsReady = true;
        } catch (error) {
          if (!(error instanceof WechatCliError)) throw error;
        }
      }
      if (!visualsReady) {
        const preparationState: WorkflowState = {
          ...state,
          lastCompletedStep: previousStep("visual-plan"),
          updatedAt: this.#nextTimestamp(state.updatedAt),
        };
        await writePrivateJson(statePath(location.directory), preparationState);
        return this.#result(location, await this.#stagePayload(location, preparationState));
      }
    }
    const nextState: WorkflowState = {
      ...state,
      lastCompletedStep: stage,
      updatedAt: this.#nextTimestamp(state.updatedAt),
    };
    await writePrivateJson(statePath(location.directory), nextState);
    const learning =
      stage === "quality-review"
        ? await this.#authorLearning.completeArticle(location, artifactPath(location, "article"))
        : undefined;
    const result = await this.#result(location, await this.#stagePayload(location, nextState));
    return learning === undefined ? result : { ...result, data: { ...result.data, learning } };
  }

  async listProjects(): Promise<ContentProjectListResult> {
    const projects: ContentProjectListResult["data"]["projects"] = [];
    for (const indexed of await this.#projects.list()) {
      if (indexed.location === undefined) {
        projects.push({
          availability: {
            available: false,
            reason: indexed.unavailableReason ?? "project-unreadable",
            recovery: "请用户确认项目的新位置后重新进入该项目。",
          },
          done: false,
          projectId: indexed.entry.projectId,
          step: null,
          title: indexed.entry.title,
          updatedAt: indexed.entry.updatedAt,
        });
        continue;
      }
      try {
        const state = await this.#loadState(indexed.location, false, indexed.entry.updatedAt);
        const step = nextStep(state.lastCompletedStep);
        projects.push({
          ...projectSummary(indexed.location),
          availability: { available: true },
          done: step === null,
          step,
          updatedAt: state.updatedAt,
        });
      } catch {
        projects.push({
          availability: {
            available: false,
            reason: "project-invalid",
            recovery: "请用户确认项目的新位置后重新进入该项目。",
          },
          done: false,
          projectId: indexed.entry.projectId,
          step: null,
          title: indexed.entry.title,
          updatedAt: indexed.entry.updatedAt,
        });
      }
    }
    projects.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return contentProjectListResultSchema.parse({
      command: "project.list",
      data: { projects },
      ok: true,
    });
  }

  async refreshAuthorContext(
    projectId: string,
    confirmed: boolean,
  ): Promise<ContentWorkflowNextResult> {
    if (!confirmed) {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_INPUT_INVALID",
        "刷新作者上下文会让当前文章从研究阶段重新校验。",
        undefined,
        {
          field: "confirm",
          recovery: "先向用户说明会保留现有产物但从研究阶段重新校验；确认后再提交刷新动作。",
          retryable: false,
        },
      );
    }
    const location = await this.#projectLocation(projectId);
    return this.#withStateLock(location, "starting-workflow", async () => {
      const state = await this.#loadState(location);
      await this.#authorLearning.createProjectContextSnapshot(location, location.manifest.title);
      const nextState: WorkflowState = {
        ...(state.targets ? { targets: state.targets } : {}),
        lastCompletedStep: null,
        projectId: location.manifest.projectId,
        updatedAt: this.#nextTimestamp(state.updatedAt),
        version: 1,
      };
      await writePrivateJson(statePath(location.directory), nextState);
      return this.#result(location, await this.#stagePayload(location, nextState), true);
    });
  }

  async repairForbiddenKnowledge(
    workItemId: string,
    confirmed: boolean,
  ): Promise<ContentWorkflowNextResult> {
    const location = await this.#workItemLocation(workItemId);
    const target = path.join(location.directory, PROJECT_CONTEXT_FILE);
    try {
      const result = await withLocalWrites(
        [statePath(location.directory), target],
        async () => {
          const state = await this.#loadState(location);
          if (!confirmed) {
            const payload = await this.#knowledgeRepairPayload(location, state);
            return this.#result(location, payload);
          }
          const requested = decodeWorkItem(workItemId);
          const source = await readPrivateFile(target, PROJECT_CONTEXT_MAXIMUM_BYTES);
          const snapshot = forbiddenKnowledgeRepairSnapshot(source, true);
          if (snapshot.labels.length === 0) {
            return this.#stale(location, state);
          }
          const payload = await this.#knowledgeRepairPayload(location, state);
          if (requested.action !== "knowledge-repair" || encodeWorkItem(payload) !== workItemId) {
            return this.#repairStale(location, state);
          }
          await writeProjectContext(target, {
            adoptedKnowledge: snapshot.adoptedKnowledge,
            ...(snapshot.authorContext === undefined
              ? {}
              : { authorContext: snapshot.authorContext }),
            quoteVerbatimGuards: snapshot.quoteVerbatimGuards,
            schemaVersion: snapshot.schemaVersion,
          });
          return undefined;
        },
        { activeOperation: "repairing-knowledge", failFastOnBusy: true },
      );
      if (result !== undefined) {
        return result;
      }
    } catch (error) {
      if (error instanceof LocalStateError && error.failure === "busy") {
        throw workflowBusyError(error);
      }
      if (error instanceof LocalStateError && error.failure === "missing") {
        throw new WorkflowCliError(
          "DXC_WORKFLOW_STATE_INVALID",
          "当前项目没有可修复的知识上下文。",
        );
      }
      throw error;
    }
    return this.next({ projectId: location.manifest.projectId });
  }

  async deliveryInputs(workItemId: string): Promise<WorkflowDeliveryInputs> {
    const resolved = await this.#resolve(workItemId);
    if (
      resolved.payload.stage !== "delivery" ||
      (resolved.payload.action !== "delivery-preview" &&
        resolved.payload.action !== "delivery-confirm")
    ) {
      return this.#stale(resolved.location, resolved.state);
    }
    await validateRequiredInputs(resolved.location, "delivery");
    const currentArticleSource = await readArtifact(resolved.location, "article");
    await validateStageResult(
      "quality-review",
      await readArtifact(resolved.location, "quality-review"),
      resolved.location,
    );
    const titleSource = await readArtifact(resolved.location, "titles");
    const title = selectedTitle(frontmatter(titleSource));
    if (title === undefined) {
      throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_INVALID", "标题产物缺少最终标题。");
    }
    const articleSource = currentArticleSource;
    let article: ArticleBundle;
    try {
      article = parseArticleDocument(articleSource);
    } catch {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTIFACT_INVALID",
        "交付前正文已失效，请回到正文阶段修复并重新审校。",
      );
    }
    const visualPlanSource = await readArtifact(resolved.location, "visual-plan");
    validateWorkflowSemanticVisualPlan({
      sections: parseWorkflowArticleSections(articleSource),
      source: visualPlanSource,
    });
    let sidecar;
    try {
      sidecar = await readWorkflowVisualAssetsSidecar(resolved.location.directory);
      await validateWorkflowVisualAssets({
        articleSource,
        assetsDirectory: path.join(
          resolved.location.directory,
          resolved.location.manifest.assetsDirectory,
        ),
        projectDirectory: resolved.location.directory,
        visualPlanSource,
      });
    } catch {
      throw new WorkflowCliError(
        "DXC_WORKFLOW_ARTIFACT_INVALID",
        "视觉素材 sidecar（旁车元数据）缺失，请重新完成 visual-plan 阶段。",
      );
    }
    const publishingVisualPlanSource = await readPrivateFile(
      sidecar.publishingVisualPlanPath,
      PUBLISHING_VISUAL_PLAN_MAXIMUM_BYTES,
    );
    const publishingInlinePurposes = validateWorkflowPublishingVisualPlanBinding({
      articleSource,
      publishingVisualPlanSource,
      sections: parseWorkflowArticleSections(articleSource),
      semanticVisualPlanSource: visualPlanSource,
      sidecar,
      title,
    });
    await validateAdoptedQuoteUsage(resolved.location, article, title, publishingInlinePurposes);
    await this.#resolve(workItemId);
    return {
      ...(resolved.state.targets ? { targets: resolved.state.targets } : {}),
      articleFile: artifactPath(resolved.location, "article"),
      articleSha256: sha256(articleSource),
      articleSource,
      assetsDirectory: path.join(
        resolved.location.directory,
        resolved.location.manifest.assetsDirectory,
      ),
      project: projectSummary(resolved.location),
      projectDirectory: resolved.location.directory,
      title,
      visualPlanFile: sidecar.publishingVisualPlanPath,
      visualPlanSha256: sha256(publishingVisualPlanSource),
      visualPlanSource: publishingVisualPlanSource,
    };
  }

  // The caller owns the workflow, delivery and context write section.
  async redirectDelivery(
    work: string,
    action: "preview" | "revise" | "cancel" | "manage",
    target?: ArticleWechatTarget,
  ) {
    const { location, state, payload } = await this.#resolve(work);
    if (
      payload.stage !== "delivery" ||
      !["delivery-preview", "delivery-confirm", "completed"].includes(payload.action)
    )
      return this.#stale(location, state);
    const nextState: WorkflowState = {
      ...state,
      ...(target ? { targets: [target] } : {}),
      lastCompletedStep:
        action === "revise"
          ? previousStep("article")
          : action === "manage"
            ? "delivery"
            : action === "cancel"
              ? state.lastCompletedStep
              : "quality-review",
      updatedAt: this.#nextTimestamp(state.updatedAt),
    };
    await writePrivateJson(statePath(location.directory), nextState);
    return this.#result(location, await this.#stagePayload(location, nextState), true);
  }

  async completedDeliveryInputs(workItemId: string): Promise<WorkflowCompletedDeliveryInputs> {
    const resolved = await this.#resolve(workItemId);
    if (resolved.payload.stage !== "delivery" || resolved.payload.action !== "completed") {
      return this.#stale(resolved.location, resolved.state);
    }
    const titleSource = await readArtifact(resolved.location, "titles");
    const articleTitle = selectedTitle(frontmatter(titleSource));
    if (articleTitle === undefined) {
      throw new WorkflowCliError("DXC_WORKFLOW_ARTIFACT_INVALID", "标题产物缺少最终标题。");
    }
    return {
      articleTitle,
      project: {
        projectId: resolved.location.manifest.projectId,
        title: resolved.location.manifest.title,
      },
      projectDirectory: resolved.location.directory,
    };
  }

  async issueDeliveryConfirmation(
    previewWorkItemId: string,
    bindingFingerprint: string,
    expiresAt: string,
    accountId?: string,
  ): Promise<ContentWorkflowNextResult> {
    const resolved = await this.#resolve(previewWorkItemId);
    if (resolved.payload.action !== "delivery-preview") {
      return this.#stale(resolved.location, resolved.state);
    }
    const payload: WorkItemPayload = {
      ...(await this.#basePayload(
        resolved.location,
        resolved.state,
        "delivery",
        "delivery-confirm",
      )),
      ...(accountId === undefined ? {} : { accountFingerprint: sha256(accountId).slice(0, 32) }),
      bindingFingerprint,
    };
    return this.#result(resolved.location, payload, true, {
      expiresAt,
      type: "confirm-delivery",
    });
  }

  async resolveDeliveryConfirmation(
    workItemId: string,
    bindingFingerprint: string,
    accountId?: string,
  ): Promise<WorkflowDeliveryInputs> {
    const resolved = await this.#resolve(workItemId);
    if (resolved.payload.action !== "delivery-confirm") {
      return this.#stale(resolved.location, resolved.state);
    }
    const accountChanged =
      accountId !== undefined &&
      resolved.payload.accountFingerprint !== undefined &&
      resolved.payload.accountFingerprint !== sha256(accountId).slice(0, 32);
    if (resolved.payload.bindingFingerprint !== bindingFingerprint) {
      if (accountChanged) {
        return {
          ...(await this.deliveryInputs(workItemId)),
          confirmationChangeReason: "account",
        };
      }
      return this.#stale(resolved.location, resolved.state);
    }
    if (accountChanged) {
      return this.#stale(resolved.location, resolved.state);
    }
    return this.deliveryInputs(workItemId);
  }

  async completeDelivery(
    workItemId: string,
    bindingFingerprint: string,
    receipt: { readonly intentId: string; readonly mediaId: string },
  ): Promise<ContentWorkflowNextResult> {
    return this.#completeDeliveryLocked(workItemId, bindingFingerprint, receipt);
  }

  async #completeDeliveryLocked(
    workItemId: string,
    bindingFingerprint: string,
    receipt: { readonly intentId: string; readonly mediaId: string },
  ): Promise<ContentWorkflowNextResult> {
    const resolved = await this.#resolve(workItemId);
    if (
      resolved.payload.action !== "delivery-confirm" ||
      resolved.payload.bindingFingerprint !== bindingFingerprint
    ) {
      return this.#stale(resolved.location, resolved.state);
    }
    const deliveryFile = artifactPath(resolved.location, "delivery");
    await writePrivateBuffer(
      deliveryFile,
      Buffer.from(
        `# 微信草稿交付\n\n- intentId: ${receipt.intentId}\n- mediaId: ${receipt.mediaId}\n- completedAt: ${this.#nextTimestamp(resolved.state.updatedAt)}\n`,
        "utf8",
      ),
    );
    return this.#advance(resolved.location, resolved.state, "delivery");
  }
}
